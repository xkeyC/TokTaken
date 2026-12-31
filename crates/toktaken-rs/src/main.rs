mod activity;
mod config;
mod jsonl;
mod login;
mod mask;
mod model;
mod normalize;
mod scan;
mod store;
mod sync;
mod time;
mod upload;

use std::path::PathBuf;
use std::process::ExitCode;

use crate::mask::Mask;
use crate::scan::{Ctx, HARNESSES};
use crate::sync::{Options, Report};
use crate::time::{now_ms, parse_iso};
use crate::upload::Client;

const HELP: &str = "\
Usage: toktaken-rs [sync] [<harness>...|all] [options]
       toktaken-rs login [--api-url <url>]

Scans local agent sessions for new token usage and uploads it once. Installs no hooks and
leaves nothing running; run it from cron or launchd to report periodically.

Harnesses: antigravity-cli, claude-code, codex, pi, opencode (default: all)

Options:
  --dry-run             Scan and print what would be uploaded, without changing anything
  --since <7d|12h|ISO>  Only sessions active and turns ended since then
  --session <id>        Only this session
  --data-dir <path>     Read this directory instead of the harness default
  --upstream <name>     Upload only to this upstream (repeatable); does not mark data as reported
  --include-reported    Scan everything again, including data already reported
  --threads <n>         Scanner threads (default: half the cores, at most 6)
  -h, --help
  -V, --version

`login` creates a device key by approving this device in the browser and stores it in
config.json, which is shared with the official CLI. TOKTAKEN_API_URL and TOKTAKEN_DEVICE_KEY
override the file.
";

struct Args {
    harnesses: Vec<&'static str>,
    dry_run: bool,
    since_ms: Option<i64>,
    session: Option<String>,
    data_dir: Option<PathBuf>,
    upstreams: Vec<String>,
    include_reported: bool,
    threads: usize,
}

enum Command {
    Login(Option<String>),
    Sync(Args),
    Help,
    Version,
}

fn parse_args(raw: impl Iterator<Item = String>) -> Result<Command, String> {
    let cores = std::thread::available_parallelism().map_or(2, |n| n.get());
    let mut args = Args {
        harnesses: Vec::new(),
        dry_run: false,
        since_ms: None,
        session: None,
        data_dir: None,
        upstreams: Vec::new(),
        include_reported: false,
        threads: (cores / 2).clamp(1, 6),
    };
    let mut raw = raw.peekable();
    if raw.next_if(|a| a == "login").is_some() {
        return parse_login(raw);
    }
    raw.next_if(|a| a == "sync");
    while let Some(arg) = raw.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f.to_owned(), Some(v.to_owned())),
            _ => (arg, None),
        };
        let mut value =
            || inline.clone().or_else(|| raw.next()).filter(|v| !v.is_empty()).ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "-h" | "--help" => return Ok(Command::Help),
            "-V" | "--version" => return Ok(Command::Version),
            "--dry-run" => args.dry_run = true,
            "--include-reported" => args.include_reported = true,
            "--session" => args.session = Some(value()?),
            "--data-dir" => args.data_dir = Some(value()?.into()),
            "--upstream" => args.upstreams.extend(value()?.split(',').map(|s| s.trim().to_lowercase())),
            "--since" => {
                let v = value()?;
                args.since_ms = Some(parse_since(&v, now_ms()).ok_or(format!("invalid --since value: {v}"))?);
            }
            "--threads" => {
                let v = value()?;
                args.threads =
                    v.parse().ok().filter(|n| (1..=256).contains(n)).ok_or(format!("invalid --threads value: {v}"))?;
            }
            "all" => args.harnesses.extend(HARNESSES),
            name => match HARNESSES.iter().find(|h| **h == name) {
                Some(h) => args.harnesses.push(h),
                None => return Err(format!("unknown argument: {name}")),
            },
        }
    }
    args.harnesses.sort_unstable();
    args.harnesses.dedup();
    if args.harnesses.is_empty() {
        args.harnesses = HARNESSES.to_vec();
    }
    if args.data_dir.is_some() && args.harnesses.len() != 1 {
        return Err("--data-dir needs exactly one harness".into());
    }
    Ok(Command::Sync(args))
}

fn parse_login(mut raw: impl Iterator<Item = String>) -> Result<Command, String> {
    let mut url = None;
    while let Some(arg) = raw.next() {
        match arg.as_str() {
            "-h" | "--help" => return Ok(Command::Help),
            "--api-url" => {
                let v = raw.next().ok_or("--api-url needs a value")?;
                url = Some(config::api_url(&v).ok_or(format!("invalid --api-url value: {v}"))?);
            }
            _ => return Err(format!("unknown argument: {arg}")),
        }
    }
    Ok(Command::Login(url))
}

