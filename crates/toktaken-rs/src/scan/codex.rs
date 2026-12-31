//! Codex: `~/.codex/{sessions,archived_sessions}/**/*.jsonl[.zst]`.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Map, Value};

use super::{BinaryVersion, Ctx, Job, Output, Unit, round, stat, walk};
use crate::activity::{Activity, elapsed, estimate_gap};
use crate::jsonl::{Raw, count, for_each_line, number, parse_line, text};
use crate::model::{Request, Turn, Usage, tag};
use crate::normalize::{normalize_model, project_key};
use crate::store::FileState;
use crate::time::{parse_iso, to_iso};

const HARNESS: &str = "codex";
static VERSION: BinaryVersion = BinaryVersion::new("codex", false);

pub struct Rollout {
    path: PathBuf,
    session_id: String,
    unchanged: bool,
}

fn is_rollout(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.ends_with(".jsonl") || name.ends_with(".jsonl.zst")
}

fn is_compressed(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("zst"))
}

pub fn discover(ctx: &Ctx) -> Vec<Unit> {
    let roots = match &ctx.data_dir {
        Some(dir) => vec![dir.clone()],
        None => ["sessions", "archived_sessions"].map(|s| ctx.root("CODEX_HOME", &[".codex"], s)).to_vec(),
    };
    let mut files: Vec<PathBuf> = roots.iter().flat_map(|r| walk(r, is_rollout)).collect();
    // The same session can exist live, archived and compressed; prefer them in that order.
    files.sort_by_key(|p| is_compressed(p));

    let mut seen = HashSet::new();
    let mut units = Vec::new();
    for path in files {
        let Some(now) = stat(&path).filter(|s| !ctx.before_since(s)) else { continue };
        let inferred = id_from_filename(&path);
        if !ctx.wants_session(&inferred) {
            continue;
        }
        let known = path.to_str().and_then(|p| ctx.state.get(p)).filter(|s| s.same_file(&now));
        let session_id = known.and_then(|s| s.session.clone()).or_else(|| id_from_header(&path)).unwrap_or(inferred);
        if !ctx.wants_session(&session_id) || !seen.insert(session_id.clone()) {
            continue;
        }
        let unchanged = ctx.unchanged(&path, &now, HARNESS, &session_id);
        // Compressed rollouts expand several times over.
        let size = if is_compressed(&path) { now.size * 8 } else { now.size };
        units.push(Unit { harness: HARNESS, size, job: Job::Codex(Rollout { path, session_id, unchanged }) });
    }
    units
}

fn id_from_filename(path: &Path) -> String {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let base = name.trim_end_matches(".zst").trim_end_matches(".jsonl");
    let uuid = base.len().checked_sub(36).and_then(|i| base.get(i..)).filter(|u| {
        u.bytes().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == b'-' } else { c.is_ascii_hexdigit() })
    });
    uuid.unwrap_or(base).to_owned()
}

fn open(path: &Path) -> io::Result<Box<dyn Read>> {
    let file = File::open(path)?;
    if is_compressed(path) { Ok(Box::new(zstd::Decoder::new(file)?)) } else { Ok(Box::new(file)) }
}

fn id_from_header(path: &Path) -> Option<String> {
    let mut reader = io::BufReader::with_capacity(64 << 10, open(path).ok()?);
    let mut line = Vec::new();
    let mut parsed = 0;
    while parsed < 5 {
        line.clear();
        if io::BufRead::read_until(&mut reader, b'\n', &mut line).ok()? == 0 {
            return None;
        }
        let mut _owned;
        let Some(e) = parse_line!(Entry, &line, _owned) else { continue };
        parsed += 1;
        if e.kind.str().as_deref() == Some("session_meta")
            && let Some(p) = object(e.payload)
        {
            return text(p.get("id")).or_else(|| text(p.get("session_id")));
        }
    }
    None
}

#[derive(Deserialize)]
struct Entry<'a> {
    #[serde(borrow, default)]
    timestamp: Raw<'a>,
    #[serde(borrow, default, rename = "type")]
    kind: Raw<'a>,
    #[serde(borrow, default)]
    payload: Raw<'a>,
}

fn object(raw: Raw) -> Option<Value> {
    serde_json::from_str(raw.0.filter(|r| r.starts_with('{'))?).ok()
}

/// The parts of a rollout that matter for accounting, in file order.
enum Event {
    TurnContext(Value),
    Started(Value),
    Completed(Value),
    Aborted(Value),
    TokenCount(Value),
    Usage(Value),
    /// A tool call or its result, as exchanged with the model.
    Item(String, Item),
    /// Any other message of the named or the running turn.
    Message(Option<String>, Option<Observation>),
    /// Any other line; only extends the running turn.
    Other,
}

