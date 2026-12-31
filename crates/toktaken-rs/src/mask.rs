//! The boundary between local data and what leaves the machine.
//!
//! Identifiers and project names become keyed digests as specified by Telemetry V2
//! (docs/telemetry-v2-design.md §3): stable, so retries deduplicate and related turns link up, and
//! keyed with a secret that is never uploaded, because a plain hash of a guessable project name
//! could be reversed. The key file is the official CLI's, so both produce the same identifiers.

use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::Path;

use hmac::{Hmac, Mac};
use serde_json::{Map, Value};
use sha2::Sha256;

use crate::model::Turn;

const MAX_ID_BYTES: usize = 4096;
/// Tags referring to an entity, digested like the entity itself.
const ID_TAGS: [(&str, &str); 4] = [
    ("agentId", "agent"),
    ("parentSessionId", "session"),
    ("parentConversationId", "session"),
    ("parentThreadId", "session"),
];
/// Other tags the server accepts. Upstream sends their values as they are; here they are digested.
const PLAIN_TAGS: [&str; 10] = [
    "rawProvider",
    "delegatedHarness",
    "agent",
    "terminationReason",
    "speed",
    "source",
    "serviceTier",
    "originator",
    "modelRoute",
    "api",
];

#[derive(Clone)]
pub struct Mask([u8; 32]);

