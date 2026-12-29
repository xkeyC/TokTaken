//! Payload normalization shared by every harness: model names, project keys, and the
//! limits the server (and its Postgres columns) actually enforce.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, RwLock};

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::model::{CacheWriteTier, Request, Turn};
use crate::time::{now_ms, parse_iso, to_iso};

/// The ingest validator rejects turns with more requests than this.
pub const MAX_REQUESTS_PER_TURN: usize = 500;
/// `duration_ms` / `ttft_ms` are int4 columns. The validator has no upper bound, so a larger
/// value passes validation and then fails the whole batch's transaction with HTTP 500.
const MAX_DB_INT: u64 = i32::MAX as u64;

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

pub fn bound_identifier(value: &str, max: usize) -> String {
    if value.len() <= max || len16(value) <= max {
        return value.to_owned();
    }
    let digest = sha256_hex(value.as_bytes());
    if let Some(idx) = value.find(':') {
        let scope = &value[..idx];
        if idx > 0 && len16(scope) <= 64 {
            let scoped = format!("{scope}:h:{}", &digest[..24]);
            if len16(&scoped) <= max {
                return scoped;
            }
        }
    }
    format!("h:{}", &digest[..32])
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
    names
        .iter()
        .find(|n| !n.is_empty() && *n != "tmp")
        .or_else(|| names.first().filter(|n| !n.is_empty()))
        .map(|n| truncate(n, 128).to_owned())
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
    let key = origin_slug(root).unwrap_or_else(|| basename(root));
    (!key.is_empty()).then(|| truncate(&key, 128).to_owned())
}

