//! Batched delivery that isolates bad turns instead of letting them block everything behind them.
//!
//! The server stores a batch in one transaction, so a single unstorable turn fails all of its
//! neighbours. A failing batch is therefore split until the culprit is alone. Only a run of
//! failures with no success in between is treated as an outage.

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use flate2::Compression;
use flate2::write::GzEncoder;
use serde::Deserialize;
use serde_json::Value;

use crate::config::Upstream;
use crate::mask::Mask;
use crate::store::Delivery;

pub const MAX_BATCH_TURNS: usize = 100;
pub const MAX_BATCH_BYTES: usize = 512 << 10;
/// Concurrent requests per upstream.
pub const WORKERS: usize = 4;
/// Consecutive failures without a single success before an upstream is considered down.
/// Must exceed the splits needed to isolate one turn (log2 of the batch size) per worker.
const MAX_FAILURE_STREAK: u32 = 32;
const TIMEOUT: Duration = Duration::from_secs(60);
/// Total time one batch may wait for the rate limit before the rest is left for the next run.
const MAX_THROTTLED: Duration = Duration::from_secs(600);
const VERSION: &str = env!("CARGO_PKG_VERSION");

/// One serialized turn, tagged with the work it belongs to.
pub struct Item {
    pub owner: usize,
    pub json: Vec<u8>,
    ids: Ids,
}

/// Identifies a turn in an acknowledgement.
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Ids {
    session_id: String,
    turn_id: String,
}

