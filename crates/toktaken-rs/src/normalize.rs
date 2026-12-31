//! Payload normalization shared by every harness: model names, project keys, and the
//! limits the server enforces.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, RwLock};

use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::activity::MAX_TIMING_MS;
use crate::model::{CacheWriteTier, Request, Turn};
use crate::time::{now_ms, parse_iso, to_iso};

const EFFORTS: [&str; 6] = ["none", "low", "medium", "high", "xhigh", "max"];

pub fn is_effort(s: &str) -> bool {
    EFFORTS.contains(&s)
}

pub fn sha256_hex(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

fn len16(s: &str) -> usize {
    if s.is_ascii() { s.len() } else { s.encode_utf16().count() }
}

/// Truncates to `max` UTF-16 units (the unit the server's `maxLength` counts).
pub fn truncate(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..i];
        }
    }
    s
}

pub struct ModelInfo {
    pub model: String,
    pub provider: Option<String>,
    pub effort: Option<String>,
}

pub fn normalize_model(raw: &str, provider: Option<&str>, effort: Option<&str>) -> ModelInfo {
    let clean = |s: Option<&str>| s.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty());
    let mut model = raw.trim();
    if model.is_empty() {
        model = "unknown";
    }
    let mut provider = clean(provider);
    if let Some(idx) = model.find('/').filter(|i| *i > 0) {
        let prefix = model[..idx].trim().to_lowercase();
        let rest = model[idx + 1..].trim();
        if !rest.is_empty() {
            if provider.is_none() && is_provider_prefix(&prefix) {
                provider = Some(if prefix == "vertex" { "google".into() } else { prefix });
            }
            model = rest;
        }
    }
    let mut effort = clean(effort);
    if let Some((base, level)) = split_paren_effort(model) {
        model = base;
        effort.get_or_insert(level);
    } else if let Some(idx) = model.rfind('-').filter(|i| *i > 0) {
        let level = model[idx + 1..].to_lowercase();
        if is_effort(&level) && len16(&model[..idx]) >= 3 {
            model = &model[..idx];
            effort.get_or_insert(level);
        }
    }
    let provider = provider.or_else(|| infer_provider(model).map(str::to_owned));
    ModelInfo {
        model: truncate(model, 128).to_owned(),
        provider: provider.map(|p| truncate(&p, 64).to_owned()),
        effort: effort.map(|e| truncate(&e, 32).to_owned()),
    }
}

/// `model (high)` -> (`model`, `high`)
fn split_paren_effort(model: &str) -> Option<(&str, String)> {
    let inner = model.strip_suffix(')')?;
    let idx = inner.rfind('(')?;
    let level = inner[idx + 1..].to_lowercase();
    let base = inner[..idx].trim();
    (idx > 0 && is_effort(&level) && !base.is_empty()).then_some((base, level))
}

pub fn infer_provider(model: &str) -> Option<&'static str> {
    const RULES: [(&str, &str); 14] = [
        ("gemini", "google"),
        ("gemma", "google"),
        ("claude", "anthropic"),
        ("gpt-", "openai"),
        ("o1", "openai"),
        ("o3", "openai"),
        ("o4", "openai"),
        ("codex", "openai"),
        ("deepseek", "deepseek"),
        ("qwen", "alibaba"),
        ("kimi", "moonshot"),
        ("moonshot", "moonshot"),
        ("glm", "zhipu"),
        ("minimax", "minimax"),
    ];
    let lower = model.trim().to_lowercase();
    RULES.iter().find(|(p, _)| lower.starts_with(p)).map(|(_, v)| *v)
}

fn is_provider_prefix(p: &str) -> bool {
    matches!(
        p,
        "google"
            | "vertex"
            | "anthropic"
            | "openai"
            | "deepseek"
            | "openrouter"
            | "bedrock"
            | "azure"
            | "xai"
            | "mistral"
            | "moonshot"
            | "qwen"
    )
}

// ---------------------------------------------------------------------------------------------
// Project keys
// ---------------------------------------------------------------------------------------------

/// Resolving a key stats up to 12 parent directories and reads git config, and thousands of
/// sessions share a handful of directories, so results are memoized per directory.
static PROJECT_KEYS: LazyLock<RwLock<HashMap<PathBuf, Option<String>>>> = LazyLock::new(Default::default);

