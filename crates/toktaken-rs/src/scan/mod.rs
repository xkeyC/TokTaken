//! Discovery and incremental extraction for every supported harness.

mod antigravity;
mod claude;
mod codex;
mod opencode;
mod pi;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::config::{env_text, home};
use crate::model::Turn;
use crate::normalize::{absolute, sanitize, split_oversized};
use crate::store::{Cursor, FileState, ScanState};
use crate::time::parse_iso;

pub const HARNESSES: [&str; 5] = ["antigravity-cli", "claude-code", "codex", "pi", "opencode"];

/// A transcript untouched for this long is finished even without an end-of-turn marker.
const IDLE_FINALIZE_MS: i64 = 10 * 60_000;
/// Timestamp-derived durations above this are treated as unknown (docs/telemetry-duration.md).
const MAX_FALLBACK_DURATION_MS: i64 = 30 * 60_000;
const MAX_REQUEST_DURATION_MS: i64 = 60 * 60_000;

pub struct Ctx {
    pub now_ms: i64,
    pub since_ms: Option<i64>,
    pub session: Option<String>,
    pub data_dir: Option<PathBuf>,
    pub include_reported: bool,
    pub cursors: HashMap<&'static str, HashMap<String, i64>>,
    pub state: ScanState,
}

impl Ctx {
    fn stored_cursor(&self, harness: &str, key: &str) -> i64 {
        self.cursors.get(harness).and_then(|c| c.get(key)).copied().unwrap_or(-1)
    }

    /// Highest already-reported line, or -1.
    fn after(&self, harness: &str, key: &str) -> i64 {
        if self.include_reported { -1 } else { self.stored_cursor(harness, key) }
    }

    /// Usable prior state for a file, given its session's current cursor.
    fn previous(&self, path: &Path, harness: &str, key: &str) -> Option<&FileState> {
        if self.include_reported {
            return None;
        }
        self.state.get(path.to_str()?).filter(|s| s.cursor <= self.stored_cursor(harness, key))
    }

    fn unchanged(&self, path: &Path, now: &FileState, harness: &str, key: &str) -> bool {
        self.previous(path, harness, key).is_some_and(|s| !s.pending && s.same_file(now))
    }

    fn before_since(&self, stat: &FileState) -> bool {
        self.since_ms.is_some_and(|since| stat.mtime_ms() < since)
    }

    fn wants_session(&self, id: &str) -> bool {
        self.session.as_deref().is_none_or(|s| s == id)
    }

    fn is_idle(&self, last_activity_ms: i64) -> bool {
        self.now_ms - last_activity_ms > IDLE_FINALIZE_MS
    }

    fn root(&self, env: &str, fallback: &[&str], sub: &str) -> PathBuf {
        if let Some(dir) = &self.data_dir {
            return absolute(dir);
        }
        let base = env_text(env)
            .map(|d| absolute(Path::new(&d)))
            .unwrap_or_else(|| fallback.iter().fold(home(), |p, s| p.join(s)));
        base.join(sub)
    }
}

enum Job {
    Antigravity(antigravity::Conversation),
    Claude(claude::Session),
    Codex(codex::Rollout),
    Pi(pi::SessionFile),
    OpenCode(PathBuf),
}

/// One independently scannable piece of work, usually a session.
pub struct Unit {
    pub harness: &'static str,
    size: u64,
    job: Job,
}

/// Everything a unit yields. Cursors and file states are committed together, and only once
/// every turn has been delivered.
#[derive(Default)]
pub struct Output {
    pub scanned: usize,
    pub unchanged: usize,
    pub turns: Vec<Turn>,
    pub cursors: Vec<Cursor>,
    pub files: Vec<(String, FileState)>,
    /// `--since` hid some turns, so nothing may be marked as reported.
    pub partial: bool,
}

impl Output {
    fn cursor(&mut self, key: &str, highest: Option<i64>, last_turn_id: Option<String>) {
        if let Some(step) = highest {
            self.cursors.push(Cursor { key: key.to_owned(), step, last_turn_id });
        }
    }

    fn file(&mut self, path: &Path, state: FileState) {
        if let Some(p) = path.to_str() {
            self.files.push((p.to_owned(), state));
        }
    }
}

