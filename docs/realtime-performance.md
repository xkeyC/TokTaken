# Realtime performance and reliability

## Runtime design

The in-memory realtime store keeps a request identity map for correction and idempotency. Each accepted request contributes to retractable per-minute totals and device and project groups. Replacements remove the previous contribution before adding the new one. Durable turn records and hydrated seed rows remain authoritative over transient pulses. The raw request identity map is retained for deletion, expiry, and correction behavior, while dashboard reads use minute aggregates.

Cold-start hydration reads bounded pages ordered by descending `(occurred_at, device_id, session_id, turn_id, request_id)`. A page uses an exclusive compound cursor and fetches one extra row to detect continuation. Equal timestamps are retained. A failed page can be retried from the first page because seed application is idempotent and authoritative records take precedence. Device and user eviction markers filter rows that arrive while hydration is in progress.

Existing clients continue to use the snapshot and delta protocol. New browser clients request `bucketMode: "minuteBuckets"`. Their initial frame contains the visible sparse rows and labels. Rows use `[kind, entityKey, unixMinute, tokens, costNanoUsd, requestCount]`, with separate total and ranking dimensions. Follow-up frames carry absolute replacements, zero rows for cleared cells, and label changes. The server coalesces dirty changes over 200 ms. The browser assembles the existing overview response, totals, rankings, and chart points from integer Nano-USD values. Local expiry removes bucket rows and labels that leave the 30-minute window while the feed is idle.

Personal project rows are keyed by the Telemetry V2 project wire ID, or `unassigned`. The store labels them with the short code, and the service layer replaces visible labels with the owner's directory name (alias, masked label, short code) in one batched lookup per frame. An alias or masked-label change rebuilds the bucket baseline and sends a label-only delta. Turn records backfilled between the 30-minute window and the retention margin are stored for corrections without waking dashboard feeds.

Organization feeds expose totals and member rows only. They omit device IDs, project keys, request IDs, and precise request timestamps. Personal feeds keep device and project dimensions separate from the total dimension, so the browser does not add ranking rows into totals. Epochs and consecutive versions detect stale or missing frames. A gap asks the server for a new baseline. HTTP fallback remains available and checks the latest WebSocket baseline before returning a response.

Dashboard writes check each socket's queued byte count before sending. A socket over its limit is closed with a retryable slow-consumer code and can resubscribe from a fresh baseline. Other subscribers continue independently. The configured per-socket buffer is the current resource boundary. A global connection-count limit is not set because deployment concurrency and proxy limits are not established here.

## Configuration

| Variable | Default | Purpose |
| --- | ---: | --- |
| `TELEMETRY_REALTIME_SEED_PAGE_SIZE` | `1000` | Maximum durable request rows applied per cold-start seed page |
| `TELEMETRY_REALTIME_WS_MAX_BUFFERED_BYTES` | `1048576` | Maximum queued JSON bytes for a dashboard WebSocket before it is closed for resync |

Both values are clamped to a positive integer. The buffer limit is per socket, so total queued memory still scales with active clients. Dashboard WebSockets negotiate per-message deflate with context takeover disabled and a 1 KiB compression threshold. Deployments can disable this extension at the proxy, so verify negotiation on the browser connection.

## Synthetic benchmark

The benchmark used the API unit-test process, an in-memory store, a fixed timestamp, 100 organization members, and 180,000 synthetic requests in the 30-minute window. It measured one initial view, one request correction, and a 100-update burst. Frame sizes are uncompressed JSON byte lengths. Durations use `performance.now()`. Heap growth uses `process.memoryUsage().heapUsed` after explicit GC enabled with `NODE_OPTIONS=--expose-gc`, before loading and before view work. The measurements are single-run evidence and are sensitive to Node and garbage-collection state. No production or real-user data was used.

| Measurement | Previous raw-request scan | Current aggregate and bucket path |
| --- | ---: | ---: |
| Organization initial view or bucket aggregation | 21.9 ms | 1.82 ms legacy view, 1.94 ms bucket view |
| Single dirty refresh or bucket delta construction | 12.2 ms | 0.80 ms legacy view, 0.096 ms bucket delta |
| 100-update burst refresh or bucket delta construction | 16.1 ms | 0.75 ms legacy view, 0.078 ms bucket delta |
| Initial frame | 25,607 bytes legacy | 25,698 bytes legacy, 132,456 bytes bucket snapshot |
| Single update frame | 309 bytes legacy | 309 bytes legacy, 253 bytes bucket delta |
| 100-update coalesced frame | 309 bytes legacy | 309 bytes legacy, 253 bytes bucket delta |
| Heap growth while loading 180,000 requests | 50.2 MB | 55.3 MB |

The current unit-test run reported the measurements shown in the right column. Its heap load delta was 55,340,160 bytes. The earlier raw-scan baseline reported 50.2 MB. These values come from separate process runs, so the estimated memory increase is about 5.1 MB and remains sensitive to runtime state. The uncompressed bucket snapshot is about 5.2 times larger than the legacy initial frame for this dense synthetic dataset. With the configured WebSocket per-message deflate, its representative level-3 compressed JSON body measured 10,466 bytes, below the 25,698-byte legacy frame. Steady-state bucket deltas were smaller in this run. Compression adds CPU and its ratio depends on data and proxy negotiation, so production byte counters and CPU must be measured before changing thresholds.

## Verification and limitations

Unit coverage checks incremental aggregation against a full request-map reference after corrections, minute changes, group moves, deletion, expiry, and scope isolation. Browser tests cover absolute replay, zeroing, rolling expiry, ranking parity, epoch changes, version-gap recovery, and HTTP fallback ordering. API tests cover mixed legacy and bucket subscriptions, compact absolute updates, organization privacy, and reconnection.

The original contributor run could not start its PostgreSQL-backed functional suite. The integration run on the parent branch later passed the full suite on isolated PostgreSQL 17.12, including the minute-bucket WebSocket and bounded seed-page tests. Tests use synthetic data and do not establish production concurrency, compression CPU, or heap headroom.