pub fn project_key(workspaces: &[String], cwd: Option<&str>) -> Option<String> {
    let dirs: Vec<PathBuf> = workspaces.iter().map(String::as_str).chain(cwd).filter_map(normalize_path).collect();
    for dir in &dirs {
        let cached = PROJECT_KEYS.read().unwrap().get(dir).cloned();
        let key = cached.unwrap_or_else(|| {
            let key = git_project_key(dir);
            PROJECT_KEYS.write().unwrap().insert(dir.clone(), key.clone());
            key
        });
        if key.is_some() {
            return key;
        }
    }
    let names: Vec<String> = dirs.iter().map(|d| basename(d)).collect();
    let name = names.iter().find(|n| !n.is_empty() && *n != "tmp").or(names.first())?;
    clean_project_key(name)
}

fn basename(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn normalize_path(raw: &str) -> Option<PathBuf> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.starts_with("file://") {
        return url::Url::parse(raw).ok()?.to_file_path().ok();
    }
    Some(absolute(Path::new(raw)))
}

/// Lexical `path.resolve`.
pub fn absolute(p: &Path) -> PathBuf {
    let joined =
        if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir().unwrap_or_else(|_| "/".into()).join(p) };
    let mut out = PathBuf::new();
    for c in joined.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

fn git_project_key(dir: &Path) -> Option<String> {
    let root = dir.ancestors().take(12).find(|d| d.join(".git").exists())?;
    origin_url(root).and_then(|url| origin_slug(&url)).or_else(|| clean_project_key(&basename(root)))
}

fn origin_url(root: &Path) -> Option<String> {
    let marker = root.join(".git");
    let mut git_dir = std::fs::read_to_string(&marker)
        .ok()
        .and_then(|c| {
            let target = c.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim().to_owned();
            Some(absolute(&root.join(target)))
        })
        .unwrap_or(marker);
    // Worktrees keep their configuration in the main repository.
    if let Ok(common) = std::fs::read_to_string(git_dir.join("commondir")) {
        git_dir = absolute(&git_dir.join(common.trim()));
    }
    let config = std::fs::read_to_string(git_dir.join("config")).ok()?;
    let url = config
        .lines()
        .skip_while(|l| !l.contains("[remote \"origin\"]"))
        .skip(1)
        .take_while(|l| !l.starts_with('['))
        .find_map(|l| l.trim_start().strip_prefix("url")?.trim_start().strip_prefix('='))?
        .trim();
    Some(url.to_owned())
}

/// The full repository path of a remote, without credentials, query or `.git`.
fn origin_slug(remote: &str) -> Option<String> {
    if remote.contains(is_unsafe) {
        return None;
    }
    let is_url = ["http://", "https://", "ssh://", "git://"]
        .iter()
        .any(|scheme| remote.get(..scheme.len()).is_some_and(|s| s.eq_ignore_ascii_case(scheme)));
    let slug = if is_url {
        let url = url::Url::parse(remote).ok()?;
        percent_encoding::percent_decode_str(url.path()).decode_utf8().ok()?.into_owned()
    } else {
        // scp-like `user@host:owner/repo`
        let (user, rest) = remote.split_once('@')?;
        let (host, path) = rest.split_once(':')?;
        if user.is_empty() || user.contains(['/', ':']) || host.is_empty() || host.contains('/') {
            return None;
        }
        path.split(['?', '#']).next()?.to_owned()
    };
    clean_project_key(slug.trim_start_matches('/'))
}

/// Accepts a repository path or directory name, never a URL or an absolute path. Must match
/// upstream's `normalizeProjectKey`, because project ids are derived from the result.
fn clean_project_key(raw: &str) -> Option<String> {
    if raw.contains(is_unsafe) {
        return None;
    }
    let slug = raw.trim().trim_end_matches('/');
    let b = slug.as_bytes();
    let escaped = b.windows(3).any(|w| w[0] == b'%' && w[1].is_ascii_hexdigit() && w[2].is_ascii_hexdigit());
    if slug.starts_with('/') || slug.starts_with("~/") || slug.contains(['\\', ':', '?', '#']) || escaped {
        return None;
    }
    let (namespace, name) = slug.rsplit_once('/').map_or((None, slug), |(ns, name)| (Some(ns), name));
    let name = name.trim();
    let name = match name.len().checked_sub(4) {
        Some(i) if name.is_char_boundary(i) && name[i..].eq_ignore_ascii_case(".git") => name[..i].trim(),
        _ => name,
    };
    let name: String = name.nfc().collect();
    let key = namespace.map_or(name.clone(), |ns| format!("{ns}/{name}"));
    let valid = |part: &str| !matches!(part, "." | "..") && !part.trim().is_empty();
    key.split('/').all(valid).then_some(key)
}

