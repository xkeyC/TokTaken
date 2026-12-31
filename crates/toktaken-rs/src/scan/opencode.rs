//! OpenCode: `~/.local/share/opencode/opencode.db`, v2 (`session_v2`/`session_message`) and
//! v1 (`session`/`message`/`part`) schemas.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, Row, ToSql};
use serde_json::{Map, Value, json};

use super::{BinaryVersion, Ctx, Job, Output, Unit, stat};
use crate::activity::{Activity, elapsed};
use crate::config::{env_text, home};
use crate::jsonl::{count, number, text};
use crate::model::{Request, Turn, Usage, tag};
use crate::normalize::{absolute, is_effort, normalize_model, project_key};
use crate::store::FileState;
use crate::time::to_iso;

const HARNESS: &str = "opencode";
static VERSION: BinaryVersion = BinaryVersion::new("opencode", false);

pub fn discover(ctx: &Ctx) -> Vec<Unit> {
    let base = ctx.data_dir.clone().unwrap_or_else(|| {
        env_text("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".local/share")).join("opencode")
    });
    let base = absolute(&base);
    let db = if base.extension().is_some_and(|e| e == "db") { base } else { base.join("opencode.db") };
    let size = stat(&db).map(|s| s.size);
    size.map(|size| Unit { harness: HARNESS, size, job: Job::OpenCode(db) }).into_iter().collect()
}

pub fn open_readonly(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    db.busy_timeout(Duration::from_secs(1))?;
    Ok(db)
}

pub fn column_text(row: &Row, i: usize) -> Option<String> {
    match row.get_ref(i).ok()? {
        ValueRef::Text(t) => Some(String::from_utf8_lossy(t).trim().to_owned()).filter(|s| !s.is_empty()),
        _ => None,
    }
}

fn column_ms(row: &Row, i: usize) -> Option<i64> {
    match row.get_ref(i).ok()? {
        ValueRef::Integer(n) => timestamp(Some(&n.into())),
        ValueRef::Real(n) => timestamp(Some(&n.into())),
        _ => None,
    }
}

/// Whole milliseconds up to the year 9999.
fn timestamp(v: Option<&Value>) -> Option<i64> {
    number(v).filter(|n| n.fract() == 0.0 && *n > 0.0 && *n < 253_402_300_800_000.0).map(|n| n as i64)
}

fn column_json(row: &Row, i: usize) -> Value {
    match row.get_ref(i) {
        Ok(ValueRef::Text(t) | ValueRef::Blob(t)) => serde_json::from_slice(t).unwrap_or_default(),
        _ => Value::Null,
    }
}

struct Session {
    id: String,
    parent_id: Option<String>,
    directory: Option<String>,
    version: Option<String>,
    agent: Option<String>,
    model: Value,
    idle_at: Option<i64>,
    outcome: Option<String>,
}

struct Tool {
    id: String,
    name: String,
    start: i64,
    end: Option<i64>,
}

fn read_tool(part: &Value) -> Option<Tool> {
    let time = &part["state"]["time"];
    Some(Tool {
        id: part["callID"].as_str().filter(|_| part["type"] == "tool")?.to_owned(),
        name: part["tool"].as_str()?.to_owned(),
        start: timestamp(time.get("start"))?,
        end: timestamp(time.get("end")),
    })
}

struct Message {
    id: String,
    kind: String,
    seq: i64,
    created: Option<i64>,
    completed: Option<i64>,
    streamed: Option<i64>,
    agent: Option<String>,
    model: Value,
    finish: Option<String>,
    failed: bool,
    error_type: Option<String>,
    outcome: Option<String>,
    tokens: Value,
    tools: Vec<Tool>,
}

impl Message {
    /// The model will not continue after this message.
    fn is_final(&self) -> bool {
        matches!(self.finish.as_deref(), Some("stop" | "length" | "error" | "content-filter" | "unknown"))
    }
}

fn read(db: &Connection, ctx: &Ctx) -> rusqlite::Result<Vec<(Session, Vec<Message>)>> {
    let tables: HashSet<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    let v2 = tables.contains("session_v2") && tables.contains("session_message");
    if !v2 && !(tables.contains("session") && tables.contains("message")) {
        return Ok(Vec::new());
    }
    let (table, extra) = if v2 {
        ("session_v2", ", agent, model, time_idle, idle_outcome")
    } else {
        ("session", ", NULL, NULL, NULL, NULL")
    };
    let sql = format!(
        "SELECT id, parent_id, directory, version{extra} FROM {table}
         WHERE (?1 IS NULL OR id = ?1) AND (?2 IS NULL OR time_updated >= ?2) ORDER BY time_created ASC"
    );
    let params: [&dyn ToSql; 2] = [&ctx.session, &ctx.since_ms];
    let sessions: Vec<Session> = db
        .prepare(&sql)?
        .query_map(params, |r| {
            Ok(Session {
                id: r.get(0)?,
                parent_id: column_text(r, 1),
                directory: column_text(r, 2),
                version: column_text(r, 3),
                agent: column_text(r, 4),
                model: column_json(r, 5),
                idle_at: column_ms(r, 6),
                outcome: column_text(r, 7),
            })
        })?
        .collect::<Result<_, _>>()?;
    sessions
        .into_iter()
        .map(|s| {
            let messages = if v2 { read_v2(db, &s.id) } else { read_v1(db, &s.id, tables.contains("part")) }?;
            Ok((s, messages))
        })
        .collect()
}

fn time(data: &Value, key: &str) -> Option<i64> {
    timestamp(data["time"].get(key))
}

fn read_v2(db: &Connection, session: &str) -> rusqlite::Result<Vec<Message>> {
    db.prepare_cached(
        "SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC",
    )?
    .query_map([session], |r| {
        let d = column_json(r, 4);
        Ok(Message {
            id: r.get(0)?,
            kind: r.get(1)?,
            seq: r.get(2)?,
            created: time(&d, "created").or(column_ms(r, 3)),
            completed: time(&d, "completed"),
            streamed: time(&d, "streamed"),
            agent: text(d.get("agent")),
            model: d["model"].clone(),
            finish: text(d.get("finish")),
            failed: d["error"].is_object(),
            error_type: text(d["error"].get("type")),
            outcome: text(d.get("outcome")),
            tokens: d["tokens"].clone(),
            tools: d["parts"].as_array().into_iter().flatten().filter_map(read_tool).collect(),
        })
    })?
    .collect()
}

fn read_v1(db: &Connection, session: &str, has_parts: bool) -> rusqlite::Result<Vec<Message>> {
    // Older messages only carry usage on their `step-finish` parts.
    let mut parts: HashMap<String, Value> = HashMap::new();
    let mut tools: HashMap<String, Vec<Tool>> = HashMap::new();
    if has_parts {
        let mut stmt =
            db.prepare_cached("SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC")?;
        let mut rows = stmt.query([session])?;
        while let Some(r) = rows.next()? {
            let d = column_json(r, 1);
            if d["type"] == "step-finish" && d["tokens"].is_object() {
                let slot = parts.entry(r.get(0)?).or_default();
                *slot = add_tokens(slot, &d["tokens"]);
            } else if let Some(tool) = read_tool(&d) {
                tools.entry(r.get(0)?).or_default().push(tool);
            }
        }
    }
    db.prepare_cached(
        "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC",
    )?
    .query_map([session], |r| {
        let d = column_json(r, 2);
        let id: String = r.get(0)?;
        let field = |k: &str| text(d.get(k)).or_else(|| text(d["model"].get(k)));
        let tokens = if d["tokens"].is_object() { d["tokens"].clone() } else { parts.remove(&id).unwrap_or_default() };
        let (model, provider) = (field("modelID"), field("providerID"));
        let tools = tools.remove(&id).unwrap_or_default();
        Ok(Message {
            id,
            kind: d["role"].as_str().unwrap_or("unknown").to_owned(),
            seq: 0,
            created: time(&d, "created").or(column_ms(r, 1)),
            completed: time(&d, "completed"),
            streamed: time(&d, "streamed"),
            agent: text(d.get("agent")).or_else(|| text(d.get("mode"))),
            model: if model.is_some() || provider.is_some() {
                json!({"id": model, "providerID": provider})
            } else {
                Value::Null
            },
            finish: text(d.get("finish")),
            failed: d["error"].is_object(),
            error_type: text(d["error"].get("name")),
            outcome: None,
            tokens,
            tools,
        })
    })?
    .enumerate()
    .map(|(i, m)| m.map(|m| Message { seq: i as i64 + 1, ..m }))
    .collect()
}

fn cache(u: &Value, nested: &str, flat: &str) -> u64 {
    count(u["cache"].get(nested).filter(|v| !v.is_null()).or_else(|| u.get(flat)))
}

fn add_tokens(a: &Value, b: &Value) -> Value {
    let sum = |k: &str| count(a.get(k)) + count(b.get(k));
    json!({
        "input": sum("input"), "output": sum("output"), "reasoning": sum("reasoning"),
        "cache": {
            "read": cache(a, "read", "cacheRead") + cache(b, "read", "cacheRead"),
            "write": cache(a, "write", "cacheWrite") + cache(b, "write", "cacheWrite"),
        }
    })
}

struct Segment<'a> {
    anchor_id: &'a str,
    started_at: Option<i64>,
    last_seq: i64,
    idle_at: Option<i64>,
    outcome: Option<&'a str>,
    settled: bool,
    requests: Vec<&'a Message>,
}

