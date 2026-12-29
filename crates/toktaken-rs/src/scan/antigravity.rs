//! Antigravity CLI: `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`,
//! enriched with exact timings from the conversation's SQLite database.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::types::ValueRef;
use serde::Deserialize;
use serde_json::{Map, Value};

use super::opencode::{column_text, open_readonly};
use super::{BinaryVersion, Ctx, Job, MAX_FALLBACK_DURATION_MS, Output, Unit, list_dir, span, stat};
use crate::config::home;
use crate::jsonl::{Raw, for_each_line, parse_line};
use crate::model::{Request, Turn, Usage, tag};
use crate::normalize::{normalize_model, project_key};
use crate::store::FileState;
use crate::time::{parse_iso, to_iso};

const HARNESS: &str = "antigravity-cli";
static VERSION: BinaryVersion = BinaryVersion::new("agy", true);

#[derive(Default, Clone)]
struct Summary {
    workspaces: Vec<String>,
    parent: Option<String>,
    agent: Option<String>,
}

pub struct Conversation {
    id: String,
    transcript: PathBuf,
    db: PathBuf,
    summaries: Arc<HashMap<String, Summary>>,
    unchanged: bool,
}

pub fn discover(ctx: &Ctx) -> Vec<Unit> {
    let dirs = match &ctx.data_dir {
        Some(dir) => vec![dir.clone()],
        None => {
            let mut dirs = vec![home().join(".gemini/antigravity-cli")];
            // T3 Code runs isolated Antigravity profiles.
            let t3 = list_dir(&home().join(".t3/userdata/providers/antigravity"));
            dirs.extend(t3.into_iter().map(|p| p.join("antigravity-acp")));
            dirs
        }
    };
    let mut seen = HashSet::new();
    let mut units = Vec::new();
    for dir in dirs {
        let summaries = Arc::new(read_summaries(&dir.join("conversation_summaries.db")));
        for brain in list_dir(&dir.join("brain")) {
            let Some(id) = brain.file_name().and_then(|n| n.to_str()).map(str::to_owned) else { continue };
            let transcript = brain.join(".system_generated/logs/transcript.jsonl");
            let Some(now) = stat(&transcript).filter(|s| !ctx.before_since(s)) else { continue };
            if !ctx.wants_session(&id) || !seen.insert(id.clone()) {
                continue;
            }
            let unchanged = ctx.unchanged(&transcript, &now, HARNESS, &id);
            let db = dir.join("conversations").join(format!("{id}.db"));
            let conversation = Conversation { id, transcript, db, summaries: summaries.clone(), unchanged };
            units.push(Unit { harness: HARNESS, size: now.size, job: Job::Antigravity(conversation) });
        }
    }
    units
}

fn read_summaries(path: &Path) -> HashMap<String, Summary> {
    let read = || -> rusqlite::Result<HashMap<String, Summary>> {
        open_readonly(path)?
            .prepare(
                "SELECT conversation_id, workspace_uris, agent_name, parent_conversation_id, spawner_conversation_id
                 FROM conversation_summaries",
            )?
            .query_map([], |r| {
                let workspaces = column_text(r, 1).and_then(|raw| serde_json::from_str::<Vec<Value>>(&raw).ok());
                Ok((
                    r.get(0)?,
                    Summary {
                        workspaces: workspaces
                            .unwrap_or_default()
                            .iter()
                            .filter_map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned))
                            .collect(),
                        parent: column_text(r, 3).or_else(|| column_text(r, 4)),
                        agent: column_text(r, 2),
                    },
                ))
            })?
            .collect()
    };
    if path.exists() { read().unwrap_or_default() } else { HashMap::new() }
}

// ---------------------------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------------------------

