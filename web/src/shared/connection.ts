import { isRecord } from "./guards.ts";
import { reportSocketLatency } from "./network-profile.ts";

export interface ConnectionStatus {
  state: "disconnected" | "connecting" | "checking" | "connected";
  latencyMs: number | null;
  measuredAt?: number;
  quality?: "good" | "degraded" | "offline";
}
export interface SyncChange { sessions?: boolean; events?: boolean; commands?: boolean; spaces?: boolean; focus?: boolean; sessionIds?: string[] }
interface ConnectionOptions {
  onStatus: (status: ConnectionStatus) => void;
  onExpired: () => void;
  onReady?: () => void;
  onChange?: (change: SyncChange) => void;
  origin?: string;
}

export class BrowserConnection {
  private watched = new Set<string>();
  private subscriptionTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSubscription: string | undefined;
  private batchSequence = 0;
  private batch: { id: string; ids: Set<string> } | undefined;
  private acknowledged = new Set<string>();
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  private probeDeadline: ReturnType<typeof setTimeout> | undefined;
  private lastActivityAt = 0;
  private smoothedRttMs: number | null = null;
  private status: ConnectionStatus = { state: "disconnected", latencyMs: null };
  private lastStatusAt = 0;
  declare onStatus: ConnectionOptions["onStatus"];
  declare onExpired: ConnectionOptions["onExpired"];
  declare onReady: () => void;
  declare onChange: (change: SyncChange) => void;
  declare origin: string;
  declare stopped: boolean;
  declare sequence: number;
  declare retryDelay: number;
  declare sessionId: string | null;
  declare active: boolean;
  declare socket: WebSocket | null | undefined;
  declare pending: { id: string; sentAt: number; suspended: boolean } | null | undefined;
  declare lastPongAt: number | undefined;
  declare retry: ReturnType<typeof setTimeout> | undefined;
  declare interval: ReturnType<typeof setInterval> | undefined;

  constructor({ onStatus, onExpired, onReady = () => {}, onChange = () => {}, origin = location.origin }: ConnectionOptions) {
    this.onStatus = onStatus;
    this.onExpired = onExpired;
    this.onReady = onReady;
    this.onChange = onChange;
    this.origin = origin;
    this.stopped = true;
    this.sequence = 0;
    this.retryDelay = 500;
    this.sessionId = null;
    this.active = true;
  }

  subscribe(sessionId: string | null) {
    this.sessionId = sessionId;
    this.sendSubscription();
  }
  watch(sessionIds: string[]) {
    const watched = new Set(sessionIds);
    if (watched.size === this.watched.size && [...watched].every(id => this.watched.has(id))) return;
    this.watched = watched;
    if (!this.subscriptionTimer) this.subscriptionTimer = setTimeout(() => this.sendSubscription(), 20);
  }
  private subscriptionIds() {
    const ids = new Set(this.watched);
    if (this.sessionId) ids.add(this.sessionId);
    return ids;
  }
  private sendSubscription() {
    clearTimeout(this.subscriptionTimer);
    this.subscriptionTimer = undefined;
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const ids = this.subscriptionIds();
    const frame = JSON.stringify(this.watched.size
      ? { type: "subscribe-many", sessionIds: [...ids] }
      : { type: "subscribe", sessionId: this.sessionId });
    if (frame === this.lastSubscription) return;
    this.batch = undefined;
    for (const id of this.acknowledged) if (!ids.has(id)) this.acknowledged.delete(id);
    if (this.watched.size && (ids.size > 64 || new TextEncoder().encode(frame).length > 32 * 1024)) {
      const id = String(++this.batchSequence), targets = [...ids];
      this.batch = { id, ids };
      // Eight 512-character IDs fit in a frame even with maximum JSON escaping.
      for (let i = 0; i < targets.length; i += 8)
        this.socket.send(JSON.stringify({ type: "subscribe-part", sessionIds: targets.slice(i, i + 8) }));
      this.socket.send(JSON.stringify({ type: "subscribe-commit", id }));
    } else this.socket.send(frame);
    this.lastSubscription = frame;
  }
  private acknowledge(ids: Set<string>) {
    const current = this.subscriptionIds();
    if (!this.watched.size || ids.size !== current.size || ![...ids].every(id => current.has(id))) return;
    const added = [...ids].filter(id => !this.acknowledged.has(id));
    this.acknowledged = ids;
    if (added.length) this.onChange({ events: true, sessionIds: added });
  }