impl Segment<'_> {
    /// A session also counts as idle while a question is unanswered.
    fn awaits_tool(&self) -> bool {
        !matches!(self.outcome, Some("failed" | "interrupted"))
            && self
                .requests
                .last()
                .is_some_and(|m| !m.failed && !m.is_final() && m.tools.iter().any(|t| t.end.is_none()))
    }
}

fn segment(messages: &[Message]) -> Vec<Segment<'_>> {
    let mut out: Vec<Segment> = Vec::new();
    for m in messages {
        let billed =
            m.kind == "assistant" && (usage_total(&m.tokens) > 0 || m.failed || m.finish.as_deref() == Some("error"));
        if m.kind == "user" || (billed && out.is_empty()) {
            out.push(Segment {
                anchor_id: &m.id,
                started_at: m.created,
                last_seq: m.seq,
                idle_at: None,
                outcome: None,
                settled: false,
                requests: Vec::new(),
            });
        }
        let Some(cur) = out.last_mut() else { continue };
        cur.last_seq = cur.last_seq.max(m.seq);
        if billed {
            cur.requests.push(m);
            cur.settled |= m.is_final();
        } else if m.kind == "idle" {
            cur.settled = true;
            cur.idle_at = m.created.or(cur.idle_at);
            cur.outcome = m.outcome.as_deref().or(cur.outcome);
        }
    }
    out
}

