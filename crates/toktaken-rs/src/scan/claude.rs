//! Claude Code: `~/.claude/projects/<project>/<session>.jsonl` plus
//! `<session>/subagents/agent-<id>.jsonl`.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Map, Value};

use super::{Ctx, Job, Output, Unit, list_dir, stat, stem};
use crate::activity::{Activity, elapsed, estimate_gap};
use crate::jsonl::{Raw, count, for_each_line, parse_line, text};
use crate::model::{CacheWriteTier, Request, Turn, Usage, tag};
use crate::normalize::{normalize_model, project_key, sha256_hex};
use crate::store::{FileState, Resume};
use crate::time::{parse_iso, to_iso};

const HARNESS: &str = "claude-code";
/// How much of the resume line is hashed to detect in-place rewrites.
const DIGEST_LEN: u64 = 512;

pub struct Session {
    id: String,
    path: PathBuf,
    subagents: Vec<PathBuf>,
}

pub fn discover(ctx: &Ctx) -> Vec<Unit> {
    let root = ctx.root("CLAUDE_CONFIG_DIR", &[".claude"], "projects");
    let mut units = Vec::new();
    for project in list_dir(&root) {
        for path in list_dir(&project) {
            let Some(id) = stem(&path, ".jsonl").map(str::to_owned).filter(|id| ctx.wants_session(id)) else {
                continue;
            };
            let Some(main) = stat(&path).filter(|s| !ctx.before_since(s)) else { continue };
            let subagents: Vec<PathBuf> = list_dir(&project.join(&id).join("subagents"))
                .into_iter()
                .filter(|p| stem(p, ".jsonl").is_some())
                .collect();
            let size = main.size + subagents.iter().filter_map(|p| stat(p)).map(|s| s.size).sum::<u64>();
            units.push(Unit { harness: HARNESS, size, job: Job::Claude(Session { id, path, subagents }) });
        }
    }
    units
}

pub fn scan(session: &Session, ctx: &Ctx) -> Output {
    let mut out = Output::default();
    let main = scan_file(ctx, &session.path, &Kind::Main, &session.id, &Inherited::default());
    let mut touched = main.scanned;
    let inherited = Inherited { cwd: main.cwd.clone(), version: main.version.clone() };
    let links = main.links.clone();
    main.collect(&session.path, &session.id, &mut out);

    for path in &session.subagents {
        let Some(agent_id) = stem(path, ".jsonl").map(|s| s.strip_prefix("agent-").unwrap_or(s)) else { continue };
        let key = format!("{}:agent:{agent_id}", session.id);
        let kind = Kind::Subagent {
            id: agent_id.to_owned(),
            role: agent_role(path),
            parent_turn_id: links.get(agent_id).cloned(),
        };
        let sub = scan_file(ctx, path, &kind, &session.id, &inherited);
        touched |= sub.scanned;
        sub.collect(path, &key, &mut out);
    }
    out.scanned = usize::from(touched);
    out.unchanged = usize::from(!touched);
    out
}

fn agent_role(transcript: &Path) -> Option<String> {
    let raw = std::fs::read(transcript.with_extension("meta.json")).ok()?;
    text(serde_json::from_slice::<Value>(&raw).ok()?.get("agentType"))
}

enum Kind {
    Main,
    Subagent { id: String, role: Option<String>, parent_turn_id: Option<String> },
}

#[derive(Default)]
struct Inherited {
    cwd: Option<String>,
    version: Option<String>,
}

#[derive(Default)]
struct FileScan {
    scanned: bool,
    turns: Vec<Turn>,
    highest: Option<i64>,
    links: BTreeMap<String, String>,
    cwd: Option<String>,
    version: Option<String>,
    state: Option<FileState>,
}