  start() {
    if (!this.stopped && this.socket && this.socket.readyState <= WebSocket.OPEN) return;
    this.stopped = false;
    this.retryDelay = 500;
    clearTimeout(this.retry);
    this.connect();
  }

  setActive(active: boolean) {
    this.active = Boolean(active);
    if (!this.active && this.pending) this.pending.suspended = true;
  }

  recoverFromNetworkChange(): void {
    if (this.stopped) return;
    this.retryDelay = 500;
    clearTimeout(this.retry);
    const socket = this.socket;
    if (!socket || socket.readyState >= WebSocket.CLOSING) {
      this.socket = null;
      this.connect();
    } else if (socket.readyState === WebSocket.CONNECTING) {
      // Explicit recovery must not wait for a handshake on the previous network.
      this.socket = null;
      clearTimeout(this.connectTimer);
      socket.close(1000, "Network changed");
      this.connect();
    } else {
      clearTimeout(this.probeDeadline);
      this.probeDeadline = setTimeout(() => {
        this.probeDeadline = undefined;
        this.closeSocket(socket, 4000, "Network recovery timeout");
      }, 4000);
      this.ping(true);
    }
  }

  private emitStatus(status: ConnectionStatus) {
    this.status = { ...status, quality: status.state === "disconnected" ? "offline"
      : status.state !== "connected" || (status.latencyMs !== null && status.latencyMs >= 800) ? "degraded" : "good" };
    this.lastStatusAt = performance.now();
    this.onStatus(this.status);
  }

  private activity(pong = false) {
    const recovering = this.probeDeadline !== undefined;
    clearTimeout(this.probeDeadline);
    this.probeDeadline = undefined;
    this.lastActivityAt = performance.now();
    if (!pong && (recovering || (this.status.state === "connected" && this.lastActivityAt - this.lastStatusAt > 5000))) {
      this.emitStatus({ state: "connected", latencyMs: this.status.latencyMs, measuredAt: Date.now() });
    }
  }

