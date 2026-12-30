//! One run: scan in parallel, upload while scanning, and mark a session as reported only once
//! all of its turns have been delivered.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::mask::Mask;
use crate::model::Turn;
use crate::normalize::sanitize;
use crate::scan::{self, Ctx, Output, Unit};
use crate::store::{self, Cursor, Delivery, ScanState, SpoolEntry, save_cursors, save_scan_state, spool_files};
use crate::upload::{Batcher, Client, Item, Outcome, WORKERS};

/// How often progress is persisted, so an interrupted backfill resumes where it stopped.
const COMMIT_INTERVAL: Duration = Duration::from_secs(5);

pub struct Options {
    pub harnesses: Vec<&'static str>,
    pub threads: usize,
    pub dry_run: bool,
    /// False when uploading to a subset of upstreams: the others still need the data.
    pub commit: bool,
}

#[derive(Default)]
pub struct HarnessStats {
    pub scanned: usize,
    pub unchanged: usize,
    pub turns: usize,
    pub requests: usize,
    /// Newest turns first; only collected for dry runs.
    pub samples: Vec<Turn>,
}

#[derive(Default, Clone)]
pub struct UpstreamStats {
    pub sent: usize,
    pub duplicates: usize,
    pub deferred: usize,
    /// Kept in the spool for another attempt because the server failed on this turn alone.
    pub retrying: usize,
    pub dropped: usize,
}

pub struct Report {
    pub harnesses: BTreeMap<&'static str, HarnessStats>,
    pub spooled: usize,
    pub upstreams: Vec<UpstreamStats>,
}

enum Event {
    Scanned(&'static str, Output),
    Spooled(SpoolEntry, Box<Turn>),
}

/// What becomes durable once an owner's turns are all delivered.
enum Pending {
    Session { harness: &'static str, cursors: Vec<Cursor>, files: Vec<(String, store::FileState)>, commit: bool },
    Spool(SpoolEntry),
}

struct Owner {
    pending: Option<Pending>,
    open: usize,
    deferred: bool,
    /// (upstream, result, error) for spool entries.
    results: Vec<(String, Delivery, String)>,
}

struct Suspect {
    upstream: usize,
    item: Arc<Item>,
    delivery: Delivery,
    error: String,
}

struct Ledger<'a> {
    state_dir: &'a Path,
    clients: &'a [Client],
    enabled: Vec<String>,
    owners: HashMap<usize, Owner>,
    suspects: Vec<Suspect>,
    stats: Vec<UpstreamStats>,
    state: ScanState,
    cursors: HashMap<&'static str, Vec<Cursor>>,
    dirty: bool,
    commit: bool,
}

impl Ledger<'_> {
    fn settle(&mut self, upstream: usize, owner: usize, delivery: Delivery, error: String) {
        let stats = &mut self.stats[upstream];
        match delivery {
            Delivery::Sent => stats.sent += 1,
            Delivery::Duplicate => stats.duplicates += 1,
            Delivery::Rejected => stats.dropped += 1,
            Delivery::Failed => stats.retrying += 1,
        }
        let name = self.clients[upstream].name.clone();
        if let Some(o) = self.owners.get_mut(&owner) {
            o.results.push((name, delivery, error));
            o.open -= 1;
        }
        self.close(owner);
    }

    fn defer(&mut self, upstream: usize, owner: usize) {
        self.stats[upstream].deferred += 1;
        if let Some(o) = self.owners.get_mut(&owner) {
            o.deferred = true;
            o.open -= 1;
        }
        self.close(owner);
    }

    fn close(&mut self, id: usize) {
        if self.owners.get(&id).is_none_or(|o| o.open > 0) {
            return;
        }
        let Some(mut owner) = self.owners.remove(&id) else { return };
        match owner.pending.take() {
            Some(Pending::Session { harness, cursors, files, commit }) => {
                if commit && !owner.deferred && self.commit {
                    self.cursors.entry(harness).or_default().extend(cursors);
                    self.state.extend(files);
                    self.dirty = true;
                }
            }
            Some(Pending::Spool(entry)) if !owner.results.is_empty() => {
                if let Err(e) = entry.settle(self.state_dir, &self.enabled, &owner.results) {
                    eprintln!("spool: {e}");
                }
            }
            _ => {}
        }
    }