#[derive(Clone, Copy, PartialEq)]
enum Item {
    Call { human: bool },
    Output,
    Other,
}

/// What an event says about when the turn was working or waiting.
struct Observation {
    kind: Observed,
    call_id: Option<String>,
    /// The model was producing output, so the next request does not start here.
    inference: bool,
}

enum Observed {
    Work(i64, i64),
    Pause,
    Begin,
    End,
    Nothing,
}

#[derive(Deserialize)]
struct Payload<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Raw<'a>,
    #[serde(borrow, default)]
    turn_id: Raw<'a>,
    #[serde(borrow, default)]
    call_id: Raw<'a>,
    #[serde(borrow, default)]
    name: Raw<'a>,
    #[serde(borrow, default)]
    item: Raw<'a>,
    #[serde(borrow, default)]
    started_at_ms: Raw<'a>,
    #[serde(borrow, default)]
    completed_at_ms: Raw<'a>,
}

impl<'a> Payload<'a> {
    fn parse(raw: Raw<'a>) -> Option<Self> {
        serde_json::from_str(raw.0.filter(|r| r.starts_with('{'))?).ok()
    }

    fn observe(&self) -> Option<Observation> {
        let mut call_id = self.call_id.text();
        let mut inference = false;
        let kind = match self.kind.str()?.as_ref() {
            "item_completed" => {
                #[derive(Deserialize)]
                struct Completed<'a> {
                    #[serde(borrow, default, rename = "type")]
                    kind: Raw<'a>,
                    #[serde(borrow, default)]
                    call_id: Raw<'a>,
                    #[serde(borrow, default)]
                    id: Raw<'a>,
                }
                let item = self.item.0.and_then(|raw| serde_json::from_str::<Completed>(raw).ok());
                let kind = item.as_ref().and_then(|i| i.kind.str()).unwrap_or_default();
                call_id = call_id.or_else(|| item.as_ref()?.call_id.text().or_else(|| item.as_ref()?.id.text()));
                inference = matches!(&*kind, "Reasoning" | "AgentMessage");
                let active = inference
                    || matches!(
                        &*kind,
                        "CommandExecution"
                            | "McpToolCall"
                            | "FileChange"
                            | "ImageView"
                            | "ContextCompaction"
                            | "WebSearch"
                            | "CollabAgentToolCall"
                    );
                match self.started_at_ms.num().zip(self.completed_at_ms.num()) {
                    Some((from, to)) if active => Observed::Work(from as i64, to as i64),
                    _ => Observed::Nothing,
                }
            }
            "exec_approval_request" | "apply_patch_approval_request" | "request_permissions" | "request_user_input" => {
                Observed::Pause
            }
            "exec_command_begin" | "patch_apply_begin" | "mcp_tool_call_begin" => Observed::Begin,
            "exec_command_end" | "patch_apply_end" | "mcp_tool_call_end" => Observed::End,
            _ => return None,
        };
        Some(Observation { kind, call_id, inference })
    }
}

impl Observation {
    fn apply(&self, activity: &mut Activity, at: Option<i64>) {
        let id = self.call_id.as_deref();
        match (&self.kind, id) {
            (Observed::Work(from, to), _) => activity.work(Some(*from), Some(*to), id.unwrap_or_default()),
            (Observed::Pause, _) => activity.pause(at, id),
            (Observed::Begin, Some(id)) => {
                activity.resume_if_paused(at, id);
                activity.start_tool(id, at, false);
            }
            (Observed::End, Some(id)) => activity.end_tool(id, at, None, false),
            _ => {}
        }
    }
}

struct Line {
    index: i64,
    ts: Option<i64>,
    event: Event,
}

struct Parsed {
    lines: Vec<Line>,
    meta: Option<Value>,
    any: bool,
}