/// Control and invisible formatting characters, except the joiner used in emoji.
fn is_unsafe(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{2028}' | '\u{2029}' | '\u{fffd}' | '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}'
            | '\u{70f}' | '\u{890}'..='\u{891}' | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200c}'
            | '\u{200e}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{110cd}'
            | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}'
            | '\u{e0020}'..='\u{e007f}')
}

// ---------------------------------------------------------------------------------------------
// Sanitization
// ---------------------------------------------------------------------------------------------

/// Trims, strips NUL (Postgres text columns reject it, which also surfaces as a 500 for the
/// whole batch) and truncates. Empty results become `None`.
fn field(raw: Option<String>, max: usize) -> Option<String> {
    let raw = raw?;
    let cleaned = if raw.contains('\0') { raw.replace('\0', "") } else { raw };
    let out = truncate(cleaned.trim(), max);
    (!out.is_empty()).then(|| if out.len() == cleaned.len() { cleaned.clone() } else { out.to_owned() })
}

/// Identifiers are digested in full. One with an embedded NUL is left alone and rejected there.
fn identifier(raw: String) -> Option<String> {
    let id = if raw.contains('\0') || raw.trim().len() == raw.len() { raw } else { raw.trim().to_owned() };
    (!id.is_empty()).then_some(id)
}

/// 0 is the documented "unknown / unreliable" duration (docs/telemetry-duration.md §1).
fn bounded(ms: u64) -> Option<u64> {
    Some(ms).filter(|ms| *ms <= MAX_TIMING_MS as u64)
}

fn iso(raw: Option<String>) -> Option<String> {
    raw.as_deref().and_then(parse_iso).map(to_iso)
}

/// Makes a turn storable: unique request ids, valid timestamps, plausible durations.
pub fn sanitize(mut t: Turn) -> Turn {
    t.session_id = identifier(t.session_id).unwrap_or_else(|| "unknown-session".into());
    t.turn_id = identifier(t.turn_id).unwrap_or_else(|| format!("{}:turn", t.session_id));
    t.parent_turn_id = t.parent_turn_id.and_then(identifier);
    t.harness = field(Some(t.harness), 64).unwrap_or_else(|| "unknown".into());
    t.harness_version = field(t.harness_version, 64);
    t.started_at = iso(t.started_at);
    t.ended_at = iso(Some(t.ended_at)).unwrap_or_else(|| to_iso(now_ms()));
    t.duration_ms = bounded(t.duration_ms).unwrap_or(0);
    if t.duration_ms == 0 {
        t.duration_source = "unknown";
    }

    let mut seen = HashSet::with_capacity(t.requests.len());
    for (i, r) in t.requests.iter_mut().enumerate() {
        let sequence = r.sequence.filter(|s| *s <= i32::MAX as u64).unwrap_or(i as u64);
        r.sequence = Some(sequence);
        let base = r.request_id.take().and_then(identifier).unwrap_or_else(|| format!("{}:{sequence}", t.turn_id));
        r.request_id = Some(unique_id(&mut seen, base, i));
        sanitize_request(r);
    }
    t
}

fn unique_id(seen: &mut HashSet<String>, base: String, index: usize) -> String {
    let mut id = base.clone();
    let mut attempt = 0;
    while !seen.insert(id.clone()) {
        attempt += 1;
        id = if attempt == 1 { format!("{base}:{index}") } else { format!("{base}:{index}:{attempt}") };
    }
    id
}

/// The only free text the server accepts: a short token that cannot be a path, URL or address.
fn is_token(s: &str) -> bool {
    s.len() <= 64
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c))
}