impl FileScan {
    fn collect(self, path: &Path, key: &str, out: &mut Output) {
        out.cursor(key, self.highest, self.turns.last().map(|t| t.turn_id.clone()));
        out.turns.extend(self.turns);
        if let Some(state) = self.state {
            out.file(path, state);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Transcript entries
// ---------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Raw<'a>,
    #[serde(borrow, default)]
    subtype: Raw<'a>,
    #[serde(borrow, default)]
    uuid: Raw<'a>,
    #[serde(borrow, default)]
    session_id: Raw<'a>,
    #[serde(borrow, default)]
    timestamp: Raw<'a>,
    #[serde(borrow, default)]
    cwd: Raw<'a>,
    #[serde(borrow, default)]
    version: Raw<'a>,
    #[serde(borrow, default)]
    is_sidechain: Raw<'a>,
    #[serde(borrow, default)]
    is_meta: Raw<'a>,
    #[serde(borrow, default)]
    is_compact_summary: Raw<'a>,
    #[serde(borrow, default)]
    is_api_error_message: Raw<'a>,
    #[serde(borrow, default)]
    effort: Raw<'a>,
    #[serde(borrow, default)]
    per_turn_effort: Raw<'a>,
    /// Of an `api-request` entry; responses name it in `request_ref`.
    #[serde(borrow, default)]
    id: Raw<'a>,
    #[serde(borrow, default)]
    request_ref: Raw<'a>,
    #[serde(borrow, default)]
    retry_in_ms: Raw<'a>,
    #[serde(borrow, default)]
    permission_decision: Raw<'a>,
    #[serde(borrow, default, rename = "sourceToolUseID")]
    source_tool_use_id: Raw<'a>,
    #[serde(borrow, default)]
    tool_use_result: Raw<'a>,
    #[serde(borrow, default)]
    message: Option<Message<'a>>,
}

#[derive(Deserialize, Default)]
struct Message<'a> {
    #[serde(borrow, default)]
    id: Raw<'a>,
    #[serde(borrow, default)]
    model: Raw<'a>,
    #[serde(borrow, default)]
    stop_reason: Raw<'a>,
    #[serde(borrow, default)]
    content: Raw<'a>,
    #[serde(borrow, default)]
    usage: Raw<'a>,
}

#[derive(PartialEq)]
enum UserEntry {
    Prompt,
    Interrupt,
    Other,
}

#[derive(Deserialize)]
struct Block<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Raw<'a>,
    #[serde(borrow, default)]
    text: Raw<'a>,
    #[serde(borrow, default)]
    id: Raw<'a>,
    #[serde(borrow, default)]
    name: Raw<'a>,
    #[serde(borrow, default)]
    tool_use_id: Raw<'a>,
}

/// `None` unless the content is an array.
fn blocks(content: Raw) -> Option<Vec<Block>> {
    let items = serde_json::from_str::<Vec<Raw>>(content.0.filter(|raw| raw.starts_with('['))?).ok()?;
    let objects = items.iter().filter_map(|b| b.0.filter(|raw| raw.starts_with('{')));
    Some(objects.filter_map(|raw| serde_json::from_str(raw).ok()).collect())
}

fn classify_user(e: &Entry, blocks: Option<&[Block]>) -> UserEntry {
    if e.is_meta.is_true() || e.is_compact_summary.is_true() || e.tool_use_result.present() {
        return UserEntry::Other;
    }
    let body;
    if let Some(s) = e.message.as_ref().and_then(|m| m.content.str()) {
        body = s.into_owned();
    } else if let Some(blocks) = blocks {
        let (mut parts, mut image) = (Vec::new(), false);
        for block in blocks {
            match block.kind.str().as_deref() {
                Some("tool_result") => return UserEntry::Other,
                Some("image") => image = true,
                Some("text") => parts.extend(block.text.str()),
                _ => {}
            }
        }
        body = parts.join("\n");
        if body.trim().is_empty() && !image {
            return UserEntry::Other;
        }
    } else {
        return UserEntry::Other;
    }
    let head = body.trim_start();
    if head.starts_with("[Request interrupted by user") {
        UserEntry::Interrupt
    } else if head.starts_with("<local-command-stdout>") || head.starts_with("<local-command-caveat>") {
        UserEntry::Other
    } else {
        UserEntry::Prompt
    }
}

/// `{"<key>": …}` lookup inside an undecoded object.
fn member(raw: Raw, key: &str) -> Option<Value> {
    let raw = raw.0.filter(|r| r.starts_with('{') && r.contains(key))?;
    let fields: HashMap<String, Raw> = serde_json::from_str(raw).ok()?;
    serde_json::from_str(fields.get(key)?.0?).ok()
}

// ---------------------------------------------------------------------------------------------
// Turn segmentation
// ---------------------------------------------------------------------------------------------

struct Draft {
    message_id: Option<String>,
    first_line: i64,
    start_ts: Option<i64>,
    last_ts: Option<i64>,
    /// Timestamp of the entry before this request: the prompt or the last tool result.
    prev_ts: Option<i64>,
    /// When the request was sent, if recorded.
    api_start: Option<i64>,
    model: Option<String>,
    usage: Option<Box<str>>,
    stop_reason: Option<String>,
    effort: Option<String>,
    sidechain: bool,
}

