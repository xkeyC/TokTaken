import {
  isWireId,
  nanoUsdToUsd,
  REALTIME_WINDOW_MINUTES,
  resolveProjectDisplayName,
} from "@toktaken/shared";
import type {
  OverviewRealtimeMinutePoint,
  OverviewRealtimeRankingItem,
  OverviewRealtimeResponse,
  RealtimeBucketDeltaMessage,
  RealtimeBucketLabel,
  RealtimeBucketRow,
  RealtimeBucketSnapshotMessage,
} from "@toktaken/shared";

const MINUTE_MS = 60_000;

export interface RealtimeBucketState {
  scope: RealtimeBucketSnapshotMessage["scope"];
  organizationId?: number;
  epoch: number;
  version: number;
  at: number;
  buckets: Map<string, RealtimeBucketRow>;
  labels: Map<string, string>;
  /**
   * Labels expired by the local clock. The server omits unchanged labels, so a
   * delta built just before a minute boundary may revive an entity without one.
   */
  retiredLabels?: Map<string, string>;
}

type BucketFrame = RealtimeBucketSnapshotMessage | RealtimeBucketDeltaMessage;

function rowKey(row: RealtimeBucketRow): string {
  return `${row[0]}\0${row[1]}\0${row[2]}`;
}

function labelKey(label: Pick<RealtimeBucketLabel, 0 | 1>): string {
  return `${label[0]}\0${label[1]}`;
}

export function applyRealtimeBucketFrame(
  previous: RealtimeBucketState | undefined,
  frame: BucketFrame,
): RealtimeBucketState | "resync" | null {
  if (frame.type === "minute_snapshot") {
    if (previous?.epoch === frame.epoch) return null;
    const state: RealtimeBucketState = {
      scope: frame.scope,
      ...(frame.organizationId !== undefined && {
        organizationId: frame.organizationId,
      }),
      epoch: frame.epoch,
      version: frame.version,
      at: frame.at,
      buckets: new Map(),
      labels: new Map(),
    };
    for (const row of frame.buckets) {
      if (row[3] !== 0 || row[4] !== 0 || row[5] !== 0)
        state.buckets.set(rowKey(row), row);
    }
    for (const label of frame.labels) {
      if (label[2] !== null) state.labels.set(labelKey(label), label[2]);
    }
    return state;
  }

  if (!previous || previous.epoch !== frame.epoch) return "resync";
  if (
    frame.version === previous.version &&
    frame.baseVersion === frame.version - 1
  )
    return null;
  if (
    frame.baseVersion !== previous.version ||
    frame.version !== previous.version + 1
  )
    return "resync";

  const buckets = new Map(previous.buckets);
  const labels = new Map(previous.labels);
  const retiredLabels = new Map(previous.retiredLabels);
  for (const row of frame.buckets) {
    const key = rowKey(row);
    if (row[3] === 0 && row[4] === 0 && row[5] === 0) buckets.delete(key);
    else buckets.set(key, row);
  }
  for (const label of frame.labels) {
    const key = labelKey(label);
    retiredLabels.delete(key);
    if (label[2] === null) labels.delete(key);
    else labels.set(key, label[2]);
  }
  for (const row of frame.buckets) {
    if (row[0] === "total" || (row[3] === 0 && row[4] === 0 && row[5] === 0))
      continue;
    const key = `${row[0]}\0${row[1]}`;
    const retired = retiredLabels.get(key);
    if (retired !== undefined && !labels.has(key)) labels.set(key, retired);
    retiredLabels.delete(key);
  }
  const state: RealtimeBucketState = {
    ...previous,
    version: frame.version,
    at: frame.at,
    buckets,
    labels,
    retiredLabels,
  };
  expireRealtimeBucketState(state, frame.at);
  return state;
}

/** Discard rows that can no longer enter the rolling window, even while idle. */
export function expireRealtimeBucketState(
  state: RealtimeBucketState,
  at = state.at,
): void {
  const firstVisibleMinute =
    Math.floor(at / MINUTE_MS) - (REALTIME_WINDOW_MINUTES - 1);
  const visibleEntities = new Set<string>();
  for (const [key, row] of state.buckets) {
    if (row[2] < firstVisibleMinute) {
      state.buckets.delete(key);
    } else if (row[0] !== "total") {
      visibleEntities.add(`${row[0]}\0${row[1]}`);
    }
  }
  for (const [key, label] of state.labels) {
    if (visibleEntities.has(key)) continue;
    state.labels.delete(key);
    (state.retiredLabels ??= new Map()).set(key, label);
  }
}