pub fn scan(path: &Path, ctx: &Ctx) -> Output {
    let mut out = Output::default();
    // Writes land in the WAL first, so both files identify the database's contents.
    let files: Vec<(PathBuf, FileState)> = [path.to_path_buf(), path.with_extension("db-wal")]
        .into_iter()
        .filter_map(|p| stat(&p).map(|s| (p, s)))
        .collect();
    let known = |p: &Path| (!ctx.include_reported).then(|| ctx.state.get(p.to_str()?)).flatten();
    let cursors = ctx.cursors.get(HARNESS).map_or(0, |c| c.len()) as i64;
    if files.iter().all(|(p, s)| known(p).is_some_and(|k| k.same_file(s) && k.cursor <= cursors)) {
        out.unchanged = 1;
        return out;
    }
    let Ok(sessions) = open_readonly(path).and_then(|db| read(&db, ctx)) else { return out };

    for (session, messages) in &sessions {
        out.scanned += 1;
        let after = ctx.after(HARNESS, &session.id);
        let mut segments = segment(messages);
        if let Some(s) = segments.last_mut() {
            let finished = s.requests.last().and_then(|m| m.completed.or(m.created));
            if let Some(idle_at) = session.idle_at.filter(|idle| finished.is_some_and(|f| *idle >= f)) {
                s.settled = true;
                s.idle_at.get_or_insert(idle_at);
                s.outcome = s.outcome.or(session.outcome.as_deref());
            }
        }
        let (mut highest, mut last_turn) = (None, None);
        for (i, s) in segments.iter().enumerate() {
            if i + 1 == segments.len() && (!s.settled || s.awaits_tool()) {
                break;
            }
            let fresh: Vec<&Message> = s.requests.iter().copied().filter(|m| m.seq > after).collect();
            if (!fresh.is_empty() || s.settled) && s.last_seq > after {
                highest = highest.max(Some(s.last_seq));
            }
            if !fresh.is_empty() {
                let turn = build_turn(session, s, &fresh);
                last_turn = Some(turn.turn_id.clone());
                out.turns.push(turn);
            }
        }
        out.cursor(&session.id, highest, last_turn);
    }
    // Filtered reads say nothing about the sessions they left out.
    if ctx.since_ms.is_none() && ctx.session.is_none() {
        // The number of known sessions stands in for the per-session cursor here.
        let mut known: HashSet<&String> = ctx.cursors.get(HARNESS).into_iter().flat_map(|c| c.keys()).collect();
        known.extend(out.cursors.iter().map(|c| &c.key));
        let total = known.len() as i64;
        for (p, s) in files {
            out.file(&p, FileState { cursor: total, ..s });
        }
    }
    out
}

