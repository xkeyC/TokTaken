//! Configuration shared with the official CLI.

use std::collections::HashSet;
use std::env;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::jsonl::text;
use crate::mask::random_id;
use crate::normalize::absolute;
use crate::store::write_atomic;

const DEFAULT_API_URL: &str = "http://localhost:3333";

#[derive(Debug, Clone)]
pub struct Upstream {
    pub name: String,
    pub api_url: String,
    pub device_key: Option<String>,
    pub enabled: bool,
    /// Names the identity key of this upstream, see `Config::bind`.
    pub local_id: Option<String>,
}

pub struct Config {
    pub upstreams: Vec<Upstream>,
    pub disabled: bool,
    pub config_dir: PathBuf,
    pub state_dir: PathBuf,
    /// Where `config.json` keeps local ids: the list itself, or a slot per environment upstream.
    profile_prefix: Option<&'static str>,
}

pub fn env_text(name: &str) -> Option<String> {
    env::var(name).ok().map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

pub fn home() -> PathBuf {
    env::home_dir().unwrap_or_else(|| "/".into())
}

fn app_dir(own: &str, xdg: &str, fallback: &str) -> PathBuf {
    match env_text(own) {
        Some(dir) => absolute(Path::new(&dir)),
        None => env_text(xdg).map(PathBuf::from).unwrap_or_else(|| home().join(fallback)).join("toktaken"),
    }
}

pub fn load() -> Result<Config, String> {
    let config_dir = app_dir("TOKTAKEN_CONFIG_DIR", "XDG_CONFIG_HOME", ".config");
    let stored = read_stored(&config_dir.join("config.json"))?;
    let disabled = match env_text("TOKTAKEN_DISABLED").map(|v| v.to_lowercase()).as_deref() {
        Some("1" | "true" | "yes") => true,
        Some("0" | "false" | "no") => false,
        _ => stored["disabled"].as_bool().unwrap_or(false),
    };
    let (upstreams, profile_prefix) = resolve_upstreams(
        &stored,
        env_text("TOKTAKEN_UPSTREAMS").and_then(|raw| serde_json::from_str(&raw).ok()),
        env_text("TOKTAKEN_API_URL").and_then(|u| api_url(&u)),
        env_text("TOKTAKEN_DEVICE_KEY"),
    );
    Ok(Config {
        upstreams,
        disabled,
        config_dir,
        // Telemetry V2 starts over, so nothing reported by earlier versions is carried along.
        state_dir: app_dir("TOKTAKEN_STATE_DIR", "XDG_STATE_HOME", ".local/state").join("v2/toktaken-rs"),
        profile_prefix,
    })
}

/// A damaged file is an error: replacing it would lose the device key.
fn read_stored(path: &Path) -> Result<Value, String> {
    let stored: Value = match std::fs::read(path) {
        Ok(raw) => serde_json::from_slice(&raw).map_err(|e| format!("{}: {e}", path.display()))?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    if stored.is_object() { Ok(stored) } else { Err(format!("{} is not a JSON object", path.display())) }
}

fn write_stored(path: &Path, stored: &Value) -> Result<(), String> {
    let mut out = serde_json::to_vec_pretty(stored).map_err(|e| e.to_string())?;
    out.push(b'\n');
    write_atomic(path, &out).map_err(|e| format!("{}: {e}", path.display()))
}

fn resolve_upstreams(
    stored: &Value,
    env_list: Option<Value>,
    env_url: Option<String>,
    env_key: Option<String>,
) -> (Vec<Upstream>, Option<&'static str>) {
    let mut from_env = env_list.map(|v| parse_list(&v, true)).unwrap_or_default();
    if !from_env.is_empty() {
        for u in &mut from_env {
            u.local_id = local_id(&stored["localProfiles"][format!("env-{}", u.name)]);
        }
        return (from_env, Some("env-"));
    }
    let mut list = parse_list(&stored["upstreams"], false);
    let legacy_url = text(stored.get("apiUrl")).and_then(|u| api_url(&u));
    let legacy_key = text(stored.get("deviceKey"));
    let unconfigured = list.is_empty() && legacy_url.is_none() && legacy_key.is_none();
    let covered = !list.is_empty()
        && legacy_url.as_ref().is_none_or(|url| list.iter().any(|u| u.name == "default" || u.api_url == *url));
    if !covered {
        list.insert(
            0,
            Upstream {
                name: "default".into(),
                api_url: legacy_url.unwrap_or_else(|| DEFAULT_API_URL.into()),
                device_key: legacy_key,
                enabled: true,
                local_id: unconfigured.then(|| local_id(&stored["localProfiles"]["primary-default"])).flatten(),
            },
        );
    }
    let primary = primary_index(&list);
    if let Some(url) = env_url {
        list[primary].api_url = url;
    }
    if let Some(key) = env_key {
        list[primary].device_key = Some(key);
    }
    (list, unconfigured.then_some("primary-"))
}

fn local_id(entry: &Value) -> Option<String> {
    let id = entry["localId"].as_str()?;
    (id.len() == 32 && id.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))).then(|| id.to_owned())
}

