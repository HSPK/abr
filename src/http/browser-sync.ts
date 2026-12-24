import type { IncomingMessage } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import type { BridgeStore, StoreChange } from "../storage/store.js";
import { WebAuth, WebAuthError } from "./web-auth.js";

const COALESCE_MS = 50;
const FIRST_CHANGE_MS = 8;
const MAX_BUFFERED_BYTES = 64 * 1024;
const CLOSE_TIMEOUT_MS = 1000;
const CHANGE_FLAGS = { sessions: 1, events: 2, commands: 4, projects: 8, inbox: 16 } as const;

interface BrowserClient {
  request: IncomingMessage;
  pending: number;
  sessionId: string | null;
}
type BrowserMessage =
  | { type: "ping"; id: string }
  | { type: "subscribe"; sessionId: string | null };

function parseBrowserMessage(data: string): BrowserMessage {
  const value: unknown = JSON.parse(data);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid browser message");
  const message = value as Record<string, unknown>;
  if (Object.keys(message).length !== 2) throw new Error("Invalid browser message");
  if (message.type === "ping" && typeof message.id === "string" && message.id.length > 0 && message.id.length <= 128) {
    return { type: "ping", id: message.id };
  }
  if (message.type === "subscribe" && (message.sessionId === null ||
      (typeof message.sessionId === "string" && message.sessionId.length > 0 && message.sessionId.length <= 512))) {
    return { type: "subscribe", sessionId: message.sessionId };
  }
  throw new Error("Invalid browser message");
}

export class BrowserSync {
  invalidateInventory(): void { this.changed({ type: "sessions" }); }
  private readonly clients = new Map<WebSocket, BrowserClient>();
  private readonly subscribers = new Map<string, Set<WebSocket>>();
  private readonly dirty = new Set<WebSocket>();
  private readonly closing = new Map<WebSocket, NodeJS.Timeout>();
  private readonly unsubscribe: () => void;
  private timer: NodeJS.Timeout | undefined;
  private lastFlush = -Infinity;

  constructor(private readonly wss: WebSocketServer, store: Pick<BridgeStore, "onChange">, private readonly auth: WebAuth) {
    this.unsubscribe = store.onChange((change) => this.changed(change));
    wss.on("connection", this.connect);
  }

  authenticate(socket: WebSocket): boolean {
    const client = this.clients.get(socket);
    if (!client || socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.auth.authenticate(client.request, { requireOrigin: true });
      return true;
    } catch (error) {
      if (error instanceof WebAuthError) {
        this.closeClient(socket, error.status === 401 ? 4401 : 1008, "Browser session is no longer authenticated");
      } else {
        console.error("[erga-server] browser authentication failed");
        this.closeClient(socket, 1011, "Browser authentication failed");
      }
      return false;
    }
  }

  private readonly connect = (socket: WebSocket, request: IncomingMessage): void => {
    const client: BrowserClient = { request, sessionId: null, pending: 0 };
    this.clients.set(socket, client);
    socket.on("message", (data, isBinary) => {
      if (!this.authenticate(socket)) return;
      let message: BrowserMessage;
      try {
        if (isBinary) throw new Error("Binary browser frames are not supported");
        message = parseBrowserMessage(data.toString());
      } catch {
        this.closeClient(socket, 1008, "Invalid browser message");
        return;
      }
      if (message.type === "ping") {
        this.send(socket, { type: "pong", id: message.id });
      } else {
        this.setSubscription(socket, client, message.sessionId);
        // The acknowledgement triggers cursor catchup for the new selection, including pre-subscription writes.
        client.pending &= ~CHANGE_FLAGS.events;
        this.send(socket, { type: "subscribed", sessionId: message.sessionId });
      }
    });
    socket.on("error", () => {
      console.error("[erga-server] browser socket failed");
      this.closeClient(socket, 1011, "Browser socket failed");
    });
    socket.on("close", () => {
      this.removeClient(socket);
      clearTimeout(this.closing.get(socket));
      this.closing.delete(socket);
    });
    this.send(socket, { type: "ready" });
  };

  private setSubscription(socket: WebSocket, client: BrowserClient, id: string | null): void {
    const previous = client.sessionId;
    if (previous === id) return;
    if (previous) {
      const sockets = this.subscribers.get(previous);
      sockets?.delete(socket);
      if (!sockets?.size) this.subscribers.delete(previous);
    }
    if (id) {
      const sockets = this.subscribers.get(id) ?? new Set<WebSocket>();
      sockets.add(socket);
      this.subscribers.set(id, sockets);
    }
    client.sessionId = id;
  }

  private removeClient(socket: WebSocket): void {
    const client = this.clients.get(socket);
    if (client) this.setSubscription(socket, client, null);
    this.clients.delete(socket);
    this.dirty.delete(socket);
  }

  private changed(change: StoreChange): void {
    const sockets = change.type === "events" ? this.subscribers.get(change.sessionId) ?? [] : this.clients.keys();
    for (const socket of sockets) {
      const client = this.clients.get(socket);
      if (!client) continue;
      client.pending |= CHANGE_FLAGS[change.type];
      this.dirty.add(socket);
    }
    if (this.dirty.size && !this.timer) {
      // Count time since the last flush toward the burst window, not a fresh
      // 50 ms after each arriving edit. Still batch adjacent commits when idle.
      const delay = change.type === "commands" ? COALESCE_MS
        : Math.max(FIRST_CHANGE_MS, Math.ceil(COALESCE_MS - (performance.now() - this.lastFlush)));
      this.timer = setTimeout(() => this.flush(), delay);
      this.timer.unref();
    }
  }

  private flush(): void {
    this.timer = undefined;
    this.lastFlush = performance.now();
    for (const socket of this.dirty) {
      this.dirty.delete(socket);
      const client = this.clients.get(socket);
      if (!client?.pending) continue;
      const changes = client.pending;
      client.pending = 0;
      this.send(socket, { type: "changed",
        sessions: Boolean(changes & CHANGE_FLAGS.sessions), events: Boolean(changes & CHANGE_FLAGS.events),
        ...(changes & CHANGE_FLAGS.projects ? { projects: true } : {}),
        ...(changes & CHANGE_FLAGS.inbox ? { inbox: true } : {}),
        commands: Boolean(changes & CHANGE_FLAGS.commands) });
    }
  }

  private send(socket: WebSocket, message: object): void {
    if (!this.authenticate(socket)) return;
    const frame = JSON.stringify(message);
    if (socket.bufferedAmount + Buffer.byteLength(frame) > MAX_BUFFERED_BYTES) {
      this.closeClient(socket, 1013, "Browser client is too slow; reconnect to catch up");
      return;
    }
    socket.send(frame, (error) => {
      if (!error) return;
      console.error("[erga-server] browser send failed");
      this.closeClient(socket, 1011, "Browser send failed");
    });
  }

  private closeClient(socket: WebSocket, code: number, reason: string): void {
    this.removeClient(socket);
    if (socket.readyState === WebSocket.CLOSED || this.closing.has(socket)) return;
    socket.close(code, reason);
    const timer = setTimeout(() => {
      this.closing.delete(socket);
      socket.terminate();
    }, CLOSE_TIMEOUT_MS);
    timer.unref();
    this.closing.set(socket, timer);
  }

  close(): void {
    this.unsubscribe();
    this.wss.off("connection", this.connect);
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const timer of this.closing.values()) clearTimeout(timer);
    this.closing.clear();
    this.clients.clear();
    this.subscribers.clear();
    this.dirty.clear();
  }
}
