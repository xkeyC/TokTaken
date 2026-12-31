import "./realtime-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/vue-query";

const { RealtimeTelemetryWsManager } =
  await import("../app/services/realtime-ws.service.ts");
const { publishRealtimeSnapshot } =
  await import("../app/composables/shared/useRealtimeWsSubscription.ts");
const { queryKeys } = await import("../app/lib/query-keys.ts");
const personal = { scope: "personal" };
const org = (organizationId) => ({ scope: "organization", organizationId });
const at = Date.parse("2026-12-01T12:00:01Z");

function snapshot({ scope, organizationId, epoch }, totalTokens = 0) {
  const totals = {
    totalTokens,
    requestCount: 0,
    turnCount: 0,
    estimatedCostUsd: 0,
  };
  return {
    type: "snapshot",
    scope,
    organizationId,
    ...(epoch && { epoch, version: 1 }),
    data: {
      generatedAt: new Date(at).toISOString(),
      totals,
      windowMinutes: 30,
      points: Array.from({ length: 30 }, (_, i) => ({
        ...totals,
        bucketStart: new Date(at - 1000 - (29 - i) * 60000).toISOString(),
      })),
      rankings:
        scope === "personal" ? { devices: [], projects: [] } : { members: [] },
    },
  };
}

const delta = (subscription, version) => ({
  ...subscription,
  type: "delta",
  baseVersion: version - 1,
  version,
  data: {
    at: at + version,
    totals: { totalTokens: version },
    points: [[29, version, 0, 0]],
  },
});

const minuteSnapshot = (subscription, totalTokens = 0) => ({
  type: "minute_snapshot",
  scope: subscription.scope,
  ...(subscription.organizationId !== undefined
    ? { organizationId: subscription.organizationId }
    : {}),
  epoch: subscription.epoch,
  version: 1,
  at,
  buckets: totalTokens
    ? [
        [
          "total",
          "",
          Math.floor(at / 60000),
          totalTokens,
          totalTokens * 1000,
          1,
        ],
        ...(subscription.scope === "personal"
          ? [
              [
                "device",
                "device-a",
                Math.floor(at / 60000),
                totalTokens,
                totalTokens * 1000,
                1,
              ],
              [
                "project",
                "project-a",
                Math.floor(at / 60000),
                totalTokens,
                totalTokens * 1000,
                1,
              ],
            ]
          : [
              [
                "member",
                "11",
                Math.floor(at / 60000),
                totalTokens,
                totalTokens * 1000,
                1,
              ],
            ]),
      ]
    : [],
  labels:
    subscription.scope === "personal"
      ? [
          ["device", "device-a", "Mac"],
          ["project", "project-a", "Project A"],
        ]
      : [["member", "11", "Alice"]],
});

const minuteDelta = (subscription, baseVersion, version, totalTokens) => ({
  type: "minute_delta",
  scope: subscription.scope,
  ...(subscription.organizationId !== undefined
    ? { organizationId: subscription.organizationId }
    : {}),
  epoch: subscription.epoch,
  baseVersion,
  version,
  at: at + version,
  buckets: [
    ["total", "", Math.floor(at / 60000), totalTokens, totalTokens * 1000, 1],
    ...(subscription.scope === "personal"
      ? [
          [
            "device",
            "device-a",
            Math.floor(at / 60000),
            totalTokens,
            totalTokens * 1000,
            1,
          ],
          [
            "project",
            "project-a",
            Math.floor(at / 60000),
            totalTokens,
            totalTokens * 1000,
            1,
          ],
        ]
      : [
          [
            "member",
            "11",
            Math.floor(at / 60000),
            totalTokens,
            totalTokens * 1000,
            1,
          ],
        ]),
  ],
  labels: [],
});