impl Draft {
    fn started_at(&self) -> Option<i64> {
        let gap = estimate_gap(self.prev_ts, self.start_ts) > 0;
        self.api_start.or(if gap { self.prev_ts } else { self.start_ts })
    }
}

struct Segment {
    anchor_line: i64,
    anchor_offset: u64,
    /// `last_ts` as it was before the anchor line, needed to resume from it.
    ts_before: Option<i64>,
    anchor_uuid: Option<String>,
    started_at: Option<i64>,
    last_line: i64,
    last_other_ts: Option<i64>,
    end_ts: Option<i64>,
    requests: Vec<Draft>,
    by_key: HashMap<String, usize>,
    activity: Activity,
    api_requests: HashMap<String, i64>,
    has_duration: bool,
    cancelled: bool,
    errored: bool,
    agent_ids: Vec<String>,
}

impl Segment {
    fn settled(&self) -> bool {
        self.has_duration
            || self.cancelled
            || self.errored
            || self
                .requests
                .last()
                .and_then(|r| r.stop_reason.as_deref())
                .is_some_and(|s| matches!(s, "end_turn" | "stop_sequence" | "max_tokens" | "refusal"))
    }
}

struct Segmenter<'a> {
    session_id: &'a str,
    subagent: bool,
    segments: Vec<Segment>,
    last_ts: Option<i64>,
    cwd: Option<String>,
    version: Option<String>,
    entries: usize,
}

