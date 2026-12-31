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

Session, turn, request, agent and project ids are keyed digests as defined by
[Telemetry V2](../../docs/telemetry-v2-design.md). The key is created on first use in
`privacy/<localId>/mask.key` next to `config.json` and is never uploaded. Keep it: with a new key,
uploading the same data again counts it twice.

Two things go further than the official CLI:

- Tag values such as the originator are digested as well (`tag_3f9a0c1b2d4e`).
- No part of a project name is sent. The dashboard shows projects by the start of their id until
  they are given an alias there.

## Compatibility with `@toktaken/harness-cli`

- Speaks Telemetry V2 and uses the same `config.json`, environment variables and identity key, so
  both tools produce the same ids and the server recognizes data the other one already uploaded.
- Keeps its own state in `v2/toktaken-rs/` in the state directory. Deleting it costs a full rescan
  and upload, which the server answers with duplicates.
- Does not support the `deepseek-harness` and `openclaw` harnesses.

## How it works

- **Scan.** Unchanged files are skipped by size, mtime and inode. Claude transcripts that grew are
  read from the start of their last turn. Message content is skipped without being decoded.
- **Upload.** Batches hold up to 100 turns or 512 KiB, with four concurrent requests per upstream. The server
  stores a batch in one transaction, so a failing batch is split until the offending turn is
  alone. That turn goes to the spool, or to `dead-letter/` if it was rejected; the rest is stored.
  Rate limits are waited out.
- **Commit.** A session's cursor advances only after all of its turns are settled, about every
  five seconds, so an interrupted run resumes where it stopped.