function harness(t) {
  const original = globalThis.WebSocket;
  const sockets = [];
  const received = [];
  globalThis.WebSocket = class {
    static OPEN = 1;
    sent = [];
    readyState = 0;
    constructor() {
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen();
    }
    send(raw) {
      this.sent.push(JSON.parse(raw));
    }
    deliver(frame) {
      this.onmessage({ data: JSON.stringify(frame) });
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  };
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const manager = new RealtimeTelemetryWsManager("https://example.test");
  manager.onSnapshot((msg) => received.push(msg));
  return { sockets, manager, received };
}

test("retained targets replay assembled data and release their last baseline", (t) => {
  const { sockets, manager, received } = harness(t);
  const first = manager.subscribe(personal);
  const [socket] = sockets;
  socket.open();
  const [subscription] = socket.sent;
  assert.equal(subscription.mode, "delta");
  socket.deliver(snapshot(subscription));
  socket.deliver(delta(subscription, 2));
  socket.deliver(delta(subscription, 2));
  assert.equal(received.length, 2);
  let replay;
  const off = manager.onSnapshot((msg) => {
    replay = msg;
  });
  assert.equal(replay.data.totals.totalTokens, 2);
  off();
  replay = null;
  const second = manager.subscribe(personal, (msg) => {
    replay = msg;
  });
  assert.equal(received.length, 2);
  assert.equal(replay.data.totals.totalTokens, 2);
  assert.equal(socket.sent.length, 1);
  first();
  first();
  assert.equal(socket.sent.length, 1);
  second();
  assert.equal(socket.sent[1].type, "unsubscribe");
  manager.subscribe(personal);
  const fresh = socket.sent.at(-1);
  assert.notEqual(fresh.epoch, subscription.epoch);
  socket.deliver(snapshot(subscription, 55));
  socket.deliver(delta(subscription, 3));
  assert.equal(received.at(-1).version, 2);
  socket.deliver(snapshot(fresh, 99));
  assert.equal(received.at(-1).data.totals.totalTokens, 99);
});

test("minute buckets are merged absolutely in the browser and reconnect with a fresh epoch", (t) => {
  const { manager, sockets, received } = harness(t);
  manager.subscribe(personal);
  sockets[0].open();
  const first = sockets[0].sent[0];
  assert.equal(first.bucketMode, "minuteBuckets");
  sockets[0].deliver(minuteSnapshot(first, 1000));
  sockets[0].deliver(minuteDelta(first, 1, 2, 1500));
  sockets[0].deliver(minuteDelta(first, 2, 3, 1600));
  assert.equal(received.at(-1).data.totals.totalTokens, 1600);
  assert.equal(received.at(-1).data.rankings.projects[0].latestTokens, 1600);

  sockets[0].close();
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  const reconnect = sockets[1].sent[0];
  assert.notEqual(reconnect.epoch, first.epoch);
  sockets[1].deliver(minuteSnapshot(reconnect, 1600));
  assert.equal(received.at(-1).data.totals.totalTokens, 1600);
  assert.equal(manager.getLatest(personal).epoch, reconnect.epoch);
});

test("missing baseline, skipped versions, and reordered frames resync just the affected scope", (t) => {
  const { manager, sockets, received } = harness(t);
  manager.subscribe(personal);
  const [socket] = sockets;
  socket.open();
  const stopA = manager.subscribe(org(1));
  manager.subscribe(org(2));
  const [p, a, b] = socket.sent;
  socket.deliver(snapshot(p));
  socket.deliver(snapshot(b));
  socket.deliver(delta(a, 2));
  const recovery = socket.sent.at(-1);
  assert.equal(recovery.organizationId, 1);
  assert.notEqual(a.epoch, recovery.epoch);
  socket.deliver(snapshot(a));
  assert.equal(received.length, 2);
  socket.deliver(snapshot(recovery));
  socket.deliver(delta(recovery, 3));
  const afterGap = socket.sent.at(-1);
  assert.notEqual(recovery.epoch, afterGap.epoch);
  socket.deliver(delta(recovery, 2));
  assert.equal(socket.sent.length, 5);
  socket.deliver(snapshot(afterGap));
  socket.deliver(delta(afterGap, 2));
  socket.deliver(delta(afterGap, 3));
  socket.deliver(delta(afterGap, 2));
  assert.equal(socket.sent.length, 6);
  stopA();
  socket.deliver(snapshot(socket.sent[5]));
  socket.deliver(delta(b, 2));
  assert.equal(received.at(-1).organizationId, 2);
  socket.deliver(delta(p, 2));
  assert.equal(received.at(-1).scope, "personal");
  socket.close();
  t.mock.timers.tick(1000);
  sockets[1].open();
  assert.deepEqual(
    sockets[1].sent.map((s) => s.organizationId),
    [undefined, 2],
  );
  sockets[1].deliver(snapshot(sockets[1].sent[1], 23));
  socket.deliver(delta(b, 3));
  assert.equal(received.at(-1).data.totals.totalTokens, 23);
});

test("legacy snapshots replace data but cannot reintroduce organization projects or devices", (t) => {
  const { manager, sockets, received } = harness(t);
  manager.subscribe(org(3));
  sockets[0].open();
  for (const tokens of [1, 2]) {
    const frame = snapshot(org(3), tokens);
    frame.data.rankings.projects = [{ key: "secret" }];
    frame.data.rankings.devices = [{ key: "private" }];
    sockets[0].deliver(frame);
    assert.deepEqual(received.at(-1).data.rankings, { members: [] });
    assert.equal(received.at(-1).data.totals.totalTokens, tokens);
  }
});

test("late HTTP fallback cannot overwrite WebSocket data in TanStack Query", async () => {
  const queryClient = new QueryClient();
  const key = queryKeys.analytics.organizationRealtime(7);
  const old = Promise.withResolvers();
  const pending = queryClient
    .fetchQuery({ queryKey: key, queryFn: () => old.promise })
    .catch(() => null);
  const live = snapshot(org(7), 100);
  publishRealtimeSnapshot(queryClient, live);
  old.resolve(snapshot(org(7), 1).data);
  await pending;
  assert.deepEqual(queryClient.getQueryData(key), live.data);
  queryClient.clear();
});

test("half-open WebSocket transitions to HTTP fallback on pong timeout and recovers via reconnect", (t) => {
  const { manager, sockets, received } = harness(t);
  const states = [];
  manager.onStatusChange((next) => states.push(next));

  manager.subscribe(personal);
  const [firstSocket] = sockets;
  firstSocket.open();
  const [sub1] = firstSocket.sent;
  firstSocket.deliver(snapshot(sub1, 10));
  assert.equal(manager.getState(), "connected");

  // First heartbeat receives pong -> socket stays healthy and connected
  t.mock.timers.tick(45_000);
  assert.equal(firstSocket.sent.at(-1).type, "ping");
  firstSocket.deliver({ type: "pong", ts: Date.now() });
  t.mock.timers.tick(10_000);
  assert.equal(manager.getState(), "connected");
  assert.equal(sockets.length, 1);

  // Second heartbeat gets NO response (half-open TCP) -> drops stale socket & enters HTTP fallback
  t.mock.timers.tick(35_000);
  assert.equal(firstSocket.sent.at(-1).type, "ping");
  t.mock.timers.tick(10_000);
  assert.equal(firstSocket.readyState, 3);
  assert.equal(manager.getState(), "fallback");
  assert.ok(states.includes("fallback"));

  // Late frames on the detached stale socket are safely ignored
  assert.equal(firstSocket.onmessage, null);

  // Backoff timer opens a replacement socket, re-subscribes, and returns to connected
  t.mock.timers.tick(1_000);
  assert.equal(sockets.length, 2);
  const secondSocket = sockets[1];
  secondSocket.open();
  const [sub2] = secondSocket.sent;
  assert.equal(sub2.type, "subscribe");
  secondSocket.deliver(snapshot(sub2, 42));
  assert.equal(manager.getState(), "connected");
  assert.equal(received.at(-1).data.totals.totalTokens, 42);
});

test('personal realtime projectNames: snapshot baseline, delta merge/rename, removal, unmapped fallback, and local sync', (t) => {
  const { manager, sockets, received } = harness(t)
  const idA = '3e134aa70a2f26692776b5c7fb29a622'
  const idB = '11223344556677889900aabbccddeeff'
  const idC = 'abcdef0123456789abcdef0123456789'

  manager.subscribe(personal)
  const [socket] = sockets
  socket.open()
  const [sub] = socket.sent
  assert.deepEqual(sub, {
    type: 'subscribe',
    scope: 'personal',
    mode: 'delta',
    bucketMode: 'minuteBuckets',
    epoch: 1,
  })

  // 1. Initial snapshot with projectNames for idA, plus idB missing from projectNames (short code fallback)
  const initial = snapshot(sub, 100)
  initial.data.projectNames = { [idA]: 'To****en' }
  initial.data.rankings = {
    devices: [],
    projects: [
      {
        key: idA,
        label: 'To****en',
        activeMinutes: 2,
        lastBucketStart: new Date(at - 60_000).toISOString(),
        latestTokens: 80,
        medianTokens: 80,
        maxTokens: 80,
        latestCostUsd: 0.1,
        medianCostUsd: 0.1,
        maxCostUsd: 0.1,
      },
      {
        key: idB,
        label: '',
        activeMinutes: 1,
        lastBucketStart: new Date(at - 60_000).toISOString(),
        latestTokens: 20,
        medianTokens: 20,
        maxTokens: 20,
        latestCostUsd: 0.02,
        medianCostUsd: 0.02,
        maxCostUsd: 0.02,
      },
    ],
  }
  socket.deliver(initial)
  assert.equal(received.at(-1).data.rankings.projects[0].label, 'To****en')
  assert.equal(received.at(-1).data.rankings.projects[1].label, '项目 11223344')

  // 2. Delta adds idC before projectNames arrives (short code fallback) and renames idA via projectNames
  const minute = Math.floor(at / 60_000)
  socket.deliver({
    type: 'delta',
    scope: 'personal',
    epoch: sub.epoch,
    baseVersion: 1,
    version: 2,
    data: {
      at: at + 1000,
      projectNames: { [idA]: '个人实验' },
      projects: {
        upsert: [[2, idC, '', 1, minute, 15, 15, 15, 0.01, 0.01, 0.01]],
      },
    },
  })
  const afterDelta2 = received.at(-1).data
  assert.equal(afterDelta2.projectNames[idA], '个人实验')
  assert.equal(afterDelta2.rankings.projects[0].label, '个人实验')
  assert.equal(afterDelta2.rankings.projects[2].label, '项目 abcdef01')

  // 3. Local mutation updates baseline immediately without breaking version alignment
  manager.patchPersonalProjectName(idC, '本地备注 C')
  const afterLocalPatch = received.at(-1)
  assert.equal(afterLocalPatch.version, 2)
  assert.equal(afterLocalPatch.data.projectNames[idC], '本地备注 C')
  assert.equal(afterLocalPatch.data.rankings.projects[2].label, '本地备注 C')

  // 4. Subsequent server delta (baseVersion 2 -> version 3) aligns cleanly and removes idB
  socket.deliver({
    type: 'delta',
    scope: 'personal',
    epoch: sub.epoch,
    baseVersion: 2,
    version: 3,
    data: {
      at: at + 2000,
      projectNames: { [idC]: '本地备注 C' },
      projects: { remove: [idB] },
    },
  })
  const afterDelta3 = received.at(-1)
  assert.equal(afterDelta3.version, 3)
  assert.equal(socket.sent.length, 1) // no resync triggered
  assert.deepEqual(
    afterDelta3.data.rankings.projects.map((p) => p.key),
    [idA, idC]
  )
  assert.equal(idB in afterDelta3.data.projectNames, false)
})

test('organization realtime strips projectNames and clearing personal subscription drops cached projectNames', (t) => {
  const { manager, sockets, received } = harness(t)
  const idA = '3e134aa70a2f26692776b5c7fb29a622'

  manager.subscribe(personal)
  const [socket] = sockets
  socket.open()
  const [sub] = socket.sent
  const frame = snapshot(sub, 50)
  frame.data.projectNames = { [idA]: '私密备注' }
  socket.deliver(frame)
  assert.equal(received.at(-1).data.projectNames[idA], '私密备注')

  // Switching to org clears personal subscription & sends unsubscribe
  manager.clearPersonalSubscription()
  assert.equal(socket.sent.at(-1).type, 'unsubscribe')
  assert.equal(socket.sent.at(-1).scope, 'personal')

  // No replay of personal snapshot after clearing
  let replayed = null
  manager.onSnapshot((msg) => {
    replayed = msg
  })
  assert.equal(replayed, null)

  // Org snapshot cannot smuggle projectNames
  manager.subscribe(org(9))
  const orgSocket = sockets.at(-1)
  if (orgSocket.readyState === 0) orgSocket.open()
  const orgSub = orgSocket.sent.at(-1)
  const orgFrame = snapshot(orgSub, 77)
  orgFrame.data.projectNames = { [idA]: '绝不能泄露' }
  orgSocket.deliver(orgFrame)
  assert.equal('projectNames' in received.at(-1).data, false)
})

test("minute-bucket personal feeds resolve project labels, short codes, and local alias patches", (t) => {
  const { manager, sockets, received } = harness(t);
  const idA = "3e134aa70a2f26692776b5c7fb29a622";
  const idB = "11223344556677889900aabbccddeeff";
  const minute = Math.floor(at / 60000);

  manager.subscribe(personal);
  const [socket] = sockets;
  socket.open();
  const [sub] = socket.sent;
  socket.deliver({
    type: "minute_snapshot",
    scope: "personal",
    epoch: sub.epoch,
    version: 1,
    at,
    buckets: [
      ["total", "", minute, 130, 130_000, 3],
      ["project", idA, minute, 80, 80_000, 1],
      ["project", idB, minute, 30, 30_000, 1],
      ["project", "unassigned", minute, 20, 20_000, 1],
    ],
    labels: [["project", idA, "To****en"]],
  });
  const first = received.at(-1).data;
  assert.deepEqual(
    first.rankings.projects.map((row) => row.label),
    ["To****en", "项目 11223344", "未归类项目"],
  );
  assert.deepEqual(first.projectNames, { [idA]: "To****en" });
  assert.equal(first.totals.totalTokens, 130);

  // A local alias save survives the next server frame that does not mention the label.
  manager.patchPersonalProjectName(idA, "个人实验");
  assert.equal(received.at(-1).data.rankings.projects[0].label, "个人实验");
  socket.deliver({
    type: "minute_delta",
    scope: "personal",
    epoch: sub.epoch,
    baseVersion: 1,
    version: 2,
    at: at + 1000,
    buckets: [
      ["total", "", minute, 140, 140_000, 4],
      ["project", idB, minute, 40, 40_000, 2],
    ],
    labels: [],
  });
  const second = received.at(-1).data;
  assert.equal(second.rankings.projects[0].label, "个人实验");
  assert.equal(second.projectNames[idA], "个人实验");
  assert.equal(socket.sent.length, 1);

  // The server-side label change wins, and null removes the mapping.
  socket.deliver({
    type: "minute_delta",
    scope: "personal",
    epoch: sub.epoch,
    baseVersion: 2,
    version: 3,
    at: at + 2000,
    buckets: [],
    labels: [
      ["project", idA, "项目 3e134aa7"],
      ["project", idB, "备注 B"],
    ],
  });
  const third = received.at(-1).data;
  assert.deepEqual(
    third.rankings.projects.map((row) => row.label),
    ["项目 3e134aa7", "备注 B", "未归类项目"],
  );

  // Clearing the personal scope drops the bucket labels as well.
  manager.clearPersonalSubscription();
  assert.equal(manager.getLatest(personal), undefined);
});

test("a subscription from before a session reset cannot observe or release its successor", (t) => {
  const { manager, sockets } = harness(t);
  const oldFrames = [];
  const newFrames = [];
  const releaseOld = manager.subscribe(personal, (msg) => oldFrames.push(msg));
  sockets[0].open();
  manager.resetSession();

  manager.subscribe(personal, (msg) => newFrames.push(msg));
  const socket = sockets.at(-1);
  socket.open();
  const sub = socket.sent.at(-1);
  socket.deliver(minuteSnapshot(sub, 42));
  assert.equal(oldFrames.length, 0);
  assert.equal(newFrames.length, 1);

  const sentBefore = socket.sent.length;
  releaseOld();
  assert.ok(manager.getLatest(personal));
  assert.equal(socket.sent.length, sentBefore);
});

test("previous query data is kept as a placeholder only within the same account", async () => {
  const { keepPreviousWithinAccount } =
    await import("../app/lib/account-placeholder.ts");
  let userId = 1;
  const placeholder = keepPreviousWithinAccount(() => userId);
  const previous = { alias: "Alice-private" };
  const previousQuery = {
    queryKey: queryKeys.analytics.personalRealtime(1),
  };
  assert.equal(placeholder(previous, previousQuery), previous);
  userId = 2;
  assert.equal(placeholder(previous, previousQuery), undefined);
  userId = null;
  assert.equal(placeholder(previous, previousQuery), undefined);
});