    /// A turn that failed alone is at fault only if the upstream accepted others. It then moves
    /// to the spool (or dead letters) so its session can advance.
    fn resolve_suspects(&mut self) -> io::Result<()> {
        for s in std::mem::take(&mut self.suspects) {
            let client = &self.clients[s.upstream];
            if client.is_down() || !client.accepted_any() {
                self.defer(s.upstream, s.item.owner);
                continue;
            }
            let from_spool =
                matches!(self.owners.get(&s.item.owner), Some(Owner { pending: Some(Pending::Spool(_)), .. }));
            if !from_spool {
                let turn: Turn = serde_json::from_slice(&s.item.json)?;
                let result = [(client.name.clone(), s.delivery, s.error.clone())];
                SpoolEntry::create(self.state_dir, &turn).settle(self.state_dir, &[], &result)?;
            }
            self.settle(s.upstream, s.item.owner, s.delivery, s.error);
        }
        Ok(())
    }

    /// Cursors first: a scan state without its cursor is ignored, the reverse only costs time.
    fn persist(&mut self) -> io::Result<()> {
        if !std::mem::take(&mut self.dirty) {
            return Ok(());
        }
        for (harness, cursors) in self.cursors.drain() {
            save_cursors(self.state_dir, harness, &cursors)?;
        }
        save_scan_state(self.state_dir, &self.state)
    }
}

pub fn run(ctx: Ctx, opts: &Options, clients: &[Client], state_dir: &Path, mask: &Mask) -> io::Result<Report> {
    let units = scan::discover(&opts.harnesses, &ctx);
    let spool = spool_files(state_dir);
    let mut report = Report {
        harnesses: opts.harnesses.iter().map(|h| (*h, HarnessStats::default())).collect(),
        spooled: spool.len(),
        upstreams: Vec::new(),
    };
    let ledger = Mutex::new(Ledger {
        state_dir,
        clients,
        enabled: clients.iter().map(|c| c.name.clone()).collect(),
        owners: HashMap::new(),
        suspects: Vec::new(),
        stats: vec![UpstreamStats::default(); clients.len()],
        state: ctx.state.clone(),
        cursors: HashMap::new(),
        dirty: false,
        commit: opts.commit,
    });

    thread::scope(|s| {
        let (events, inbox) = sync_channel::<Event>(opts.threads);
        let next = Arc::new(AtomicUsize::new(0));
        let all_down = move || !clients.is_empty() && clients.iter().all(Client::is_down);
        if !opts.dry_run {
            let events = events.clone();
            s.spawn(move || send_spool(spool, &events));
        }
        for _ in 0..opts.threads {
            let (events, next, units, ctx) = (events.clone(), next.clone(), &units, &ctx);
            s.spawn(move || {
                while let Some(unit) = units.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let unit: &Unit = unit;
                    if all_down() || events.send(Event::Scanned(unit.harness, scan::run(unit, ctx))).is_err() {
                        return;
                    }
                }
            });
        }
        drop(events);

        let mut queues = Vec::new();
        for (i, client) in clients.iter().enumerate() {
            let (tx, rx) = sync_channel::<Arc<Vec<Arc<Item>>>>(WORKERS);
            let rx = Arc::new(Mutex::new(rx));
            for _ in 0..WORKERS {
                let (rx, ledger) = (rx.clone(), &ledger);
                s.spawn(move || upload_worker(i, client, &rx, ledger));
            }
            queues.push(tx);
        }
        collect(&inbox, &queues, &ledger, &mut report, opts, mask, units.len())
    })?;

    let mut ledger = ledger.into_inner().unwrap();
    ledger.resolve_suspects()?;
    ledger.persist()?;
    report.upstreams = ledger.stats;
    Ok(report)
}

fn send_spool(files: Vec<PathBuf>, events: &SyncSender<Event>) {
    for (entry, turn) in files.into_iter().filter_map(SpoolEntry::read) {
        if events.send(Event::Spooled(entry, Box::new(turn))).is_err() {
            return;
        }
    }
}

fn upload_worker(index: usize, client: &Client, queue: &Mutex<Receiver<Arc<Vec<Arc<Item>>>>>, ledger: &Mutex<Ledger>) {
    loop {
        let Ok(batch) = queue.lock().unwrap().recv() else { return };
        client.deliver(&batch, &mut |item, outcome| {
            let mut l = ledger.lock().unwrap();
            match outcome {
                Outcome::Delivered(d) => l.settle(index, item.owner, d, String::new()),
                Outcome::Deferred => l.defer(index, item.owner),
                Outcome::Suspect(delivery, error) => {
                    l.suspects.push(Suspect { upstream: index, item: item.clone(), delivery, error })
                }
            }
        });
    }
}