impl Segmenter<'_> {
    fn open(&mut self, line: i64, offset: u64, uuid: Option<String>, ts: Option<i64>) {
        self.segments.push(Segment {
            anchor_line: line,
            anchor_offset: offset,
            ts_before: self.last_ts,
            anchor_uuid: uuid,
            started_at: ts,
            last_line: line,
            last_other_ts: ts,
            end_ts: None,
            requests: Vec::new(),
            by_key: HashMap::new(),
            activity: Activity::default(),
            api_requests: HashMap::new(),
            has_duration: false,
            cancelled: false,
            errored: false,
            agent_ids: Vec::new(),
        });
    }

    fn feed(&mut self, line: i64, offset: u64, e: &Entry) {
        self.entries += 1;
        if self.version.is_none() {
            self.version = e.version.text();
        }
        if self.cwd.is_none() {
            self.cwd = e.cwd.text();
        }
        // Resumed or forked sessions copy history that belongs to another session.
        if !self.subagent && e.session_id.str().is_some_and(|s| !s.is_empty() && s != self.session_id) {
            return;
        }
        let ts = e.timestamp.str().and_then(|t| parse_iso(&t));
        match e.kind.str().as_deref() {
            Some("api-request") if !self.segments.is_empty() && ts.is_some() && e.id.text().is_some() => {
                let cur = self.segments.last_mut().expect("just checked");
                cur.api_requests.extend(e.id.str().map(|id| id.into_owned()).zip(ts));
            }
            Some("user") => self.user(line, offset, e, ts),
            Some("assistant") => self.assistant(line, offset, e, ts),
            Some("system") => {
                let Some(cur) = self.segments.last_mut() else { return };
                cur.last_line = line;
                if e.subtype.str().as_deref() == Some("turn_duration") {
                    cur.has_duration = true;
                    cur.end_ts = ts.or(cur.end_ts);
                } else if e.subtype.str().as_deref() == Some("api_error") && ts.is_some() && e.retry_in_ms.present() {
                    let retry_at = ts.map(|ts| ts + e.retry_in_ms.num().unwrap_or(0.0) as i64);
                    cur.activity.work(ts, retry_at, "retry");
                    // The scheduled pause is not part of the next request.
                    self.last_ts = None;
                }
            }
            _ => {
                if let Some(cur) = self.segments.last_mut() {
                    cur.last_line = line;
                }
            }
        }
    }

    fn user(&mut self, line: i64, offset: u64, e: &Entry, ts: Option<i64>) {
        let blocks = e.message.as_ref().and_then(|m| blocks(m.content));
        let kind = classify_user(e, blocks.as_deref());
        let sidechain_in_main = !self.subagent && e.is_sidechain.is_true();
        if kind == UserEntry::Prompt && !sidechain_in_main {
            self.open(line, offset, e.uuid.str().map(|s| s.into_owned()), ts);
            self.last_ts = ts;
            return;
        }
        if let Some(cur) = self.segments.last_mut() {
            cur.cancelled |= kind == UserEntry::Interrupt;
            let human = member(e.permission_decision, "source").is_some_and(|s| s == "user");
            let results = blocks.iter().flatten().filter(|b| b.kind.str().as_deref() == Some("tool_result"));
            let mut ids: Vec<Cow<str>> = e.source_tool_use_id.str().filter(|id| !id.is_empty()).into_iter().collect();
            ids.extend(results.filter_map(|b| b.tool_use_id.str()));
            for (i, id) in ids.iter().enumerate() {
                if !ids[..i].contains(id) {
                    cur.activity.end_tool(id, ts, None, human);
                }
            }
            if human {
                // When the question was asked is not recorded.
                cur.activity.mark_incomplete();
            }
            if let Some(id) = text(member(e.tool_use_result, "agentId").as_ref())
                && !cur.agent_ids.contains(&id)
            {
                cur.agent_ids.push(id);
            }
            cur.last_line = line;
            cur.last_other_ts = ts.or(cur.last_other_ts);
        }
        self.last_ts = ts.or(self.last_ts);
    }

    fn assistant(&mut self, line: i64, offset: u64, e: &Entry, ts: Option<i64>) {
        let Some(m) = &e.message else { return };
        if self.segments.is_empty() {
            self.open(line, offset, e.uuid.str().map(|s| s.into_owned()), ts);
        }
        let before = self.last_ts;
        self.last_ts = ts.or(self.last_ts);
        let cur = self.segments.last_mut().expect("opened above");
        cur.last_line = line;
        let model = m.model.str().filter(|s| !s.is_empty());
        if model.as_deref() == Some("<synthetic>") || e.is_api_error_message.is_true() {
            cur.errored = true;
            return;
        }
        // Only tools already pending before this response can obscure its start.
        let prev_ts = if cur.activity.pending() { None } else { before };
        if m.content.0.is_some_and(|raw| raw.contains("tool_use")) {
            for block in blocks(m.content).iter().flatten().filter(|b| b.kind.str().as_deref() == Some("tool_use")) {
                let human = matches!(block.name.str().as_deref(), Some("AskUserQuestion" | "ExitPlanMode"));
                if let Some(id) = block.id.str() {
                    cur.activity.start_tool(&id, ts, human);
                }
            }
        }
        // A later billed request means the earlier API error was recovered from.
        cur.errored = false;
        let model = model.map(|s| s.into_owned());
        let usage = m.usage.0.filter(|u| *u != "null").map(Box::from);
        let stop_reason = m.stop_reason.str().filter(|s| !s.is_empty()).map(|s| s.into_owned());
        let effort = || e.effort.text().or_else(|| e.per_turn_effort.text()).map(|s| s.to_lowercase());
        let message_id = m.id.str().map(|s| s.into_owned());
        let key = message_id.clone().unwrap_or_else(|| format!("line:{line}"));
        if let Some(&i) = cur.by_key.get(&key) {
            // Each streamed content block repeats the message; the latest snapshot is complete.
            let d = &mut cur.requests[i];
            d.last_ts = ts.or(d.last_ts);
            d.model = model.or(d.model.take());
            d.usage = usage.or(d.usage.take());
            d.stop_reason = stop_reason.or(d.stop_reason.take());
            d.effort = d.effort.take().or_else(effort);
        } else {
            cur.by_key.insert(key, cur.requests.len());
            cur.requests.push(Draft {
                message_id,
                first_line: line,
                start_ts: ts,
                last_ts: ts,
                prev_ts,
                api_start: e.request_ref.str().and_then(|id| cur.api_requests.get(&*id).copied()),
                model,
                usage,
                stop_reason,
                effort: effort(),
                sidechain: e.is_sidechain.is_true(),
            });
        }
    }
}

// ---------------------------------------------------------------------------------------------
// File scan
// ---------------------------------------------------------------------------------------------

fn digest_at(file: &mut File, offset: u64, limit: u64) -> Option<String> {
    let mut buf = Vec::new();
    // Include the preceding newline so a shifted file cannot match by accident.
    let start = offset.saturating_sub(1);
    file.seek(SeekFrom::Start(start)).ok()?;
    file.take((limit - start.min(limit)).min(DIGEST_LEN)).read_to_end(&mut buf).ok()?;
    Some(sha256_hex(&buf)[..16].to_owned())
}

