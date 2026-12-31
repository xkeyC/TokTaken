//! Pi coding agent: `~/.pi/agent/sessions/**/<timestamp>_<session>.jsonl`.

use std::fs::File;
use std::path::PathBuf;

use serde::Deserialize;
use serde_json::{Map, Value};

use super::{BinaryVersion, Ctx, Job, Output, Unit, stat, stem, walk};
use crate::activity::{Activity, elapsed, timing};
use crate::jsonl::{Raw, count, for_each_line, number, parse_line};
use crate::model::{CacheWriteTier, Request, Turn, Usage, tag};
use crate::normalize::{normalize_model, project_key};
use crate::store::FileState;
use crate::time::{parse_iso, to_iso};

const HARNESS: &str = "pi";
static VERSION: BinaryVersion = BinaryVersion::new("pi", false);

pub struct SessionFile {
    path: PathBuf,
    session_id: String,
    unchanged: bool,
}

pub fn discover(ctx: &Ctx) -> Vec<Unit> {
    let root = ctx.root("PI_CODING_AGENT_DIR", &[".pi", "agent"], "sessions");
    let mut units = Vec::new();
    for path in walk(&root, |n| n.ends_with(".jsonl")) {
        let Some(now) = stat(&path).filter(|s| !ctx.before_since(s)) else { continue };
        let name = stem(&path, ".jsonl").unwrap_or_default();
        let session_id = match name.split_once('_') {
            Some((head, tail)) if !head.is_empty() && !tail.is_empty() => tail,
            _ => name,
        }
        .to_owned();
        if !ctx.wants_session(&session_id) {
            continue;
        }
        let key = path.to_str().and_then(|p| ctx.state.get(p)?.session.clone()).unwrap_or(session_id.clone());
        let unchanged = ctx.unchanged(&path, &now, HARNESS, &key);
        let file = SessionFile { path, session_id, unchanged };
        units.push(Unit { harness: HARNESS, size: now.size, job: Job::Pi(file) });
    }
    units
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Raw<'a>,
    #[serde(borrow, default)]
    id: Raw<'a>,
    #[serde(borrow, default)]
    parent_session: Raw<'a>,
    #[serde(borrow, default)]
    timestamp: Raw<'a>,
    #[serde(borrow, default)]
    cwd: Raw<'a>,
    #[serde(borrow, default)]
    provider: Raw<'a>,
    #[serde(borrow, default)]
    model_id: Raw<'a>,
    #[serde(borrow, default)]
    model: Raw<'a>,
    #[serde(borrow, default)]
    thinking_level: Raw<'a>,
    #[serde(borrow, default)]
    usage: Raw<'a>,
    #[serde(borrow, default)]
    message: Option<Message<'a>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message<'a> {
    #[serde(borrow, default)]
    role: Raw<'a>,
    #[serde(borrow, default)]
    api: Raw<'a>,
    #[serde(borrow, default)]
    provider: Raw<'a>,
    #[serde(borrow, default)]
    model: Raw<'a>,
    #[serde(borrow, default)]
    usage: Raw<'a>,
    #[serde(borrow, default)]
    stop_reason: Raw<'a>,
    #[serde(borrow, default)]
    timestamp: Raw<'a>,
    #[serde(borrow, default)]
    response_id: Raw<'a>,
    #[serde(borrow, default)]
    duration_ms: Raw<'a>,
    #[serde(borrow, default)]
    thinking_level: Raw<'a>,
    #[serde(borrow, default)]
    content: Raw<'a>,
    #[serde(borrow, default)]
    tool_call_id: Raw<'a>,
    #[serde(borrow, default)]
    tool_name: Raw<'a>,
}

#[derive(Deserialize)]
struct Block<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Raw<'a>,
    #[serde(borrow, default)]
    id: Raw<'a>,
    #[serde(borrow, default)]
    name: Raw<'a>,
}

