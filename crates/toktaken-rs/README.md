# toktaken-rs

One-shot, incremental usage reporter for TokTaken. Each run scans local agent sessions for new
token usage, uploads it and exits. It installs no hooks and leaves no process behind.

```sh
cargo install --path crates/toktaken-rs

toktaken-rs login              # create a device key in the browser
toktaken-rs --dry-run          # show what would be uploaded
toktaken-rs                    # scan and upload every harness
toktaken-rs codex --since 7d   # limit the harness and time range
```

Run it from cron or launchd to report periodically; overlapping runs exit immediately. See
`toktaken-rs --help` for all options. The exit code is 0 when everything was delivered, 1 when
something is left for the next run, and 2 for invalid arguments.

## Privacy

Only usage metadata is uploaded: models, token counts, timings, statuses, tool versions and
subagent roles. Prompts, replies, code and file paths are never part of the payload.

Session, turn, request and agent ids, project names and all tag values are replaced with keyed
digests, such as `project_3f9a0c1b2d4e`. The key is created on first use in `mask.key` next to
`config.json` and is never uploaded. Keep it: with a new key, uploading the same data again counts
it twice. Copy it to other machines if a project should have the same name on all of them.

## Compatibility with `@toktaken/harness-cli`

- Uses the same `config.json` and environment variables. `login` updates only the server address
  and device key.
- Shares `cursors/`, `spool/` and `dead-letter/`, so either tool continues where the other stopped.
  Turns still queued in the spool are uploaded, masked.
- Uploads masked ids, which the server cannot match with unmasked ones. Re-uploading data that the
  official CLI or an earlier version already reported (`--include-reported`) counts it twice,
  unless the device's old data is deleted first.
- Keeps its own `scan-state.json` in the state directory. Deleting it only costs a full rescan.

Intended differences:

- Turns with more than 500 requests are split into `<turnId>:part:<n>` instead of being truncated.
- Durations that do not fit the database's 32-bit columns are reported as 0 (unknown).
- Antigravity's last turn is reported after 10 idle minutes, because it has no end marker.

## How it works

- **Scan.** Unchanged files are skipped by size, mtime and inode. Claude transcripts that grew are
  read from the start of their last turn. Message content is skipped without being decoded.
- **Upload.** Batches hold up to 100 turns or 512 KiB, with four concurrent requests per upstream. The server
  stores a batch in one transaction, so a failing batch is split until the offending turn is
  alone. That turn goes to the spool, or to `dead-letter/` if it was rejected; the rest is stored.
- **Commit.** A session's cursor advances only after all of its turns are settled, about every
  five seconds, so an interrupted run resumes where it stopped.