fn build_turn(session: &Session, s: &Segment, fresh: &[&Message]) -> Turn {
    let (first, last) = (fresh[0], fresh[fresh.len() - 1]);
    let continuation = fresh.len() < s.requests.len();
    let base_id = format!("{}:{}", session.id, s.anchor_id);
    let started_at = s.started_at.filter(|_| !continuation).or(first.created);
    let mut activity = Activity::default();
    let mut ended_at = s.idle_at.or(started_at);
    for m in fresh {
        ended_at = ended_at.max(m.completed.or(m.streamed).or(m.created));
        for t in &m.tools {
            activity.start_tool(&t.id, Some(t.start), t.name == "question");
            if t.end.is_some() {
                activity.end_tool(&t.id, t.end, None, false);
            }
            ended_at = ended_at.max(t.end.or(Some(t.start)));
        }
        let inference_end = inference_end(m);
        if elapsed(m.created, inference_end) == 0 {
            activity.mark_incomplete();
        }
        activity.work(m.created, inference_end.or(m.streamed), &m.id);
    }
    let (duration_ms, duration_source) = activity.duration(started_at, ended_at);
    let requests = fresh.iter().enumerate().map(|(i, m)| build_request(session, m, i as u64)).collect();
    let outcome = s.outcome.map(str::to_lowercase);
    let status = if outcome.as_deref() == Some("interrupted") || last.error_type.as_deref() == Some("aborted") {
        "cancelled"
    } else if outcome.as_deref() == Some("failed") || last.failed || last.finish.as_deref() == Some("error") {
        "error"
    } else {
        "completed"
    };
    let mut tags = Map::new();
    tag(&mut tags, "parentSessionId", session.parent_id.as_deref());
    tag(&mut tags, "agent", session.agent.as_deref());
    Turn {
        session_id: session.id.clone(),
        turn_id: if continuation { format!("{base_id}:cont:{}", first.seq) } else { base_id },
        harness: HARNESS.into(),
        harness_version: session.version.clone().or_else(|| VERSION.get()),
        project_key: project_key(&[], session.directory.as_deref()),
        status: Some(status.into()),
        started_at: started_at.map(to_iso),
        ended_at: ended_at.map(to_iso).unwrap_or_default(),
        duration_ms,
        duration_source,
        requests,
        tags,
        ..Default::default()
    }
}

/// A message can stay open while its tools run, but the model is done once it calls the first one.
fn inference_end(m: &Message) -> Option<i64> {
    let dispatched = m.tools.iter().map(|t| t.start).filter(|start| *start >= m.created.unwrap_or(0));
    dispatched.chain(m.completed).min()
}