/// Lists work for the selected harnesses, largest first so big transcripts do not end up last
/// on a single thread.
pub fn discover(harnesses: &[&'static str], ctx: &Ctx) -> Vec<Unit> {
    let mut units: Vec<Unit> = Vec::new();
    for &harness in harnesses {
        match harness {
            "antigravity-cli" => units.extend(antigravity::discover(ctx)),
            "claude-code" => units.extend(claude::discover(ctx)),
            "codex" => units.extend(codex::discover(ctx)),
            "pi" => units.extend(pi::discover(ctx)),
            _ => units.extend(opencode::discover(ctx)),
        }
    }
    units.sort_by_key(|u| std::cmp::Reverse(u.size));
    units
}

pub fn run(unit: &Unit, ctx: &Ctx) -> Output {
    let mut out = match &unit.job {
        Job::Antigravity(c) => antigravity::scan(c, ctx),
        Job::Claude(s) => claude::scan(s, ctx),
        Job::Codex(r) => codex::scan(r, ctx),
        Job::Pi(f) => pi::scan(f, ctx),
        Job::OpenCode(db) => opencode::scan(db, ctx),
    };
    if let Some(since) = ctx.since_ms {
        let before = out.turns.len();
        out.turns.retain(|t| parse_iso(&t.ended_at).is_none_or(|end| end >= since));
        out.partial = out.turns.len() != before;
    }
    out.turns = out.turns.into_iter().map(sanitize).flat_map(split_oversized).collect();
    out
}

fn stat(path: &Path) -> Option<FileState> {
    let meta = fs::metadata(path).ok()?;
    meta.is_file().then(|| FileState::stat(&meta))
}

/// Sorted entries, without symlinks: resumed Claude sessions link to the subagent transcripts of
/// the session they continue, and following those would report the same usage twice.
fn list_dir(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| !t.is_symlink()))
        .map(|e| e.path())
        .collect();
    out.sort();
    out
}

/// Files below `root` whose name passes `keep`; directory symlinks are not followed.
fn walk(root: &Path, keep: fn(&str) -> bool) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file() && entry.file_name().to_str().is_some_and(keep) {
                out.push(entry.path());
            }
        }
    }
    out.sort();
    out
}

fn stem<'a>(path: &'a Path, suffix: &str) -> Option<&'a str> {
    path.file_name()?.to_str()?.strip_suffix(suffix)
}

fn round(ms: f64) -> i64 {
    (ms + 0.5).floor() as i64
}

/// `to - from` when both are known and in order.
fn span(from: Option<i64>, to: Option<i64>) -> Option<i64> {
    Some(to? - from?).filter(|d| *d >= 0)
}

/// `<binary> --version` output, resolved at most once per harness and only when a changed
/// session actually needs it.
struct BinaryVersion {
    binary: &'static str,
    /// Take the first word as-is instead of looking for a semver.
    first_word: bool,
    cell: OnceLock<Option<String>>,
}

impl BinaryVersion {
    const fn new(binary: &'static str, first_word: bool) -> Self {
        BinaryVersion { binary, first_word, cell: OnceLock::new() }
    }

    fn get(&self) -> Option<String> {
        self.cell
            .get_or_init(|| {
                let out = version_output(self.binary)?;
                let words: Vec<&str> = out.split_whitespace().collect();
                let word = if self.first_word {
                    words.first()
                } else {
                    words.iter().find(|w| find_semver(w).is_some()).or(words.last())
                }?;
                Some(if self.first_word { (*word).to_owned() } else { find_semver(word).unwrap_or(word).to_owned() })
            })
            .clone()
    }
}

fn find_semver(word: &str) -> Option<&str> {
    let start = word.find(|c: char| c.is_ascii_digit())?;
    let tail = &word[start..];
    let end = tail.find(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-')).unwrap_or(tail.len());
    let v = &tail[..end];
    let core = v.split('-').next()?;
    (core.split('.').count() == 3 && core.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())))
        .then_some(v)
}

fn version_output(binary: &str) -> Option<String> {
    let mut child = Command::new(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut out = String::new();
                std::io::Read::read_to_string(&mut child.stdout.take()?, &mut out).ok()?;
                return status.success().then_some(out);
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn ctx() -> Ctx {
        Ctx {
            now_ms: crate::time::now_ms(),
            since_ms: None,
            session: None,
            data_dir: None,
            include_reported: false,
            cursors: HashMap::new(),
            state: ScanState::new(),
        }
    }

    /// Applies an output the way a fully delivered run would.
    pub fn commit(ctx: &mut Ctx, harness: &'static str, out: &Output) {
        let map = ctx.cursors.entry(harness).or_default();
        for c in &out.cursors {
            let e = map.entry(c.key.clone()).or_insert(-1);
            *e = (*e).max(c.step);
        }
        ctx.state.extend(out.files.iter().cloned());
    }

    #[test]
    fn semver_extraction() {
        assert_eq!(find_semver("v1.2.3"), Some("1.2.3"));
        assert_eq!(find_semver("0.58.0-alpha.1"), Some("0.58.0-alpha.1"));
        assert_eq!(find_semver("codex-cli"), None);
    }
}