fn origin_slug(root: &Path) -> Option<String> {
    let marker = root.join(".git");
    let git_dir = std::fs::read_to_string(&marker)
        .ok()
        .and_then(|c| {
            let target = c.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim().to_owned();
            Some(absolute(&root.join(target)))
        })
        .unwrap_or(marker);
    let config = std::fs::read_to_string(git_dir.join("config")).ok()?;
    let url = config
        .lines()
        .skip_while(|l| !l.contains("[remote \"origin\"]"))
        .skip(1)
        .take_while(|l| !l.starts_with('['))
        .find_map(|l| l.trim_start().strip_prefix("url")?.trim_start().strip_prefix('='))?
        .trim();
    let url = match url.len().checked_sub(4) {
        Some(i) if url.is_char_boundary(i) && url[i..].eq_ignore_ascii_case(".git") => &url[..i],
        _ => url,
    }
    .trim_end_matches('/');
    // scp-like `user@host:owner/repo`
    if let Some((user, rest)) = url.split_once('@')
        && let Some((host, path)) = rest.split_once(':')
        && !user.is_empty()
        && !host.is_empty()
        && !path.is_empty()
    {
        return Some(path.trim_start_matches('/').to_owned());
    }
    let parsed = url::Url::parse(url).ok()?;
    let slug = parsed.path().trim_start_matches('/').to_owned();
    (!slug.is_empty()).then_some(slug)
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

fn identifier(raw: Option<String>) -> Option<String> {
    field(raw, usize::MAX).map(|v| bound_identifier(&v, 128))
}

/// 0 is the documented "unknown / unreliable" duration (docs/telemetry-duration.md §1).
fn db_duration(ms: u64) -> u64 {
    if ms > MAX_DB_INT { 0 } else { ms }
}

fn iso(raw: Option<String>) -> Option<String> {
    raw.as_deref().and_then(parse_iso).map(to_iso)
}

fn clean_tags(tags: Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in tags {
        let (Some(k), Value::String(v)) = (field(Some(k), 64), v) else { continue };
        let v = if v.contains('\0') { v.replace('\0', "") } else { v };
        out.insert(k, Value::String(truncate(&v, 256).to_owned()));
    }
    out
}

/// Makes a turn storable: bounded identifiers, unique request ids, int4-safe durations.
/// Idempotent, so it is also applied to entries another client already spooled.
pub fn sanitize(mut t: Turn) -> Turn {
    t.session_id = identifier(Some(t.session_id)).unwrap_or_else(|| "unknown-session".into());
    t.turn_id = identifier(Some(t.turn_id)).unwrap_or_else(|| bound_identifier(&format!("{}:turn", t.session_id), 128));
    t.parent_turn_id = identifier(t.parent_turn_id);
    t.harness = field(Some(t.harness), 64).unwrap_or_else(|| "unknown".into());
    t.harness_version = field(t.harness_version, 64);
    t.project_key = field(t.project_key, 128);
    t.started_at = iso(t.started_at);
    t.ended_at = iso(Some(t.ended_at)).unwrap_or_else(|| to_iso(now_ms()));
    t.duration_ms = db_duration(t.duration_ms);
    t.tags = clean_tags(t.tags);

    let mut seen = HashSet::with_capacity(t.requests.len());
    for (i, r) in t.requests.iter_mut().enumerate() {
        let sequence = r.sequence.unwrap_or(i as u64);
        r.sequence = Some(sequence);
        let base = identifier(r.request_id.take())
            .unwrap_or_else(|| bound_identifier(&format!("{}:{sequence}", t.turn_id), 128));
        r.request_id = Some(unique_id(&mut seen, base, i));
        sanitize_request(r);
    }
    t
}

/// Reserves room for the suffix before appending it, so every attempt yields a new candidate
/// even when the id already fills all 128 characters.
fn unique_id(seen: &mut HashSet<String>, base: String, index: usize) -> String {
    let mut id = base.clone();
    let mut attempt = 0;
    while !seen.insert(id.clone()) {
        attempt += 1;
        let suffix = if attempt == 1 { format!(":{index}") } else { format!(":{index}:{attempt}") };
        id = format!("{}{suffix}", truncate(&base, 128 - suffix.len()));
    }
    id
}

fn sanitize_request(r: &mut Request) {
    r.model = field(Some(std::mem::take(&mut r.model)), 128).unwrap_or_else(|| "unknown".into());
    r.provider = field(r.provider.take(), 64);
    r.subagent_role = field(r.subagent_role.take(), 64);
    r.reasoning_effort = field(r.reasoning_effort.take(), 32).map(|e| e.to_lowercase());
    r.error_code = field(r.error_code.take(), 64);
    r.http_status = r.http_status.filter(|s| (100..=599).contains(s));
    r.started_at = iso(r.started_at.take());
    r.duration_ms = db_duration(r.duration_ms);
    r.ttft_ms = r.ttft_ms.filter(|v| *v <= MAX_DB_INT);
    r.tags = clean_tags(std::mem::take(&mut r.tags));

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

/// Splits a turn the server would reject for having too many requests. The first part keeps the
/// original id and duration (it is what earlier clients, which dropped the rest, already sent);
/// later parts report an unknown duration so run time is not counted twice.
pub fn split_oversized(mut turn: Turn) -> Vec<Turn> {
    if turn.requests.len() <= MAX_REQUESTS_PER_TURN {
        return vec![turn];
    }
    let rest = turn.requests.split_off(MAX_REQUESTS_PER_TURN);
    let mut out = vec![turn];
    for (i, chunk) in rest.chunks(MAX_REQUESTS_PER_TURN).enumerate() {
        let base = &out[0];
        out.push(Turn {
            turn_id: format!("{}:part:{}", base.turn_id, i + 2),
            started_at: chunk[0].started_at.clone().or_else(|| base.started_at.clone()),
            duration_ms: 0,
            requests: chunk.to_vec(),
            ..Turn { requests: Vec::new(), ..base.clone() }
        });
    }
    out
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
    fn duplicate_full_length_ids_terminate() {
        let id = "x".repeat(128);
        let out = sanitize(turn(&[&id, &id, &id]));
        let ids: HashSet<_> = out.requests.iter().map(|r| r.request_id.clone().unwrap()).collect();
        assert_eq!(ids.len(), 3);
        assert!(ids.iter().all(|i| i.len() <= 128));
    }

    #[test]
    fn unstorable_durations_become_unknown() {
        let mut t = turn(&["a"]);
        t.duration_ms = 6_382_605_256;
        t.requests[0].duration_ms = u64::from(u32::MAX);
        t.requests[0].ttft_ms = Some(u64::MAX);
        let out = sanitize(t);
        assert_eq!((out.duration_ms, out.requests[0].duration_ms, out.requests[0].ttft_ms), (0, 0, None));
    }

    #[test]
    fn strips_nul_and_is_idempotent() {
        let mut t = turn(&["a\0b"]);
        t.project_key = Some("p\0q".into());
        let once = sanitize(t);
        assert!(!serde_json::to_string(&once).unwrap().contains("\\u0000"));
        assert_eq!(sanitize(once.clone()), once);
    }

    #[test]
    fn oversized_turns_keep_every_request() {
        let ids: Vec<String> = (0..1201).map(|i| format!("r{i}")).collect();
        let mut t = turn(&ids.iter().map(String::as_str).collect::<Vec<_>>());
        t.duration_ms = 10;
        let parts = split_oversized(sanitize(t));
        assert_eq!(parts.iter().map(|p| p.requests.len()).collect::<Vec<_>>(), [500, 500, 201]);
        assert_eq!(parts.iter().map(|p| p.turn_id.as_str()).collect::<Vec<_>>(), ["s:t", "s:t:part:2", "s:t:part:3"]);
        assert_eq!(parts.iter().map(|p| p.duration_ms).sum::<u64>(), 10);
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
