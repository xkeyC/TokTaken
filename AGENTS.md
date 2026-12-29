# AGENTS.md — TokTaken Engineering & Architecture Guide

This document defines the mandatory architectural standards, boundaries, and workflows for **TokTaken** — a centralized, real-time LLM token telemetry and analytics platform built for large-scale growth.

All human contributors and AI coding agents MUST follow these rules strictly.

---

## 1. Domain Overview

- **Platform Purpose**: Centralized token usage, cost, latency, and observability platform across multiple LLM providers, models, projects, and agent harnesses.
- **Ingestion Granularity**: Supports real-time harness reporting at both:
  - `request` granularity (individual LLM API invocation)
  - `turn` granularity (logical user/agent turn aggregating one or more requests)
- **Scale & Storage Strategy**:
  - **Control Plane (OLTP)**: PostgreSQL via AdonisJS Lucid ORM (users, organizations, workspaces, devices, device ingestion keys, harnesses, model pricing, quotas, alert configurations).
  - **Telemetry / Analytical Plane (Time-Series / OLAP)**: Decoupled behind a pluggable storage contract (`TelemetryStoreContract`). Starts on **PostgreSQL / TimescaleDB** and is explicitly designed for seamless migration to **Apache Doris** (or dual-write cutover) without modifying domain services, HTTP APIs, or frontend code.

---

## 2. Monorepo Layout & Dependency Boundaries

```text
TokTaken/
├── apps/
│   ├── web/               # @toktaken/web — Nuxt 4 (ssr: false) + shadcn-vue + Tailwind CSS v4 + TanStack Query
│   └── api/               # @toktaken/api — AdonisJS 7 REST API + PostgreSQL + Pluggable Telemetry Store
├── packages/
│   └── shared/            # @toktaken/shared — Cross-app domain types, telemetry event/query specs, API envelopes
├── crates/
│   └── toktaken-rs/       # One-shot incremental scanner & uploader in Rust (cargo, outside the pnpm workspace)
├── docs/
│   ├── design-system.md          # Living frontend design system specification (single source of truth)
│   ├── telemetry-duration.md     # Turn/request duration reliability, zero-duration exclusion & capping rules
│   ├── telemetry-rollups.md      # Ingest-time Nano-USD cost, 1h/1d dual-cluster rollups & backfill recomputation
│   └── telemetry-realtime-ws.md  # 30m request-level ephemeral store, dual-channel WS & local singleton relay
├── docker-compose.yml     # Local PostgreSQL (TimescaleDB-ready PG 17)
├── pnpm-workspace.yaml
├── turbo.json
└── AGENTS.md
```

### Workspace Dependency Rules

1. `@toktaken/web` and `@toktaken/api` MAY import from `@toktaken/shared`.
2. `@toktaken/web` MUST NEVER import backend source files from `apps/api/app/*`.
3. `@toktaken/shared` MUST stay 100% runtime- and framework-agnostic (no Vue, Nuxt, AdonisJS, Lucid, or SQL driver imports).
4. Always manage dependencies via root `pnpm` (`pnpm --filter <pkg> add ...`). Never commit nested lockfiles inside `apps/` or `packages/`.

---

## 3. Frontend Rules (`apps/web` — `@toktaken/web`)

### 3.1 Core Stack

- **Nuxt 4 with `ssr: false`** (pure SPA mode). Do NOT add Nuxt server routes (`server/api/**`) for business logic — all APIs belong in `apps/api`.
- **UI Primitives**: `shadcn-vue` (Reka UI + Tailwind CSS v4).
- **Server State**: `@tanstack/vue-query`.
- **Styling**: Tailwind CSS v4 with semantic CSS variable design tokens (`app/assets/css/tailwind.css`) on top of the vendored M3 design system (`app/assets/css/design-system/`: `tokens.css` + `.ds-*` component classes).
- **Typography**: `--md-sys-typescale-font` — Google Sans self-hosted in `app/assets/fonts/google-sans/`, Noto Sans SC via Google Fonts in `apps/web/nuxt.config.ts`.
- **Icons**: Google Material Symbols (`Material Symbols Rounded`) rendered exclusively via `<GoogleIcon />` (`apps/web/app/components/common/GoogleIcon.vue`).

### 3.2 Living Design System, Typography & Iconography (Strict)