fn scan_file(ctx: &Ctx, path: &Path, kind: &Kind, session_id: &str, inherited: &Inherited) -> FileScan {
    let key = match kind {
        Kind::Main => session_id.to_owned(),
        Kind::Subagent { id, .. } => format!("{session_id}:agent:{id}"),
    };
    let Ok(mut file) = File::open(path) else { return FileScan::default() };
    let Ok(meta) = file.metadata() else { return FileScan::default() };
    let mut state = FileState::stat(&meta);
    let previous = ctx.previous(path, HARNESS, &key);
    if let Some(prev) = previous.filter(|_| ctx.unchanged(path, &state, HARNESS, &key)) {
        let resume = prev.resume.clone().unwrap_or_default();
        return FileScan { links: resume.links, cwd: resume.cwd, version: resume.version, ..Default::default() };
    }

    // Transcripts are append-only, so everything before the last turn is already accounted for.
    let resume = previous
        .filter(|p| p.ino == state.ino && p.size <= state.size)
        .and_then(|p| Some((p.resume.clone()?, p.size)))
        .filter(|(r, old_size)| digest_at(&mut file, r.offset, *old_size).as_ref() == Some(&r.digest))
        .map(|(r, _)| r)
        .unwrap_or_default();
    if file.seek(SeekFrom::Start(resume.offset)).is_err() {
        return FileScan::default();
    }

    let mut seg = Segmenter {
        session_id,
        subagent: matches!(kind, Kind::Subagent { .. }),
        segments: Vec::new(),
        last_ts: resume.last_ts,
        cwd: resume.cwd,
        version: resume.version,
        entries: 0,
    };
    let read = for_each_line(&file, |i, offset, line| {
        let mut _owned;
        if let Some(entry) = parse_line!(Entry, line, _owned) {
            seg.feed((resume.line + i) as i64, resume.offset + offset, &entry);
        }
    });
    // A read error must not look like a shorter transcript.
    if read.is_err() {
        return FileScan::default();
    }

    let prefix = &key;
    let turn_id = |s: &Segment| match &s.anchor_uuid {
        Some(uuid) => format!("{prefix}:{uuid}"),
        None => format!("{prefix}:line:{}", s.anchor_line),
    };
    let mut links = resume.links;
    for s in &seg.segments {
        for agent in &s.agent_ids {
            links.insert(agent.clone(), turn_id(s));
        }
    }

    let cwd = seg.cwd.clone().or_else(|| inherited.cwd.clone());
    let version = seg.version.clone().or_else(|| inherited.version.clone());
    let build = Build {
        session_id,
        prefix,
        kind,
        project_key: cwd.as_deref().and_then(|c| project_key(&[], Some(c))),
        version: version.clone(),
    };
    let after = ctx.after(HARNESS, &key);
    let (mut turns, mut highest) = (Vec::new(), None);
    for (i, s) in seg.segments.iter().enumerate() {
        let settled = s.settled();
        if i + 1 == seg.segments.len() && !settled {
            break;
        }
        let fresh: Vec<&Draft> = s.requests.iter().filter(|r| r.first_line > after).collect();
        if (!fresh.is_empty() || settled) && s.last_line > after {
            highest = highest.max(Some(s.last_line));
        }
        if !fresh.is_empty() {
            turns.push(build.turn(s, &fresh, turn_id(s), after));
        }
    }

    state.cursor = ctx.stored_cursor(HARNESS, &key).max(highest.unwrap_or(-1));
    let (offset, line, last_ts) = match seg.segments.last() {
        Some(s) => (s.anchor_offset, s.anchor_line as usize, s.ts_before),
        None => (0, 0, None),
    };
    state.resume = digest_at(&mut file, offset, state.size).map(|digest| Resume {
        offset,
        line,
        digest,
        last_ts,
        cwd: seg.cwd,
        version: seg.version,
        links: links.clone(),
    });
    FileScan { scanned: true, turns, highest, links, cwd, version, state: Some(state) }
}

struct Build<'a> {
    session_id: &'a str,
    prefix: &'a str,
    kind: &'a Kind,
    project_key: Option<String>,
    version: Option<String>,
}

