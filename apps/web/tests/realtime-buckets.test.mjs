import "./realtime-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";

const { applyRealtimeBucketFrame, buildRealtimeView } =
  await import("../app/lib/realtime-buckets.ts");
const MINUTE = 60_000;
const at = Date.parse("2026-12-30T12:00:20.000Z");
const minute = Math.floor(at / MINUTE);

const snapshot = (scope = "personal", epoch = 1, version = 1) => ({
  type: "minute_snapshot",
  scope,
  ...(scope === "organization" ? { organizationId: 9 } : {}),
  epoch,
  version,
  at,
  buckets: [
    ["total", "", minute, 1_000, 25_000_000, 1],
    ...(scope === "personal"
      ? [
          ["device", "device-a", minute, 1_000, 25_000_000, 1],
          ["project", "project-a", minute, 1_000, 25_000_000, 1],
        ]
      : [["member", "12", minute, 1_000, 25_000_000, 1]]),
  ],
  labels:
    scope === "personal"
      ? [
          ["device", "device-a", "Workstation"],
          ["project", "project-a", "Project A"],
        ]
      : [["member", "12", "Alice"]],
});

test("absolute replacements keep 1000 → 1500 → 1600 at 1600 and are replay-safe", () => {
  let state = applyRealtimeBucketFrame(undefined, snapshot());
  state = applyRealtimeBucketFrame(state, {
    type: "minute_delta",
    scope: "personal",
    epoch: 1,
    baseVersion: 1,
    version: 2,
    at: at + 1_000,
    buckets: [
      ["total", "", minute, 1_500, 37_000_000, 1],
      ["device", "device-a", minute, 1_500, 37_000_000, 1],
      ["project", "project-a", minute, 1_500, 37_000_000, 1],
    ],
    labels: [],
  });
  state = applyRealtimeBucketFrame(state, {
    type: "minute_delta",
    scope: "personal",
    epoch: 1,
    baseVersion: 2,
    version: 3,
    at: at + 2_000,
    buckets: [
      ["total", "", minute, 1_600, 40_000_000, 1],
      ["device", "device-a", minute, 1_600, 40_000_000, 1],
      ["project", "project-a", minute, 1_600, 40_000_000, 1],
    ],
    labels: [],
  });
  assert.equal(buildRealtimeView(state).totals.totalTokens, 1_600);
  assert.equal(buildRealtimeView(state).totals.estimatedCostUsd, 0.04);
  assert.equal(
    buildRealtimeView(state).rankings.devices[0].latestTokens,
    1_600,
  );
  assert.equal(
    applyRealtimeBucketFrame(state, {
      type: "minute_delta",
      scope: "personal",
      epoch: 1,
      baseVersion: 2,
      version: 3,
      at: at + 2_000,
      buckets: [],
      labels: [],
    }),
    null,
  );
});

test("minute and group corrections clear old cells, add new labels, and slide while idle", () => {
  let state = applyRealtimeBucketFrame(undefined, snapshot());
  state = applyRealtimeBucketFrame(state, {
    type: "minute_delta",
    scope: "personal",
    epoch: 1,
    baseVersion: 1,
    version: 2,
    at: at + MINUTE,
    buckets: [
      ["total", "", minute, 0, 0, 0],
      ["device", "device-a", minute, 0, 0, 0],
      ["project", "project-a", minute, 0, 0, 0],
      ["total", "", minute + 1, 1_600, 40_000_000, 1],
      ["device", "device-a", minute + 1, 1_600, 40_000_000, 1],
      ["project", "project-b", minute + 1, 1_600, 40_000_000, 1],
    ],
    labels: [
      ["project", "project-a", null],
      ["project", "project-b", "Project B"],
    ],
  });
  const view = buildRealtimeView(state);
  assert.equal(view.totals.totalTokens, 1_600);
  assert.deepEqual(
    view.rankings.projects.map((row) => row.key),
    ["project-b"],
  );
  assert.equal(view.rankings.devices[0].activeMinutes, 1);

  const idle = buildRealtimeView(state, at + 31 * MINUTE);
  assert.equal(idle.totals.totalTokens, 0);
  assert.equal(idle.totals.requestCount, 0);
  assert.deepEqual(idle.rankings.projects, []);
  assert.equal(
    idle.points[0].bucketStart,
    new Date((minute + 2) * MINUTE).toISOString(),
  );
  assert.equal(state.buckets.size, 0);
  assert.equal(state.labels.size, 0);
});

