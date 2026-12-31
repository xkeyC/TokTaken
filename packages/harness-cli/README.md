# TokTaken CLI

## Inspect and recover dead letters

Run `toktaken doctor` to check upstream health, the relay, harness installations, and the local queue. The command and the Hub’s doctor view are read-only. They show the failed targets, recorded errors, and reasons a file can or cannot be recovered. A file can have several diagnostic categories.

```sh
toktaken doctor
toktaken doctor --repair --upstream secondary
toktaken doctor --repair
toktaken flush
```

Choose the filtered repair for one upstream or omit the filter to recover all eligible failures. Repair works offline. It normalizes legacy payloads, merges failed targets into the spool, and preserves confirmed sibling deliveries. The spool write completes before removal of the matching archive. If interrupted, rerun the same repair command.

Legacy timings above the signed 32-bit limit become unknown during recovery. Clean IDs keep their values. IDs containing NUL bytes use the same deterministic hashes as live reporting.

Corrupt records, invalid identities or usage, and records with ambiguous, removed, or disabled targets stay archived. Check the explanation for each file and restore the original upstream configuration if needed. A legacy record without destination information requires a single configured upstream.

Repair starts no uploads or relay. Run `toktaken flush` when ready to send the backlog, or `toktaken flush --upstream secondary` to deliver only to that upstream. Normal hook and relay activity can also flush pending entries.

## Streaming historical sync

Run `toktaken sync all` to read sessions in discovery order. Use `--concurrency 1` for serial reads or set a prefetch window from 1 to 16 (default 4). A slow upload pauses the scan after the current window. The CLI stages up to 200 turns per chunk and waits for delivery before requesting more. A session cursor advances only after the last turn and all earlier turns have been acknowledged by every enabled upstream. For sources that can share a session ID, such as OpenClaw SQLite and legacy JSONL, the CLI keeps cursor metadata until every source has been scanned. An interruption can cause an idempotent replay. Date-filtered sync keeps separate cursors.

All seven built-in adapters expose `streamTurns`. Callers can still use `collectTurns` to get a complete array. Memory usage depends on the largest sessions in the window, including their subagents, and the number of file fingerprints, session headers and delivery IDs. A third-party adapter that implements only `collectTurns` still materializes its whole result.

## Reproduce the sync and hook benchmark

From the repository root with the frozen workspace dependencies installed, use Node 24 with SQLite and Zstandard, Git with local commit `c05cd0f`, and `tar`.

```sh
node packages/harness-cli/scripts/benchmark-sync-and-hook.mjs
```

The script builds the baseline and working sources in a temporary directory and measures both on the same generated corpus. It uses isolated home directories and a mock upload service with a 5 ms delay per request. It compares complete turn payloads and cursor watermarks, excluding cursor write timestamps. The output reports median wall time in milliseconds and median process peak RSS in MiB. The full scan uses dry-run mode, the upload seeds the unchanged scan, and the append scan adds one turn to 10% of sessions. Hook timings include spawning Node with an empty JSON object on stdin. Module counts come from separate traced runs.

Set `BENCH_SESSIONS` to change the number of sessions per format (default 60) or `BENCH_REPEATS` to change scan repetitions (default 3, with at least 9 samples for each hook).
