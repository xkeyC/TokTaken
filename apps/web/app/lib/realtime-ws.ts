import type {
  OverviewRealtimeResponse,
  RealtimeBucketDeltaMessage,
  RealtimeBucketSnapshotMessage,
  TelemetryRealtimeWsClientMessage,
  TelemetryRealtimeWsServerMessage,
} from "@toktaken/shared";
import {
  applyRealtimeDelta,
  REALTIME_WS_DASHBOARD_PATH,
} from "@toktaken/shared";
import { formatProjectDisplayName } from "~/lib/personal-projects";
import {
  applyRealtimeBucketFrame,
  buildRealtimeView,
  type RealtimeBucketState,
} from "~/lib/realtime-buckets";

export type RealtimeWsTarget =
  { scope: "personal" } | { scope: "organization"; organizationId: number };

export type RealtimeWsConnectionState = "connecting" | "connected" | "fallback";

export type RealtimeWsSnapshotMessage = Extract<
  TelemetryRealtimeWsServerMessage,
  { type: "snapshot" }
>;

export type RealtimeSnapshotListener = (
  message: RealtimeWsSnapshotMessage,
) => void;
export type RealtimeStatusListener = (state: RealtimeWsConnectionState) => void;

/** Discard personal dimensions and project mappings from organization realtime payloads. */
export function organizationRealtimeView(
  data: OverviewRealtimeResponse,
): OverviewRealtimeResponse {
  const { projectNames: _discarded, ...rest } = data;
  return { ...rest, rankings: { members: data.rankings.members ?? [] } };
}

/** Normalize personal realtime project labels via unified display rules (short-code fallback when unmapped). */
export function personalRealtimeView(
  data: OverviewRealtimeResponse,
): OverviewRealtimeResponse {
  const projects = data.rankings.projects;
  if (!projects) return data;
  const normalizedProjects = projects.map((row) => ({
    ...row,
    label: formatProjectDisplayName(row.key, {
      displayName: data.projectNames?.[row.key] || row.label,
    }),
  }));
  return {
    ...data,
    rankings: {
      devices: data.rankings.devices ?? [],
      projects: normalizedProjects,
    },
  };
}

export function resolveRealtimeWsUrl(apiBaseUrl: string): string {
  const origin =
    typeof window !== "undefined"
      ? window.location.origin
      : "http://localhost:3333";
  const trimmed = apiBaseUrl.trim();
  const parsed = trimmed ? new URL(trimmed, origin) : new URL(origin);
  const protocol =
    parsed.protocol === "https:" || parsed.protocol === "wss:" ? "wss:" : "ws:";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return `${protocol}//${parsed.host}${basePath}${REALTIME_WS_DASHBOARD_PATH}`;
}

export function normalizeRealtimeTarget(
  raw: RealtimeWsTarget | null | undefined,
): RealtimeWsTarget | null {
  if (!raw) return null;
  if (raw.scope === "personal") return { scope: "personal" };
  if (
    raw.scope === "organization" &&
    typeof raw.organizationId === "number" &&
    Number.isInteger(raw.organizationId) &&
    raw.organizationId > 0
  ) {
    return { scope: "organization", organizationId: raw.organizationId };
  }
  return null;
}

export function toRealtimeTargetKey(
  target: RealtimeWsTarget | null,
): string | null {
  if (!target) return null;
  return target.scope === "personal"
    ? "personal"
    : `organization:${target.organizationId}`;
}

export function toRealtimeScopeFrame(
  type: "subscribe" | "unsubscribe",
  target: RealtimeWsTarget,
): TelemetryRealtimeWsClientMessage {
  return target.scope === "personal"
    ? { type, scope: "personal" }
    : { type, scope: "organization", organizationId: target.organizationId };
}

export function matchesRealtimeTarget(
  message: RealtimeWsSnapshotMessage,
  target: RealtimeWsTarget | null,
): boolean {
  if (!target || message.scope !== target.scope) return false;
  return target.scope === "personal"
    ? true
    : message.organizationId === target.organizationId;
}

export function parseRealtimeServerMessage(
  raw: unknown,
): TelemetryRealtimeWsServerMessage | null {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as TelemetryRealtimeWsServerMessage;
  } catch {
    return null;
  }
}

export function isDocumentHidden(): boolean {
  return (
    typeof document !== "undefined" && document.visibilityState === "hidden"
  );
}

