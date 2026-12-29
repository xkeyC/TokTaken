//! On-disk state: the session cursors and spool shared with the official CLI, plus this tool's
//! own scan state.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::model::Turn;
use crate::normalize::sha256_hex;
use crate::time::{now_ms, parse_iso, to_iso};

const MAX_CURSORS: usize = 50_000;

pub fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".{}.tmp", std::process::id()));
    let tmp = PathBuf::from(tmp);
    let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    f.write_all(data)?;
    drop(f);
    fs::rename(&tmp, path)
}

/// Held for the lifetime of a run so overlapping scheduled runs do not duplicate work.
pub struct Lock(File);

impl Drop for Lock {
    /// Closing is not enough: a child process being spawned may briefly share the descriptor.
    fn drop(&mut self) {
        // SAFETY: the descriptor is owned by `self` and still open.
        unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

pub fn lock(state_dir: &Path) -> io::Result<Option<Lock>> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(state_dir)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(state_dir.join("toktaken-rs.lock"))?;
    // SAFETY: the descriptor is owned by `file`, which outlives the call.
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 {
        return Ok(Some(Lock(file)));
    }
    let err = io::Error::last_os_error();
    if err.kind() == io::ErrorKind::WouldBlock { Ok(None) } else { Err(err) }
}

// ---------------------------------------------------------------------------------------------
// Cursors (`cursors/<harness>.json`, format owned by the official CLI)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Cursor {
    pub key: String,
    pub step: i64,
    pub last_turn_id: Option<String>,
}

fn cursor_file(state_dir: &Path, harness: &str) -> PathBuf {
    state_dir.join("cursors").join(format!("{harness}.json"))
}

fn read_cursor_sessions(state_dir: &Path, harness: &str) -> Map<String, Value> {
    let parsed: Option<Value> =
        fs::read(cursor_file(state_dir, harness)).ok().and_then(|raw| serde_json::from_slice(&raw).ok());
    match parsed {
        Some(Value::Object(mut o)) if o.get("version") == Some(&json!(1)) => match o.remove("sessions") {
            Some(Value::Object(sessions)) => sessions,
            _ => Map::new(),
        },
        _ => Map::new(),
    }
}

fn step_of(v: &Value) -> Option<i64> {
    v["lastStepIndex"].as_f64().map(|n| n as i64)
}

pub fn load_cursors(state_dir: &Path, harness: &str) -> HashMap<String, i64> {
    read_cursor_sessions(state_dir, harness).into_iter().filter_map(|(k, v)| step_of(&v).map(|s| (k, s))).collect()
}

/// Merges into the current file contents; cursors only move forward.
pub fn save_cursors(state_dir: &Path, harness: &str, cursors: &[Cursor]) -> io::Result<()> {
    if cursors.is_empty() {
        return Ok(());
    }
    let mut sessions = read_cursor_sessions(state_dir, harness);
    let now = to_iso(now_ms());
    for c in cursors {
        if sessions.get(&c.key).and_then(step_of).is_some_and(|s| s > c.step) {
            continue;
        }
        let mut entry = json!({ "sessionId": c.key, "lastStepIndex": c.step });
        if let Some(id) = &c.last_turn_id {
            entry["lastTurnId"] = json!(id);
        }
        entry["updatedAt"] = json!(now);
        sessions.insert(c.key.clone(), entry);
    }
    if sessions.len() > MAX_CURSORS {
        let mut entries: Vec<_> = sessions.into_iter().collect();
        entries.sort_by_key(|(_, v)| std::cmp::Reverse(v["updatedAt"].as_str().and_then(parse_iso)));
        entries.truncate(MAX_CURSORS);
        sessions = entries.into_iter().collect();
    }
    let mut out = serde_json::to_vec_pretty(&json!({ "version": 1, "sessions": sessions }))?;
    out.push(b'\n');
    write_atomic(&cursor_file(state_dir, harness), &out)
}

// ---------------------------------------------------------------------------------------------
// Scan state (`scan-state.json`)
// ---------------------------------------------------------------------------------------------

/// Where to continue reading an append-only transcript: the first line of its last turn.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Resume {
    pub offset: u64,
    pub line: usize,
    /// Digest of the bytes at `offset`, to detect files rewritten in place.
    pub digest: String,
    /// Timestamp of the entry before `line`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ts: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Subagent id -> turn that launched it.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub links: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct FileState {
    pub size: u64,
    pub mtime_ns: i64,
    pub ino: u64,
    /// Session cursor this state was derived with. If the cursor file is reset below this value
    /// the state no longer proves anything was reported and must be ignored.
    pub cursor: i64,
    /// The trailing turn was still running, so the file needs another look even if unchanged.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<Resume>,
}