fn sanitize_request(r: &mut Request) {
    r.model = field(Some(std::mem::take(&mut r.model)), 128).unwrap_or_else(|| "unknown".into());
    r.provider = field(r.provider.take(), 64);
    r.subagent_role = r.subagent_role.take().filter(|role| is_token(role));
    r.reasoning_effort = field(r.reasoning_effort.take(), 32).map(|e| e.to_lowercase());
    r.error_code = field(r.error_code.take(), 64);
    r.http_status = r.http_status.filter(|s| (100..=599).contains(s));
    r.started_at = iso(r.started_at.take());
    r.duration_ms = bounded(r.duration_ms).unwrap_or(0);
    r.ttft_ms = r.ttft_ms.and_then(bounded);

    let u = &mut r.usage;
    u.reasoning_tokens = u.reasoning_tokens.map(|v| v.min(u.output_tokens));
    let mut tiers: Vec<CacheWriteTier> = Vec::new();
    for tier in u.cache_write_tiers.drain(..).filter(|t| t.ttl_seconds >= 1 && t.tokens > 0) {
        match tiers.iter_mut().find(|t| t.ttl_seconds == tier.ttl_seconds) {
            Some(existing) => existing.tokens += tier.tokens,
            None => tiers.push(tier),
        }
    }
    tiers.truncate(16);
    let sum = tiers.iter().map(|t| t.tokens).sum();
    u.cache_write_tokens = u.cache_write_tokens.map(|v| v.max(sum));
    u.cache_write_tiers = tiers;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(ids: &[&str]) -> Turn {
        Turn {
            session_id: "s".into(),
            turn_id: "s:t".into(),
            harness: "claude-code".into(),
            ended_at: "2026-01-01T00:00:00Z".into(),
            requests: ids
                .iter()
                .map(|id| Request {
                    request_id: Some((*id).into()),
                    model: "m".into(),
                    kind: "main".into(),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    #[test]
    fn request_ids_become_unique() {
        let id = "x".repeat(300);
        let out = sanitize(turn(&[&id, " a ", &id, &id]));
        let ids: Vec<_> = out.requests.iter().map(|r| r.request_id.clone().unwrap()).collect();
        assert_eq!(ids, [id.clone(), "a".into(), format!("{id}:2"), format!("{id}:3")]);
    }

    #[test]
    fn implausible_durations_become_unknown() {
        let mut t = turn(&["a"]);
        t.duration_ms = u64::MAX;
        t.duration_source = "derived";
        t.requests[0].duration_ms = 6_382_605_256;
        t.requests[0].ttft_ms = Some(u64::MAX);
        let out = sanitize(t);
        assert_eq!((out.duration_ms, out.duration_source), (0, "unknown"));
        assert_eq!((out.requests[0].duration_ms, out.requests[0].ttft_ms), (6_382_605_256, None));
    }

    #[test]
    fn roles_must_be_tokens() {
        let role = |r: &str| {
            let mut t = turn(&["a"]);
            t.requests[0].subagent_role = Some(r.into());
            sanitize(t).requests[0].subagent_role.clone()
        };
        assert_eq!(role("general-purpose").as_deref(), Some("general-purpose"));
        assert_eq!((role("a b"), role("org/repo"), role("")), (None, None, None));
    }

    #[test]
    fn project_keys() {
        let slug = format!("Team/{}/TokTaken", "x".repeat(200));
        assert_eq!(origin_slug(&format!("https://u:p@example.org/{slug}.git?x=y#abc")).as_ref(), Some(&slug));
        assert_eq!(origin_slug(&format!("git@example.org:{slug}.git/")).as_ref(), Some(&slug));
        assert_eq!(origin_slug("ssh://git@example.org:22/a/%62.git").as_deref(), Some("a/b"));
        assert_eq!((origin_slug("bad"), origin_slug("/srv/git/x.git")), (None, None));
        assert_eq!(clean_project_key("Org/ Cafe\u{301}Demo.git //").as_deref(), Some("Org/CaféDemo"));
        for bad in ["", ".git", "/a", "~/a", "a:b", "a//b", "../b", "a%20b", "a\u{202e}b", "a\nb"] {
            assert_eq!(clean_project_key(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn worktrees_belong_to_their_repository() {
        let dir = tempfile::tempdir().unwrap();
        let (git, tree) = (dir.path().join("main/.git"), dir.path().join("tree"));
        std::fs::create_dir_all(git.join("worktrees/tree")).unwrap();
        std::fs::create_dir_all(tree.join("src")).unwrap();
        std::fs::write(git.join("config"), "[core]\n[remote \"origin\"]\n\turl = git@h.test:o/r.git\n").unwrap();
        std::fs::write(git.join("worktrees/tree/commondir"), "../..\n").unwrap();
        std::fs::write(tree.join(".git"), format!("gitdir: {}\n", git.join("worktrees/tree").display())).unwrap();
        assert_eq!(project_key(&[], tree.join("src").to_str()).as_deref(), Some("o/r"));
    }

    #[test]
    fn model_names() {
        let m = normalize_model("vertex/gemini-4-neon-high", None, None);
        assert_eq!(
            (m.model.as_str(), m.provider.as_deref(), m.effort.as_deref()),
            ("gemini-4-neon", Some("google"), Some("high"))
        );
        let m = normalize_model("Claude X (low)", None, Some("MAX"));
        assert_eq!(
            (m.model.as_str(), m.provider.as_deref(), m.effort.as_deref()),
            ("Claude X", Some("anthropic"), Some("max"))
        );
    }
}
