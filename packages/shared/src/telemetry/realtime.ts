import type { OverviewRealtimeResponse } from "./query.js";
import type { RealtimeDelta } from "./realtime_delta.js";
import type {
  RealtimeBucketDeltaMessage,
  RealtimeBucketSnapshotMessage,
} from "./realtime_buckets.js";
import type {
  TelemetryTurnBatchIngestResponse,
  TelemetryTurnIngestInput,
} from "./turn.js";

export const REALTIME_WINDOW_MINUTES = 30;
export const REALTIME_RETENTION_MINUTES = 35;
export const REALTIME_MAX_REQUESTS_PER_BATCH = 100;
export const REALTIME_WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const REALTIME_WS_INGEST_PATH = "/api/v1/ws/ingest";
export const REALTIME_WS_DASHBOARD_PATH = "/api/v1/ws/realtime";
export const REALTIME_HTTP_INGEST_PATH = "/api/v1/ingest/realtime";

/**
 * Minimal request-level telemetry observation tailored specifically for the
 * 30-minute real-time dashboard and high-frequency live activity views.
 */
export interface TelemetryRealtimeRequestItem {
  /** Request wire ID, identical to the corresponding completed request. */
  requestId: string;
  /** Model identifier used at ingest time to compute integer Nano-USD cost */
  model: string;
  /** Uncached normal prompt input tokens */
  inputTokens: number;
  /** Total output tokens (already includes reasoning tokens) */
  outputTokens: number;
  /** Optional prompt cache read tokens (defaults to 0) */
  cacheReadTokens?: number;
  /** Optional prompt cache write tokens (defaults to 0) */
  cacheWriteTokens?: number;
  /** Optional request timestamp (epoch ms or ISO-8601 UTC string); defaults to server receive time */
  occurredAt?: number | string;
}

/**
 * Lightweight request-level batch payload accepted by both the WebSocket ingest
 * channel (`/api/v1/ws/ingest`) and HTTP fallback (`POST /api/v1/ingest/realtime`).
 */
export interface TelemetryRealtimeIngestInput {
  /** Optional harness identifier (e.g. "claude-code", "antigravity-cli", "opencode", "openclaw", "pi") */
  harness?: string;
  /** @deprecated V2 ingest rejects this legacy field. */
  projectKey?: string;
  /** V2: wire ID of the project. Replaces projectKey, which V2 clients never send. */
  projectId?: string | null;
  /** V2 protocol discriminator. Each requestId then carries a session-scoped request wire ID. */
  identityVersion?: 2;
  /** 1..100 minimal request-level observations */
  requests: TelemetryRealtimeRequestItem[];
}

export type TelemetryIngestWsClientMessage =
  | {
      type: "realtime";
      seq?: number;
      payload: TelemetryRealtimeIngestInput;
    }
  | {
      type: "turns";
      seq: number;
      turns: TelemetryTurnIngestInput[];
    }
  | {
      type: "ping";
      ts?: number;
    };

export type TelemetryIngestWsServerMessage =
  | {
      type: "realtime_ack";
      seq: number;
      acceptedRequests: number;
    }
  | {
      type: "turns_ack";
      seq: number;
      data: TelemetryTurnBatchIngestResponse;
    }
  | {
      type: "turns_error";
      seq: number;
      code: string;
      message: string;
      retryable: boolean;
      authFailure?: boolean;
      retryAfterMs?: number;
    }
  | {
      type: "error";
      seq?: number;
      code: string;
      message: string;
      retryable?: boolean;
      retryAfterMs?: number;
    }
  | {
      type: "pong";
      ts?: number;
    };

export type TelemetryRealtimeScopeKind = "personal" | "organization";

export type TelemetryRealtimeWsClientMessage =
  | {
      type: "subscribe";
      scope: TelemetryRealtimeScopeKind;
      organizationId?: number;
      mode?: "delta";
      /** New browser-computed sparse minute bucket protocol. */
      bucketMode?: "minuteBuckets";
      /** Client-selected positive integer, renewed for every baseline request. */
      epoch?: number;
    }
  | {
      type: "unsubscribe";
      scope: TelemetryRealtimeScopeKind;
      organizationId?: number;
    }
  | {
      type: "ping";
      ts?: number;
    };

export type TelemetryRealtimeWsServerMessage =
  | {
      type: "snapshot";
      scope: TelemetryRealtimeScopeKind;
      organizationId?: number;
      epoch?: number;
      version?: number;
      data: OverviewRealtimeResponse;
    }
  | {
      type: "delta";
      scope: TelemetryRealtimeScopeKind;
      organizationId?: number;
      epoch: number;
      baseVersion: number;
      version: number;
      data: RealtimeDelta;
    }
  | RealtimeBucketSnapshotMessage
  | RealtimeBucketDeltaMessage
  | {
      type: "error";
      code: string;
      message: string;
      scope?: TelemetryRealtimeScopeKind;
      organizationId?: number;
      epoch?: number;
    }
  | {
      type: "pong";
      ts?: number;
    };
