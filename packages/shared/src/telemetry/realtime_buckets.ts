import type { TelemetryRealtimeScopeKind } from "./realtime.js";

export type RealtimeBucketKind = "total" | "device" | "project" | "member";
export type RealtimeBucketLabelKind = Exclude<RealtimeBucketKind, "total">;

/** [dimension, entity key, Unix minute, tokens, integer Nano-USD, request count] */
export type RealtimeBucketRow = [
  RealtimeBucketKind,
  string,
  number,
  number,
  number,
  number,
];

/** A null label removes a mapping that is no longer visible in the current scope. */
export type RealtimeBucketLabel = [
  RealtimeBucketLabelKind,
  string,
  string | null,
];

export interface RealtimeBucketSnapshotMessage {
  type: "minute_snapshot";
  scope: TelemetryRealtimeScopeKind;
  organizationId?: number;
  epoch: number;
  version: number;
  at: number;
  buckets: RealtimeBucketRow[];
  labels: RealtimeBucketLabel[];
}

export interface RealtimeBucketDeltaMessage {
  type: "minute_delta";
  scope: TelemetryRealtimeScopeKind;
  organizationId?: number;
  epoch: number;
  baseVersion: number;
  version: number;
  at: number;
  /** Absolute replacements, including zero rows that clear an existing entity/minute. */
  buckets: RealtimeBucketRow[];
  labels: RealtimeBucketLabel[];
}