fn build_request(session: &Session, m: &Message, sequence: u64) -> Request {
    let model_ref = if m.model.is_object() { &m.model } else { &session.model };
    let raw_provider = text(model_ref.get("providerID"));
    let variant = text(model_ref.get("variant")).map(|v| v.to_lowercase()).filter(|v| is_effort(v));
    let model = normalize_model(
        model_ref["id"].as_str().unwrap_or("unknown"),
        raw_provider.as_deref().and_then(canonical_provider),
        variant.as_deref(),
    );
    let (duration, ttft) = (elapsed(m.created, inference_end(m)), elapsed(m.created, m.streamed));
    let subagent = session.parent_id.is_some();
    let mut tags = Map::new();
    tag(&mut tags, "agent", m.agent.as_deref());
    let differs = |p: &&str| Some(p.to_lowercase()) != model.provider;
    tag(&mut tags, "rawProvider", raw_provider.as_deref().filter(differs));
    let status = if m.error_type.as_deref() == Some("aborted") {
        "cancelled"
    } else if m.failed || m.finish.as_deref() == Some("error") {
        "error"
    } else {
        "ok"
    };
    Request {
        request_id: Some(format!("{}:{}", session.id, m.id)),
        sequence: Some(sequence),
        model: model.model,
        provider: model.provider,
        kind: if subagent { "subagent" } else { "main" }.into(),
        subagent_role: if subagent { m.agent.clone().or_else(|| session.agent.clone()) } else { None },
        reasoning_effort: model.effort,
        status: Some(status.into()),
        error_code: m.error_type.clone(),
        stop_reason: m.finish.as_deref().map(|f| {
            match f {
                "stop" => "end_turn",
                "tool-calls" | "tool_calls" => "tool_use",
                "length" => "max_tokens",
                _ => "other",
            }
            .into()
        }),
        streaming: Some(true),
        started_at: m.created.map(to_iso),
        ttft_ms: (ttft > 0 && (duration == 0 || ttft <= duration)).then_some(ttft as u64),
        duration_ms: duration as u64,
        usage: map_usage(&m.tokens),
        tags,
        ..Default::default()
    }
}

fn canonical_provider(raw: &str) -> Option<&'static str> {
    const RULES: [(&str, &str); 20] = [
        ("openai", "openai"),
        ("anthropic", "anthropic"),
        ("google", "google"),
        ("vertex", "google"),
        ("gemini", "google"),
        ("kimi", "moonshot"),
        ("moonshot", "moonshot"),
        ("deepseek", "deepseek"),
        ("openrouter", "openrouter"),
        ("azure", "azure"),
        ("bedrock", "bedrock"),
        ("amazon-bedrock", "bedrock"),
        ("xai", "xai"),
        ("grok", "xai"),
        ("mistral", "mistral"),
        ("qwen", "alibaba"),
        ("alibaba", "alibaba"),
        ("dashscope", "alibaba"),
        ("zhipu", "zhipu"),
        ("glm", "zhipu"),
    ];
    let p = raw.trim().to_lowercase();
    if p.starts_with("minimax") {
        return Some("minimax");
    }
    if p.contains("claude") && !p.starts_with("openai") {
        return Some("anthropic");
    }
    RULES.iter().find(|(prefix, _)| p.starts_with(prefix)).map(|(_, v)| *v)
}

fn usage_total(u: &Value) -> u64 {
    map_usage(u).total()
}