impl Item {
    pub fn new(owner: usize, json: Vec<u8>) -> serde_json::Result<Self> {
        Ok(Item { owner, ids: serde_json::from_slice(&json)?, json })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Delivered(Delivery),
    /// The turn failed on its own; only meaningful if the upstream accepted other turns.
    Suspect(Delivery, String),
    /// The upstream became unavailable before this turn was settled.
    Deferred,
}

#[derive(Debug)]
enum Failure {
    /// May be caused by the content of the batch.
    Batch { message: String, permanent: bool },
    /// Worth repeating unchanged after a pause.
    Transient { message: String, retry_after: Option<Duration>, splittable: bool },
    /// The device sends too fast; nothing is wrong with the batch.
    Throttled { message: String, retry_after: Option<Duration> },
    /// Every other request would fail too.
    Fatal(String),
}

pub struct Client {
    pub name: String,
    /// Local id of the upstream, naming its spool entries.
    pub id: String,
    pub mask: Mask,
    url: String,
    key: String,
    agent: ureq::Agent,
    backoff: Duration,
    /// No request may start earlier than this. Shared, as the limit applies to all workers.
    resume_at: Mutex<Option<Instant>>,
    down: AtomicBool,
    health: Mutex<Health>,
}

#[derive(Default)]
struct Health {
    streak: u32,
    accepted_any: bool,
    error: Option<String>,
}

impl Client {
    pub fn new(upstream: &Upstream, id: &str, key: &str, mask: Mask) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(TIMEOUT))
            .timeout_connect(Some(Duration::from_secs(10)))
            .http_status_as_error(false)
            // A redirected POST would silently turn into a GET.
            .max_redirects(0)
            .max_redirects_will_error(false)
            .build()
            .into();
        Client {
            name: upstream.name.clone(),
            id: id.to_owned(),
            mask,
            url: format!("{}/api/v1/ingest/turns/batch", upstream.api_url),
            key: key.to_owned(),
            agent,
            backoff: Duration::from_secs(1),
            resume_at: Mutex::default(),
            down: AtomicBool::new(false),
            health: Mutex::default(),
        }
    }

    pub fn is_down(&self) -> bool {
        self.down.load(Ordering::Relaxed)
    }

    pub fn accepted_any(&self) -> bool {
        self.health.lock().unwrap().accepted_any
    }

    /// Why the upstream was given up on.
    pub fn error(&self) -> Option<String> {
        self.health.lock().unwrap().error.clone()
    }

    fn give_up(&self, message: String) {
        self.health.lock().unwrap().error.get_or_insert(message);
        self.down.store(true, Ordering::Relaxed);
    }

    fn succeeded(&self) {
        let mut h = self.health.lock().unwrap();
        h.streak = 0;
        h.accepted_any = true;
    }

    fn failed(&self, message: &str) {
        let mut h = self.health.lock().unwrap();
        h.streak += 1;
        if h.streak >= MAX_FAILURE_STREAK {
            drop(h);
            self.give_up(message.to_owned());
        }
    }

    /// Delivers every item, reporting each exactly once.
    pub fn deliver(&self, items: &[Arc<Item>], report: &mut dyn FnMut(&Arc<Item>, Outcome)) {
        let mut attempt = 0;
        let mut throttled = Duration::ZERO;
        while !self.is_down() && !items.is_empty() {
            let resume_at = *self.resume_at.lock().unwrap();
            if let Some(pause) = resume_at.and_then(|at| at.checked_duration_since(Instant::now())) {
                thread::sleep(pause);
                continue;
            }
            match self.post(items) {
                Ok(results) => {
                    self.succeeded();
                    for (item, delivery) in items.iter().zip(results) {
                        report(item, Outcome::Delivered(delivery));
                    }
                    return;
                }
                Err(Failure::Fatal(message)) => self.give_up(message),
                Err(Failure::Throttled { message, retry_after }) => {
                    let pause = retry_after.unwrap_or(self.backoff).max(Duration::from_millis(1));
                    throttled += pause;
                    if throttled > MAX_THROTTLED {
                        self.give_up(message);
                    } else {
                        let mut at = self.resume_at.lock().unwrap();
                        *at = (*at).max(Some(Instant::now() + pause));
                    }
                }
                Err(Failure::Transient { message, retry_after, splittable }) => {
                    attempt += 1;
                    if attempt >= 2 && splittable {
                        self.failed(&message);
                        return self.isolate(items, message, false, report);
                    }
                    if attempt >= 4 {
                        self.give_up(message);
                    } else {
                        let pause = self.backoff * (1 << (attempt - 1));
                        thread::sleep(retry_after.unwrap_or(pause).min(Duration::from_secs(60)));
                    }
                }
                Err(Failure::Batch { message, permanent }) => {
                    self.failed(&message);
                    return self.isolate(items, message, permanent, report);
                }
            }
        }
        for item in items {
            report(item, Outcome::Deferred);
        }
    }

    fn isolate(
        &self,
        items: &[Arc<Item>],
        message: String,
        permanent: bool,
        report: &mut dyn FnMut(&Arc<Item>, Outcome),
    ) {
        if let [item] = items {
            let delivery = if permanent { Delivery::Rejected } else { Delivery::Failed };
            return report(item, Outcome::Suspect(delivery, message));
        }
        let (a, b) = items.split_at(items.len() / 2);
        self.deliver(a, report);
        self.deliver(b, report);
    }

    fn post(&self, items: &[Arc<Item>]) -> Result<Vec<Delivery>, Failure> {
        let mut body = Vec::with_capacity(items.iter().map(|i| i.json.len() + 1).sum::<usize>() + 16);
        body.extend_from_slice(b"{\"turns\":[");
        for (i, item) in items.iter().enumerate() {
            if i > 0 {
                body.push(b',');
            }
            body.extend_from_slice(&item.json);
        }
        body.extend_from_slice(b"]}");
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        let body = gzip.write_all(&body).and_then(|()| gzip.finish()).expect("writing to memory cannot fail");

        let sent = self
            .agent
            .post(&self.url)
            .header("authorization", format!("Bearer {}", self.key))
            .header("content-type", "application/json")
            .header("content-encoding", "gzip")
            .header("accept", "application/json")
            .header("user-agent", concat!("toktaken-rs/", env!("CARGO_PKG_VERSION")))
            .header("x-toktaken-client-version", VERSION)
            .header("x-toktaken-identity-version", "2")
            .send(&body[..]);
        let mut response = match sent {
            Ok(r) => r,
            Err(e) => {
                let splittable = matches!(e, ureq::Error::Timeout(ureq::Timeout::Global | ureq::Timeout::RecvResponse));
                return Err(Failure::Transient { message: e.to_string(), retry_after: None, splittable });
            }
        };
        let status = response.status().as_u16();
        let retry_after = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok()?.trim().parse().ok())
            .map(Duration::from_secs);
        let text = response.body_mut().read_to_string().unwrap_or_default();
        let json: Value = serde_json::from_str(&text).unwrap_or_default();
        classify(status, &json, retry_after, items)
    }
}