test("organization buckets expose member-only groups and version gaps require resync", () => {
  const org = applyRealtimeBucketFrame(
    undefined,
    snapshot("organization", 4, 8),
  );
  const view = buildRealtimeView(org);
  assert.deepEqual(Object.keys(view.rankings), ["members"]);
  assert.equal(view.rankings.members[0].key, "12");
  assert.doesNotMatch(JSON.stringify(org), /device-a|project-a/);

  assert.equal(
    applyRealtimeBucketFrame(org, {
      type: "minute_delta",
      scope: "organization",
      organizationId: 9,
      epoch: 4,
      baseVersion: 9,
      version: 10,
      at: at + 1,
      buckets: [],
      labels: [],
    }),
    "resync",
  );
  const reconnected = applyRealtimeBucketFrame(
    org,
    snapshot("organization", 5, 1),
  );
  assert.equal(reconnected.epoch, 5);
  assert.equal(buildRealtimeView(reconnected).totals.totalTokens, 1_000);
});

test("a delta built before a minute boundary keeps the label the local clock already expired", () => {
  const idA = "3e134aa70a2f26692776b5c7fb29a622";
  let state = applyRealtimeBucketFrame(undefined, {
    type: "minute_snapshot",
    scope: "personal",
    epoch: 1,
    version: 1,
    at,
    buckets: [
      ["total", "", minute - 29, 10, 10_000, 1],
      ["project", idA, minute - 29, 10, 10_000, 1],
    ],
    labels: [["project", idA, "Private Alias"]],
  });
  // The browser clock crosses the boundary first and drops the only visible bucket.
  const view = buildRealtimeView(state, at + MINUTE);
  assert.equal(view.rankings.projects.length, 0);
  assert.equal(state.labels.size, 0);
  // The server still has the label in its baseline, so the late delta omits it.
  state = applyRealtimeBucketFrame(state, {
    type: "minute_delta",
    scope: "personal",
    epoch: 1,
    baseVersion: 1,
    version: 2,
    at: at + MINUTE + 100,
    buckets: [
      ["total", "", minute, 20, 20_000, 1],
      ["project", idA, minute, 20, 20_000, 1],
    ],
    labels: [],
  });
  assert.equal(
    buildRealtimeView(state).rankings.projects[0].label,
    "Private Alias",
  );
  // An explicit removal still wins over the retired copy.
  state = applyRealtimeBucketFrame(state, {
    type: "minute_delta",
    scope: "personal",
    epoch: 1,
    baseVersion: 2,
    version: 3,
    at: at + MINUTE + 200,
    buckets: [],
    labels: [["project", idA, null]],
  });
  assert.equal(state.labels.size, 0);
  assert.equal(state.retiredLabels.size, 0);
});

test("renaming one of two equal projects does not reorder them", () => {
  const first = "11111111111111111111111111111111";
  const second = "22222222222222222222222222222222";
  let state = applyRealtimeBucketFrame(undefined, {
    type: "minute_snapshot",
    scope: "personal",
    epoch: 1,
    version: 1,
    at,
    buckets: [
      ["project", first, minute, 50, 50_000, 1],
      ["project", second, minute, 50, 50_000, 1],
    ],
    labels: [
      ["project", first, "A"],
      ["project", second, "B"],
    ],
  });
  const order = () =>
    buildRealtimeView(state).rankings.projects.map((row) => row.key);
  assert.deepEqual(order(), [first, second]);
  state = applyRealtimeBucketFrame(state, {
    type: "minute_delta",
    scope: "personal",
    epoch: 1,
    baseVersion: 1,
    version: 2,
    at: at + 1,
    buckets: [],
    labels: [["project", first, "Z"]],
  });
  assert.deepEqual(order(), [first, second]);
});