impl FileState {
    pub fn stat(meta: &fs::Metadata) -> Self {
        FileState {
            size: meta.size(),
            mtime_ns: meta.mtime() * 1_000_000_000 + meta.mtime_nsec(),
            ino: meta.ino(),
            cursor: -1,
            ..Default::default()
        }
    }

    pub fn mtime_ms(&self) -> i64 {
        self.mtime_ns / 1_000_000
    }

    pub fn same_file(&self, other: &FileState) -> bool {
        (self.size, self.mtime_ns, self.ino) == (other.size, other.mtime_ns, other.ino)
    }
}

pub type ScanState = HashMap<String, FileState>;

#[derive(Serialize, Deserialize)]
struct ScanStateFile {
    version: u32,
    files: ScanState,
}

pub fn load_scan_state(state_dir: &Path) -> ScanState {
    fs::read(state_dir.join("scan-state.json"))
        .ok()
        .and_then(|raw| serde_json::from_slice::<ScanStateFile>(&raw).ok())
        .filter(|s| s.version == 1)
        .map(|s| s.files)
        .unwrap_or_default()
}

pub fn save_scan_state(state_dir: &Path, files: &ScanState) -> io::Result<()> {
    #[derive(Serialize)]
    struct Out<'a> {
        version: u32,
        files: &'a ScanState,
    }
    write_atomic(&state_dir.join("scan-state.json"), &serde_json::to_vec(&Out { version: 1, files })?)
}

// ---------------------------------------------------------------------------------------------
// Spool (`spool/*.json`, `dead-letter/*.json`, format owned by the official CLI)
// ---------------------------------------------------------------------------------------------

/// After this many failed deliveries of one turn it moves to `dead-letter/`.
const MAX_ATTEMPTS: u64 = 20;