fn classify(
    status: u16,
    json: &Value,
    retry_after: Option<Duration>,
    sent: &[Arc<Item>],
) -> Result<Vec<Delivery>, Failure> {
    let detail = json["error"]["message"].as_str().or(json["message"].as_str()).unwrap_or_default();
    let message = format!("HTTP {status} {detail}").trim_end().to_owned();
    match status {
        200..=299 => {
            // Anything but the ingest envelope (a proxy page, say) is not an acknowledgement.
            let acknowledged = |(r, item): (&Value, &Arc<Item>)| Ids::deserialize(r).is_ok_and(|ids| ids == item.ids);
            let results = json["data"]["results"].as_array();
            let results = results.filter(|r| r.len() == sent.len() && r.iter().zip(sent).all(acknowledged));
            let Some(results) = results else {
                return Err(Failure::Fatal(format!("HTTP {status}: unexpected response body")));
            };
            Ok(results
                .iter()
                .map(|r| if r["duplicate"] == true { Delivery::Duplicate } else { Delivery::Sent })
                .collect())
        }
        400 | 413 | 422 => Err(Failure::Batch { message, permanent: true }),
        408 | 502..=504 => Err(Failure::Transient { message, retry_after, splittable: true }),
        429 => {
            let exact = json["error"]["retryAfterMs"].as_u64().map(Duration::from_millis);
            Err(Failure::Throttled { message, retry_after: exact.or(retry_after) })
        }
        500..=599 => Err(Failure::Batch { message, permanent: false }),
        // Among others 426: the server no longer accepts this version.
        _ => Err(Failure::Fatal(message)),
    }
}

/// Groups serialized turns by count and size.
#[derive(Default)]
pub struct Batcher {
    items: Vec<Arc<Item>>,
    bytes: usize,
}

impl Batcher {
    /// Returns a full batch when `item` no longer fits.
    pub fn push(&mut self, item: Item) -> Option<Vec<Arc<Item>>> {
        let full = self.items.len() >= MAX_BATCH_TURNS || self.bytes + item.json.len() > MAX_BATCH_BYTES;
        let out = if full { self.take() } else { None };
        self.bytes += item.json.len() + 1;
        self.items.push(Arc::new(item));
        out
    }

