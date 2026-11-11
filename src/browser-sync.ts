import type { IncomingMessage } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import type { BridgeStore, StoreChange } from "./store.js";
import { WebAuth, WebAuthError } from "./web-auth.js";

const COALESCE_MS = 50;
const MAX_BUFFERED_BYTES = 64 * 1024;
const CLOSE_TIMEOUT_MS = 1000;

interface Changes {
  sessions: boolean;
  events: boolean;
  commands: boolean;
}
interface BrowserClient {
  request: IncomingMessage;
  sessionId: string | null;
  pending: Changes;
}
type BrowserMessage =
  | { type: "ping"; id: string }
  | { type: "subscribe"; sessionId: string | null };

function emptyChanges(): Changes {
  return { sessions: false, events: false, commands: false };
}

function hasChanges(changes: Changes): boolean {
  return changes.sessions || changes.events || changes.commands;
}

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
  private readonly closing = new Map<WebSocket, NodeJS.Timeout>();
  private readonly unsubscribe: () => void;
  private timer: NodeJS.Timeout | undefined;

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
        console.error("[abr-server] browser authentication failed");
        this.closeClient(socket, 1011, "Browser authentication failed");
      }
      return false;
    }
  }

  private readonly connect = (socket: WebSocket, request: IncomingMessage): void => {
    const client: BrowserClient = { request, sessionId: null, pending: emptyChanges() };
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
        client.sessionId = message.sessionId;
        // The acknowledgement triggers cursor catchup for the new selection, including pre-subscription writes.
        client.pending.events = false;
        this.send(socket, { type: "subscribed", sessionId: message.sessionId });
      }
    });
    socket.on("error", () => {
      console.error("[abr-server] browser socket failed");
      this.closeClient(socket, 1011, "Browser socket failed");
    });
    socket.on("close", () => {
      this.clients.delete(socket);
      clearTimeout(this.closing.get(socket));
      this.closing.delete(socket);
    });
    this.send(socket, { type: "ready" });
  };

  private changed(change: StoreChange): void {
    let pending = false;
    for (const client of this.clients.values()) {
      if (change.type === "events") {
        if (client.sessionId === change.sessionId) client.pending.events = true;
      } else {
        client.pending[change.type] = true;
      }
      pending ||= hasChanges(client.pending);
    }
    if (pending && !this.timer) {
      this.timer = setTimeout(() => this.flush(), COALESCE_MS);
      this.timer.unref();
    }
  }

  private flush(): void {
    this.timer = undefined;
    for (const [socket, client] of this.clients) {
      if (!hasChanges(client.pending)) continue;
      const changes = client.pending;
      client.pending = emptyChanges();
      this.send(socket, { type: "changed", ...changes });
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
      console.error("[abr-server] browser send failed");
      this.closeClient(socket, 1011, "Browser send failed");
    });
  }

  private closeClient(socket: WebSocket, code: number, reason: string): void {
    this.clients.delete(socket);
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
  }
}
