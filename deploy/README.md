# API and telemetry rollup worker deployment

The API image currently has no orchestrator-specific deployment manifest. Its
default command still runs `node ace.js migration:run --force` before starting
the HTTP server. Keep `RUN_MIGRATIONS_ON_START=true` for existing deployments.

Production rollup consumers are disabled unless selected explicitly. Choose one
mode for the deployment.

- `TELEMETRY_ROLLUP_WORKER_MODE=disabled` leaves the dirty queue untouched.
- `TELEMETRY_ROLLUP_WORKER_MODE=embedded` starts one consumer loop in each API
  process. Use only with a single API replica.
- `TELEMETRY_ROLLUP_WORKER_MODE=external` keeps API replicas free of embedded
  consumers and permits the continuous Ace worker command. Run exactly one
  dedicated worker replica with `node ace.js telemetry:rollup-worker`. PostgreSQL
  advisory transaction locks protect per-user recomputations if two workers
  overlap during a restart, but that is a recovery safeguard, not a reason to
  run multiple replicas.

The `TELEMETRY_EMBEDDED_ROLLUP_WORKER` boolean remains as a compatibility fallback
only when the mode variable is unset. An explicit mode takes precedence. A
continuous worker command exits with an error unless the mode is `external`.
`node ace.js telemetry:rollup-worker --once` remains available for an explicit
manual drain in any mode.

## Safe schema rollout for large telemetry tables

1. Rehearse the migration on a recent synthetic or sanitized copy with the same
   PostgreSQL major version, representative row counts, and the production
   deployment command. Never use production credentials for the rehearsal.
2. Capture `EXPLAIN (ANALYZE, BUFFERS)` and migration duration. Identify lock
   acquisition and table rewrite behavior before rollout. Prefer additive,
   concurrent index operations in a new migration when supported. Do not rewrite
   an already-applied migration.
3. Run a one-off migration job with `node ace.js migration:run --force` while
   API replicas have `RUN_MIGRATIONS_ON_START=false`. Keep the current API image
   available for rollback and verify schema and application health before
   enabling consumers.
4. Deploy API replicas with the same additive-schema-compatible release and
   `TELEMETRY_ROLLUP_WORKER_MODE=external`. Start one worker replica with
   `node ace.js telemetry:rollup-worker`. Scale or restart that worker separately
   from the HTTP fleet.
5. For rollback, stop the worker first. Roll back API code only when the schema
   remains backward-compatible. Do not automatically run a destructive `down`
   migration against populated rollup or fact tables. Rehearse any required
   reverse migration against a disposable copy, and retain a snapshot/restore
   path for table-rewriting changes.

The repository does not show the external platform's worker, job, replica, or
alert configuration. Operators must map the command and environment variables
above to their deployment system and verify the worker process is present.