export function buildRealtimeView(
  state: RealtimeBucketState,
  at = state.at,
): OverviewRealtimeResponse {
  expireRealtimeBucketState(state, at);
  const endMinute = Math.floor(at / MINUTE_MS);
  const firstMinute = endMinute - (REALTIME_WINDOW_MINUTES - 1);
  const totalByMinute = new Map<number, RealtimeBucketRow>();
  const entities = new Map<
    "device" | "project" | "member",
    Map<string, Map<number, RealtimeBucketRow>>
  >();
  let totalTokens = 0;
  let totalCostNanoUsd = 0;
  let totalRequestCount = 0;

  for (const row of state.buckets.values()) {
    const minute = row[2];
    if (minute < firstMinute || minute > endMinute) continue;
    if (row[0] === "total") {
      totalByMinute.set(minute, row);
      totalTokens += row[3];
      totalCostNanoUsd += row[4];
      totalRequestCount += row[5];
      continue;
    }
    let byKey = entities.get(row[0]);
    if (!byKey) {
      byKey = new Map();
      entities.set(row[0], byKey);
    }
    let byMinute = byKey.get(row[1]);
    if (!byMinute) {
      byMinute = new Map();
      byKey.set(row[1], byMinute);
    }
    byMinute.set(minute, row);
  }

  const points: OverviewRealtimeMinutePoint[] = [];
  for (let index = 0; index < REALTIME_WINDOW_MINUTES; index++) {
    const minute = firstMinute + index;
    const row = totalByMinute.get(minute);
    points.push({
      bucketStart: new Date(minute * MINUTE_MS).toISOString(),
      totalTokens: row?.[3] ?? 0,
      estimatedCostUsd: nanoUsdToUsd(row?.[4] ?? 0),
      requestCount: row?.[5] ?? 0,
      turnCount: 0,
    });
  }

  const buildRankings = (
    kind: "device" | "project" | "member",
  ): OverviewRealtimeRankingItem[] => {
    const rankings: OverviewRealtimeRankingItem[] = [];
    for (const [key, byMinute] of entities.get(kind) ?? []) {
      const ordered = [...byMinute.entries()]
        .filter(([, row]) => row[3] > 0)
        .sort((a, b) => a[0] - b[0]);
      if (ordered.length === 0) continue;
      const tokens = ordered.map(([, row]) => row[3]);
      const costs = ordered.map(([, row]) => nanoUsdToUsd(row[4]));
      const last = ordered.at(-1)!;
      const label =
        state.labels.get(`${kind}\0${key}`) ?? fallbackLabel(kind, key);
      rankings.push({
        key,
        label,
        activeMinutes: ordered.length,
        lastBucketStart: new Date(last[0] * MINUTE_MS).toISOString(),
        latestTokens: tokens.at(-1)!,
        medianTokens: Math.round(median(tokens)),
        maxTokens: Math.max(...tokens),
        latestCostUsd: roundUsd4(costs.at(-1)!),
        medianCostUsd: roundUsd4(median(costs)),
        maxCostUsd: roundUsd4(Math.max(...costs)),
      });
    }
    return rankings.sort((a, b) => {
      if (b.latestTokens !== a.latestTokens)
        return b.latestTokens - a.latestTokens;
      if (b.lastBucketStart !== a.lastBucketStart) {
        return b.lastBucketStart.localeCompare(a.lastBucketStart);
      }
      // Renaming a project must not reorder equal rows.
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
  };

  // Personal project labels double as the private name mapping of legacy frames.
  const projectNames: Record<string, string> = {};
  if (state.scope === "personal") {
    for (const [key, label] of state.labels) {
      const [kind, projectKey] = key.split("\0");
      if (kind === "project" && projectKey && isWireId(projectKey))
        projectNames[projectKey] = label;
    }
  }

  return {
    generatedAt: new Date(at).toISOString(),
    windowMinutes: REALTIME_WINDOW_MINUTES,
    points,
    totals: {
      totalTokens,
      estimatedCostUsd: nanoUsdToUsd(totalCostNanoUsd),
      requestCount: totalRequestCount,
      turnCount: 0,
    },
    ...(state.scope === "personal" && { projectNames }),
    rankings:
      state.scope === "personal"
        ? {
            devices: buildRankings("device"),
            projects: buildRankings("project"),
          }
        : { members: buildRankings("member") },
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 1
    ? ordered[middle]!
    : (ordered[middle - 1]! + ordered[middle]!) / 2;
}

function roundUsd4(value: number): number {
  return !Number.isFinite(value) || value <= 0
    ? 0
    : Math.round(value * 10_000) / 10_000;
}

function fallbackLabel(
  kind: "device" | "project" | "member",
  key: string,
): string {
  if (kind === "device") return key.slice(0, 8);
  if (kind === "project")
    return resolveProjectDisplayName(isWireId(key) ? key : null);
  return `成员 #${key}`;
}
