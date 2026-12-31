//! One run: scan in parallel, upload while scanning, and mark a session as reported only once
//! all of its turns have been delivered.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, IsTerminal, Write};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::model::Turn;
use crate::scan::{self, Ctx, Output, Unit};
use crate::store::{self, Cursor, Delivery, ScanState, SpoolEntry, read_spool, save_cursors, save_scan_state};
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

/// What becomes durable once an owner's turns are all delivered.
enum Pending {
    Session { harness: &'static str, cursors: Vec<Cursor>, files: Vec<(String, store::FileState)>, commit: bool },
    Spool(SpoolEntry),
}

struct Owner {
    pending: Pending,
    open: usize,
    deferred: bool,
    /// Outcome and error of a spool entry, which belongs to a single upstream.
    result: Option<(Delivery, String)>,
}

type Scanned = (&'static str, Output);

struct Suspect {
    upstream: usize,
    item: Arc<Item>,
    delivery: Delivery,
    error: String,
}

struct Ledger<'a> {
    state_dir: &'a Path,
    clients: &'a [Client],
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
        if let Some(o) = self.owners.get_mut(&owner) {
            o.result = Some((delivery, error));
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
        let Some(owner) = self.owners.remove(&id) else { return };
        match owner.pending {
            Pending::Session { harness, cursors, files, commit } => {
                if commit && !owner.deferred && self.commit {
                    self.cursors.entry(harness).or_default().extend(cursors);
                    self.state.extend(files);
                    self.dirty = true;
                }
            }
            Pending::Spool(entry) => {
                let Some((delivery, error)) = owner.result else { return };
                if let Err(e) = entry.settle(self.state_dir, delivery, &error) {
                    eprintln!("spool: {e}");
                }
            }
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
            let from_spool = matches!(self.owners.get(&s.item.owner), Some(Owner { pending: Pending::Spool(_), .. }));
            if !from_spool {
                let entry = SpoolEntry::new(self.state_dir, &client.id, &s.item.json)?;
                entry.settle(self.state_dir, s.delivery, &s.error)?;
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

pub fn run(ctx: Ctx, opts: &Options, clients: &[Client], state_dir: &Path) -> io::Result<Report> {
    let units = scan::discover(&opts.harnesses, &ctx);
    let spool = read_spool(state_dir);
    let mut report = Report {
        harnesses: opts.harnesses.iter().map(|h| (*h, HarnessStats::default())).collect(),
        spooled: spool.len(),
        upstreams: Vec::new(),
    };
    let ledger = Mutex::new(Ledger {
        state_dir,
        clients,
        owners: HashMap::new(),
        suspects: Vec::new(),
        stats: vec![UpstreamStats::default(); clients.len()],
        state: ctx.state.clone(),
        cursors: HashMap::new(),
        dirty: false,
        commit: opts.commit,
    });

    thread::scope(|s| {
        let (events, inbox) = sync_channel::<Scanned>(opts.threads);
        let next = Arc::new(AtomicUsize::new(0));
        let all_down = move || !clients.is_empty() && clients.iter().all(Client::is_down);
        for _ in 0..opts.threads {
            let (events, next, units, ctx) = (events.clone(), next.clone(), &units, &ctx);
            s.spawn(move || {
                while let Some(unit) = units.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let unit: &Unit = unit;
                    if all_down() || events.send((unit.harness, scan::run(unit, ctx))).is_err() {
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
        let mut feed = Feed { clients, batchers: queues.iter().map(|_| Batcher::default()).collect(), queues };
        feed.spool(spool, &ledger)?;
        feed.collect(&inbox, &ledger, &mut report, opts, units.len())
    })?;

    let mut ledger = ledger.into_inner().unwrap();
    ledger.resolve_suspects()?;
    ledger.persist()?;
    report.upstreams = ledger.stats;
    Ok(report)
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

/// Turns scan results into batches for every upstream.
struct Feed<'a> {
    clients: &'a [Client],
    batchers: Vec<Batcher>,
    queues: Vec<SyncSender<Arc<Vec<Arc<Item>>>>>,
}

/// Owner ids of spool entries start here, those of sessions at 0.
const SPOOL_OWNERS: usize = usize::MAX / 2;

impl Feed<'_> {
    /// Registers `pending` as waiting for `items` before any of them can be delivered.
    fn submit(
        &mut self,
        ledger: &Mutex<Ledger>,
        owner: usize,
        pending: Pending,
        items: Vec<(usize, Vec<u8>)>,
    ) -> io::Result<()> {
        {
            let mut l = ledger.lock().unwrap();
            l.owners.insert(owner, Owner { pending, open: items.len(), deferred: false, result: None });
            l.close(owner);
        }
        for (upstream, json) in items {
            if let Some(batch) = self.batchers[upstream].push(Item::new(owner, json)?) {
                let _ = self.queues[upstream].send(Arc::new(batch));
            }
        }
        Ok(())
    }

    /// Entries for upstreams that are not part of this run stay where they are.
    fn spool(&mut self, entries: Vec<SpoolEntry>, ledger: &Mutex<Ledger>) -> io::Result<()> {
        for (i, entry) in entries.into_iter().enumerate() {
            if let Some(upstream) = self.clients.iter().position(|c| c.id == entry.upstream) {
                let items = vec![(upstream, entry.payload().to_vec())];
                self.submit(ledger, SPOOL_OWNERS + i, Pending::Spool(entry), items)?;
            }
        }
        Ok(())
    }

    fn collect(
        &mut self,
        inbox: &Receiver<Scanned>,
        ledger: &Mutex<Ledger>,
        report: &mut Report,
        opts: &Options,
        total: usize,
    ) -> io::Result<()> {
        let mut progress = Progress::new(total);
        let mut last_commit = Instant::now();
        loop {
            match inbox.recv_timeout(Duration::from_millis(200)) {
                Ok((harness, out)) => {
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
                    let mut items = Vec::with_capacity(out.turns.len() * self.clients.len());
                    for (i, client) in self.clients.iter().enumerate() {
                        for turn in &out.turns {
                            match client.mask.wire(turn) {
                                Some(wire) => items.push((i, serde_json::to_vec(&wire)?)),
                                None => ledger.lock().unwrap().stats[i].dropped += 1,
                            }
                        }
                    }
                    let commit = !out.partial;
                    let pending = Pending::Session { harness, cursors: out.cursors, files: out.files, commit };
                    self.submit(ledger, progress.scanned, pending, items)?;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            let mut l = ledger.lock().unwrap();
            if last_commit.elapsed() >= COMMIT_INTERVAL {
                l.persist()?;
                last_commit = Instant::now();
            }
            progress.draw(Some(&l.stats));
        }
        for (batcher, queue) in self.batchers.iter_mut().zip(&self.queues) {
            if let Some(batch) = batcher.take() {
                let _ = queue.send(Arc::new(batch));
            }
        }
        progress.clear();
        Ok(())
    }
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