  probe() {
    if (!this.active || this.socket?.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    if (this.lastPongAt !== undefined && now - this.lastPongAt < 1000) return;
    if (this.pending && !this.pending.suspended && now - this.pending.sentAt < 1000) return;
    this.ping(true);
  }

  ping(probe = false) {
    const socket = this.socket;
    if ((!this.active && !probe) || socket?.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    const pingTimeoutMs = this.probeDeadline !== undefined ? 4000 : Math.max(15000, Math.min(30000, (this.smoothedRttMs ?? 0) * 4));
    if (this.pending && !probe) {
      if (now - this.pending.sentAt > pingTimeoutMs && now - this.lastActivityAt > pingTimeoutMs) {
        this.closeSocket(socket, 4000, "Ping timeout");
      }
      return;
    }
    const id = String(++this.sequence);
    this.pending = { id, sentAt: now, suspended: false };
    if (probe) this.emitStatus({ state: "checking", latencyMs: null });
    socket.send(JSON.stringify({ type: "ping", id }));
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    clearTimeout(this.connectTimer);
    clearTimeout(this.probeDeadline);
    this.connectTimer = this.probeDeadline = undefined;
    clearInterval(this.interval);
    clearTimeout(this.subscriptionTimer);
    this.subscriptionTimer = undefined;
    this.lastSubscription = undefined;
    this.batch = undefined;
    this.acknowledged.clear();
    const socket = this.socket;
    this.socket = null;
    this.pending = null;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "Client disconnected");
    this.emitStatus({ state: "disconnected", latencyMs: null });
  }

  private closeSocket(socket: WebSocket, code: number, reason: string) {
    if (this.socket !== socket) return;
    this.closed(socket, code);
    if (socket.readyState < WebSocket.CLOSING) socket.close(code, reason);
  }

  private closed(socket: WebSocket, code: number) {
    if (this.socket !== socket) return;
    clearInterval(this.interval);
    clearTimeout(this.connectTimer);
    clearTimeout(this.probeDeadline);
    this.connectTimer = this.probeDeadline = undefined;
    this.socket = null;
    this.pending = null;
    this.emitStatus({ state: "disconnected", latencyMs: null });
    if (this.stopped) return;
    if (code === 4401) { this.onExpired(); return; }
    const jitter = 0.75 + Math.random() * 0.5;
    this.retry = setTimeout(() => this.connect(), Math.round(this.retryDelay * jitter));
    this.retryDelay = Math.min(this.retryDelay * 2, 15000);
  }

  connect() {
    if (this.stopped) return;
    clearInterval(this.interval);
    clearTimeout(this.retry);
    clearTimeout(this.connectTimer);
    clearTimeout(this.probeDeadline);
    this.connectTimer = this.probeDeadline = undefined;
    this.pending = null;
    this.lastPongAt = undefined;
    this.lastSubscription = undefined;
    this.batch = undefined;
    this.acknowledged.clear();
    const url = new URL("/bridge/browser", this.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const firstSequence = this.sequence;
    this.socket = socket;
    this.emitStatus({ state: "connecting", latencyMs: null });
    this.connectTimer = setTimeout(() => {
      if (this.socket === socket && socket.readyState === WebSocket.CONNECTING) this.closeSocket(socket, 4000, "Connection timeout");
    }, 12000);
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      clearTimeout(this.connectTimer);
      this.connectTimer = undefined;
      this.lastActivityAt = performance.now();
      this.retryDelay = 500;
      this.subscribe(this.sessionId);
      this.ping();
      this.interval = setInterval(() => { if (this.socket === socket) this.ping(); }, 5000);
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      let message: unknown;
      try { message = JSON.parse(event.data); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        socket.close(1008, "Invalid connection response");
        return;
      }
      if (!isRecord(message)) { socket.close(1008, "Invalid connection response"); return; }
      if (message.type === "ready") {
        this.activity();
        this.onReady();
        return;
      }
      if (message?.type === "subscribed" && message.sessionId === this.sessionId && !this.watched.size) {
        this.activity();
        this.acknowledged = new Set(this.sessionId ? [this.sessionId] : []);
        this.onChange({ events: true, sessions: false, commands: false });
        return;
      }
      if (message?.type === "subscribed" && (message.sessionId === null || typeof message.sessionId === "string")) {
        this.activity();
        return;
      }
      if (message.type === "subscribed-many" && Array.isArray(message.sessionIds) && message.sessionIds.every(id => typeof id === "string")) {
        this.activity();
        const ids = new Set<string>(message.sessionIds);
        if (!this.batch && ids.size === message.sessionIds.length) this.acknowledge(ids);
        return;
      }
      if (message.type === "subscribed-commit" && typeof message.id === "string") {
        this.activity();
        if (this.batch?.id === message.id) this.acknowledge(this.batch.ids);
        return;
      }
      if (message.type === "changed" && typeof message.sessions === "boolean" && typeof message.events === "boolean" && typeof message.commands === "boolean") {
        this.activity();
        this.onChange({ sessions: message.sessions, events: message.events, commands: message.commands,
          ...(message.spaces === true ? { spaces: true } : {}),
          ...(message.focus === true ? { focus: true } : {}),
          ...(Array.isArray(message.sessionIds) && message.sessionIds.every(id => typeof id === "string") ? { sessionIds: message.sessionIds } : {}) });
        return;
      }
      const pingId = Number(message?.id);
      if (message?.type !== "pong" || typeof message.id !== "string" || String(pingId) !== message.id ||
          !Number.isSafeInteger(pingId) || pingId <= firstSequence || pingId > this.sequence) {
        socket.close(1008, "Unexpected connection response");
        return;
      }
      this.activity(message.id === this.pending?.id && !this.pending?.suspended && this.active);
      if (message.id !== this.pending?.id) return;
      if (this.pending.suspended || !this.active) { this.pending = null; return; }
      const latencyMs = Math.max(0, performance.now() - this.pending.sentAt);
      this.pending = null;
      this.lastPongAt = performance.now();
      this.smoothedRttMs = this.smoothedRttMs === null ? latencyMs : this.smoothedRttMs * 0.75 + latencyMs * 0.25;
      reportSocketLatency(latencyMs);
      this.emitStatus({ state: "connected", latencyMs, measuredAt: Date.now() });
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) this.emitStatus({ state: "disconnected", latencyMs: null });
    });
    socket.addEventListener("close", (event) => {
      this.closed(socket, event.code);
    });
  }
}