- **Single Source of Truth**: [`docs/design-system.md`](docs/design-system.md) is the mandatory authoritative specification for TokTaken's visual language (Material Design 3 enterprise system), color tokens, typography scale, Material Symbols icon mappings, topbar/sidebar/auth layout geometry, and public-vs-console isolation. Read and follow it before implementing or modifying any UI.
- **Typography**:
  - Use one sans-serif family for all text and numbers, with weights `400` and `500` only. No monospace for labels, IDs or metrics; aligned numeric columns use `.ds-num` / `.is-num` (`tabular-nums`).
  - Follow the exact size/weight/contrast hierarchy defined in `docs/design-system.md`.
- **Iconography (Google Material Symbols ONLY)**:
  - Render all application and layout icons through `<GoogleIcon name="..." :filled="false" :size="20" />` backed by Google `Material Symbols Rounded` variable font (`FILL`, `wght`, `GRAD`, `opsz`).
  - **NEVER** import `@lucide/vue` / `lucide-vue-next` or write ad-hoc utility SVGs inside application code (`components/common/**`, `components/layout/**`, `components/features/**`, `lib/**`, `pages/**`).
  - Only two exceptions are permitted: third-party brand marks (e.g., GitHub OAuth logo) and CLI-managed `shadcn-vue` primitives in `app/components/ui/**` (which remain CLI-managed untouched).
- **Continuous Maintenance (Mandatory)**:
  - `docs/design-system.md` is a **living document**. Whenever a task adds a new page, introduces or edits semantic tokens in `tailwind.css`, updates typography/layout specs, or assigns new Material Symbols icon mappings, you **MUST** update `docs/design-system.md` in the same commit/PR.

### 3.3 shadcn-vue Usage Rule (Strict)

- **NEVER hand-write or manually copy shadcn-vue primitives** into `app/components/ui/`.
- Always install or update primitives using the official CLI:
  ```bash
  pnpm dlx shadcn-vue@latest add <component> -c apps/web
  ```
- Do NOT inject domain/business logic into `app/components/ui/*`. Build domain-aware wrappers inside `app/components/common/` or `app/components/features/`.

### 3.4 Aggressive Component Decomposition ("前端组件应拆尽拆")

This codebase is designed to scale to a large analytics console. Every UI unit MUST follow a strict 4-tier component hierarchy:

```text
apps/web/app/
├── components/
│   ├── ui/                    # Tier 1: Atomic shadcn-vue primitives (CLI-managed ONLY)
│   ├── common/                # Tier 2: Cross-domain reusable UI building blocks (GoogleIcon, PageHeader, SectionPanel, ...)
│   ├── layout/                # Tier 3: Decomposed app shells (`console/*`, `public/*`)
│   └── features/              # Tier 4: Domain feature components grouped by feature slice
│       ├── auth/              # OAuth passwordless login & callback flows
│       ├── landing/           # Public unauthenticated home view
│       ├── console/           # Authenticated console home & workspace preview
│       ├── organizations/     # Personal & organization workspace management
│       ├── devices/           # Device registry & device ingestion keys
│       ├── security/          # Linked OAuth identities & login security
│       ├── system/            # System health & storage architecture diagnostics
│       ├── telemetry/         # Future: token time-series charts, filter bars, granularity switches, breakdown tables
│       └── harnesses/         # Future: harness registry & live stream status
├── composables/
│   ├── queries/               # TanStack Query `useQuery` hooks
│   ├── mutations/             # TanStack Query `useMutation` hooks
│   └── shared/                # Pure UI/client composables (filters, pagination, formatting)
├── services/                  # Pure HTTP transport adapters (`*.service.ts`)
├── lib/                       # `utils.ts`, `api-client.ts`, `query-keys.ts`, `console-nav.ts`
├── layouts/                   # Thin Nuxt layouts (`console.vue`, `public.vue`, `auth.vue`)
└── pages/                     # Thin route entrypoints ONLY
```

**Mandatory Decomposition Rules:**

1. **Single Responsibility**: Each `.vue` component MUST own one clear visual or behavioral responsibility (e.g., split a filter bar into `TimeRangeSelect.vue`, `GranularityToggle.vue`, `ModelMultiSelect.vue`, composed by `TelemetryFilterBar.vue`).
2. **Size Guardrail**: Target `<= 150` lines per SFC. If a component approaches ~180 lines or renders more than one distinct visual block (e.g., header + toolbar + list item + modal), split it into smaller focused child components immediately.
3. **Thin Pages**: Files in `app/pages/**` MUST act only as route orchestrators (composing `PageHeader`, layout grids, and feature components). Pages MUST NOT contain raw `$fetch` calls, complex computed aggregations, or inline large markup blocks.
4. **Smart vs. Presentational Split**:
   - **Presentational components** (`components/common/**` and leaf feature components) MUST rely purely on `defineProps` and `defineEmits` with zero direct API/query calls.
   - **Container components** (feature root components) wire TanStack Query composables and pass typed data/handlers down to leaf components.
5. **No Magic Colors**: Always use Tailwind semantic tokens (`bg-card`, `text-muted-foreground`, `border-border`, `bg-primary`, `--chart-1..5`, `--md-sys-*`, `--ds-*`). Merge dynamic classes via `cn()`.

### 3.5 Data Fetching (`TanStack Query`)

1. All server reads/writes MUST go through `app/composables/queries/` and `app/composables/mutations/`.
2. All query keys MUST come from `app/lib/query-keys.ts` (centralized hierarchical key factory).
3. All HTTP requests MUST live in `app/services/*.service.ts` using `useApiClient()`, typed against `@toktaken/shared`. Components MUST NEVER call `$fetch` or `services/` directly.

---

## 4. Backend Rules (`apps/api` — `@toktaken/api`)

### 4.1 Strict Multi-Layer Architecture

Dependencies MUST flow strictly downward:

```text
start/routes.ts
  └── app/middleware/          # Auth, device ingestion key auth, rate limiting, request tracing
        └── app/controllers/   # Thin HTTP transport ONLY (parse -> validate -> call service -> serialize)
              ├── app/validators/       # VineJS input validation schemas
              ├── app/transformers/     # Output response serializers
              └── app/services/         # Business logic & use-case orchestration (@inject())
                    ├── app/dtos/       # Explicit cross-layer data transfer objects
                    ├── app/repositories/   # Control-plane relational persistence (PostgreSQL / Lucid)
                    │     └── app/models/   # Lucid ORM models
                    └── app/telemetry/      # Pluggable Time-Series / OLAP subsystem (PostgreSQL / Doris)
```

**Layer Enforcement Rules:**

1. **Controllers (`app/controllers/`)**:
   - MUST stay thin HTTP adapters: validate via `request.validateUsing(...)`, call a Service method, and return `serialize(...)`.
   - MUST NEVER directly import Lucid models (`#models/*`), `db` (`@adonisjs/lucid/services/db`), or concrete telemetry drivers (`PostgresTelemetryStore`, `DorisTelemetryStore`).
2. **Validators (`app/validators/`)**:
   - Validate and sanitize every request payload, route param, and query string using VineJS before entering the service layer.
3. **Services (`app/services/`)**:
   - Own business logic, authorization checks, normalization, and cross-repository orchestration.
   - Receive dependencies via constructor injection (`@inject()` from `@adonisjs/core`).
   - Depend on Repositories for control-plane data and `TelemetryStoreContract` for time-series data.
4. **Repositories (`app/repositories/`)**:
   - Encapsulate ALL Lucid ORM / PostgreSQL queries for control-plane entities.
   - Return typed models/records/DTOs; never depend on `HttpContext`.
5. **Exceptions (`app/exceptions/`)**:
   - Throw semantic subclasses of `DomainException` with stable machine-readable error codes (`E_*`). Never leak raw SQL errors to HTTP clients.
6. **Subpath Imports**:
   - Always use AdonisJS subpath aliases defined in `apps/api/package.json` (`#controllers/*`, `#services/*`, `#repositories/*`, `#telemetry/*`, `#dtos/*`, `#validators/*`, `#models/*`, `#exceptions/*`, `#transformers/*`, `#config/*`, `#providers/*`).

---

## 5. Pluggable Time-Series Storage Rules (PostgreSQL -> Apache Doris Ready)

TokTaken's time-series telemetry plane starts on **PostgreSQL (with TimescaleDB support)** and MUST remain cleanly swappable to **Apache Doris** later.

### Architecture

- **Port**: `app/telemetry/contracts/telemetry_store_contract.ts` (`TelemetryStoreContract` abstract class bound in AdonisJS IoC by `providers/telemetry_provider.ts`).
- **Driver Manager**: `app/telemetry/telemetry_manager.ts` (`TelemetryManager` supporting built-in `'postgres'` and `'doris'` drivers plus runtime registration via `.extend(name, factory)`).
- **Adapters**:
  - `app/telemetry/drivers/postgres/` — PostgreSQL / TimescaleDB implementation.
  - `app/telemetry/drivers/doris/` — Apache Doris implementation (HTTP Stream Load for writes + MySQL protocol pool for OLAP reads).
- **Selection**: Controlled strictly via `TELEMETRY_STORE_DRIVER` (`postgres` | `doris`) in `config/telemetry.ts`.

### Mandatory Pluggability Constraints

1. **Zero Dialect Leakage**: PostgreSQL/TimescaleDB-specific SQL (`time_bucket`, `date_trunc`, `FILTER (WHERE ...)`, `JSONB`, `COPY`, `ON CONFLICT`) MUST NEVER appear outside `app/telemetry/drivers/postgres/`. Doris-specific SQL or Stream Load HTTP logic MUST NEVER appear outside `app/telemetry/drivers/doris/`.
2. **Storage-Agnostic Contracts**: All ingestion payloads (`TelemetryEventInput`, `TelemetryEventRecord`) and analytical query specs (`TelemetryTimeSeriesQuery`, `TelemetrySummaryQuery`, `TimeBucketInterval`, `TelemetryDimension`, `TelemetryFilter`) MUST live in `@toktaken/shared`. Each driver translates those specs into its native query dialect.
3. **Append-Only, Flat Event Model**: Telemetry events represent immutable point-in-time request/turn observations keyed by `occurredAt` + `eventId`. Never design telemetry features that depend on in-place `UPDATE` or relational foreign-key `JOIN`s between telemetry events and control-plane PostgreSQL tables (since Doris will live in a separate cluster!). Resolve control-plane metadata (project/harness names, pricing) in the service layer or enrich at ingestion time.
4. **Batch-First Write Path**: Always ingest via `TelemetryStoreContract.ingestBatch(events)` so the write path maps efficiently to PostgreSQL multi-row `INSERT`/`COPY` today and Apache Doris HTTP Stream Load tomorrow.
5. **Migration Path**: When migrating live data to Doris, implement a `DualWriteTelemetryStore` adapter registered via `TelemetryManager.extend()` to shadow-write, validate parity, and switch reads with zero downtime.
6. **Duration Reliability & Capping Semantics**: Follow [`docs/telemetry-duration.md`](docs/telemetry-duration.md) across all harness adapters and telemetry store drivers (`durationMs = 0` means unreliable/unknown duration excluded from runtime sums/averages/denominators; `TelemetrySummaryQuery.maxTurnDurationMs` is enforced inside each driver).
7. **Pre-Aggregation, Ingest-Time Nano-USD Cost & Backfill Recomputation**: Follow [`docs/telemetry-rollups.md`](docs/telemetry-rollups.md) (`cost_nano_usd` / `cache_savings_nano_usd` BIGINT materialized at ingestion; `1h` + `1d` dual-cluster rollups keyed by `(bucket_start, owner_user_id, ...)` without `organization_id`; user-scoped dirty-bucket recomputation on historical backfills and `deleteByDevice`).
8. **30-Minute Ephemeral Realtime Stream & Multiplexed WebSockets**: Follow [`docs/telemetry-realtime-ws.md`](docs/telemetry-realtime-ws.md) (decoupled 35m in-memory `RealtimeTelemetryStoreContract` with integer `costNanoUsd`, dual-channel `/api/v1/ws/ingest` & `/api/v1/ws/realtime` plus HTTP fallback, and on-demand local singleton `toktaken relay` multiplexing all harnesses over one WS per upstream).

---

## 6. Development Workflow & Verification

### Common Commands (Run from Repository Root)

```bash
pnpm install          # Install all workspace dependencies
pnpm db:up            # Start local PostgreSQL (TimescaleDB PG17) via Docker Compose
pnpm db:migrate       # Run AdonisJS control-plane migrations
pnpm dev              # Run all apps and packages in watch mode via Turborepo
pnpm dev:web          # Run frontend (@toktaken/web :3000) + backend (@toktaken/api :3333) only
pnpm dev:api          # Run AdonisJS API only (default :3333)
pnpm dev:spa          # Run Nuxt SPA only (default :3000)
pnpm typecheck        # Type-check all packages and apps
pnpm lint             # Lint all apps
pnpm test             # Run unit tests across workspace
pnpm build            # Production build for shared, api, and web
```

### Mandatory Pre-Commit Quality Gate

Before creating any commit, ensure all of the following pass cleanly:

1. `pnpm typecheck`
2. `pnpm lint`
3. `pnpm test`
4. `pnpm build`

### Git Commit Conventions

Follow [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(web): ...` / `feat(api): ...` / `feat(shared): ...`
- `fix(api): ...`
- `refactor(web): ...`
- `chore(repo): ...`
- `docs: ...`
- `test(api): ...`