/// Tools that wait for an answer from the user.
fn is_human_tool(name: Raw) -> bool {
    matches!(name.str().as_deref(), Some("ask_user" | "ask_question" | "request_user_input" | "request_permission"))
}

struct Draft {
    line: i64,
    id: String,
    kind: &'static str,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    duration_ms: i64,
    model: Option<String>,
    provider: Option<String>,
    api: Option<String>,
    thinking: Option<String>,
    stop_reason: Option<String>,
    usage: Value,
}

struct Segment {
    anchor_line: i64,
    anchor_id: Option<String>,
    started_at: Option<i64>,
    activity: Activity,
    last_tool_at: Option<i64>,
    last_line: i64,
    requests: Vec<Draft>,
}

impl Segment {
    fn settled(&self) -> bool {
        let stop = self.requests.last().and_then(|r| r.stop_reason.as_deref());
        matches!(stop, Some("stop" | "length" | "aborted" | "error"))
    }
}

#[derive(Default)]
struct Segmenter {
    entries: usize,
    session_id: Option<String>,
    cwd: Option<String>,
    /// Forks copy their ancestor's entries verbatim, dated before the fork was created.
    fork_ms: Option<i64>,
    segments: Vec<Segment>,
    model: Option<String>,
    provider: Option<String>,
    thinking: Option<String>,
}

fn object(raw: Raw) -> Value {
    raw.0.and_then(|r| serde_json::from_str(r).ok()).unwrap_or_default()
}

fn has_tokens(u: &Value) -> bool {
    ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]
        .iter()
        .any(|k| number(u.get(k)).is_some_and(|n| n > 0.0))
}

impl Segmenter {
    fn open(&mut self, line: i64, id: Option<String>, started_at: Option<i64>) {
        self.segments.push(Segment {
            anchor_line: line,
            anchor_id: id,
            started_at,
            activity: Activity::default(),
            last_tool_at: None,
            last_line: line,
            requests: Vec::new(),
        });
    }

    fn feed(&mut self, line: i64, e: &Entry) {
        self.entries += 1;
        let kind = e.kind.str().unwrap_or_default();
        let ts = e.timestamp.str().and_then(|t| parse_iso(&t));
        if kind == "session" && self.entries <= 5 && self.session_id.is_none() && self.cwd.is_none() {
            self.session_id = e.id.text();
            self.cwd = e.cwd.text();
            self.fork_ms = ts.filter(|_| e.parent_session.text().is_some());
        }
        match &*kind {
            "model_change" => {
                self.model = e.model_id.text().or(self.model.take());
                self.provider = e.provider.text().or(self.provider.take());
            }
            "thinking_level_change" => {
                self.thinking = e.thinking_level.text().map(|t| t.to_lowercase()).or(self.thinking.take());
            }
            _ if ts.zip(self.fork_ms).is_some_and(|(ts, fork)| ts < fork) => return,
            "compaction" => {
                let usage = object(e.usage);
                if has_tokens(&usage) {
                    self.request(
                        line,
                        e.id.text(),
                        ts,
                        Draft {
                            line,
                            id: e.id.text().unwrap_or_else(|| format!("line:{line}")),
                            kind: "compact",
                            started_at: ts,
                            ended_at: ts,
                            duration_ms: 0,
                            model: e.model.text().or_else(|| self.model.clone()),
                            provider: e.provider.text().or_else(|| self.provider.clone()),
                            api: None,
                            thinking: None,
                            stop_reason: Some("stop".into()),
                            usage,
                        },
                    );
                }
            }
            "message" => {
                if let Some(m) = &e.message {
                    self.message(line, e, m, ts);
                }
            }
            _ => {}
        }
        if let Some(s) = self.segments.last_mut() {
            s.last_line = line;
        }
    }

    fn request(&mut self, line: i64, id: Option<String>, started_at: Option<i64>, d: Draft) {
        if self.segments.is_empty() {
            self.open(line, id, started_at);
        }
        self.segments.last_mut().expect("opened above").requests.push(d);
    }