    pub fn take(&mut self) -> Option<Vec<Arc<Item>>> {
        self.bytes = 0;
        Some(std::mem::take(&mut self.items)).filter(|i| !i.is_empty())
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    /// Minimal keep-alive ingest server. `respond` maps the received turn ids to a status;
    /// 200 answers with a proper envelope, marking previously stored turns as duplicates.
    pub fn serve(respond: impl Fn(&[String]) -> u16 + Send + Sync + 'static) -> (String, Arc<Mutex<HashSet<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let stored = Arc::new(Mutex::new(HashSet::new()));
        let (respond, shared) = (Arc::new(respond), stored.clone());
        thread::spawn(move || {
            for stream in listener.incoming() {
                let (respond, stored) = (respond.clone(), shared.clone());
                thread::spawn(move || {
                    let mut stream = stream.unwrap();
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    loop {
                        let mut len = 0;
                        loop {
                            let mut line = String::new();
                            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                                return;
                            }
                            if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                                len = v.trim().parse().unwrap();
                            }
                            if line == "\r\n" {
                                break;
                            }
                        }
                        let mut body = vec![0; len];
                        reader.read_exact(&mut body).unwrap();
                        let body: Value = serde_json::from_reader(flate2::read::GzDecoder::new(&body[..])).unwrap();
                        let turns = body["turns"].as_array().unwrap().iter();
                        let ids: Vec<String> =
                            turns.clone().map(|t| t["turnId"].as_str().unwrap().to_owned()).collect();
                        let status = respond(&ids);
                        let out = if status == 200 {
                            let mut stored = stored.lock().unwrap();
                            let results: Vec<Value> = turns
                                .zip(ids)
                                .map(|(t, id)| {
                                    serde_json::json!({
                                        "sessionId": t["sessionId"], "turnId": id, "duplicate": !stored.insert(id.clone())
                                    })
                                })
                                .collect();
                            serde_json::json!({"data": {"results": results}}).to_string()
                        } else {
                            r#"{"error":{"code":"E","message":"nope"}}"#.to_owned()
                        };
                        let _ = write!(stream, "HTTP/1.1 {status} X\r\ncontent-length: {}\r\n\r\n{out}", out.len());
                    }
                });
            }
        });
        (url, stored)
    }

    pub fn client(url: &str) -> Client {
        let up =
            Upstream { name: "default".into(), api_url: url.into(), device_key: None, enabled: true, local_id: None };
        let dir = tempfile::tempdir().unwrap();
        let mask = Mask::load(dir.path(), "id").unwrap();
        Client { backoff: Duration::from_millis(1), ..Client::new(&up, "id", "key", mask) }
    }

    fn items(n: usize) -> Vec<Arc<Item>> {
        let json = |i| format!(r#"{{"sessionId":"s","turnId":"t{i}"}}"#).into_bytes();
        (0..n).map(|i| Arc::new(Item::new(i, json(i)).unwrap())).collect()
    }

    fn run(c: &Client, n: usize) -> Vec<Outcome> {
        let mut out = vec![None; n];
        c.deliver(&items(n), &mut |item, o| assert!(out[item.owner].replace(o).is_none(), "reported twice"));
        out.into_iter().map(|o| o.expect("not reported")).collect()
    }

    #[test]
    fn one_poison_turn_does_not_block_its_batch() {
        for (status, delivery) in [(500, Delivery::Failed), (422, Delivery::Rejected), (503, Delivery::Failed)] {
            let (url, stored) = serve(move |ids| if ids.iter().any(|i| i == "t37") { status } else { 200 });
            let c = client(&url);
            let out = run(&c, 100);
            assert!(matches!(&out[37], Outcome::Suspect(d, m) if *d == delivery && m.contains("nope")));
            assert_eq!(out.iter().filter(|o| **o == Outcome::Delivered(Delivery::Sent)).count(), 99);
            assert_eq!(stored.lock().unwrap().len(), 99);
            assert!(!c.is_down());
        }
    }

    #[test]
    fn oversized_batches_shrink() {
        let (url, stored) = serve(|ids| if ids.len() > 10 { 413 } else { 200 });
        assert!(run(&client(&url), 64).iter().all(|o| *o == Outcome::Delivered(Delivery::Sent)));
        assert_eq!(stored.lock().unwrap().len(), 64);
    }

    #[test]
    fn outages_stop_quickly() {
        for status in [500, 503, 422] {
            let (url, _) = serve(move |_| status);
            let c = client(&url);
            let out = run(&c, 100);
            assert!(c.is_down() && !c.accepted_any(), "{status}");
            assert!(out.contains(&Outcome::Deferred));
        }
    }

    #[test]
    fn auth_and_wrong_endpoints_are_fatal_at_once() {
        for status in [401, 403, 404, 302, 426] {
            let (url, _) = serve(move |ids| {
                assert_eq!(ids.len(), 5, "must not be split");
                status
            });
            let c = client(&url);
            assert!(run(&c, 5).iter().all(|o| *o == Outcome::Deferred));
            assert!(c.error().unwrap().contains(&status.to_string()));
        }
        let ack = |id| serde_json::json!({"data": {"results": [{"sessionId": "s", "turnId": id, "duplicate": true}]}});
        assert_eq!(classify(200, &ack("t0"), None, &items(1)).unwrap(), [Delivery::Duplicate]);
        for bad in [Value::Null, ack("t1")] {
            assert!(matches!(classify(200, &bad, None, &items(1)), Err(Failure::Fatal(_))));
        }
    }

    #[test]
    fn transient_errors_are_retried() {
        let calls = Mutex::new(0);
        let (url, _) = serve(move |_| {
            let mut n = calls.lock().unwrap();
            *n += 1;
            if *n <= 2 { 502 } else { 200 }
        });
        assert!(run(&client(&url), 3).iter().all(|o| *o == Outcome::Delivered(Delivery::Sent)));
        let c = client("http://127.0.0.1:1");
        assert!(run(&c, 3).iter().all(|o| *o == Outcome::Deferred));
    }

    #[test]
    fn rate_limits_are_waited_out_without_splitting() {
        let calls = Mutex::new(0);
        let (url, _) = serve(move |ids| {
            assert_eq!(ids.len(), 3);
            let mut n = calls.lock().unwrap();
            *n += 1;
            if *n <= 20 { 429 } else { 200 }
        });
        assert!(run(&client(&url), 3).iter().all(|o| *o == Outcome::Delivered(Delivery::Sent)));

        let body = serde_json::json!({"error": {"retryAfterMs": 200}});
        let limited = classify(429, &body, Some(Duration::from_secs(1)), &items(1));
        assert!(matches!(limited, Err(Failure::Throttled { retry_after: Some(d), .. }) if d.as_millis() == 200));
    }

    #[test]
    fn batches_respect_both_limits() {
        let mut b = Batcher::default();
        let item = |owner, json| Item { owner, json, ids: Ids { session_id: String::new(), turn_id: String::new() } };
        let big = |owner| item(owner, vec![b'x'; MAX_BATCH_BYTES / 2 + 1]);
        assert!(b.push(big(0)).is_none());
        assert_eq!(b.push(big(1)).unwrap().len(), 1);
        b.take();
        let sizes: Vec<usize> = (0..250).filter_map(|i| b.push(item(i, vec![b'x']))).map(|v| v.len()).collect();
        assert_eq!((sizes, b.take().unwrap().len()), (vec![100, 100], 50));
    }
}