export function detachAndCloseWebSocket(socket: WebSocket | null): void {
  if (!socket) return;
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  if (
    socket.readyState === WebSocket.OPEN ||
    socket.readyState === WebSocket.CONNECTING
  ) {
    socket.close(1000, "client_idle");
  }
}

type DataFrame = Extract<
  TelemetryRealtimeWsServerMessage,
  { type: "snapshot" | "delta" }
>;

export interface RealtimeSubscription {
  target: RealtimeWsTarget;
  count: number;
  epoch: number;
  latest?: RealtimeWsSnapshotMessage;
  bucketState?: RealtimeBucketState;
}

export function mergeRealtimeBucketFrame(
  entry: RealtimeSubscription,
  message: RealtimeBucketSnapshotMessage | RealtimeBucketDeltaMessage,
): RealtimeWsSnapshotMessage | "resync" | null {
  const next = applyRealtimeBucketFrame(entry.bucketState, message);
  if (next === "resync") return next;
  if (!next) return null;
  entry.bucketState = next;
  return {
    type: "snapshot",
    scope: next.scope,
    ...(next.organizationId !== undefined && {
      organizationId: next.organizationId,
    }),
    epoch: next.epoch,
    version: next.version,
    data: realtimeBucketView(next),
  };
}

/** Bucket feeds go through the same scope views as legacy frames. */
export function realtimeBucketView(
  state: RealtimeBucketState,
  at?: number,
): OverviewRealtimeResponse {
  const data = buildRealtimeView(state, at);
  return state.scope === "organization"
    ? organizationRealtimeView(data)
    : personalRealtimeView(data);
}

export function mergeRealtimeFrame(
  entry: RealtimeSubscription,
  message: DataFrame,
): RealtimeWsSnapshotMessage | "resync" | null {
  const previous = entry.latest;
  if (message.epoch !== undefined && message.epoch !== entry.epoch) return null;
  if (message.type === "snapshot") {
    if (message.epoch !== undefined && previous) return null;
    if (
      message.epoch === undefined &&
      (previous?.epoch !== undefined ||
        (previous && previous.data.generatedAt > message.data.generatedAt))
    )
      return null;
    const data =
      entry.target.scope === "organization"
        ? organizationRealtimeView(message.data)
        : personalRealtimeView(message.data);
    return { ...message, data };
  }
  if (
    previous &&
    message.version === previous.version &&
    message.baseVersion === message.version - 1
  )
    return null;
  if (
    !previous ||
    previous.version === undefined ||
    message.baseVersion !== previous.version ||
    message.version !== previous.version + 1
  )
    return "resync";
  const merged = applyRealtimeDelta(previous.data, message.data);
  return {
    ...previous,
    version: message.version,
    data:
      entry.target.scope === "organization"
        ? organizationRealtimeView(merged)
        : personalRealtimeView(merged),
  };
}

export class RealtimeSubscriptionRegistry {
  private readonly entries = new Map<string, RealtimeSubscription>();

  get size(): number {
    return this.entries.size;
  }

  find(scope: string, organizationId?: number) {
    return this.entries.get(
      scope === "personal" ? scope : `organization:${organizationId}`,
    );
  }

  retain(target: RealtimeWsTarget): RealtimeSubscription {
    const key = toRealtimeTargetKey(target)!;
    const entry = this.entries.get(key) ?? { target, count: 0, epoch: 0 };
    entry.count++;
    this.entries.set(key, entry);
    return entry;
  }

  release(entry: RealtimeSubscription): boolean {
    if (--entry.count > 0) return false;
    delete entry.latest;
    delete entry.bucketState;
    const key = toRealtimeTargetKey(entry.target)!;
    // An entry removed by a scope or session reset must not take its successor with it.
    if (this.entries.get(key) !== entry) return false;
    this.entries.delete(key);
    return true;
  }

  clearBaselines(): void {
    for (const entry of this.entries.values()) {
      delete entry.latest;
      delete entry.bucketState;
    }
  }

  removeScope(
    scope: "personal" | "organization",
    organizationId?: number,
  ): RealtimeSubscription | null {
    const key =
      scope === "personal" ? "personal" : `organization:${organizationId}`;
    const entry = this.entries.get(key);
    if (!entry) return null;
    delete entry.latest;
    delete entry.bucketState;
    this.entries.delete(key);
    return entry;
  }

  clearAll(): RealtimeSubscription[] {
    const removed = [...this.entries.values()];
    for (const entry of removed) {
      delete entry.latest;
      delete entry.bucketState;
    }
    this.entries.clear();
    return removed;
  }

  values() {
    return this.entries.values();
  }
}