    fn message(&mut self, line: i64, e: &Entry, m: &Message, ts: Option<i64>) {
        let sent = m.timestamp.num().filter(|n| *n > 0.0).map(|n| n as i64);
        let measured = timing(m.duration_ms.num());
        match m.role.text().as_deref() {
            Some("user") => self.open(line, e.id.text(), sent.or(ts)),
            Some("toolResult") => {
                let id = m.tool_call_id.str().filter(|id| !id.is_empty());
                if let Some((s, id)) = self.segments.last_mut().zip(id) {
                    let at = sent.or(ts);
                    s.activity.end_tool(&id, at, measured, is_human_tool(m.tool_name));
                    s.last_tool_at = at.or(s.last_tool_at);
                }
            }
            Some("assistant") => {
                let usage = object(m.usage);
                let stop_reason = m.stop_reason.text();
                if !has_tokens(&usage) && stop_reason.as_deref() != Some("error") {
                    return;
                }
                let sent = sent.or(ts.zip(measured).map(|(ts, d)| ts - d)).or(ts);
                let ended_at = ts.or(sent);
                let duration_ms = measured.unwrap_or_else(|| elapsed(sent, ended_at));
                let id = m.response_id.text().or_else(|| e.id.text()).unwrap_or_else(|| format!("line:{line}"));
                self.request(
                    line,
                    e.id.text(),
                    sent,
                    Draft {
                        line,
                        id,
                        kind: "main",
                        started_at: sent,
                        ended_at,
                        duration_ms,
                        model: m.model.text().or_else(|| self.model.clone()),
                        provider: m.provider.text().or_else(|| self.provider.clone()),
                        api: m.api.text(),
                        thinking: m.thinking_level.text().map(|t| t.to_lowercase()).or_else(|| self.thinking.clone()),
                        stop_reason,
                        usage,
                    },
                );
                let activity = &mut self.segments.last_mut().expect("holds the request").activity;
                match sent.filter(|_| duration_ms > 0) {
                    Some(start) => activity.work(sent, ts.map(|ts| ts.min(start + duration_ms)), ""),
                    None => activity.mark_incomplete(),
                }
                let blocks = m.content.0.and_then(|raw| serde_json::from_str::<Vec<Raw>>(raw).ok()).unwrap_or_default();
                for block in blocks.iter().filter_map(|b| serde_json::from_str::<Block>(b.0?).ok()) {
                    if let Some(id) = block.id.str().filter(|id| !id.is_empty())
                        && block.kind.str().as_deref() == Some("toolCall")
                    {
                        activity.start_tool(&id, ended_at, is_human_tool(block.name));
                    }
                }
            }
            _ => {}
        }
    }
}

pub fn scan(f: &SessionFile, ctx: &Ctx) -> Output {
    let mut out = Output::default();
    if f.unchanged {
        out.unchanged = 1;
        return out;
    }
    let Ok(file) = File::open(&f.path) else { return out };
    let Ok(meta) = file.metadata() else { return out };
    let mut state = FileState::stat(&meta);
    let mut seg = Segmenter::default();
    let read = for_each_line(file, |i, _, line| {
        let mut _owned;
        if let Some(e) = parse_line!(Entry, line, _owned) {
            seg.feed(i as i64, &e);
        }
    });
    if read.is_err() || seg.entries == 0 {
        return out;
    }
    out.scanned = 1;

    let session_id = seg.session_id.clone().unwrap_or_else(|| f.session_id.clone());
    let after = ctx.after(HARNESS, &session_id);
    let project = project_key(&[], seg.cwd.as_deref());
    let mut highest = None;
    for (i, s) in seg.segments.iter().enumerate() {
        let settled = s.settled();
        if i + 1 == seg.segments.len() && !settled {
            break;
        }
        let fresh: Vec<&Draft> = s.requests.iter().filter(|r| r.line > after).collect();
        if (!fresh.is_empty() || settled) && s.last_line > after {
            highest = highest.max(Some(s.last_line));
        }
        if !fresh.is_empty() {
            let mut turn = build_turn(s, &fresh, &session_id);
            turn.project_key = project.clone();
            turn.harness_version = VERSION.get();
            out.turns.push(turn);
        }
    }
    out.cursor(&session_id, highest, out.turns.last().map(|t| t.turn_id.clone()));
    state.cursor = ctx.stored_cursor(HARNESS, &session_id).max(highest.unwrap_or(-1));
    state.session = Some(session_id);
    out.file(&f.path, state);
    out
}