#[derive(Deserialize)]
struct Entry<'a> {
    #[serde(borrow, default)]
    step_index: Raw<'a>,
    #[serde(borrow, default, rename = "type")]
    kind: Raw<'a>,
    #[serde(borrow, default)]
    status: Raw<'a>,
    #[serde(borrow, default)]
    created_at: Raw<'a>,
    #[serde(borrow, default)]
    model: Raw<'a>,
    #[serde(borrow, default)]
    input_tokens: Raw<'a>,
    #[serde(borrow, default)]
    output_tokens: Raw<'a>,
    #[serde(borrow, default)]
    cache_read_tokens: Raw<'a>,
    #[serde(borrow, default)]
    cache_write_tokens: Raw<'a>,
    #[serde(borrow, default)]
    reasoning_tokens: Raw<'a>,
    #[serde(borrow, default)]
    tool_calls: Raw<'a>,
}

struct Step {
    index: i64,
    kind: String,
    status: Option<String>,
    created: Option<i64>,
    model: Option<String>,
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    reasoning: Option<u64>,
    tool_calls: usize,
}

fn read_steps(path: &Path) -> std::io::Result<Vec<Step>> {
    let mut steps = Vec::new();
    for_each_line(File::open(path)?, |_, _, line| {
        let mut _owned;
        let Some(e) = parse_line!(Entry, line, _owned) else { return };
        let (Some(index), Some(kind)) = (e.step_index.num(), e.kind.str()) else { return };
        let tokens = |r: Raw| r.num().map(|n| (n.max(0.0) + 0.5).floor() as u64);
        steps.push(Step {
            index: index as i64,
            kind: kind.into_owned(),
            status: e.status.str().map(|s| s.to_uppercase()),
            created: e.created_at.str().and_then(|t| parse_iso(&t)),
            model: e.model.text(),
            input: tokens(e.input_tokens),
            output: tokens(e.output_tokens),
            cache_read: tokens(e.cache_read_tokens),
            cache_write: tokens(e.cache_write_tokens),
            reasoning: tokens(e.reasoning_tokens),
            tool_calls: e.tool_calls.0.and_then(|r| serde_json::from_str::<Vec<Raw>>(r).ok()).map_or(0, |v| v.len()),
        });
    })?;
    steps.sort_by_key(|s| s.index);
    Ok(steps)
}

// ---------------------------------------------------------------------------------------------
// SQLite enrichment (protobuf `steps.metadata`)
// ---------------------------------------------------------------------------------------------

#[derive(Default, Clone, Debug, PartialEq)]
struct Enrichment {
    started: Option<i64>,
    completed: Option<i64>,
    ttft_ms: Option<i64>,
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    reasoning: Option<u64>,
    upstream_id: Option<String>,
}

fn read_enrichments(path: &Path) -> HashMap<i64, Enrichment> {
    let read = || -> rusqlite::Result<HashMap<i64, Enrichment>> {
        let db = open_readonly(path)?;
        let mut stmt = db.prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL")?;
        let mut rows = stmt.query([])?;
        let mut out = HashMap::new();
        while let Some(r) = rows.next()? {
            if let (ValueRef::Integer(idx), ValueRef::Blob(blob)) = (r.get_ref(0)?, r.get_ref(1)?) {
                out.insert(idx, decode_metadata(blob));
            }
        }
        Ok(out)
    };
    if path.exists() { read().unwrap_or_default() } else { HashMap::new() }
}

enum Field<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

fn varint(buf: &mut &[u8]) -> Option<u64> {
    let mut out = 0u64;
    for shift in (0..64).step_by(7) {
        let (&b, rest) = buf.split_first()?;
        *buf = rest;
        out |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return Some(out);
        }
    }
    None
}

/// Decodes until the first malformed field.
fn proto(mut buf: &[u8]) -> Vec<(u64, Field<'_>)> {
    let mut out = Vec::new();
    while !buf.is_empty() {
        let Some(tag) = varint(&mut buf).filter(|t| t >> 3 > 0) else { break };
        let len = match tag & 7 {
            0 => {
                let Some(v) = varint(&mut buf) else { break };
                out.push((tag >> 3, Field::Varint(v)));
                continue;
            }
            1 => 8,
            2 => match varint(&mut buf) {
                Some(n) => n as usize,
                None => break,
            },
            5 => 4,
            _ => break,
        };
        let Some((bytes, rest)) = buf.split_at_checked(len) else { break };
        buf = rest;
        if tag & 7 == 2 {
            out.push((tag >> 3, Field::Bytes(bytes)));
        }
    }
    out
}

