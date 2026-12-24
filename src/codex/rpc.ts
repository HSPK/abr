import { lstat, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, isAbsolute } from "node:path";
import WebSocket from "ws";
import { HistorySourceError } from "../history/history-source.js";
import { version } from "../shared/version.js";

export type Fields = Record<string, unknown>;
export type RpcId = string | number;
export type Notification = (method: string, params: Fields, id?: RpcId) => void;

export function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

export function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

export function rpcId(value: unknown): value is RpcId {
  return identifier(value) || Number.isSafeInteger(value);
}

// A server rejection or local preflight failure is distinct from losing a reply after a write.
export class CodexRejected extends Error {}
class FrameTooLarge extends Error {}
export type CodexReader = Pick<CodexRpc, "call">;

type Pending = { resolve(value: Fields): void; reject(error: Error): void; timer: NodeJS.Timeout };

export class CodexRpc {
  serverIdentity = "";
  private path = "";
  private readonly readers = new Set<CodexRpc>();
  private readonly idle: CodexRpc[] = [];
  private socket?: WebSocket;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;

  constructor(private readonly receive: Notification, private readonly disconnected: () => void) {}

  async open(path: string) {
    this.path = path;
    const uid = process.getuid?.();
    if (uid === undefined || !isAbsolute(path)) throw new Error("Expected an absolute Unix socket path");
    // Codex 0.180.0 advertises a rendezvous symlink to its protected physical socket.
    const [dir, alias] = await Promise.all([lstat(dirname(path)), lstat(path)]);
    if (!dir.isDirectory() || dir.uid !== uid || alias.uid !== uid || (dir.mode & 0o077)) {
      throw new Error("Expected a private Codex directory");
    }
    const endpoint = await realpath(path);
    const [parent, socket] = await Promise.all([lstat(dirname(endpoint)), lstat(endpoint)]);
    if (!parent.isDirectory() || !socket.isSocket() || parent.uid !== uid || socket.uid !== uid ||
        (parent.mode & 0o077) || (socket.mode & 0o077)) throw new Error("Expected a private Codex socket");
    this.serverIdentity = `${socket.dev}:${socket.ino}:${socket.ctimeMs}`;
    if (this.closed) throw new Error("Codex connection closed");
    const ws = this.socket = new WebSocket("ws://localhost/", {
      createConnection: () => connect({ path: endpoint }), handshakeTimeout: 5000,
      maxPayload: 4 * 1024 * 1024, perMessageDeflate: false,
    });
    ws.on("error", error => this.close(fields(error).code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
      ? new FrameTooLarge("Codex frame exceeds the read budget") : undefined));
    ws.on("close", () => this.close());
    ws.on("message", (data, binary) => {
      if (this.closed) return;
      try {
        if (binary) return this.close();
        const { method, params, id, result, error } = fields(JSON.parse(data.toString()));
        if (typeof method === "string") {
          if (id === undefined || rpcId(id)) this.receive(method, fields(params), id);
        } else if (typeof id === "number") {
          const request = this.pending.get(id);
          if (!request) return;
          clearTimeout(request.timer);
          this.pending.delete(id);
          if (error) request.reject(new CodexRejected("Codex rejected the request"));
          else if (result === undefined) request.reject(new Error("Missing Codex response"));
          else request.resolve(fields(result));
        }
      } catch { this.close(); }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("close", () => reject(new Error("Codex handshake failed")));
    });
    await this.call("initialize", {
      clientInfo: { name: "erga", title: "erga", version },
      capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: [
        "item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/commandExecution/outputDelta",
        "item/fileChange/outputDelta",
      ] },
    });
    this.send({ method: "initialized", params: {} });
  }

  private send(message: Fields, written?: (error?: Error) => void) {
    if (this.closed || this.socket?.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > 1024 * 1024) {
      throw new CodexRejected("Codex connection unavailable");
    }
    this.socket.send(JSON.stringify(message), error => {
      written?.(error);
      if (error) this.close();
    });
  }

  reply(id: RpcId, decision: "accept" | "decline") {
    return new Promise<void>((resolve, reject) => {
      this.send({ id, result: { decision } }, error => error ? reject(error) : resolve());
    });
  }

  async call(method: string, params: Fields): Promise<Fields> {
    if (this.pending.size >= 32) throw new CodexRejected("Codex busy");
    const id = this.nextId++;
    this.send({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // One slow metadata lookup must not tear down every other subscription.
        if (method === "thread/read" || method === "thread/resume" || method === "thread/queue/list") {
          reject(new CodexRejected("Codex metadata timed out"));
        } else {
          reject(new Error("Codex reply timed out"));
          if (method === "initialize" || method === "thread/loaded/list" || method.startsWith("turn/") ||
              method === "thread/queue/add") this.close();
        }
      }, 8000);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  // An oversized WebSocket frame closes the receiver before JSON-RPC sees a
  // response. Lease separate connections for reads; never replay a mutation.
  readonly history: CodexReader = {
    call: async (method, params) => {
      if (!["thread/turns/list", "thread/items/list", "thread/items/read", "thread/images/read"].includes(method)) {
        throw new CodexRejected("Not a Codex history read");
      }
      while (!this.closed) {
        let reader = this.idle.pop();
        if (!reader) {
          if (this.readers.size >= 8) throw new HistorySourceError("Codex readers busy", 429, "history_busy");
          const fresh = new CodexRpc(() => {}, () => {
            this.readers.delete(fresh);
            const index = this.idle.indexOf(fresh);
            if (index !== -1) this.idle.splice(index, 1);
          });
          this.readers.add(fresh);
          try {
            await fresh.open(this.path);
            if (fresh.serverIdentity !== this.serverIdentity) {
              throw new HistorySourceError("Codex App Server changed", 409, "history_changed");
            }
          } catch (error) {
            fresh.close();
            throw error;
          }
          reader = fresh;
        }
        try {
          return await reader.call(method, params);
        } catch (error) {
          if (!(error instanceof FrameTooLarge)) throw error;
          if (typeof params.limit !== "number" || params.limit <= 1) {
            throw new HistorySourceError("Single Codex record exceeds the transport budget", 502);
          }
          params = { ...params, limit: Math.floor(params.limit / 2) };
        } finally {
          if (!reader.closed) this.idle.push(reader);
        }
      }
      throw new HistorySourceError("Codex disconnected", 409);
    },
  };

  close(error = new Error("Codex connection lost")) {
    if (this.closed) return;
    this.closed = true;
    for (const reader of this.readers) reader.close();
    this.socket?.terminate();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this.disconnected();
  }
}