fn build_turn(s: &Segment, fresh: &[&Draft], session_id: &str) -> Turn {
    let (first, last) = (fresh[0], fresh[fresh.len() - 1]);
    let continuation = fresh.len() < s.requests.len();
    let anchor = s.anchor_id.clone().unwrap_or_else(|| format!("line:{}", s.anchor_line));
    let base_id = format!("{session_id}:{anchor}");
    let started_at = s.started_at.filter(|_| !continuation).or(first.started_at);
    let ended_at = last.ended_at.max(s.last_tool_at).or(started_at);
    let (duration_ms, duration_source) = s.activity.duration(started_at, ended_at);
    Turn {
        session_id: session_id.to_owned(),
        turn_id: if continuation { format!("{base_id}:cont:{}", first.line) } else { base_id },
        harness: HARNESS.into(),
        status: Some(
            match last.stop_reason.as_deref() {
                Some("aborted") => "cancelled",
                Some("error") => "error",
                _ => "completed",
            }
            .into(),
        ),
        started_at: started_at.map(to_iso),
        ended_at: ended_at.map(to_iso).unwrap_or_default(),
        duration_ms,
        duration_source,
        requests: fresh.iter().enumerate().map(|(i, d)| build_request(d, i as u64, session_id)).collect(),
        ..Default::default()
    }
}

fn build_request(d: &Draft, sequence: u64, session_id: &str) -> Request {
    let raw_model = d.model.as_deref().unwrap_or("unknown");
    // `model::only=provider` pins a route; it is not part of the model name.
    let (name, route) = match raw_model.split_once("::") {
        Some((name, route)) if !name.is_empty() => (name.trim(), Some(route.trim())),
        _ => (raw_model, None),
    };
    let effort = d.thinking.as_deref().map(|t| if matches!(t, "off" | "disabled") { "none" } else { t });
    let model = normalize_model(name, d.provider.as_deref().and_then(canonical_provider), effort);
    let mut tags = Map::new();
    tag(&mut tags, "api", d.api.as_deref());
    let differs = |p: &&str| Some(p.to_lowercase()) != model.provider;
    tag(&mut tags, "rawProvider", d.provider.as_deref().filter(differs));
    tag(&mut tags, "modelRoute", route);
    let stop = d.stop_reason.as_deref();
    Request {
        request_id: Some(format!("{session_id}:{}", d.id)),
        sequence: Some(sequence),
        model: model.model,
        provider: model.provider,
        kind: d.kind.into(),
        reasoning_effort: model.effort,
        status: Some(
            match stop {
                Some("aborted") => "cancelled",
                Some("error") => "error",
                _ => "ok",
            }
            .into(),
        ),
        stop_reason: stop.map(|s| {
            match s {
                "stop" => "end_turn",
                "toolUse" => "tool_use",
                "length" => "max_tokens",
                _ => "other",
            }
            .into()
        }),
        streaming: Some(true),
        started_at: d.started_at.map(to_iso),
        duration_ms: d.duration_ms as u64,
        usage: map_usage(&d.usage),
        tags,
        ..Default::default()
    }
}