/// OpenCode records reasoning separately from output; the canonical form nests it.
fn map_usage(u: &Value) -> Usage {
    let reasoning = count(u.get("reasoning"));
    Usage {
        input_tokens: count(u.get("input")),
        output_tokens: count(u.get("output")) + reasoning,
        cache_read_tokens: Some(cache(u, "read", "cacheRead")),
        cache_write_tokens: Some(cache(u, "write", "cacheWrite")),
        cache_write_tiers: Vec::new(),
        reasoning_tokens: (reasoning > 0).then_some(reasoning),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{commit, ctx};
    use super::*;

    #[test]
    fn reads_v1_and_resumes_by_sequence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("opencode.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            r#"CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT, version TEXT, time_created INT, time_updated INT);
               CREATE TABLE message (id TEXT, session_id TEXT, time_created INT, data TEXT);
               CREATE TABLE part (message_id TEXT, session_id TEXT, data TEXT, time_created INT);
               INSERT INTO session VALUES ('s', NULL, '/nope/p', '1.0.0', 1000, 2000);
               INSERT INTO message VALUES ('u', 's', 1000, '{"role":"user"}');
               INSERT INTO message VALUES ('a', 's', 1500, '{"role":"assistant","modelID":"gpt-9","providerID":"openai","time":{"created":1500,"completed":2500},"finish":"stop"}');
               INSERT INTO part VALUES ('a', 's', '{"type":"step-finish","tokens":{"input":1,"output":2,"reasoning":3,"cache":{"read":4}}}', 1);
               INSERT INTO part VALUES ('a', 's', '{"type":"step-finish","tokens":{"input":1}}', 2);"#,
        )
        .unwrap();
        let mut ctx = ctx();
        let out = scan(&path, &ctx);
        let t = &out.turns[0];
        assert_eq!((t.turn_id.as_str(), t.duration_ms), ("s:u", 1000));
        let u = &t.requests[0].usage;
        assert_eq!(
            (u.input_tokens, u.output_tokens, u.reasoning_tokens, u.cache_read_tokens),
            (2, 5, Some(3), Some(4))
        );
        commit(&mut ctx, HARNESS, &out);
        assert_eq!(scan(&path, &ctx).unchanged, 1);

        db.execute_batch(r#"INSERT INTO message VALUES ('b', 's', 3000, '{"role":"assistant","modelID":"gpt-9","tokens":{"input":9},"finish":"stop"}');"#).unwrap();
        let out = scan(&path, &ctx);
        assert_eq!(out.turns[0].turn_id, "s:u:cont:3");
        ctx.cursors.clear();
        assert_eq!(scan(&path, &ctx).turns[0].requests.len(), 2);
    }

    #[test]
    fn an_open_question_keeps_the_turn_open_and_its_wait_does_not_count() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("opencode.db");
        let db = Connection::open(&path).unwrap();
        let part = |end: &str| {
            format!(r#"{{"type":"tool","callID":"q","tool":"question","state":{{"time":{{"start":3000{end}}}}}}}"#)
        };
        let message = |parts: &str| {
            format!(
                r#"{{"time":{{"created":1000,"streamed":1200}},"tokens":{{"input":1}},"finish":"tool-calls","parts":[{parts}]}}"#
            )
        };
        db.execute_batch(&format!(
            r#"CREATE TABLE session_v2 (id TEXT, parent_id TEXT, directory TEXT, version TEXT, agent TEXT, model TEXT,
                 time_created INT, time_updated INT, time_idle INT, idle_outcome TEXT);
               CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INT, time_created INT, data TEXT);
               INSERT INTO session_v2 VALUES ('s', NULL, '/nope/p', '2.0.0', NULL, NULL, 1000, 2000, 4000, NULL);
               INSERT INTO session_message VALUES ('u', 's', 'user', 1, 1000, '{{}}');
               INSERT INTO session_message VALUES ('a', 's', 'assistant', 2, 1000, '{}');"#,
            message(&part(""))
        ))
        .unwrap();
        let mut ctx = ctx();
        let out = scan(&path, &ctx);
        assert!(out.turns.is_empty() && out.cursors.is_empty());
        commit(&mut ctx, HARNESS, &out);

        db.execute("UPDATE session_message SET data = ? WHERE id = 'a'", [message(&part(r#","end":60000"#))]).unwrap();
        db.execute("UPDATE session_v2 SET time_idle = 61000", []).unwrap();
        let t = &scan(&path, &ctx).turns[0];
        assert_eq!((t.duration_ms, t.duration_source), (2000, "derived"));
        assert_eq!((t.requests[0].duration_ms, t.requests[0].ttft_ms), (2000, Some(200)));
    }
}