fn parse(path: &Path) -> io::Result<Parsed> {
    let mut p = Parsed { lines: Vec::new(), meta: None, any: false };
    for_each_line(open(path)?, |index, _, line| {
        let mut _owned;
        let Some(e) = parse_line!(Entry, line, _owned) else { return };
        p.any = true;
        let ts = e.timestamp.str().and_then(|t| parse_iso(&t));
        let payload = || object(e.payload);
        let event = match e.kind.str().as_deref() {
            Some("session_meta") => {
                if p.meta.is_none() {
                    p.meta = payload();
                }
                None
            }
            Some("turn_context") => payload().map(Event::TurnContext),
            Some("token_usage_record") => payload().map(Event::Usage),
            Some("response_item") if e.payload.0.is_some_and(|raw| raw.contains("\"call_id\"")) => {
                Payload::parse(e.payload).and_then(|item| {
                    let kind = match item.kind.str().as_deref() {
                        Some("function_call" | "custom_tool_call") => {
                            let name = item.name.str();
                            Item::Call {
                                human: matches!(name.as_deref(), Some("request_user_input" | "request_permissions")),
                            }
                        }
                        Some("function_call_output" | "custom_tool_call_output") => Item::Output,
                        _ => Item::Other,
                    };
                    Some(Event::Item(item.call_id.str()?.into_owned(), kind))
                })
            }
            Some("event_msg") => {
                Payload::parse(e.payload).and_then(|msg| match msg.kind.str().as_deref().map(str::trim) {
                    Some("task_started") => payload().map(Event::Started),
                    Some("task_complete") => payload().map(Event::Completed),
                    Some("turn_aborted") => payload().map(Event::Aborted),
                    Some("token_count") => payload().map(Event::TokenCount),
                    _ => {
                        let turn_id = msg.turn_id.str().filter(|id| !id.is_empty()).map(|id| id.into_owned());
                        Some(Event::Message(turn_id, msg.observe()))
                    }
                })
            }
            _ => None,
        }
        .unwrap_or(Event::Other);
        let index = index as i64;
        // Lines that only extend a turn come in long runs, of which the last one is enough.
        if let Some(last) = p.lines.last_mut() {
            let same = match (&last.event, &event) {
                (Event::Other, Event::Other) => true,
                (Event::Message(a, None), Event::Message(b, None)) => a == b,
                _ => false,
            };
            if same {
                last.index = index;
                return;
            }
        }
        p.lines.push(Line { index, ts, event });
    })?;
    Ok(p)
}

// ---------------------------------------------------------------------------------------------
// Session metadata
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct Meta {
    session_id: Option<String>,
    app: bool,
    cli_version: Option<String>,
    cwd: Option<String>,
    workspace_roots: Vec<String>,
    originator: Option<String>,
    source: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    subagent: bool,
    role: Option<String>,
    parent_thread: Option<String>,
}

fn strings(v: Option<&Value>) -> Vec<String> {
    let items = v.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    items.iter().filter_map(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_owned).collect()
}

fn read_meta(p: &Value) -> Meta {
    let originator = text(p.get("originator"));
    let source = p.get("source").and_then(Value::as_str).map(|s| s.trim().to_owned());
    let mut roots = strings(p.get("runtime_workspace_roots"));
    roots.extend(strings(p.get("workspace_roots")));
    let mut meta = Meta {
        session_id: text(p.get("id")).or_else(|| text(p.get("session_id"))),
        app: is_app(source.as_deref(), originator.as_deref()),
        cli_version: text(p.get("cli_version")),
        cwd: text(p.get("cwd")),
        workspace_roots: roots,
        originator,
        source,
        provider: text(p.get("model_provider")).map(|s| s.to_lowercase()).filter(|s| {
            matches!(
                s.as_str(),
                "openai"
                    | "anthropic"
                    | "google"
                    | "deepseek"
                    | "azure"
                    | "bedrock"
                    | "openrouter"
                    | "xai"
                    | "mistral"
                    | "moonshot"
                    | "alibaba"
                    | "zhipu"
                    | "minimax"
            )
        }),
        model: text(p.get("model")),
        ..Default::default()
    };
    match &p["source"]["subagent"] {
        Value::String(s) if !s.trim().is_empty() => {
            meta.subagent = true;
            meta.role = Some(s.trim().to_owned());
        }
        sub @ Value::Object(_) => {
            let spawn = if sub["thread_spawn"].is_object() { &sub["thread_spawn"] } else { sub };
            let first = |keys: &[&str]| keys.iter().find_map(|k| text(spawn.get(k)));
            meta.subagent = true;
            meta.role = first(&["agent_role", "agent_nickname", "role"]);
            meta.parent_thread = first(&["parent_thread_id", "parent_session_id"]);
        }
        _ => {}
    }
    if meta.subagent {
        meta.source = Some("subagent".into());
    }
    meta
}

/// Desktop app, IDE extensions and the app server, as opposed to the terminal CLI.
fn is_app(source: Option<&str>, originator: Option<&str>) -> bool {
    const HINTS: [&str; 11] = [
        "desktop",
        "vscode",
        "codex_app",
        "codex-app",
        "app-server",
        "app_server",
        "t3 code",
        "t3-code",
        "cursor",
        "windsurf",
        "ide",
    ];
    source.is_some_and(|s| {
        matches!(s.to_lowercase().as_str(), "vscode" | "app" | "desktop" | "ide" | "gui" | "app-server" | "app_server")
    }) || originator.map(str::to_lowercase).is_some_and(|o| HINTS.iter().any(|h| o.contains(h)))
}