fn collect(
    inbox: &Receiver<Event>,
    queues: &[SyncSender<Arc<Vec<Arc<Item>>>>],
    ledger: &Mutex<Ledger>,
    report: &mut Report,
    opts: &Options,
    mask: &Mask,
    total: usize,
) -> io::Result<()> {
    let mut batchers: Vec<Batcher> = queues.iter().map(|_| Batcher::default()).collect();
    let mut progress = Progress::new(total);
    let mut last_commit = Instant::now();
    let mut next_owner = 0;
    loop {
        let event = match inbox.recv_timeout(Duration::from_millis(200)) {
            Ok(e) => Some(e),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        if let Some(event) = event {
            next_owner += 1;
            let (pending, turns, targets) = match event {
                Event::Scanned(harness, mut out) => {
                    out.turns.iter_mut().for_each(|t| mask.apply(t));
                    progress.scanned += 1;
                    let stats = report.harnesses.entry(harness).or_default();
                    stats.scanned += out.scanned;
                    stats.unchanged += out.unchanged;
                    stats.turns += out.turns.len();
                    stats.requests += out.turns.iter().map(|t| t.requests.len()).sum::<usize>();
                    if opts.dry_run {
                        stats.samples.extend(out.turns);
                        stats.samples.sort_by(|a, b| b.ended_at.cmp(&a.ended_at));
                        stats.samples.truncate(10);
                        progress.draw(None);
                        continue;
                    }
                    let commit = !out.partial;
                    let pending = Pending::Session { harness, cursors: out.cursors, files: out.files, commit };
                    (pending, out.turns, (0..queues.len()).collect::<Vec<_>>())
                }
                Event::Spooled(entry, turn) => {
                    let mut turn = sanitize(*turn);
                    mask.apply(&mut turn);
                    let l = ledger.lock().unwrap();
                    let targets = (0..queues.len()).filter(|i| entry.is_pending(&l.clients[*i].name)).collect();
                    // Older clients queued values the database cannot store.
                    (Pending::Spool(entry), vec![turn], targets)
                }
            };
            {
                let mut l = ledger.lock().unwrap();
                let open = turns.len() * targets.len();
                l.owners
                    .insert(next_owner, Owner { pending: Some(pending), open, deferred: false, results: Vec::new() });
                l.close(next_owner);
            }
            for turn in &turns {
                let json = serde_json::to_vec(turn)?;
                for &i in &targets {
                    if let Some(batch) = batchers[i].push(Item { owner: next_owner, json: json.clone() }) {
                        let _ = queues[i].send(Arc::new(batch));
                    }
                }
            }
        }
        let mut l = ledger.lock().unwrap();
        if last_commit.elapsed() >= COMMIT_INTERVAL {
            l.persist()?;
            last_commit = Instant::now();
        }
        progress.draw(Some(&l.stats));
    }
    for (batcher, queue) in batchers.iter_mut().zip(queues) {
        if let Some(batch) = batcher.take() {
            let _ = queue.send(Arc::new(batch));
        }
    }
    progress.clear();
    Ok(())
}

struct Progress {
    live: bool,
    scanned: usize,
    total: usize,
    drawn: Option<Instant>,
}

impl Progress {
    fn new(total: usize) -> Self {
        Progress { live: io::stderr().is_terminal(), scanned: 0, total, drawn: None }
    }

    fn draw(&mut self, stats: Option<&[UpstreamStats]>) {
        if !self.live || self.drawn.is_some_and(|d| d.elapsed() < Duration::from_millis(100)) {
            return;
        }
        self.drawn = Some(Instant::now());
        let mut line = format!("扫描 {}/{}", self.scanned, self.total);
        if let Some(stats) = stats {
            line += &format!("  上传 {}", stats.iter().map(|s| s.sent + s.duplicates).sum::<usize>());
        }
        let _ = write!(io::stderr(), "\r\x1b[2K{line}");
        let _ = io::stderr().flush();
    }

    fn clear(&self) {
        if self.drawn.is_some() {
            let _ = write!(io::stderr(), "\r\x1b[2K");
        }
    }
}