fn timestamp(buf: &[u8]) -> Option<i64> {
    let (mut seconds, mut nanos) = (0, 0);
    for (n, f) in proto(buf) {
        match (n, f) {
            (1, Field::Varint(v)) => seconds = v,
            (2, Field::Varint(v)) => nanos = v,
            _ => {}
        }
    }
    (1_500_000_000..=4_000_000_000).contains(&seconds).then(|| (seconds * 1000 + nanos / 1_000_000) as i64)
}

fn decode_metadata(blob: &[u8]) -> Enrichment {
    let mut e = Enrichment::default();
    let (mut first_token, mut text_output) = (None, None);
    for (n, f) in proto(blob) {
        let Field::Bytes(b) = f else { continue };
        match n {
            1 => e.started = timestamp(b),
            6 => first_token = timestamp(b),
            7 => e.completed = timestamp(b),
            9 => {
                for (n, f) in proto(b) {
                    match (n, f) {
                        (2, Field::Varint(v)) => e.input = Some(v),
                        (3, Field::Varint(v)) => e.output = Some(v),
                        (4, Field::Varint(v)) => e.cache_write = Some(v),
                        (5, Field::Varint(v)) => e.cache_read = Some(v),
                        (9, Field::Varint(v)) => e.reasoning = Some(v),
                        (10, Field::Varint(v)) => text_output = Some(v),
                        (7, Field::Bytes(b)) if b.len() <= 128 && b.iter().all(|c| (0x20..0x7f).contains(c)) => {
                            e.upstream_id = Some(String::from_utf8_lossy(b).into_owned()).filter(|s| !s.is_empty());
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    // The field layout is reverse engineered; only trust reasoning when it adds up.
    e.reasoning = e
        .reasoning
        .filter(|r| e.output.is_some_and(|out| *r <= out && text_output.is_none_or(|t| r.checked_add(t) == Some(out))));
    e.ttft_ms = span(e.started, first_token).filter(|_| e.completed.is_none_or(|c| first_token <= Some(c)));
    e
}

// ---------------------------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------------------------

struct Session<'a> {
    id: &'a str,
    summary: Summary,
    project_key: Option<String>,
    enrichments: HashMap<i64, Enrichment>,
}

impl Session<'_> {
    /// Timing data for a step, unless its token counts show it describes something else.
    fn enrichment(&self, s: &Step) -> Option<&Enrichment> {
        let agrees = |a: Option<u64>, b: Option<u64>| a.zip(b).is_none_or(|(a, b)| a == b);
        self.enrichments.get(&s.index).filter(|e| agrees(s.input, e.input) && agrees(s.output, e.output))
    }

    fn is_billed(&self, s: &Step) -> bool {
        let e = self.enrichments.get(&s.index);
        s.kind == "PLANNER_RESPONSE"
            && (s.input.is_some() || s.output.is_some() || e.is_some_and(|e| e.input.is_some() || e.output.is_some()))
    }
}

pub fn scan(c: &Conversation, ctx: &Ctx) -> Output {
    let mut out = Output::default();
    if c.unchanged {
        out.unchanged = 1;
        return out;
    }
    let Ok(meta) = std::fs::metadata(&c.transcript) else { return out };
    let mut state = FileState::stat(&meta);
    let Ok(steps) = read_steps(&c.transcript) else { return out };
    out.scanned = 1;

    let summary = c.summaries.get(&c.id).cloned().unwrap_or_default();
    let session = Session {
        id: &c.id,
        project_key: project_key(&summary.workspaces, None),
        summary,
        enrichments: read_enrichments(&c.db),
    };
    let after = ctx.after(HARNESS, &c.id);
    let mut starts: Vec<usize> =
        steps.iter().enumerate().filter(|(i, s)| *i == 0 || s.kind == "USER_INPUT").map(|(i, _)| i).collect();
    starts.push(steps.len());
    let mut highest = None;
    for (i, w) in starts.windows(2).enumerate() {
        // There is no end-of-turn marker, so wait until the transcript goes quiet.
        if i + 2 == starts.len() && !ctx.is_idle(state.mtime_ms()) {
            state.pending = true;
            break;
        }
        let segment = &steps[w[0]..w[1]];
        let billed: Vec<usize> = (0..segment.len()).filter(|i| session.is_billed(&segment[*i])).collect();
        let fresh: Vec<usize> = billed.iter().copied().filter(|i| segment[*i].index > after).collect();
        if let Some(&last) = fresh.last() {
            highest = highest.max(Some(segment[last].index));
            out.turns.push(build_turn(&session, segment, &fresh, fresh.len() < billed.len()));
        }
    }
    out.cursor(&c.id, highest, out.turns.last().map(|t| t.turn_id.clone()));
    state.cursor = ctx.stored_cursor(HARNESS, &c.id).max(highest.unwrap_or(-1));
    out.file(&c.transcript, state);
    out
}

fn build_turn(session: &Session, segment: &[Step], fresh: &[usize], continuation: bool) -> Turn {
    let requests: Vec<Request> =
        fresh.iter().enumerate().map(|(n, i)| build_request(session, segment, *i, n as u64)).collect();

    let (mut start, mut end) = (None::<i64>, None::<i64>);
    let mut observe = |from: Option<i64>, to: Option<i64>| {
        start = start.into_iter().chain(from).min();
        end = end.max(to);
    };
    for s in segment {
        let e = session.enrichment(s);
        let from = e.and_then(|e| e.started).or(s.created);
        observe(from, e.and_then(|e| e.completed).or(from));
    }
    for r in &requests {
        let from = r.started_at.as_deref().and_then(parse_iso);
        observe(from, from.map(|f| f + r.duration_ms as i64));
    }
    let last = &segment[segment.len() - 1];
    // Without a recorded completion time the end is only the last step's start: unknown.
    let reliable = session.enrichment(last).is_some_and(|e| e.completed.is_some());
    let duration = if reliable {
        span(start, end)
            .filter(|d| *d > 0)
            .map(|d| d as u64)
            .unwrap_or_else(|| requests.iter().map(|r| r.duration_ms).sum())
    } else {
        0
    };
    let status = match last.status.as_deref() {
        Some("CANCELED") => "cancelled",
        _ if last.kind == "ERROR_MESSAGE" => "error",
        _ => "completed",
    };
    let base_id = format!("{}:t:{}", session.id, segment[0].index);
    let mut tags = Map::new();
    tag(&mut tags, "parentConversationId", session.summary.parent.as_deref());
    Turn {
        session_id: session.id.to_owned(),
        turn_id: if continuation { format!("{base_id}:c:{}", segment[fresh[0]].index) } else { base_id.clone() },
        parent_turn_id: if continuation { Some(base_id) } else { session.summary.parent.clone() },
        harness: HARNESS.into(),
        harness_version: VERSION.get(),
        project_key: session.project_key.clone(),
        status: Some(status.into()),
        started_at: start.map(to_iso),
        ended_at: end.map(to_iso).unwrap_or_default(),
        duration_ms: duration,
        requests,
        tags,
    }
}

fn build_request(session: &Session, segment: &[Step], i: usize, sequence: u64) -> Request {
    let s = &segment[i];
    let e = session.enrichment(s).cloned().unwrap_or_default();
    let model = normalize_model(s.model.as_deref().unwrap_or("unknown"), None, None);
    let started_at = e.started.or(s.created);
    let duration = span(e.started, e.completed)
        .or_else(|| span(started_at, segment.get(i + 1)?.created).filter(|d| *d <= MAX_FALLBACK_DURATION_MS));
    let status = match s.status.as_deref() {
        Some("CANCELED" | "CANCELLED") => "cancelled",
        Some("ERROR") => "error",
        _ => "ok",
    };
    let stop = match status {
        "error" => "error",
        _ if s.tool_calls > 0 => "tool_use",
        _ => "end_turn",
    };
    let mut tags = Map::new();
    tag(&mut tags, "upstreamRequestId", e.upstream_id.as_deref());
    tag(&mut tags, "toolCallCount", (s.tool_calls > 0).then(|| s.tool_calls.to_string()).as_deref());
    Request {
        request_id: Some(format!("{}:step:{}", session.id, s.index)),
        sequence: Some(sequence),
        model: model.model,
        provider: model.provider,
        kind: if session.summary.parent.is_some() { "subagent" } else { "main" }.into(),
        subagent_role: session.summary.agent.clone(),
        reasoning_effort: model.effort,
        status: Some(status.into()),
        stop_reason: Some(stop.into()),
        streaming: Some(true),
        started_at: started_at.map(to_iso),
        ttft_ms: e.ttft_ms.map(|t| t as u64),
        duration_ms: duration.unwrap_or(0) as u64,
        usage: Usage {
            input_tokens: s.input.or(e.input).unwrap_or(0),
            output_tokens: s.output.or(e.output).unwrap_or(0),
            cache_read_tokens: Some(s.cache_read.or(e.cache_read).unwrap_or(0)),
            cache_write_tokens: s.cache_write.or(e.cache_write),
            cache_write_tiers: Vec::new(),
            reasoning_tokens: s.reasoning.or(e.reasoning),
        },
        tags,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{commit, ctx};
    use super::*;

    #[test]
    fn decodes_step_metadata() {
        // created=1_700_000_000s, completed=+2s, usage{in=10,out=7,reasoning=3,text=4}
        let ts = |field: u8, low: u8| vec![field << 3 | 2, 6, 0x08, low, 0xe2, 0xcf, 0xaa, 0x06];
        let blob = [ts(1, 0x80), ts(7, 0x82), vec![9 << 3 | 2, 8, 0x10, 10, 0x18, 7, 0x48, 3, 0x50, 4]].concat();
        let e = decode_metadata(&blob);
        assert_eq!(e.started, Some(1_700_000_000_000));
        assert_eq!(e.completed, Some(1_700_000_002_000));
        assert_eq!((e.input, e.output, e.reasoning), (Some(10), Some(7), Some(3)));
        assert_eq!(decode_metadata(&[0xff, 0xff]), Enrichment::default());
    }

    #[test]
    fn waits_for_quiet_transcripts_then_reports_once() {
        let dir = tempfile::tempdir().unwrap();
        let transcript = dir.path().join("transcript.jsonl");
        std::fs::write(
            &transcript,
            r#"{"step_index":0,"type":"USER_INPUT","created_at":"2026-01-01T00:00:00Z"}
{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-01-01T00:00:01Z","model":"gemini-x","input_tokens":5,"output_tokens":2,"tool_calls":[{}]}
{"step_index":2,"type":"TOOL","created_at":"2026-01-01T00:00:03Z"}"#,
        )
        .unwrap();
        let c = Conversation {
            id: "c".into(),
            transcript,
            db: dir.path().join("none"),
            summaries: Default::default(),
            unchanged: false,
        };
        let mut ctx = ctx();
        let out = scan(&c, &ctx);
        assert!(out.turns.is_empty() && out.files[0].1.pending);

        ctx.now_ms += super::super::IDLE_FINALIZE_MS * 2;
        let out = scan(&c, &ctx);
        let (t, r) = (&out.turns[0], &out.turns[0].requests[0]);
        assert_eq!((t.turn_id.as_str(), t.duration_ms, r.duration_ms), ("c:t:0", 0, 2000));
        assert_eq!((r.stop_reason.as_deref(), r.tags["toolCallCount"].as_str()), (Some("tool_use"), Some("1")));
        commit(&mut ctx, HARNESS, &out);
        assert!(scan(&c, &ctx).turns.is_empty());
    }
}