// ---------------------------------------------------------------------------------------------
// Turn segmentation
// ---------------------------------------------------------------------------------------------

struct Draft {
    line: i64,
    response_id: Option<String>,
    /// When the model finished: at its first tool call, or else when usage was recorded.
    ts: Option<i64>,
    /// End of the previous request or tool call in this turn.
    boundary: Option<i64>,
    model: Option<String>,
    effort: Option<String>,
    usage: Value,
}

struct Segment {
    id: String,
    root_id: Option<String>,
    last_line: i64,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    activity: Activity,
    last_activity: Option<i64>,
    ttft_ms: Option<i64>,
    settled: bool,
    status: &'static str,
    cwd: Option<String>,
    roots: Vec<String>,
    model: Option<String>,
    effort: Option<String>,
    /// First tool call since the last request was recorded.
    dispatched: Option<i64>,
    boundary: Option<i64>,
    requests: Vec<Draft>,
    responses: HashSet<String>,
}

#[derive(Default)]
struct Segmenter {
    segments: Vec<Segment>,
    by_id: HashMap<String, usize>,
    active: Option<usize>,
    model: Option<String>,
    effort: Option<String>,
    cwd: Option<String>,
    roots: Vec<String>,
    fingerprint: Option<[u64; 6]>,
}

fn epoch(v: Option<&Value>) -> Option<i64> {
    let n = number(v).filter(|n| *n > 0.0)?;
    Some(if n > 1e12 { n as i64 } else { (n * 1000.0) as i64 })
}

fn millis(v: Option<&Value>) -> Option<i64> {
    number(v).filter(|n| *n >= 0.0).map(round)
}

const USAGE_KEYS: [&str; 6] = [
    "input_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
];

fn has_tokens(u: &Value) -> bool {
    USAGE_KEYS.iter().any(|k| *k != "reasoning_output_tokens" && number(u.get(k)).is_some_and(|n| n > 0.0))
}

