import { isRecord } from "./guards.ts";

export interface ConnectionStatus {
  state: "disconnected" | "connecting" | "checking" | "connected";
  latencyMs: number | null;
  measuredAt?: number;
}
export interface SyncChange { sessions?: boolean; events?: boolean; commands?: boolean; sessionIds?: string[] }
interface ConnectionOptions {
  onStatus: (status: ConnectionStatus) => void;
  onExpired: () => void;
  onReady?: () => void;
  onChange?: (change: SyncChange) => void;
  origin?: string;
}

export class BrowserConnection {
  private watched: string[] = [];
  private subscriptionTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSubscription: string | undefined;
  private acknowledged = new Set<string>();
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
    const watched = [...new Set(sessionIds)];
    if (watched.length > 63) throw new RangeError("At most 63 additional session histories can be subscribed at once.");
    if (watched.length === this.watched.length && watched.every(id => this.watched.includes(id))) return;
    this.watched = watched;
    if (!this.subscriptionTimer) this.subscriptionTimer = setTimeout(() => this.sendSubscription(), 20);
  }
  private subscriptionIds() {
    return [...new Set([...this.watched, ...(this.sessionId ? [this.sessionId] : [])])];
  }
  private sendSubscription() {
    clearTimeout(this.subscriptionTimer);
    this.subscriptionTimer = undefined;
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const frame = JSON.stringify(this.watched.length
      ? { type: "subscribe-many", sessionIds: this.subscriptionIds() }
      : { type: "subscribe", sessionId: this.sessionId });
    if (frame === this.lastSubscription) return;
    this.socket.send(frame);
    this.lastSubscription = frame;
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

  probe() {
    if (!this.active || this.socket?.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    if (this.lastPongAt !== undefined && now - this.lastPongAt < 1000) return;
    if (this.pending && !this.pending.suspended && now - this.pending.sentAt < 1000) return;
    this.ping(true);
  }

  ping(probe = false) {
    const socket = this.socket;
    if (!this.active || socket?.readyState !== WebSocket.OPEN) return;
    if (this.pending && !probe) {
      if (performance.now() - this.pending.sentAt > 10000) {
        this.onStatus({ state: "disconnected", latencyMs: null });
        socket.close(4000, "Ping timeout");
      }
      return;
    }
    const id = String(++this.sequence);
    this.pending = { id, sentAt: performance.now(), suspended: false };
    if (probe) this.onStatus({ state: "checking", latencyMs: null });
    socket.send(JSON.stringify({ type: "ping", id }));
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    clearInterval(this.interval);
    clearTimeout(this.subscriptionTimer);
    this.subscriptionTimer = undefined;
    this.lastSubscription = undefined;
    this.acknowledged.clear();
    const socket = this.socket;
    this.socket = null;
    this.pending = null;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "Client disconnected");
    this.onStatus({ state: "disconnected", latencyMs: null });
  }

  connect() {
    if (this.stopped) return;
    clearInterval(this.interval);
    clearTimeout(this.retry);
    this.pending = null;
    this.lastPongAt = undefined;
    this.lastSubscription = undefined;
    this.acknowledged.clear();
    const url = new URL("/bridge/browser", this.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const firstSequence = this.sequence;
    this.socket = socket;
    this.onStatus({ state: "connecting", latencyMs: null });
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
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
        this.onReady();
        return;
      }
      if (message?.type === "subscribed" && message.sessionId === this.sessionId && !this.watched.length) {
        this.acknowledged = new Set(this.sessionId ? [this.sessionId] : []);
        this.onChange({ events: true, sessions: false, commands: false });
        return;
      }
      if (message?.type === "subscribed" && (message.sessionId === null || typeof message.sessionId === "string")) return;
      if (message.type === "subscribed-many" && Array.isArray(message.sessionIds) && message.sessionIds.every(id => typeof id === "string")) {
        const ids = this.subscriptionIds();
        if (!this.watched.length || message.sessionIds.length !== ids.length ||
            new Set(message.sessionIds).size !== ids.length || !message.sessionIds.every(id => ids.includes(id))) return;
        const added = message.sessionIds.filter(id => !this.acknowledged.has(id));
        this.acknowledged = new Set(ids);
        if (added.length) this.onChange({ events: true, sessionIds: added });
        return;
      }
      if (message.type === "changed" && typeof message.sessions === "boolean" && typeof message.events === "boolean" && typeof message.commands === "boolean") {
        this.onChange({ sessions: message.sessions, events: message.events, commands: message.commands,
          ...(Array.isArray(message.sessionIds) && message.sessionIds.every(id => typeof id === "string") ? { sessionIds: message.sessionIds } : {}) });
        return;
      }
      const pingId = Number(message?.id);
      if (message?.type !== "pong" || typeof message.id !== "string" || String(pingId) !== message.id ||
          !Number.isSafeInteger(pingId) || pingId <= firstSequence || pingId > this.sequence) {
        socket.close(1008, "Unexpected connection response");
        return;
      }
      if (message.id !== this.pending?.id) return;
      if (this.pending.suspended || !this.active) { this.pending = null; return; }
      const latencyMs = Math.max(0, performance.now() - this.pending.sentAt);
      this.pending = null;
      this.lastPongAt = performance.now();
      this.onStatus({ state: "connected", latencyMs, measuredAt: Date.now() });
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) this.onStatus({ state: "disconnected", latencyMs: null });
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      clearInterval(this.interval);
      this.socket = null;
      this.pending = null;
      this.onStatus({ state: "disconnected", latencyMs: null });
      if (this.stopped) return;
      if (event.code === 4401) { this.onExpired(); return; }
      this.retry = setTimeout(() => this.connect(), this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, 15000);
    });
  }
}