/// The upstream that single-server settings refer to.
fn primary_index(list: &[Upstream]) -> usize {
    list.iter().position(|u| u.name == "default").or_else(|| list.iter().position(|u| u.enabled)).unwrap_or(0)
}

impl Config {
    #[cfg(test)]
    pub fn empty(dir: &Path) -> Self {
        let (config_dir, state_dir) = (dir.into(), dir.into());
        Config { upstreams: Vec::new(), disabled: false, config_dir, state_dir, profile_prefix: None }
    }

    pub fn primary(&self) -> &Upstream {
        &self.upstreams[primary_index(&self.upstreams)]
    }

    /// Gives every upstream a permanent id in `config.json`, the way the official CLI does. The id
    /// survives changes of name, address and device key, and with it the upstream's identity key.
    pub fn bind(&mut self) -> Result<(), String> {
        let mut used = HashSet::new();
        if self.upstreams.iter().all(|u| u.local_id.as_ref().is_some_and(|id| used.insert(id.clone()))) {
            return Ok(());
        }
        let path = self.config_dir.join("config.json");
        let mut stored = read_stored(&path)?;
        used.clear();
        for u in &mut self.upstreams {
            let id = match u.local_id.take().filter(|id| !used.contains(id)) {
                Some(id) => id,
                None => random_id().map_err(|e| e.to_string())?,
            };
            used.insert(id.clone());
            match self.profile_prefix {
                Some(prefix) => bind_entry(&mut stored["localProfiles"][format!("{prefix}{}", u.name)], &id),
                None => bind_entry(stored_upstream(&mut stored, &u.name), &id),
            }
            u.local_id = Some(id);
        }
        write_stored(&path, &stored)
    }
}

fn bind_entry(entry: &mut Value, id: &str) {
    entry["localId"] = json!(id);
    if entry["privacy"].is_null() {
        // This tool never sends project names; keep the official CLI from sending parts of them.
        entry["privacy"] = json!({ "projectNameMode": "full" });
    }
}

/// The entry `parse_list` read `name` from, created from the single-server settings if needed.
fn stored_upstream<'a>(stored: &'a mut Value, name: &str) -> &'a mut Value {
    let (url, key) = (text(stored.get("apiUrl")), text(stored.get("deviceKey")));
    if !stored["upstreams"].is_array() {
        stored["upstreams"] = json!([]);
    }
    let list = stored["upstreams"].as_array_mut().expect("just ensured");
    let named = |v: &Value| {
        text(v.get("name")).is_some_and(|n| n.to_lowercase() == name)
            && v["apiUrl"].as_str().and_then(api_url).is_some()
    };
    let index = list.iter().position(named).unwrap_or_else(|| {
        let mut entry = Map::new();
        entry.insert("name".into(), json!(name));
        entry.insert("apiUrl".into(), json!(url.as_deref().and_then(api_url).unwrap_or(DEFAULT_API_URL.into())));
        entry.extend(key.map(|key| ("deviceKey".into(), json!(key))));
        entry.insert("enabled".into(), json!(true));
        list.insert(0, Value::Object(entry));
        0
    });
    &mut list[index]
}

/// Points the stored upstream for `url` at a new key, or the primary one if there is none.
/// Everything else in the file is kept.
pub fn save_device_key(config_dir: &Path, url: &str, key: &str) -> Result<PathBuf, String> {
    let path = config_dir.join("config.json");
    let mut stored = read_stored(&path)?;
    let list = parse_list(&stored["upstreams"], false);
    let listed = list.iter().find(|u| u.api_url == url);
    let primary = (!list.is_empty()).then(|| &list[primary_index(&list)]);
    if let Some(target) = listed.or(primary) {
        let entry = stored_upstream(&mut stored, &target.name);
        entry["apiUrl"] = json!(url);
        entry["deviceKey"] = json!(key);
    }
    let same_url = stored["apiUrl"].as_str().and_then(api_url).as_deref() == Some(url);
    if listed.is_none() || same_url {
        stored["apiUrl"] = json!(url);
        stored["deviceKey"] = json!(key);
    }
    write_stored(&path, &stored)?;
    Ok(path)
}

fn parse_list(v: &Value, generate_names: bool) -> Vec<Upstream> {
    let mut seen = HashSet::new();
    let items = v.as_array().map(Vec::as_slice).unwrap_or_default();
    items
        .iter()
        .enumerate()
        .filter_map(|(i, item)| {
            let name = match text(item.get("name")) {
                Some(name) => name.to_lowercase(),
                None if generate_names => format!("upstream-{}", i + 1),
                None => return None,
            };
            let api_url = api_url(item.get("apiUrl")?.as_str()?)?;
            (valid_name(&name) && seen.insert(name.clone())).then(|| Upstream {
                name,
                api_url,
                device_key: text(item.get("deviceKey")),
                enabled: item["enabled"].as_bool() != Some(false),
                local_id: if generate_names { None } else { local_id(item) },
            })
        })
        .collect()
}

