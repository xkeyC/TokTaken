//! Configuration shared with the official CLI.

use std::collections::HashSet;
use std::env;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::jsonl::text;
use crate::normalize::absolute;
use crate::store::write_atomic;

const DEFAULT_API_URL: &str = "http://localhost:3333";

#[derive(Debug, Clone)]
pub struct Upstream {
    pub name: String,
    pub api_url: String,
    pub device_key: Option<String>,
    pub enabled: bool,
}

pub struct Config {
    pub upstreams: Vec<Upstream>,
    pub disabled: bool,
    pub config_dir: PathBuf,
    pub state_dir: PathBuf,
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

pub fn load() -> Config {
    let config_dir = app_dir("TOKTAKEN_CONFIG_DIR", "XDG_CONFIG_HOME", ".config");
    let stored: Value = std::fs::read(config_dir.join("config.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default();
    let disabled = match env_text("TOKTAKEN_DISABLED").map(|v| v.to_lowercase()).as_deref() {
        Some("1" | "true" | "yes") => true,
        Some("0" | "false" | "no") => false,
        _ => stored["disabled"].as_bool().unwrap_or(false),
    };
    Config {
        upstreams: resolve_upstreams(
            &stored,
            env_text("TOKTAKEN_UPSTREAMS").and_then(|raw| serde_json::from_str(&raw).ok()),
            env_text("TOKTAKEN_API_URL").and_then(|u| api_url(&u)),
            env_text("TOKTAKEN_DEVICE_KEY"),
        ),
        disabled,
        config_dir,
        state_dir: app_dir("TOKTAKEN_STATE_DIR", "XDG_STATE_HOME", ".local/state"),
    }
}

fn resolve_upstreams(
    stored: &Value,
    env_list: Option<Value>,
    env_url: Option<String>,
    env_key: Option<String>,
) -> Vec<Upstream> {
    let from_env = env_list.map(|v| parse_list(&v, true)).unwrap_or_default();
    if !from_env.is_empty() {
        return from_env;
    }
    let mut list = parse_list(&stored["upstreams"], false);
    let legacy_url = text(stored.get("apiUrl")).and_then(|u| api_url(&u));
    let legacy_key = text(stored.get("deviceKey"));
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
    list
}

/// The upstream that single-server settings refer to.
fn primary_index(list: &[Upstream]) -> usize {
    list.iter().position(|u| u.name == "default").or_else(|| list.iter().position(|u| u.enabled)).unwrap_or(0)
}

impl Config {
    pub fn primary(&self) -> &Upstream {
        &self.upstreams[primary_index(&self.upstreams)]
    }
}

/// Points the stored upstream for `url` at a new key, or the default one if there is none.
/// Everything else in the file is kept.
pub fn save_device_key(config_dir: &Path, url: &str, key: &str) -> io::Result<PathBuf> {
    let path = config_dir.join("config.json");
    let mut stored: Value = match std::fs::read(&path) {
        Ok(raw) => serde_json::from_slice(&raw)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(e),
    };
    if !stored.is_object() {
        return Err(io::Error::other(format!("{} is not a JSON object", path.display())));
    }
    let same_url = |v: &Value| v["apiUrl"].as_str().and_then(api_url).as_deref() == Some(url);
    let listed = stored["upstreams"].as_array().and_then(|l| l.iter().position(same_url));
    let top_level = listed.is_none() || same_url(&stored);
    if let Some(i) = listed {
        stored["upstreams"][i]["deviceKey"] = json!(key);
    }
    if top_level {
        stored["apiUrl"] = json!(url);
        stored["deviceKey"] = json!(key);
    }
    let mut out = serde_json::to_vec_pretty(&stored)?;
    out.push(b'\n');
    write_atomic(&path, &out)?;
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
        let u = resolve_upstreams(&json!({"apiUrl": "https://a.test/", "deviceKey": "k"}), None, None, None);
        assert_eq!((u.len(), u[0].name.as_str(), u[0].api_url.as_str()), (1, "default", "https://a.test"));

        let stored = json!({
            "apiUrl": "https://a.test", "deviceKey": "k",
            "upstreams": [{"name": "b", "apiUrl": "https://b.test", "enabled": false}, {"name": "b", "apiUrl": "https://c.test"}]
        });
        let u = resolve_upstreams(&stored, None, None, None);
        assert_eq!(
            u.iter().map(|u| (u.name.as_str(), u.enabled)).collect::<Vec<_>>(),
            [("default", true), ("b", false)]
        );
    }

    #[test]
    fn environment_overrides_primary() {
        let stored = json!({"upstreams": [{"name": "b", "apiUrl": "https://b.test", "deviceKey": "x"}]});
        let u = resolve_upstreams(&stored, None, Some("https://e.test".into()), Some("y".into()));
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

        std::fs::write(&path, "{broken").unwrap();
        assert!(save_device_key(dir.path(), "https://a.test", "new").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{broken");
    }
}
