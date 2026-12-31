//! On-disk state: how far each session was reported, what the files looked like then, and turns
//! waiting for another attempt.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value, json};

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
// Cursors (`cursors/<harness>.json`)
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
// Spool (`spool/*.json`, `dead-letter/*.json`)
// ---------------------------------------------------------------------------------------------

/// After this many failed deliveries of one turn it moves to `dead-letter/`.
const MAX_ATTEMPTS: u64 = 20;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Delivery {
    Sent,
    Duplicate,
    /// The server refused the turn; resending the same payload cannot succeed.
    Rejected,
    /// The server failed on this turn while accepting others.
    Failed,
}

/// A turn one upstream failed on, exactly as it was sent: identifiers are already digested.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpoolEntry {
    #[serde(skip)]
    path: PathBuf,
    /// Local id of the upstream.
    pub upstream: String,
    created_at: String,
    attempts: u64,
    last_error: String,
    payload: Box<RawValue>,
}

pub fn read_spool(state_dir: &Path) -> Vec<SpoolEntry> {
    let mut entries: Vec<SpoolEntry> = fs::read_dir(state_dir.join("spool"))
        .into_iter()
        .flatten()
        .filter_map(|e| Some(e.ok()?.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|path| {
            Some(SpoolEntry { path: path.clone(), ..serde_json::from_slice(&fs::read(path).ok()?).ok()? })
        })
        .collect();
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    entries
}

impl SpoolEntry {
    pub fn new(state_dir: &Path, upstream: &str, payload: &[u8]) -> io::Result<Self> {
        let digest = sha256_hex(&[upstream.as_bytes(), payload].concat());
        Ok(SpoolEntry {
            path: state_dir.join("spool").join(format!("{:014}-{}.json", now_ms(), &digest[..16])),
            upstream: upstream.to_owned(),
            created_at: to_iso(now_ms()),
            attempts: 0,
            last_error: String::new(),
            payload: serde_json::from_slice(payload)?,
        })
    }

    pub fn payload(&self) -> &[u8] {
        self.payload.get().as_bytes()
    }

    /// Records the outcome of an attempt: the entry is deleted, kept or moved to `dead-letter/`.
    pub fn settle(mut self, state_dir: &Path, delivery: Delivery, error: &str) -> io::Result<()> {
        if matches!(delivery, Delivery::Rejected | Delivery::Failed) {
            self.attempts += 1;
            self.last_error = error.to_owned();
            let mut out = serde_json::to_vec(&self)?;
            out.push(b'\n');
            if delivery == Delivery::Failed && self.attempts < MAX_ATTEMPTS {
                return write_atomic(&self.path, &out);
            }
            let name = self.path.file_name().expect("entries are files");
            write_atomic(&state_dir.join("dead-letter").join(name), &out)?;
        }
        match fs::remove_file(&self.path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let payload = br#"{"turnId":"a","n":1.50}"#;
        SpoolEntry::new(dir.path(), "u", payload).unwrap().settle(dir.path(), Delivery::Failed, "boom").unwrap();
        for _ in 1..MAX_ATTEMPTS {
            let entry = read_spool(dir.path()).pop().unwrap();
            assert_eq!((entry.upstream.as_str(), entry.payload()), ("u", &payload[..]));
            entry.settle(dir.path(), Delivery::Failed, "boom").unwrap();
        }
        assert!(read_spool(dir.path()).is_empty());
        assert_eq!(fs::read_dir(dir.path().join("dead-letter")).unwrap().count(), 1);

        SpoolEntry::new(dir.path(), "u", payload).unwrap().settle(dir.path(), Delivery::Failed, "boom").unwrap();
        read_spool(dir.path()).pop().unwrap().settle(dir.path(), Delivery::Sent, "").unwrap();
        assert!(read_spool(dir.path()).is_empty());
    }
}