impl Build<'_> {
    fn turn(&self, s: &Segment, fresh: &[&Draft], base_id: String, after: i64) -> Turn {
        let (first, last) = (fresh[0], fresh[fresh.len() - 1]);
        let continuation = s.requests.iter().any(|r| r.first_line <= after);
        let started_at = if continuation { first.api_start.or(first.prev_ts).or(first.start_ts) } else { s.started_at };
        let ended_at = s.end_ts.max(last.last_ts).max(s.last_other_ts);
        let mut activity = s.activity.clone();
        for d in fresh {
            let line = d.first_line.to_string();
            let branch = d.message_id.as_deref().unwrap_or(&line);
            activity.work(d.api_start.or(d.start_ts), d.last_ts, branch);
            if d.api_start.is_none() {
                let request_start = d.started_at();
                if request_start != d.start_ts {
                    activity.estimate(request_start, d.start_ts, branch);
                } else if elapsed(request_start, d.last_ts) == 0 {
                    activity.mark_incomplete();
                }
            }
        }
        let (duration_ms, duration_source) = activity.duration(started_at, ended_at);
        let status = if s.cancelled {
            "cancelled"
        } else if s.errored {
            "error"
        } else {
            "completed"
        };
        let mut tags = Map::new();
        let (agent, parent) = match self.kind {
            Kind::Main => (None, None),
            Kind::Subagent { id, parent_turn_id, .. } => (Some(id.as_str()), parent_turn_id.clone()),
        };
        tag(&mut tags, "agentId", agent);
        Turn {
            session_id: self.session_id.to_owned(),
            turn_id: if continuation { format!("{base_id}:cont:{}", first.first_line) } else { base_id },
            parent_turn_id: parent,
            harness: HARNESS.into(),
            harness_version: self.version.clone(),
            project_key: self.project_key.clone(),
            status: Some(status.into()),
            started_at: started_at.map(to_iso),
            ended_at: ended_at.map(to_iso).unwrap_or_default(),
            duration_ms,
            duration_source,
            requests: fresh.iter().enumerate().map(|(i, d)| self.request(d, i as u64)).collect(),
            tags,
            ..Default::default()
        }
    }

    fn request(&self, d: &Draft, sequence: u64) -> Request {
        let usage: Value = d.usage.as_deref().and_then(|u| serde_json::from_str(u).ok()).unwrap_or_default();
        let model = normalize_model(d.model.as_deref().unwrap_or("unknown"), None, d.effort.as_deref());
        let started_at = d.started_at();
        let (kind, role) = match self.kind {
            Kind::Subagent { id, .. } if id.starts_with("acompact") => ("compact", None),
            Kind::Subagent { role, .. } => ("subagent", role.clone()),
            Kind::Main if d.sidechain => ("subagent", None),
            Kind::Main => ("main", None),
        };
        let mut tags = Map::new();
        tag(&mut tags, "serviceTier", usage["service_tier"].as_str());
        tag(&mut tags, "speed", usage["speed"].as_str());
        Request {
            request_id: Some(match &d.message_id {
                Some(id) => format!("{}:{id}", self.session_id),
                None => format!("{}:line:{}", self.prefix, d.first_line),
            }),
            sequence: Some(sequence),
            model: model.model,
            provider: model.provider,
            kind: kind.into(),
            subagent_role: role,
            reasoning_effort: model.effort,
            status: Some("ok".into()),
            stop_reason: d.stop_reason.as_deref().map(|s| {
                let known = matches!(s, "end_turn" | "tool_use" | "max_tokens" | "stop_sequence");
                if known { s } else { "other" }.to_owned()
            }),
            streaming: Some(true),
            started_at: started_at.map(to_iso),
            duration_ms: elapsed(started_at, d.last_ts) as u64,
            usage: map_usage(&usage),
            tags,
            ..Default::default()
        }
    }
}