fn canonical_provider(raw: &str) -> Option<&'static str> {
    let p = raw.trim().to_lowercase();
    let is = |name: &str| p == name || p.strip_prefix(name).is_some_and(|r| r.starts_with('-'));
    Some(match p.as_str() {
        _ if is("openai") => "openai",
        "anthropic" | "claude" | "claude-code" | "remote-claudecode" => "anthropic",
        "vertex" | "gemini" => "google",
        _ if is("google") => "google",
        "kimi" | "kimi-coding" => "moonshot",
        _ if p.starts_with("moonshot") => "moonshot",
        _ if is("deepseek") => "deepseek",
        "xai" | "grok" => "xai",
        "openrouter" => "openrouter",
        "bedrock" | "amazon-bedrock" => "bedrock",
        "azure" | "azure-openai" => "azure",
        "mistral" => "mistral",
        "qwen" | "alibaba" | "dashscope" => "alibaba",
        "zhipu" | "glm" => "zhipu",
        "minimax" => "minimax",
        _ => return None,
    })
}

/// Pi's `input` excludes cache traffic and `output` includes reasoning.
fn map_usage(u: &Value) -> Usage {
    let output = count(u.get("output"));
    let written = count(u.get("cacheWrite"));
    let h1 = count(u.get("cacheWrite1h")).min(written);
    let reasoning = count(u.get("reasoning")).min(output);
    Usage {
        input_tokens: count(u.get("input")),
        output_tokens: output,
        cache_read_tokens: Some(count(u.get("cacheRead"))),
        cache_write_tokens: Some(written),
        cache_write_tiers: [(300, written - h1), (3600, h1)]
            .into_iter()
            .filter(|(_, tokens)| *tokens > 0)
            .map(|(ttl_seconds, tokens)| CacheWriteTier { ttl_seconds, tokens })
            .collect(),
        reasoning_tokens: (reasoning > 0).then_some(reasoning),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::ctx;
    use super::*;

    #[test]
    fn forks_do_not_rebill_copied_history() {
        let dir = tempfile::tempdir().unwrap();
        let msg = |id: &str, hour: u32, role: &str, extra: &str| {
            format!(
                r#"{{"type":"message","id":"{id}","timestamp":"2026-01-01T{hour:02}:00:00.000Z","message":{{"role":"{role}"{extra}}}}}"#
            )
        };
        let usage = r#","model":"gpt-9::only=x","provider":"openai-fast","stopReason":"stop","durationMs":1500,"usage":{"input":5,"output":3,"cacheWrite":4,"cacheWrite1h":1}"#;
        let body = [
            r#"{"type":"session","id":"child","cwd":"/nope/p","parentSession":"x","timestamp":"2026-01-01T05:00:00.000Z"}"#.to_owned(),
            r#"{"type":"thinking_level_change","thinkingLevel":"HIGH","timestamp":"2026-01-01T01:00:00.000Z"}"#.to_owned(),
            msg("u0", 1, "user", ""),
            msg("a0", 1, "assistant", usage),
            msg("u1", 6, "user", ""),
            msg("a1", 7, "assistant", usage),
        ]
        .join("\n");
        let path = dir.path().join("2026_child.jsonl");
        std::fs::write(&path, body).unwrap();
        let out = scan(&SessionFile { path, session_id: "child".into(), unchanged: false }, &ctx());
        assert_eq!(out.turns.len(), 1);
        let (t, r) = (&out.turns[0], &out.turns[0].requests[0]);
        assert_eq!((t.turn_id.as_str(), t.duration_ms, t.project_key.as_deref()), ("child:u1", 1500, Some("p")));
        assert_eq!(
            (r.model.as_str(), r.provider.as_deref(), r.reasoning_effort.as_deref()),
            ("gpt-9", Some("openai"), Some("high"))
        );
        assert_eq!(
            (r.tags["rawProvider"].as_str(), r.tags["modelRoute"].as_str()),
            (Some("openai-fast"), Some("only=x"))
        );
        assert_eq!(r.usage.cache_write_tiers.iter().map(|t| t.tokens).collect::<Vec<_>>(), [3, 1]);
    }
}
