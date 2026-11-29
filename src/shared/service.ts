import type { Server } from "node:http";
import type { WebSocket, WebSocketServer } from "ws";
import type { HistoryRead } from "../history/history-source.js";
import type { RuntimeStore } from "../storage/runtime-store.js";
import type { PersistenceOptions } from "../storage/store-persistence.js";

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface ServiceOptions {
  persistence?: PersistenceOptions;
  host: string;
  port: number;
  token: string;
  home: string;
  storageHome?: string;
  allowRemote?: boolean;
  historyRead?: HistoryRead;
  historyTimeoutMs?: number;
}

export interface RunningService {
  server: Server;
  fileServer?: Server;
  store: RuntimeStore;
  close(): Promise<void>;
}

/** Resolve only after the service listener is ready. */
export function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const error = (failure: Error) => reject(failure);
    server.once("error", error);
    server.listen(port, host, () => { server.off("error", error); resolve(); });
  });
}

/** Release idle connections before waiting for the server to close. */
export function closeServer(server: Server): Promise<void> {
  server.closeIdleConnections();
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

/** Require explicit remote-listen approval and a strong service credential. */
export function validateListen(options: ServiceOptions): void {
  if (!["127.0.0.1", "::1", "localhost"].includes(options.host) && !options.allowRemote) {
    throw new Error("Non-loopback listening requires --allow-remote and a trusted TLS reverse proxy");
  }
  if (options.token.length < 32) throw new Error("A strong authentication token is required");
}

/** Stop unresponsive sockets without disturbing healthy service connections. */
export function heartbeatSockets(wss: WebSocketServer, active: (socket: WebSocket) => boolean = () => true): NodeJS.Timeout {
  const awaitingPong = new Set<WebSocket>();
  wss.on("connection", (socket) => {
    socket.on("pong", () => awaitingPong.delete(socket));
    socket.on("close", () => awaitingPong.delete(socket));
  });
  return setInterval(() => {
    for (const socket of wss.clients) {
      if (!active(socket)) continue;
      if (awaitingPong.has(socket)) { socket.terminate(); continue; }
      awaitingPong.add(socket);
      socket.ping();
    }
  }, 20000);
}
