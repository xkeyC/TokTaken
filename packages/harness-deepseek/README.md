# DeepSeek Harness historical sync

With a configured TokTaken device, run `toktaken sync dsh --dry-run` to preview,
then `toktaken sync dsh` to send. The canonical ID is `deepseek-harness`.
Manual `sync all` also includes this adapter. No plugin, hook or background
process is installed. Use Node.js 24 or another release with native Zstandard.

The adapter reads `session.v4.jsonl.zstd` under `$DSH_HOME/sessions` (default
`~/.dsh/sessions`). Override the sessions directory with `--data-dir`.
`--session` accepts either the raw DSH ID or the hashed telemetry session ID.
Date-filtered scans do not advance the full-history watermark.

The adapter reports settled turns and standalone compactions with recorded usage.
A turn closes at `turn/end` and a standalone compaction closes at `compaction/end`.
The watermark remains the last billable event sequence in a closed unit. A partial
Zstandard frame, invalid event sequence or invalid usage invalidates the entire
file for this scan. Unreadable files are retried on the next scan. Inherited fork
history is excluded. Session and request IDs are hashed. Prompts, replies,
tool payloads and workspace paths are excluded.

## Timing

Turn timestamps preserve the host boundaries. Active time is the union of timed
assistant streams, compactions, matched retries, tool execution and settled jobs
owned by the session within the turn. Approval intervals pause the associated
tool. Without a call ID the pause applies to all branches. User questions and plan
reviews are excluded. The adapter cannot detect hidden waits inside an opaque
tool or infer a request dispatch from `step/start`. It omits TTFT.

Request timing covers the observed stream or the interval from compaction start
to summary. Missing or invalid latency is zero. A lone opening block followed by
its settlement within 30 seconds can contribute an estimate to the turn only.
Missing evidence and long gaps lower confidence. Cache reads and writes are
preserved and reasoning tokens are a subset of output.

## Replay and legacy sessions

A logical turn emits one record with every request. The ID remains
`${sessionId}-${turnStartSeq}-0`, with the summary sequence used for a standalone
compaction. Each request keeps its hash of the raw session ID and event sequence.
For the same device, the API deduplicates by session and turn ID before inserting
requests. A normal scan skips committed cursors. `--include-reported` replays
the same IDs, including when cursors are missing.

- Previously synced turns of up to 500 requests hit their original key.
- For a fully synced legacy split turn, the original first part owns the key.
  The entire replay is a duplicate. All existing parts and their historic
  duration values remain unchanged. A fresh destination receives one turn.
- Replay cannot reconcile a partially delivered legacy split. If the first part
  exists, a replay skips missing later parts. If only later parts exist, inserting
  the full first record could duplicate their usage. Check historical delivery
  before replaying such sessions. This adapter never rewrites stored rows.
