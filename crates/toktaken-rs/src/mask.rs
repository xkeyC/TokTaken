//! Replaces identifiers, project names and tag values with keyed digests before anything leaves the machine.
//!
//! The digests are stable, so retries still deduplicate and related turns still link up. They are
//! keyed with a secret that is never uploaded: project names are guessable, and a plain hash of
//! one could be reversed by hashing candidates.

use std::fs;
use std::io::{ErrorKind, Read};
use std::path::Path;

use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;

use crate::model::Turn;
use crate::store::write_atomic;

const ID_PREFIX: &str = "id_";
const PROJECT_PREFIX: &str = "project_";
const TAG_PREFIX: &str = "tag_";
/// Tags holding identifiers, digested like the fields they refer to.
const ID_TAGS: [&str; 5] =
    ["agentId", "parentThreadId", "parentSessionId", "parentConversationId", "upstreamRequestId"];

pub struct Mask([u8; 32]);

impl Mask {
    /// Reads the secret, creating it on first use. Losing it changes every identifier, so an
    /// unreadable file is an error rather than a reason to generate another one.
    pub fn load(config_dir: &Path, save: bool) -> Result<Self, String> {
        let path = config_dir.join("mask.key");
        let fail = |e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
        match fs::read(&path) {
            Ok(raw) => raw.try_into().map(Mask).map_err(|_| fail(&"not a 32-byte key")),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                let mut key = [0; 32];
                fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut key)).map_err(|e| fail(&e))?;
                if save {
                    write_atomic(&path, &key).map_err(|e| fail(&e))?;
                }
                Ok(Mask(key))
            }
            Err(e) => Err(fail(&e)),
        }
    }

    /// Masked values pass through unchanged, because failed turns return from the spool masked.
    fn digest(&self, prefix: &str, hex_len: usize, value: &str) -> String {
        if value
            .strip_prefix(prefix)
            .is_some_and(|d| d.len() == hex_len && d.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        {
            return value.to_owned();
        }
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.0).expect("any key length is valid");
        mac.update(prefix.as_bytes());
        mac.update(value.as_bytes());
        let hex: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect();
        format!("{prefix}{}", &hex[..hex_len])
    }

    fn id(&self, value: &str) -> String {
        self.digest(ID_PREFIX, 32, value)
    }

    pub fn apply(&self, t: &mut Turn) {
        t.session_id = self.id(&t.session_id);
        t.turn_id = self.id(&t.turn_id);
        t.parent_turn_id = t.parent_turn_id.as_deref().map(|v| self.id(v));
        t.project_key = t.project_key.as_deref().map(|v| self.digest(PROJECT_PREFIX, 12, v));
        let requests = t.requests.iter_mut().map(|r| {
            r.request_id = r.request_id.as_deref().map(|v| self.id(v));
            &mut r.tags
        });
        for tags in requests.chain([&mut t.tags]) {
            for (key, value) in tags.iter_mut() {
                if let Value::String(v) = value {
                    *v = if ID_TAGS.contains(&key.as_str()) { self.id(v) } else { self.digest(TAG_PREFIX, 12, v) };
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Request, tag};

    fn turn() -> Turn {
        let mut t = Turn {
            session_id: "session-raw".into(),
            turn_id: "session-raw:turn-raw".into(),
            parent_turn_id: Some("session-raw".into()),
            project_key: Some("org-raw/repo-raw".into()),
            harness: "codex-cli".into(),
            requests: vec![Request { request_id: Some("request-raw".into()), model: "m".into(), ..Default::default() }],
            ..Default::default()
        };
        for key in ID_TAGS {
            tag(&mut t.tags, key, Some("session-raw"));
            tag(&mut t.requests[0].tags, key, Some("session-raw"));
        }
        tag(&mut t.tags, "originator", Some("app-raw"));
        tag(&mut t.requests[0].tags, "agent", Some("agent-raw"));
        t
    }

    #[test]
    fn nothing_raw_remains_and_links_survive() {
        let mask = Mask([1; 32]);
        let mut t = turn();
        mask.apply(&mut t);
        let json = serde_json::to_string(&t).unwrap();
        assert!(!json.contains("raw"), "{json}");
        assert_eq!(t.parent_turn_id.as_ref(), Some(&t.session_id));
        assert_eq!(t.tags["parentThreadId"], t.session_id);
        assert_ne!(t.turn_id, t.session_id);
        assert_eq!(t.harness, "codex-cli");
        assert!(t.project_key.as_ref().unwrap().starts_with("project_"));

        let once = t.clone();
        mask.apply(&mut t);
        assert_eq!(t, once);
    }

    #[test]
    fn digests_depend_on_the_secret() {
        let (mut a, mut b) = (turn(), turn());
        Mask([1; 32]).apply(&mut a);
        Mask([2; 32]).apply(&mut b);
        assert_ne!(a.session_id, b.session_id);
        assert_ne!(a.project_key, b.project_key);
    }

    #[test]
    fn secret_is_created_once_and_never_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mask.key");
        Mask::load(dir.path(), false).unwrap();
        assert!(!path.exists());
        let first = Mask::load(dir.path(), true).unwrap();
        assert_eq!(Mask::load(dir.path(), true).unwrap().0, first.0);
        fs::write(&path, "short").unwrap();
        assert!(Mask::load(dir.path(), true).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"short");
    }
}
