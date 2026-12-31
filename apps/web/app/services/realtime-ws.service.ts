import type { TelemetryRealtimeWsClientMessage, WireId } from "@toktaken/shared";
import { patchRealtimeResponseProjectName } from "~/lib/personal-projects";
import * as rt from "~/lib/realtime-ws";
import { RealtimeWsScheduler } from "~/lib/realtime-ws-scheduler";

export * from "~/lib/realtime-ws";

export class RealtimeTelemetryWsManager {
  private readonly wsUrl: string;
  private readonly scheduler = new RealtimeWsScheduler();
  private readonly registry = new rt.RealtimeSubscriptionRegistry();
  private epoch = 0;
  private ws: WebSocket | null = null;
  private minuteTimer: ReturnType<typeof setTimeout> | null = null;
  private state: rt.RealtimeWsConnectionState = "connecting";
  private readonly snapshotListeners = new Set<rt.RealtimeSnapshotListener>();
  private readonly invalidationListeners = new Set<
    (target: rt.RealtimeWsTarget, revoked: boolean) => void
  >();
  private readonly statusListeners = new Set<rt.RealtimeStatusListener>();

  constructor(apiBaseUrl: string) {
    this.wsUrl = rt.resolveRealtimeWsUrl(apiBaseUrl);
    if (typeof document !== "undefined")
      document.addEventListener(
        "visibilitychange",
        this.handleVisibilityChange,
      );
  }

  getState = (): rt.RealtimeWsConnectionState => this.state;

  getLatest(
    target: rt.RealtimeWsTarget,
  ): rt.RealtimeWsSnapshotMessage | undefined {
    return this.registry.find(
      target.scope,
      target.scope === "organization" ? target.organizationId : undefined,
    )?.latest;
  }

  onSnapshot = (listener: rt.RealtimeSnapshotListener): (() => void) => {
    this.snapshotListeners.add(listener);
    for (const entry of this.registry.values()) {
      if (entry.latest) listener(entry.latest);
    }
    return () => this.snapshotListeners.delete(listener);
  };

  onInvalidated = (
    listener: (target: rt.RealtimeWsTarget, revoked: boolean) => void,
  ) => {
    this.invalidationListeners.add(listener);
    return () => this.invalidationListeners.delete(listener);
  };

  onStatusChange = (listener: rt.RealtimeStatusListener): (() => void) => {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  };

  subscribe(
    target: rt.RealtimeWsTarget,
    listener?: rt.RealtimeSnapshotListener,
  ): () => void {
    this.scheduler.clear("grace");
    const entry = this.registry.retain(target);
    const notify = (message: rt.RealtimeWsSnapshotMessage) => {
      // After a scope or session reset this subscription no longer owns the target.
      if (
        rt.matchesRealtimeTarget(message, target) &&
        this.registry.find(
          target.scope,
          target.scope === "organization" ? target.organizationId : undefined,
        ) === entry
      )
        listener?.(message);
    };
    if (listener) this.snapshotListeners.add(notify);
    if (entry.count > 1) {
      if (entry.latest) listener?.(entry.latest);
    } else if (this.ws?.readyState === WebSocket.OPEN) {
      this.requestBaseline(entry);
    } else if (
      !this.ws &&
      !this.scheduler.hasPendingReconnect &&
      !rt.isDocumentHidden()
    ) {
      this.connect();
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.snapshotListeners.delete(notify);
      if (!this.registry.release(entry)) return;
      this.send(rt.toRealtimeScopeFrame("unsubscribe", target));
      if (this.registry.size === 0) {
        this.stopMinuteClock();
        this.scheduler.scheduleGraceClose(() => {
          if (this.registry.size > 0) return;
          this.scheduler.clear("reconnect");
          this.scheduler.resetBackoff();
          this.closeSocket();
        });
      }
    };
  }