/// 32 hex digits.
pub fn random_id() -> std::io::Result<String> {
    Ok(hex(&Mask::random()?.0[..16]))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

impl Mask {
    /// Reads the key of an upstream, creating it on first use. Losing it changes every identifier,
    /// so a damaged file is an error rather than a reason to generate another one.
    pub fn load(config_dir: &Path, upstream_id: &str) -> Result<Self, String> {
        let dir = config_dir.join("privacy").join(upstream_id);
        let path = dir.join("mask.key");
        let fail = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
        match fs::symlink_metadata(&path) {
            Ok(meta) if !meta.is_file() || meta.nlink() != 1 => Err(fail(&"not a regular file")),
            Ok(_) => {
                let raw = fs::read(&path).map_err(|e| fail(&e))?;
                raw.try_into().map(Mask).map_err(|_| fail(&"not a 32-byte key"))
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let mask = Mask::random().map_err(|e| fail(&e))?;
                fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir).map_err(|e| fail(&e))?;
                fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&path)
                    .and_then(|mut f| f.write_all(&mask.0))
                    .map_err(|e| fail(&e))?;
                Ok(mask)
            }
            Err(e) => Err(fail(&e)),
        }
    }

    fn random() -> std::io::Result<Self> {
        let mut key = [0; 32];
        fs::File::open("/dev/urandom")?.read_exact(&mut key)?;
        Ok(Mask(key))
    }

    fn digest(&self, domain: &str, values: &[&str]) -> Option<String> {
        if values.iter().any(|v| v.is_empty() || v.len() > MAX_ID_BYTES || v.contains('\0')) {
            return None;
        }
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.0).expect("any key length is valid");
        mac.update(format!("toktaken\0v2\0{domain}\0{}", values.join("\0")).as_bytes());
        Some(hex(&mac.finalize().into_bytes()[..16]))
    }

    /// The uploadable form of a sanitized turn. `None` if an identifier cannot be represented;
    /// requests with such identifiers are left out.
    pub fn wire(&self, raw: &Turn) -> Option<Turn> {
        let mut t = raw.clone();
        t.identity_version = 2;
        t.session_id = self.digest("session", &[&raw.session_id])?;
        t.turn_id = self.digest("turn", &[&raw.turn_id])?;
        if let Some(parent) = &raw.parent_turn_id {
            t.parent_turn_id = Some(self.digest("turn", &[parent])?);
        }
        if let Some(project) = t.project_key.take() {
            t.project_id = Some(self.digest("project", &[&project])?);
        }
        t.tags = self.tags(&raw.tags)?;
        t.requests.retain_mut(|r| {
            let id = r.request_id.as_deref().and_then(|id| self.digest("request", &[&raw.session_id, id]));
            let tags = self.tags(&r.tags);
            let valid = id.is_some() && tags.is_some();
            r.request_id = id;
            r.tags = tags.unwrap_or_default();
            valid
        });
        (!t.requests.is_empty()).then_some(t)
    }

    /// Drops tags the server would reject. `None` if a reference cannot be represented.
    fn tags(&self, raw: &Map<String, Value>) -> Option<Map<String, Value>> {
        let mut out = Map::new();
        for (key, value) in raw {
            let Some(value) = value.as_str().map(str::trim).filter(|v| !v.is_empty()) else { continue };
            let masked = if let Some((_, domain)) = ID_TAGS.iter().find(|(k, _)| k == key) {
                self.digest(domain, &[value])?
            } else if PLAIN_TAGS.contains(&key.as_str()) {
                let Some(digest) = self.digest("tag", &[value]) else { continue };
                format!("tag_{}", &digest[..12])
            } else {
                continue;
            };
            out.insert(key.clone(), masked.into());
        }
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Request, tag};

    fn turn() -> Turn {
        let mut t = Turn {
            session_id: "sess-1".into(),
            turn_id: "turn-1".into(),
            parent_turn_id: Some("turn-1".into()),
            project_key: Some("Hanmo123/TokTaken".into()),
            harness: "codex-cli".into(),
            requests: vec![Request { request_id: Some("req-1".into()), model: "m".into(), ..Default::default() }],
            ..Default::default()
        };
        tag(&mut t.tags, "parentThreadId", Some("sess-1"));
        tag(&mut t.tags, "originator", Some("raw app"));
        tag(&mut t.tags, "unknown", Some("raw"));
        tag(&mut t.requests[0].tags, "agentId", Some("sess-1"));
        t
    }

    /// Vectors from docs/telemetry-v2-design.md §3.2.
    #[test]
    fn matches_the_specification() {
        let t = Mask([0; 32]).wire(&turn()).unwrap();
        assert_eq!(t.session_id, "0b2e1ffa30d6b9ad7700d3b85366c3ca");
        assert_eq!(t.turn_id, "ac1a0b3eb8aca4c4e8b39021c297a685");
        assert_eq!(t.project_id.as_deref(), Some("3e134aa70a2f26692776b5c7fb29a622"));
        assert_eq!(t.requests[0].request_id.as_deref(), Some("7a88f235860502de8f499c4a4313d70c"));
        assert_eq!(t.parent_turn_id.as_ref(), Some(&t.turn_id));
        assert_eq!(t.tags["parentThreadId"], t.session_id);
        assert_ne!(t.requests[0].tags["agentId"], t.session_id);
    }

    #[test]
    fn nothing_raw_is_serialized() {
        let t = turn();
        let json = serde_json::to_string(&Mask([1; 32]).wire(&t).unwrap()).unwrap();
        for raw in ["sess-1", "turn-1", "req-1", "Hanmo", "TokTaken", "raw", "unknown", "projectKey"] {
            assert!(!json.contains(raw), "{raw}: {json}");
        }
        assert!(json.starts_with(r#"{"identityVersion":2,"#));
        assert!(!serde_json::to_string(&t).unwrap().contains("TokTaken"));
    }

    #[test]
    fn unrepresentable_ids_are_left_out() {
        let mask = Mask([1; 32]);
        let mut t = turn();
        t.requests.push(Request { request_id: Some("a\0b".into()), ..Default::default() });
        assert_eq!(mask.wire(&t).unwrap().requests.len(), 1);
        t.requests.remove(0);
        assert!(mask.wire(&t).is_none());
        assert!(mask.wire(&Turn { session_id: "x".repeat(4097), ..turn() }).is_none());
        assert!(mask.wire(&Turn { session_id: "x".repeat(4096), ..turn() }).is_some());
    }

    #[test]
    fn keys_are_created_once_per_upstream_and_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let first = Mask::load(dir.path(), "a").unwrap();
        assert_eq!(Mask::load(dir.path(), "a").unwrap().0, first.0);
        assert_ne!(Mask::load(dir.path(), "b").unwrap().0, first.0);
        let path = dir.path().join("privacy/a/mask.key");
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        fs::write(&path, "short").unwrap();
        assert!(Mask::load(dir.path(), "a").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"short");
    }
}