pub struct SpoolEntry {
    path: PathBuf,
    raw: Value,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Delivery {
    Sent,
    Duplicate,
    /// The server refused the turn; resending the same payload cannot succeed.
    Rejected,
    /// The server failed on this turn while accepting others.
    Failed,
}

pub fn spool_files(state_dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(state_dir.join("spool"))
        .into_iter()
        .flatten()
        .filter_map(|e| Some(e.ok()?.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    files.sort();
    files
}

impl SpoolEntry {
    pub fn read(path: PathBuf) -> Option<(Self, Turn)> {
        let raw: Value = serde_json::from_slice(&fs::read(&path).ok()?).ok()?;
        let turn: Turn = serde_json::from_value(raw.get("payload")?.clone()).ok()?;
        (!turn.requests.is_empty()).then_some((SpoolEntry { path, raw }, turn))
    }

    /// Queues a turn the server failed on, in the shape the official CLI would have written.
    pub fn create(state_dir: &Path, turn: &Turn) -> Self {
        let key = format!("{}:{}:{}", turn.harness, turn.session_id, turn.turn_id);
        let id = format!("{:014}-{}", now_ms(), &sha256_hex(key.as_bytes())[..16]);
        SpoolEntry {
            path: state_dir.join("spool").join(format!("{id}.json")),
            raw: json!({
                "id": id, "harness": turn.harness, "createdAt": to_iso(now_ms()), "attempts": 0,
                "deliveries": {}, "payload": turn,
            }),
        }
    }

    /// Entries without a delivery map are pending everywhere.
    pub fn is_pending(&self, upstream: &str) -> bool {
        match self.raw.get("deliveries").and_then(Value::as_object) {
            Some(d) => d.get(upstream).is_some_and(|s| s["status"] == "pending"),
            None => true,
        }
    }

    /// Records delivery results and deletes, updates or dead-letters the entry accordingly.
    /// `enabled` materializes the delivery map for entries that never had one.
    pub fn settle(
        mut self,
        state_dir: &Path,
        enabled: &[String],
        results: &[(String, Delivery, String)],
    ) -> io::Result<()> {
        if !self.raw["deliveries"].is_object() {
            let pending: Map<String, Value> =
                enabled.iter().map(|n| (n.clone(), json!({"status": "pending", "attempts": 0}))).collect();
            self.raw["deliveries"] = Value::Object(pending);
        }
        let now = to_iso(now_ms());
        for (upstream, delivery, error) in results {
            let attempts = self.raw["deliveries"][upstream]["attempts"].as_u64().unwrap_or(0) + 1;
            let dead = *delivery == Delivery::Rejected || (*delivery == Delivery::Failed && attempts >= MAX_ATTEMPTS);
            let status = match delivery {
                Delivery::Sent => "sent",
                Delivery::Duplicate => "duplicate",
                _ if dead => "dropped",
                _ => "pending",
            };
            let mut record = json!({"status": status, "attempts": attempts, "lastAttemptAt": now});
            if matches!(delivery, Delivery::Rejected | Delivery::Failed) {
                record["lastError"] = json!(error);
                self.raw["attempts"] = json!(self.raw["attempts"].as_u64().unwrap_or(0) + 1);
                self.raw["lastAttemptAt"] = json!(now);
                self.raw["lastError"] = json!(error);
            }
            self.raw["deliveries"][upstream] = record;
            if dead {
                let mut letter = self.raw.clone();
                letter["failedUpstream"] = json!(upstream);
                let id = self.raw["id"].as_str().unwrap_or("turn");
                let path = state_dir.join("dead-letter").join(format!("{id}.{upstream}.json"));
                write_atomic(&path, &line(&letter)?)?;
            }
        }
        let pending = self.raw["deliveries"].as_object().is_some_and(|d| d.values().any(|s| s["status"] == "pending"));
        if pending {
            write_atomic(&self.path, &line(&self.raw)?)
        } else {
            match fs::remove_file(&self.path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            }
        }
    }
}

fn line(v: &Value) -> io::Result<Vec<u8>> {
    let mut out = serde_json::to_vec(v)?;
    out.push(b'\n');
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Request;

    fn cursor(key: &str, step: i64) -> Cursor {
        Cursor { key: key.into(), step, last_turn_id: Some("t".into()) }
    }

    #[test]
    fn cursors_only_move_forward_and_keep_others() {
        let dir = tempfile::tempdir().unwrap();
        save_cursors(dir.path(), "codex", &[cursor("a", 5), cursor("b", 1)]).unwrap();
        save_cursors(dir.path(), "codex", &[cursor("a", 3), cursor("c", 2)]).unwrap();
        let got = load_cursors(dir.path(), "codex");
        assert_eq!((got["a"], got["b"], got["c"]), (5, 1, 2));
    }

    #[test]
    fn only_one_run_holds_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        let first = lock(dir.path()).unwrap();
        assert!(first.is_some());
        assert!(lock(dir.path()).unwrap().is_none());
        drop(first);
        assert!(lock(dir.path()).unwrap().is_some());
    }

    #[test]
    fn spool_entry_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let turn = Turn { harness: "codex".into(), requests: vec![Request::default()], ..Default::default() };
        let up = |d| [("u".to_owned(), d, "boom".to_owned())];
        SpoolEntry::create(dir.path(), &turn).settle(dir.path(), &[], &up(Delivery::Failed)).unwrap();
        for _ in 1..MAX_ATTEMPTS {
            let (entry, _) = SpoolEntry::read(spool_files(dir.path()).pop().unwrap()).unwrap();
            assert!(entry.is_pending("u") && !entry.is_pending("other"));
            entry.settle(dir.path(), &[], &up(Delivery::Failed)).unwrap();
        }
        assert!(spool_files(dir.path()).is_empty());
        assert_eq!(fs::read_dir(dir.path().join("dead-letter")).unwrap().count(), 1);
    }

    #[test]
    fn legacy_entry_waits_for_every_upstream() {
        let dir = tempfile::tempdir().unwrap();
        let turn = Turn { harness: "codex".into(), requests: vec![Request::default()], ..Default::default() };
        let mut entry = SpoolEntry::create(dir.path(), &turn);
        entry.raw.as_object_mut().unwrap().remove("deliveries");
        assert!(entry.is_pending("a"));
        let enabled = ["a".to_owned(), "b".to_owned()];
        entry.settle(dir.path(), &enabled, &[("a".into(), Delivery::Sent, String::new())]).unwrap();
        let (entry, _) = SpoolEntry::read(spool_files(dir.path()).pop().unwrap()).unwrap();
        assert!(!entry.is_pending("a") && entry.is_pending("b"));
        entry.settle(dir.path(), &enabled, &[("b".into(), Delivery::Duplicate, String::new())]).unwrap();
        assert!(spool_files(dir.path()).is_empty());
    }
}