/// Anthropic `input_tokens` already excludes cache reads and writes.
fn map_usage(u: &Value) -> Usage {
    let output = count(u.get("output_tokens"));
    let written = count(u.get("cache_creation_input_tokens"));
    let tiers = &u["cache_creation"];
    let mut m5 = count(tiers.get("ephemeral_5m_input_tokens"));
    let h1 = count(tiers.get("ephemeral_1h_input_tokens"));
    // An unattributed remainder uses Anthropic's default 5-minute TTL.
    m5 += written.saturating_sub(m5 + h1);
    let reasoning = count(u["output_tokens_details"].get("thinking_tokens")).min(output);
    Usage {
        input_tokens: count(u.get("input_tokens")),
        output_tokens: output,
        cache_read_tokens: Some(count(u.get("cache_read_input_tokens"))),
        cache_write_tokens: Some(m5 + h1),
        cache_write_tiers: [(300, m5), (3600, h1)]
            .into_iter()
            .filter(|(_, tokens)| *tokens > 0)
            .map(|(ttl_seconds, tokens)| CacheWriteTier { ttl_seconds, tokens })
            .collect(),
        reasoning_tokens: (reasoning > 0).then_some(reasoning),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{commit, ctx};
    use super::*;
    use std::io::Write;

    fn user(uuid: &str, sec: u32) -> String {
        format!(
            r#"{{"type":"user","uuid":"{uuid}","sessionId":"s","cwd":"/nope/proj","version":"2.0.0","timestamp":"2026-01-01T00:00:{sec:02}.000Z","message":{{"role":"user","content":"hi"}}}}"#
        ) + "\n"
    }

    fn assistant(id: &str, sec: u32, stop: &str) -> String {
        format!(
            r#"{{"type":"assistant","sessionId":"s","timestamp":"2026-01-01T00:00:{sec:02}.000Z","message":{{"id":"{id}","model":"claude-x","stop_reason":{stop},"content":[],"usage":{{"input_tokens":1,"output_tokens":2,"cache_creation_input_tokens":3}}}}}}"#
        ) + "\n"
    }

    fn append(path: &Path, lines: &[String]) {
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
        f.write_all(lines.concat().as_bytes()).unwrap();
    }

    fn setup() -> (tempfile::TempDir, Session) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        (dir, Session { id: "s".into(), path, subagents: vec![] })
    }

    #[test]
    fn resumes_from_the_last_turn() {
        let (_dir, s) = setup();
        let mut ctx = ctx();
        append(
            &s.path,
            &[
                user("u1", 1),
                assistant("a", 2, "\"tool_use\""),
                assistant("a", 3, "\"end_turn\""),
                user("u2", 4),
                assistant("b", 5, "null"),
            ],
        );
        let out = scan(&s, &ctx);
        assert_eq!(out.turns.iter().map(|t| t.turn_id.as_str()).collect::<Vec<_>>(), ["s:u1"]);
        assert_eq!((out.turns[0].duration_ms, out.turns[0].requests.len()), (2000, 1));
        assert_eq!(out.turns[0].requests[0].usage.cache_write_tiers, [CacheWriteTier { ttl_seconds: 300, tokens: 3 }]);
        assert_eq!(out.files[0].1.resume.as_ref().unwrap().line, 3);
        commit(&mut ctx, HARNESS, &out);

        append(&s.path, &[assistant("b", 6, "\"end_turn\"")]);
        let out = scan(&s, &ctx);
        // Identical to what a scan from the start would report for this turn.
        ctx.include_reported = true;
        let full = scan(&s, &ctx);
        ctx.include_reported = false;
        assert_eq!(out.turns, full.turns[1..]);
        assert_eq!(out.turns[0].turn_id, "s:u2");
        commit(&mut ctx, HARNESS, &out);

        let out = scan(&s, &ctx);
        assert_eq!((out.unchanged, out.turns.len()), (1, 0));
    }

    #[test]
    fn work_added_to_a_reported_turn_becomes_a_continuation() {
        let (_dir, s) = setup();
        let mut ctx = ctx();
        append(&s.path, &[user("u1", 1), assistant("a", 2, "\"end_turn\"")]);
        let out = scan(&s, &ctx);
        commit(&mut ctx, HARNESS, &out);
        append(&s.path, &[assistant("b", 3, "\"end_turn\"")]);
        let out = scan(&s, &ctx);
        assert_eq!(out.turns[0].turn_id, "s:u1:cont:2");
        assert_eq!(out.turns[0].requests.len(), 1);
    }

    #[test]
    fn rewritten_file_and_lost_cursor_force_a_full_scan() {
        let (_dir, s) = setup();
        let mut ctx = ctx();
        append(
            &s.path,
            &[user("u1", 1), assistant("a", 2, "\"end_turn\""), user("u2", 3), assistant("b", 4, "\"end_turn\"")],
        );
        let out = scan(&s, &ctx);
        commit(&mut ctx, HARNESS, &out);

        ctx.cursors.clear();
        assert_eq!(scan(&s, &ctx).turns.len(), 2);

        // Same inode, longer content, different bytes at the resume offset.
        std::fs::write(
            &s.path,
            [
                user("v1-longer", 1),
                assistant("c", 2, "\"end_turn\""),
                user("v2", 3),
                assistant("d", 4, "\"end_turn\""),
                user("v3", 5),
                assistant("e", 6, "\"end_turn\""),
            ]
            .concat(),
        )
        .unwrap();
        commit(&mut ctx, HARNESS, &out);
        let out = scan(&s, &ctx);
        assert_eq!(out.turns.last().unwrap().turn_id, "s:v3");
        assert!(out.files[0].1.resume.as_ref().unwrap().line == 4);
    }

    #[test]
    fn waiting_for_an_answer_is_not_work() {
        let (_dir, s) = setup();
        let ask = r#"[{"type":"tool_use","id":"q","name":"AskUserQuestion"}]"#;
        let answer = r#"{"type":"user","sessionId":"s","timestamp":"2026-01-01T00:00:50.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"q"}]}}"#;
        let asked = [user("u1", 1), assistant("a", 3, "\"tool_use\"").replace("[]", ask)];
        append(&s.path, &asked);
        let out = scan(&s, &ctx());
        assert!(out.turns.is_empty());
        append(&s.path, &[format!("{answer}\n"), assistant("b", 52, "null"), assistant("b", 53, "\"end_turn\"")]);
        let t = &scan(&s, &ctx()).turns[0];
        assert_eq!((t.duration_ms, t.duration_source), (5000, "estimated"));
        assert_eq!(t.requests.iter().map(|r| r.duration_ms).collect::<Vec<_>>(), [2000, 3000]);
    }

    #[test]
    fn links_subagents_to_the_launching_turn() {
        let (dir, mut s) = setup();
        let sub = dir.path().join("agent-x1.jsonl");
        append(&sub, &[user("p", 2).replace("\"s\"", "\"other\""), assistant("sa", 3, "\"end_turn\"")]);
        std::fs::write(dir.path().join("agent-x1.meta.json"), r#"{"agentType":"Explore"}"#).unwrap();
        s.subagents.push(sub);
        let result = r#"{"type":"user","sessionId":"s","timestamp":"2026-01-01T00:00:04.000Z","toolUseResult":{"agentId":"x1"},"message":{"content":[{"type":"tool_result"}]}}"#;
        append(
            &s.path,
            &[
                user("u1", 1),
                assistant("a", 2, "\"tool_use\""),
                format!("{result}\n"),
                assistant("b", 5, "\"end_turn\""),
            ],
        );
        let out = scan(&s, &ctx());
        let sub = &out.turns[1];
        assert_eq!((sub.turn_id.as_str(), sub.parent_turn_id.as_deref()), ("s:agent:x1:p", Some("s:u1")));
        assert_eq!(
            (sub.requests[0].kind.as_str(), sub.requests[0].subagent_role.as_deref()),
            ("subagent", Some("Explore"))
        );
        assert_eq!(out.cursors[1].key, "s:agent:x1");
    }

    #[test]
    fn skips_subagents_linked_from_another_session() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("projects/p");
        let (old, new) = (project.join("old/subagents"), project.join("new/subagents"));
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&new).unwrap();
        append(&old.join("agent-x.jsonl"), &[user("p", 1), assistant("a", 2, "\"end_turn\"")]);
        std::os::unix::fs::symlink(old.join("agent-x.jsonl"), new.join("agent-x.jsonl")).unwrap();
        for id in ["old", "new"] {
            append(&project.join(format!("{id}.jsonl")), &[user("u", 1)]);
        }
        let ctx = Ctx { data_dir: Some(dir.path().join("projects")), ..ctx() };
        let turns: usize = discover(&ctx).iter().map(|u| super::super::run(u, &ctx).turns.len()).sum();
        assert_eq!(turns, 1);
    }

    #[test]
    fn classifies_user_entries() {
        let kind = |line: &str| {
            let e: Entry = serde_json::from_str(line).unwrap();
            classify_user(&e, e.message.as_ref().and_then(|m| blocks(m.content)).as_deref())
        };
        assert!(kind(r#"{"message":{"content":[{"type":"text","text":"go"}]}}"#) == UserEntry::Prompt);
        assert!(kind(r#"{"message":{"content":[{"type":"image"}]}}"#) == UserEntry::Prompt);
        assert!(kind(r#"{"message":{"content":[{"type":"text","text":" "}]}}"#) == UserEntry::Other);
        assert!(kind(r#"{"message":{"content":"[Request interrupted by user]"}}"#) == UserEntry::Interrupt);
        assert!(kind(r#"{"toolUseResult":null,"message":{"content":"x"}}"#) == UserEntry::Other);
        assert!(kind(r#"{"isMeta":true,"message":{"content":"x"}}"#) == UserEntry::Other);
    }
}