impl Segmenter {
    fn turn(&mut self, id: String, line: i64, ts: Option<i64>, root_id: Option<String>) -> usize {
        if let Some(&i) = self.by_id.get(&id) {
            let s = &mut self.segments[i];
            s.last_line = s.last_line.max(line);
            s.root_id = s.root_id.take().or(root_id);
            return i;
        }
        let i = self.segments.len();
        self.by_id.insert(id.clone(), i);
        self.segments.push(Segment {
            id,
            root_id,
            last_line: line,
            started_at: ts,
            ended_at: None,
            activity: Activity::default(),
            last_activity: None,
            ttft_ms: None,
            settled: false,
            status: "completed",
            cwd: self.cwd.clone(),
            roots: self.roots.clone(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            dispatched: None,
            boundary: ts,
            requests: Vec::new(),
            responses: HashSet::new(),
        });
        i
    }

    fn touch(&mut self, line: i64) {
        if let Some(i) = self.active {
            let s = &mut self.segments[i];
            s.last_line = s.last_line.max(line);
        }
    }

    fn feed(&mut self, l: Line, explicit: bool) {
        let Line { index, ts, event } = l;
        match event {
            Event::Other => self.touch(index),
            Event::Item(id, item) => {
                self.touch(index);
                let Some(s) = self.active.map(|i| &mut self.segments[i]).filter(|s| !s.settled) else { return };
                match item {
                    Item::Call { human } => {
                        // A call is often recorded before the usage of the response containing it.
                        // The response ends here, before any approval or tool runs.
                        if !s.activity.pending() {
                            s.dispatched = ts;
                        }
                        s.activity.start_tool(&id, ts, human);
                    }
                    Item::Output => {
                        s.activity.end_tool(&id, ts, None, false);
                        s.dispatched = None;
                        s.boundary = ts;
                    }
                    Item::Other => {}
                }
                s.last_activity = ts;
            }
            Event::Message(turn_id, observed) => {
                let i = turn_id.map_or(self.active, |id| self.by_id.get(&id).copied());
                let Some(s) = i.map(|i| &mut self.segments[i]).filter(|s| !s.settled) else { return };
                s.last_line = s.last_line.max(index);
                if let Some(o) = observed {
                    o.apply(&mut s.activity, ts);
                    if s.dispatched.is_none() && !o.inference {
                        s.boundary = ts;
                    }
                    s.last_activity = ts;
                }
            }
            Event::TurnContext(p) => {
                let settings = &p["collaboration_mode"]["settings"];
                let model = text(p.get("model")).or_else(|| text(settings.get("model")));
                let effort =
                    text(p.get("effort")).or_else(|| text(settings.get("reasoning_effort"))).map(|e| e.to_lowercase());
                let cwd = text(p.get("cwd"));
                let roots = strings(p.get("workspace_roots"));
                self.model = model.clone().or(self.model.take());
                self.effort = effort.clone().or(self.effort.take());
                self.cwd = cwd.clone().or(self.cwd.take());
                if !roots.is_empty() {
                    self.roots = roots.clone();
                }
                if let Some(id) = text(p.get("turn_id")) {
                    let i = self.turn(id, index, ts, text(p.get("root_turn_id")));
                    let s = &mut self.segments[i];
                    s.model = model.or(s.model.take());
                    s.effort = effort.or(s.effort.take());
                    s.cwd = cwd.or(s.cwd.take());
                    if !roots.is_empty() {
                        s.roots = roots;
                    }
                    s.started_at = s.started_at.or(ts);
                    s.boundary = s.boundary.or(ts);
                    self.active = Some(i);
                }
            }
            Event::Started(p) => {
                let id = text(p.get("turn_id")).unwrap_or_else(|| format!("line:{index}"));
                let started = ts.or_else(|| epoch(p.get("started_at")));
                let i = self.turn(id, index, started, text(p.get("root_turn_id")));
                let s = &mut self.segments[i];
                s.started_at = s.started_at.or(started);
                s.boundary = ts.or(s.boundary);
                self.active = Some(i);
            }
            Event::Completed(p) => self.finish(&p, index, ts, "completed"),
            Event::Aborted(p) => {
                let reason = text(p.get("reason")).map(|r| r.to_lowercase());
                let by_user = matches!(reason.as_deref(), Some("interrupted" | "user" | "cancelled"));
                self.finish(&p, index, ts, if by_user { "cancelled" } else { "error" });
            }
            Event::TokenCount(p) if explicit => {
                let turn_id = p["turn_id"].as_str().filter(|id| !id.is_empty()).map(str::to_owned);
                self.feed(Line { index, ts, event: Event::Message(turn_id, None) }, explicit);
            }
            Event::TokenCount(p) => {
                let last = &p["info"]["last_token_usage"];
                if !has_tokens(last) {
                    return;
                }
                let total = &p["info"]["total_token_usage"];
                if total.is_object() {
                    let fp = USAGE_KEYS.map(|k| number(total.get(k)).unwrap_or(0.0).to_bits());
                    if self.fingerprint.replace(fp) == Some(fp) {
                        return;
                    }
                }
                let i = self.active.unwrap_or_else(|| self.turn(format!("line:{index}"), index, ts, None));
                self.request(i, index, ts, None, None, None, last.clone());
            }
            Event::Usage(p) => {
                if !has_tokens(&p["usage"]) {
                    return;
                }
                let id = text(p.get("turn_id"))
                    .or_else(|| self.active.map(|i| self.segments[i].id.clone()))
                    .unwrap_or_else(|| format!("line:{index}"));
                let i = self.turn(id, index, ts, text(p.get("root_turn_id")));
                let response = text(p.get("response_id"));
                if let Some(r) = &response
                    && !self.segments[i].responses.insert(r.clone())
                {
                    return;
                }
                let effort = text(p.get("effort")).map(|e| e.to_lowercase());
                self.request(i, index, ts, response, text(p.get("model")), effort, p["usage"].clone());
                self.active = Some(i);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn request(
        &mut self,
        i: usize,
        line: i64,
        ts: Option<i64>,
        response_id: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        usage: Value,
    ) {
        let s = &mut self.segments[i];
        let dispatched = s.dispatched.take();
        s.requests.push(Draft {
            line,
            response_id,
            ts: dispatched.or(ts),
            boundary: if dispatched.is_some() || !s.activity.pending() { s.boundary } else { None },
            model: model.or_else(|| s.model.clone()).or_else(|| self.model.clone()),
            effort: effort.or_else(|| s.effort.clone()).or_else(|| self.effort.clone()),
            usage,
        });
        s.last_line = s.last_line.max(line);
        s.boundary = ts.or(s.boundary);
    }

    fn finish(&mut self, p: &Value, line: i64, ts: Option<i64>, status: &'static str) {
        let id = text(p.get("turn_id")).or_else(|| self.active.map(|i| self.segments[i].id.clone()));
        let Some(id) = id else { return };
        let i = self.turn(id, line, ts, text(p.get("root_turn_id")));
        let s = &mut self.segments[i];
        s.settled = true;
        s.status = status;
        s.started_at = s.started_at.or_else(|| epoch(p.get("started_at")));
        s.ended_at = ts.or_else(|| epoch(p.get("completed_at"))).or(s.ended_at);
        if status == "completed" {
            s.ttft_ms = millis(p.get("time_to_first_token_ms")).or(s.ttft_ms);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------------------------

pub fn scan(r: &Rollout, ctx: &Ctx) -> Output {
    let mut out = Output::default();
    if r.unchanged {
        out.unchanged = 1;
        return out;
    }
    let Ok(meta) = std::fs::metadata(&r.path) else { return out };
    let mut state = FileState::stat(&meta);
    let Ok(parsed) = parse(&r.path) else { return out };
    if !parsed.any {
        return out;
    }
    out.scanned = 1;

    let meta = parsed.meta.as_ref().map(read_meta).unwrap_or_default();
    let session_id = meta.session_id.clone().unwrap_or_else(|| r.session_id.clone());
    let explicit = parsed.lines.iter().any(|l| matches!(&l.event, Event::Usage(p) if p["usage"].is_object()));
    let mut seg = Segmenter {
        model: meta.model.clone(),
        cwd: meta.cwd.clone(),
        roots: meta.workspace_roots.clone(),
        ..Default::default()
    };
    for line in parsed.lines {
        seg.feed(line, explicit);
    }

    let after = ctx.after(HARNESS, &r.session_id);
    let version = meta.cli_version.clone().or_else(|| VERSION.get());
    // Compressed rollouts are archives and will not grow any more.
    let running = |s: &Segment| !s.settled && (!is_compressed(&r.path) || s.activity.pending());
    let mut finished = &seg.segments[..];
    let mut limit = i64::MAX;
    if let Some((last, before)) = finished.split_last().filter(|(last, _)| running(last)) {
        // Turns can overlap. The cursor must not pass requests that are still to be reported.
        limit = last.requests.iter().map(|d| d.line).find(|line| *line > after).map_or(limit, |line| line - 1);
        finished = before;
    }
    let mut highest = None;
    for s in finished {
        let fresh: Vec<&Draft> = s.requests.iter().filter(|d| d.line > after && d.line <= limit).collect();
        if (!fresh.is_empty() || s.settled) && s.last_line.min(limit) > after {
            highest = highest.max(Some(s.last_line.min(limit)));
        }
        if !fresh.is_empty() {
            let continuation = s.requests.iter().any(|d| d.line <= after);
            out.turns.push(build_turn(s, &fresh, continuation, &session_id, &meta, version.clone()));
        }
    }
    out.cursor(&session_id, highest, out.turns.last().map(|t| t.turn_id.clone()));
    state.cursor = ctx.stored_cursor(HARNESS, &r.session_id).max(highest.unwrap_or(-1));
    state.session = Some(r.session_id.clone());
    out.file(&r.path, state);
    out
}

fn build_turn(
    s: &Segment,
    fresh: &[&Draft],
    continuation: bool,
    session_id: &str,
    meta: &Meta,
    version: Option<String>,
) -> Turn {
    let (first, last) = (fresh[0], fresh[fresh.len() - 1]);
    let base_id = format!("{session_id}:{}", s.id);
    let started_at = if continuation { first.boundary } else { s.started_at }.or(first.ts);
    let ended_at = s.ended_at.or(s.last_activity.max(last.ts)).or(started_at);
    let mut activity = s.activity.clone();
    let subagent = meta.subagent;

    let requests = fresh
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let model =
                normalize_model(d.model.as_deref().unwrap_or("unknown"), meta.provider.as_deref(), d.effort.as_deref());
            let ttft = s.ttft_ms.filter(|t| !continuation && i == 0 && *t <= elapsed(d.boundary, d.ts));
            if let Some((from, ttft)) = d.boundary.zip(ttft) {
                activity.work(Some(from), Some(from + ttft), "inference");
            }
            // Usage is recorded some time after the response, and not when the request was sent.
            let duration = estimate_gap(d.boundary, d.ts);
            if duration > 0 {
                activity.estimate(d.boundary, d.ts, "inference");
            }
            Request {
                request_id: Some(match &d.response_id {
                    Some(id) => format!("{session_id}:{id}"),
                    None => format!("{base_id}:line:{}", d.line),
                }),
                sequence: Some(i as u64),
                model: model.model,
                provider: model.provider,
                kind: if subagent { "subagent" } else { "main" }.into(),
                subagent_role: meta.role.clone(),
                reasoning_effort: model.effort,
                status: Some("ok".into()),
                streaming: Some(true),
                started_at: if duration > 0 { d.boundary } else { d.ts }.map(to_iso),
                ttft_ms: ttft.map(|t| t as u64),
                duration_ms: duration as u64,
                usage: map_usage(&d.usage),
                ..Default::default()
            }
        })
        .collect();

    let (duration_ms, duration_source) = activity.duration(started_at, ended_at);
    let mut tags = Map::new();
    tag(&mut tags, "originator", meta.originator.as_deref());
    tag(&mut tags, "source", meta.source.as_deref());
    tag(&mut tags, "parentThreadId", meta.parent_thread.as_deref());
    Turn {
        session_id: session_id.to_owned(),
        turn_id: if continuation { format!("{base_id}:cont:{}", first.line) } else { base_id },
        parent_turn_id: s.root_id.as_ref().filter(|r| **r != s.id).map(|r| format!("{session_id}:{r}")),
        harness: if meta.app { "codex-app" } else { "codex-cli" }.into(),
        harness_version: version,
        project_key: project_key(
            if s.roots.is_empty() { &meta.workspace_roots } else { &s.roots },
            s.cwd.as_deref().or(meta.cwd.as_deref()),
        ),
        status: Some(s.status.into()),
        started_at: started_at.map(to_iso),
        ended_at: ended_at.map(to_iso).unwrap_or_default(),
        duration_ms,
        duration_source,
        requests,
        tags,
        ..Default::default()
    }
}

/// OpenAI `input_tokens` normally includes cached reads and writes; the reported total reveals
/// the providers that already exclude them.
fn map_usage(u: &Value) -> Usage {
    let n = |k| count(u.get(k));
    let (raw, read, write, output, total) = (
        n("input_tokens"),
        n("cached_input_tokens"),
        n("cache_write_input_tokens"),
        n("output_tokens"),
        n("total_tokens"),
    );
    let exclusive = total > 0 && raw + output != total && raw + read + write + output == total;
    let input = if exclusive {
        raw
    } else if raw >= read + write {
        raw - read - write
    } else {
        raw.checked_sub(read).unwrap_or(raw)
    };
    let reasoning = n("reasoning_output_tokens").min(output);
    Usage {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: Some(read),
        cache_write_tokens: Some(write),
        cache_write_tiers: Vec::new(),
        reasoning_tokens: (reasoning > 0).then_some(reasoning),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{commit, ctx};
    use super::*;
    use serde_json::json;
    use std::io::Write;

    const ID: &str = "0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    fn line(sec: u32, kind: &str, payload: Value) -> String {
        json!({"timestamp": format!("2026-01-01T00:00:{sec:02}.000Z"), "type": kind, "payload": payload}).to_string()
            + "\n"
    }

    fn count_event(sec: u32, total: u64) -> String {
        line(
            sec,
            "event_msg",
            json!({"type": "token_count", "info": {
            "last_token_usage": {"input_tokens": 10, "cached_input_tokens": 4, "output_tokens": 5, "total_tokens": 15},
            "total_token_usage": {"total_tokens": total}}}),
        )
    }

    fn run(root: &Path, ctx: &mut Ctx) -> Vec<Output> {
        ctx.data_dir = Some(root.to_path_buf());
        discover(ctx).iter().map(|u| super::super::run(u, ctx)).collect()
    }

    #[test]
    fn token_counts_deduplicate_and_skip_when_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let body = [
            line(
                0,
                "session_meta",
                json!({"id": ID, "source": "cli", "model_provider": "openai", "cli_version": "1.0.0"}),
            ),
            line(1, "event_msg", json!({"type": "task_started", "turn_id": "t1"})),
            line(1, "turn_context", json!({"turn_id": "t1", "model": "gpt-9-high"})),
            line(2, "response_item", json!({"big": "x"})),
            count_event(3, 15),
            count_event(4, 15),
            count_event(5, 30),
            line(
                6,
                "event_msg",
                json!({"type": "task_complete", "turn_id": "t1", "duration_ms": 5000, "time_to_first_token_ms": 700}),
            ),
        ]
        .concat();
        std::fs::write(dir.path().join(format!("rollout-{ID}.jsonl")), &body).unwrap();
        // The compressed copy of the same session must not be counted again.
        let mut z = zstd::Encoder::new(File::create(dir.path().join(format!("a-{ID}.jsonl.zst"))).unwrap(), 1).unwrap();
        z.write_all(body.as_bytes()).unwrap();
        z.finish().unwrap();

        let mut ctx = ctx();
        let outs = run(dir.path(), &mut ctx);
        assert_eq!(outs.len(), 1);
        let t = &outs[0].turns[0];
        assert_eq!((t.turn_id.clone(), t.duration_ms, t.requests.len()), (format!("{ID}:t1"), 4000, 2));
        assert_eq!((t.requests[0].model.as_str(), t.requests[0].reasoning_effort.as_deref()), ("gpt-9", Some("high")));
        assert_eq!(
            (t.requests[0].usage.input_tokens, t.requests[0].ttft_ms, t.requests[0].duration_ms),
            (6, Some(700), 2000)
        );
        assert_eq!(outs[0].cursors[0].step, 7);

        commit(&mut ctx, HARNESS, &outs[0]);
        let outs = run(dir.path(), &mut ctx);
        assert_eq!((outs.len(), outs[0].unchanged, outs[0].turns.len()), (1, 1, 0));
    }

    #[test]
    fn explicit_records_win_over_token_counts() {
        let dir = tempfile::tempdir().unwrap();
        let usage = json!({"input_tokens": 3, "output_tokens": 1, "total_tokens": 4});
        let rec = json!({"turn_id": "t", "response_id": "r", "usage": usage});
        let body = [count_event(1, 9), line(2, "token_usage_record", rec.clone()), line(3, "token_usage_record", rec)]
            .concat();
        let path = dir.path().join(format!("{ID}.jsonl"));
        std::fs::write(&path, &body).unwrap();
        let mut ctx = ctx();
        assert!(run(dir.path(), &mut ctx)[0].turns.is_empty(), "still running");
        let done = line(4, "event_msg", json!({"type": "task_complete", "turn_id": "t"}));
        std::fs::write(&path, body + &done).unwrap();
        let outs = run(dir.path(), &mut ctx);
        assert_eq!(outs[0].turns.len(), 1);
        assert_eq!(outs[0].turns[0].requests.len(), 1);
        assert_eq!(outs[0].turns[0].requests[0].request_id.as_deref(), Some(format!("{ID}:r").as_str()));
    }

    #[test]
    fn overlapping_turns_are_reported_completely() {
        let dir = tempfile::tempdir().unwrap();
        let start = |sec, id: &str| line(sec, "event_msg", json!({"type": "task_started", "turn_id": id}));
        let done = |sec, id: &str| line(sec, "event_msg", json!({"type": "task_complete", "turn_id": id}));
        let mut body =
            [start(0, "a"), count_event(1, 15), start(2, "b"), count_event(3, 30), done(4, "a"), count_event(5, 45)]
                .concat();
        let path = dir.path().join(format!("{ID}.jsonl"));
        std::fs::write(&path, &body).unwrap();
        let mut ctx = ctx();
        let outs = run(dir.path(), &mut ctx);
        assert_eq!(outs[0].turns.iter().map(|t| t.requests.len()).collect::<Vec<_>>(), [1]);
        commit(&mut ctx, HARNESS, &outs[0]);
        body += &done(6, "b");
        std::fs::write(&path, &body).unwrap();
        let outs = run(dir.path(), &mut ctx);
        assert_eq!(outs[0].turns.len(), 1);
        assert_eq!((outs[0].turns[0].turn_id.as_str(), outs[0].turns[0].requests.len()), (&*format!("{ID}:b"), 2));
    }

    #[test]
    fn requests_end_at_their_tool_calls_and_approvals_do_not_count() {
        let dir = tempfile::tempdir().unwrap();
        let call = |sec, kind: &str| line(sec, "response_item", json!({"type": kind, "call_id": "c", "name": "exec"}));
        let body = [
            line(0, "event_msg", json!({"type": "task_started", "turn_id": "t"})),
            call(4, "function_call"),
            line(4, "event_msg", json!({"type": "exec_approval_request", "call_id": "c"})),
            count_event(5, 15),
            line(50, "event_msg", json!({"type": "exec_command_begin", "call_id": "c"})),
            call(53, "function_call_output"),
            count_event(55, 30),
            line(55, "event_msg", json!({"type": "task_complete", "turn_id": "t"})),
        ]
        .concat();
        std::fs::write(dir.path().join(format!("{ID}.jsonl")), body).unwrap();
        let outs = run(dir.path(), &mut ctx());
        let t = &outs[0].turns[0];
        assert_eq!(t.requests.iter().map(|r| r.duration_ms).collect::<Vec<_>>(), [4000, 2000]);
        assert_eq!((t.duration_ms, t.duration_source), (9000, "estimated"));
    }

    #[test]
    fn exclusive_input_tokens() {
        let u =
            map_usage(&json!({"input_tokens": 10, "cached_input_tokens": 90, "output_tokens": 5, "total_tokens": 105}));
        assert_eq!((u.input_tokens, u.cache_read_tokens), (10, Some(90)));
    }
}