  reconnect(): void {
    this.scheduler.clear("reconnect");
    this.scheduler.clear("grace");
    this.scheduler.resetBackoff();
    if (this.registry.size === 0 || rt.isDocumentHidden()) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      for (const entry of this.registry.values())
        if (!entry.latest) this.requestBaseline(entry);
      return;
    }
    this.closeSocket();
    this.connect();
  }

  /** 本地备注变更后立即同步更新个人实时基线，不改变版本号以免干扰后续增量帧对齐。 */
  patchPersonalProjectName(projectId: WireId, displayName: string): void {
    const entry = this.registry.find("personal");
    if (!entry?.latest) return;
    const nextData = patchRealtimeResponseProjectName(
      entry.latest.data,
      projectId,
      displayName,
    );
    if (!nextData || nextData === entry.latest.data) return;
    // Later bucket frames and minute ticks rebuild the view from these labels.
    const labelKey = `project\0${projectId}`;
    if (entry.bucketState?.labels.has(labelKey)) {
      const patched = nextData.rankings.projects?.find(
        (row) => row.key === projectId,
      );
      if (patched) entry.bucketState.labels.set(labelKey, patched.label);
    }
    entry.latest = { ...entry.latest, data: nextData };
    for (const listener of this.snapshotListeners) listener(entry.latest);
  }

  /** 切换至组织视图时立即清除个人订阅基线（含项目名映射）并退订个人通道。 */
  clearPersonalSubscription(): void {
    const removed = this.registry.removeScope("personal");
    if (!removed) return;
    this.send(rt.toRealtimeScopeFrame("unsubscribe", removed.target));
    if (this.registry.size === 0) {
      this.stopMinuteClock();
      this.scheduler.clear("reconnect");
      this.scheduler.clear("grace");
      this.scheduler.resetBackoff();
      this.closeSocket();
    }
  }

  /** 退出登录或切换账户时清空所有订阅基线并断开连接，避免跨账户复用旧会话。 */
  resetSession(): void {
    const removed = this.registry.clearAll();
    for (const entry of removed) {
      this.send(rt.toRealtimeScopeFrame("unsubscribe", entry.target));
    }
    this.stopMinuteClock();
    this.scheduler.clear("reconnect");
    this.scheduler.clear("grace");
    this.scheduler.resetBackoff();
    this.closeSocket();
  }

  private connect(): void {
    if (
      typeof WebSocket === "undefined" ||
      this.ws ||
      rt.isDocumentHidden() ||
      !this.registry.size
    )
      return;
    if (this.state !== "fallback") this.setState("connecting");
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.wsUrl);
    } catch {
      this.setState("fallback");
      return this.retryConnect();
    }
    this.ws = socket;
    let delivered = false;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      for (const entry of this.registry.values()) this.requestBaseline(entry);
      if (!rt.isDocumentHidden()) this.startPing();
    };
    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      const msg = rt.parseRealtimeServerMessage(event.data);
      if (!msg) return;
      this.scheduler.clearPongTimeout();
      if (msg.type === "pong") return;
      if (msg.type === "error" && !msg.scope) {
        if (!delivered) this.setState("fallback");
        return;
      }
      if (msg.scope !== "personal" && msg.scope !== "organization") return;
      const entry = this.registry.find(msg.scope, msg.organizationId);
      if (!entry || (msg.epoch !== undefined && msg.epoch !== entry.epoch))
        return;
      if (msg.type === "error") {
        delete entry.latest;
        delete entry.bucketState;
        const revoked = msg.code === "E_ORGANIZATION_NOT_FOUND";
        this.invalidationListeners.forEach((fn) => fn(entry.target, revoked));
        if (!delivered) this.setState("fallback");
        return;
      }
      if (msg.type === "minute_snapshot" || msg.type === "minute_delta") {
        const next = rt.mergeRealtimeBucketFrame(entry, msg);
        if (!next) return;
        if (next === "resync") {
          this.requestBaseline(entry);
          this.invalidationListeners.forEach((fn) => fn(entry.target, false));
          return;
        }
        this.publishSnapshot(entry, next);
        delivered = true;
        this.ensureMinuteClock();
        return;
      }
      const next = rt.mergeRealtimeFrame(entry, msg);
      if (!next) return;
      if (next === "resync") {
        this.requestBaseline(entry);
        this.invalidationListeners.forEach((fn) => fn(entry.target, false));
        return;
      }
      entry.bucketState = undefined;
      this.publishSnapshot(entry, next);
      delivered = true;
    };
    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.registry.clearBaselines();
      this.stopMinuteClock();
      this.scheduler.stopPing();
      this.setState(
        !delivered
          ? "fallback"
          : this.state === "connected"
            ? "connecting"
            : this.state,
      );
      if (this.registry.size > 0 && !rt.isDocumentHidden()) this.retryConnect();
    };
  }

  private readonly handleVisibilityChange = (): void => {
    if (rt.isDocumentHidden()) {
      this.scheduler.stopPing();
      this.scheduler.clear("reconnect");
      if (this.ws) this.scheduler.scheduleHiddenClose(() => this.closeSocket());
      return;
    }
    this.scheduler.clear("hidden");
    if (this.ws?.readyState === WebSocket.OPEN) this.startPing();
    else if (!this.ws && this.registry.size > 0) this.reconnect();
  };

  private retryConnect = (): void =>
    this.scheduler.scheduleReconnect(
      () => this.registry.size > 0 && this.connect(),
    );
  private startPing = (): void =>
    this.scheduler.resetPing(() => {
      const socket = this.ws;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      this.send({ type: "ping", ts: Date.now() });
      this.scheduler.schedulePongTimeout(() =>
        this.handleHeartbeatTimeout(socket),
      );
    });

  private handleHeartbeatTimeout(socket: WebSocket): void {
    if (this.ws !== socket) return;
    this.ws = null;
    this.registry.clearBaselines();
    this.scheduler.stopPing();
    this.scheduler.clear("hidden");
    rt.detachAndCloseWebSocket(socket);
    this.setState("fallback");
    if (this.registry.size > 0 && !rt.isDocumentHidden()) this.retryConnect();
  }
  private requestBaseline(entry: rt.RealtimeSubscription): void {
    delete entry.latest;
    delete entry.bucketState;
    entry.epoch = ++this.epoch;
    this.send({
      type: "subscribe",
      ...entry.target,
      mode: "delta",
      bucketMode: "minuteBuckets",
      epoch: entry.epoch,
    });
  }

  private closeSocket(): void {
    this.scheduler.stopPing();
    this.scheduler.clear("hidden");
    const socket = this.ws;
    this.ws = null;
    this.registry.clearBaselines();
    this.stopMinuteClock();
    if (this.registry.size) this.setState("connecting");
    rt.detachAndCloseWebSocket(socket);
  }

  private send = (msg: TelemetryRealtimeWsClientMessage): void => {
    if (this.ws?.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify(msg));
  };

  private publishSnapshot(
    entry: rt.RealtimeSubscription,
    next: rt.RealtimeWsSnapshotMessage,
  ): void {
    entry.latest = next;
    this.scheduler.resetBackoff();
    for (const listener of this.snapshotListeners) listener(next);
    this.setState("connected");
  }

  private ensureMinuteClock(): void {
    if (this.minuteTimer !== null) return;
    const tick = () => {
      this.minuteTimer = null;
      const now = Date.now();
      let hasBucketState = false;
      for (const entry of this.registry.values()) {
        if (!entry.bucketState) continue;
        hasBucketState = true;
        const next: rt.RealtimeWsSnapshotMessage = {
          type: "snapshot",
          scope: entry.bucketState.scope,
          ...(entry.bucketState.organizationId !== undefined && {
            organizationId: entry.bucketState.organizationId,
          }),
          epoch: entry.epoch,
          version: entry.bucketState.version,
          data: rt.realtimeBucketView(entry.bucketState, now),
        };
        this.publishSnapshot(entry, next);
      }
      if (hasBucketState && this.registry.size > 0) this.ensureMinuteClock();
    };
    this.minuteTimer = setTimeout(tick, 60_000 - (Date.now() % 60_000));
    this.minuteTimer.unref?.();
  }

  private stopMinuteClock(): void {
    if (this.minuteTimer !== null) {
      clearTimeout(this.minuteTimer);
      this.minuteTimer = null;
    }
  }

  private setState(next: rt.RealtimeWsConnectionState): void {
    if (this.state !== next) {
      this.state = next;
      this.statusListeners.forEach((fn) => fn(next));
    }
  }
}

const managers = new Map<string, RealtimeTelemetryWsManager>();
export function getRealtimeTelemetryWsManager(
  apiBaseUrl: string,
): RealtimeTelemetryWsManager {
  const key = rt.resolveRealtimeWsUrl(apiBaseUrl);
  if (!managers.has(key))
    managers.set(key, new RealtimeTelemetryWsManager(apiBaseUrl));
  return managers.get(key) as RealtimeTelemetryWsManager;
}