fn valid_name(name: &str) -> bool {
    name.len() <= 48
        && name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && name.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(&c))
}

pub fn api_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let url = url::Url::parse(trimmed).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| trimmed.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_and_named_upstreams() {
        let (u, _) = resolve_upstreams(&json!({"apiUrl": "https://a.test/", "deviceKey": "k"}), None, None, None);
        assert_eq!((u.len(), u[0].name.as_str(), u[0].api_url.as_str()), (1, "default", "https://a.test"));

        let stored = json!({
            "apiUrl": "https://a.test", "deviceKey": "k",
            "upstreams": [{"name": "b", "apiUrl": "https://b.test", "enabled": false}, {"name": "b", "apiUrl": "https://c.test"}]
        });
        let (u, _) = resolve_upstreams(&stored, None, None, None);
        assert_eq!(
            u.iter().map(|u| (u.name.as_str(), u.enabled)).collect::<Vec<_>>(),
            [("default", true), ("b", false)]
        );
    }

    #[test]
    fn environment_overrides_primary() {
        let stored = json!({"upstreams": [{"name": "b", "apiUrl": "https://b.test", "deviceKey": "x"}]});
        let (u, _) = resolve_upstreams(&stored, None, Some("https://e.test".into()), Some("y".into()));
        assert_eq!((u.len(), u[0].api_url.as_str(), u[0].device_key.as_deref()), (1, "https://e.test", Some("y")));
    }

    #[test]
    fn saving_a_key_keeps_other_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let save = |before: Value, url: &str| -> Value {
            std::fs::write(&path, before.to_string()).unwrap();
            save_device_key(dir.path(), url, "new").unwrap();
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
        };
        let got = save(json!({"apiUrl": "https://a.test/", "deviceKey": "old", "debug": true}), "https://a.test");
        assert_eq!(got, json!({"apiUrl": "https://a.test", "deviceKey": "new", "debug": true}));

        let list = json!({"apiUrl": "https://a.test", "deviceKey": "old", "upstreams": [
            {"name": "a", "apiUrl": "https://a.test", "deviceKey": "old"},
            {"name": "b", "apiUrl": "https://b.test", "deviceKey": "b"},
        ]});
        let keys = |v: &Value| {
            [&v["deviceKey"], &v["upstreams"][0]["deviceKey"], &v["upstreams"][1]["deviceKey"]]
                .map(|k| k.as_str().unwrap().to_owned())
        };
        assert_eq!(keys(&save(list.clone(), "https://a.test")), ["new", "new", "b"]);
        assert_eq!(keys(&save(list, "https://b.test")), ["old", "old", "new"]);

        let default = json!({"apiUrl": "https://a.test", "deviceKey": "old", "upstreams": [
            {"name": "default", "localId": "x", "apiUrl": "https://a.test", "deviceKey": "old"}]});
        let moved = save(default, "https://new.test");
        assert_eq!(
            moved["upstreams"],
            json!([{"name": "default", "localId": "x", "apiUrl": "https://new.test", "deviceKey": "new"}])
        );

        std::fs::write(&path, "{broken").unwrap();
        assert!(save_device_key(dir.path(), "https://a.test", "new").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{broken");
    }

    #[test]
    fn upstreams_get_permanent_ids() {
        let bound = |dir: &Path, env: Option<Value>| {
            let stored = read_stored(&dir.join("config.json")).unwrap();
            let (upstreams, profile_prefix) = resolve_upstreams(&stored, env, None, None);
            let mut c = Config { upstreams, profile_prefix, ..Config::empty(dir) };
            c.bind().unwrap();
            c.upstreams.into_iter().map(|u| u.local_id.unwrap()).collect::<Vec<_>>()
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        std::fs::write(&path, r#"{"apiUrl":"https://a.test","deviceKey":"k","debug":true}"#).unwrap();
        let ids = bound(dir.path(), None);
        let saved = std::fs::read(&path).unwrap();
        assert_eq!(bound(dir.path(), None), ids);
        assert_eq!(std::fs::read(&path).unwrap(), saved);
        let stored: Value = serde_json::from_slice(&saved).unwrap();
        assert_eq!(
            stored,
            json!({"apiUrl": "https://a.test", "deviceKey": "k", "debug": true, "upstreams": [
                {"name": "default", "apiUrl": "https://a.test", "deviceKey": "k", "enabled": true,
                 "localId": ids[0], "privacy": {"projectNameMode": "full"}}]})
        );

        // Environment upstreams are remembered without their credentials.
        let env = json!([{"name": "e", "apiUrl": "https://e.test", "deviceKey": "secret"}]);
        let env_ids = bound(dir.path(), Some(env.clone()));
        assert_eq!(bound(dir.path(), Some(env)), env_ids);
        assert!(!std::fs::read_to_string(&path).unwrap().contains("secret"));
        assert_eq!(bound(dir.path(), None), ids);

        let empty = tempfile::tempdir().unwrap();
        assert_eq!(bound(empty.path(), None), bound(empty.path(), None));
    }
}