fn parse_since(raw: &str, now: i64) -> Option<i64> {
    let raw = raw.trim();
    let unit = match raw.chars().last()?.to_ascii_lowercase() {
        'm' => 60_000,
        'h' => 3_600_000,
        'd' => 86_400_000,
        _ => return parse_iso(raw),
    };
    let amount: i64 = raw[..raw.len() - 1].parse().ok().filter(|n| *n >= 0)?;
    Some(now - amount.checked_mul(unit)?)
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(Command::Sync(args)) => args,
        Ok(Command::Login(url)) => {
            return match config::load().and_then(|config| login::run(&config, url, login::open_browser)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("toktaken-rs: {e}");
                    ExitCode::FAILURE
                }
            };
        }
        Ok(Command::Help) => {
            print!("{HELP}");
            return ExitCode::SUCCESS;
        }
        Ok(Command::Version) => {
            println!("toktaken-rs {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        Err(e) => {
            eprintln!("{e}\n\n{HELP}");
            return ExitCode::from(2);
        }
    };
    match execute(args) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("toktaken-rs: {e}");
            ExitCode::FAILURE
        }
    }
}

/// Returns whether everything found was delivered.
fn execute(args: Args) -> Result<bool, String> {
    let mut config = config::load()?;
    let mut clients = Vec::new();
    if !args.dry_run {
        if config.disabled {
            println!("TokTaken reporting is disabled.");
            return Ok(true);
        }
        if let Some(name) = args.upstreams.iter().find(|n| !config.upstreams.iter().any(|u| u.name == **n)) {
            return Err(format!("unknown upstream: {name}"));
        }
        config.bind()?;
        for u in &config.upstreams {
            if !(u.enabled && args.upstreams.is_empty() || args.upstreams.contains(&u.name)) {
                continue;
            }
            let key = u.device_key.as_deref().ok_or(format!("upstream {} has no device key", u.name))?;
            let id = u.local_id.as_deref().expect("bound above");
            clients.push(Client::new(u, id, key, Mask::load(&config.config_dir, id)?));
        }
        if clients.is_empty() {
            return Err("no enabled upstream".into());
        }
    }

    // SAFETY: plain syscall without pointers. Keeps a large backfill from competing with
    // interactive work; failing to lower the priority is harmless.
    unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, 10) };

    let state_dir = &config.state_dir;
    let _lock = if args.dry_run {
        None
    } else {
        match store::lock(state_dir).map_err(|e| format!("{}: {e}", state_dir.display()))? {
            Some(lock) => Some(lock),
            None => return Err("another toktaken-rs run is in progress".into()),
        }
    };
    let ctx = Ctx {
        since_ms: args.since_ms,
        session: args.session,
        data_dir: args.data_dir,
        include_reported: args.include_reported,
        cursors: args.harnesses.iter().map(|h| (*h, store::load_cursors(state_dir, h))).collect(),
        state: store::load_scan_state(state_dir),
    };
    let opts = Options {
        harnesses: args.harnesses,
        threads: args.threads,
        dry_run: args.dry_run,
        commit: args.upstreams.is_empty(),
    };
    let report = sync::run(ctx, &opts, &clients, state_dir).map_err(|e| e.to_string())?;
    Ok(print_report(&report, &clients))
}

fn print_report(report: &Report, clients: &[Client]) -> bool {
    for (harness, s) in &report.harnesses {
        println!(
            "[{harness}] Scanned {} session(s), {} unchanged: found {} turn(s), {} request(s).",
            s.scanned, s.unchanged, s.turns, s.requests
        );
        for t in &s.samples {
            println!(
                "    • {}  {}  project={}  reqs={}  tokens={}",
                t.turn_id,
                t.ended_at,
                t.project_key.as_deref().unwrap_or("-"),
                t.requests.len(),
                t.requests.iter().map(|r| r.usage.total()).sum::<u64>()
            );
        }
    }
    if report.spooled > 0 {
        println!("[spool] {} turn(s) queued by earlier runs.", report.spooled);
    }
    let mut complete = true;
    for (client, s) in clients.iter().zip(&report.upstreams) {
        println!(
            "[{}] sent={}, duplicates={}, deferred={}, retrying={}, dropped={}",
            client.name, s.sent, s.duplicates, s.deferred, s.retrying, s.dropped
        );
        if let Some(error) = client.error() {
            eprintln!("[{}] stopped: {error}", client.name);
        }
        complete &= s.deferred == 0 && client.error().is_none();
    }
    complete
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Args, String> {
        match parse_args(args.iter().map(|s| s.to_string()))? {
            Command::Sync(a) => Ok(a),
            _ => Err("not sync".into()),
        }
    }

    #[test]
    fn arguments() {
        assert_eq!(parse(&[]).unwrap().harnesses, HARNESSES);
        let a = parse(&["sync", "codex", "--upstream=A,b", "--threads", "3", "--dry-run"]).unwrap();
        assert_eq!(
            (a.harnesses, a.upstreams, a.threads, a.dry_run),
            (vec!["codex"], vec!["a".into(), "b".into()], 3, true)
        );
        for bad in [&["nope"][..], &["--since"], &["--since", "x"], &["--threads", "0"], &["--data-dir", "x"]] {
            assert!(parse(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn since_values() {
        assert_eq!(parse_since("2h", 10_000_000), Some(2_800_000));
        assert_eq!(parse_since("1970-01-02", 0), Some(86_400_000));
        assert_eq!(parse_since("-1d", 0), None);
        assert_eq!(parse_since("天", 0), None);
    }
}
