import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { BridgeStore } from "./store.js";
import { closeServer, createHttpService, HttpError, listen } from "./http.js";
import { commandResult, existingCommand, validateTarget } from "./commands.js";
import { authorized, parseWire, sendWire } from "./transport.js";
import { errorMessage, sessionKey, type Command, type CommandResult, type Session, type TerminalContent } from "./protocol.js";
import { type HistoryRead } from "./history-source.js";
import { BoundedHistoryReader, HistoryProxy, historyBinding } from "./history-rpc.js";
import { WebAuth, WebAuthError } from "./web-auth.js";
import { BrowserSync } from "./browser-sync.js";
import { plainTerminalText, terminalBinding, validateTerminalSession } from "./terminal-read.js";

export interface ServiceOptions {
  host: string;
  port: number;
  token: string;
  home: string;
  allowRemote?: boolean;
  historyRead?: HistoryRead;
  historyTimeoutMs?: number;
}
export interface RunningService {
  server: Server;
  store: BridgeStore;
  close(): Promise<void>;
}
interface TerminalWaiter {
  socket: WebSocket;
  sessionId: string;
  generation: string;
  binding: string;
  finish(error?: HttpError, content?: TerminalContent): void;
}

export function validateListen(options: ServiceOptions): void {
  if (!["127.0.0.1", "::1", "localhost"].includes(options.host) && !options.allowRemote) {
    throw new Error("Non-loopback listening requires --allow-remote and a trusted TLS reverse proxy");
  }
  if (options.token.length < 32) throw new Error("A strong authentication token is required");
}

export async function startServer(options: ServiceOptions): Promise<RunningService> {
  validateListen(options);
  await mkdir(options.home, { recursive: true, mode: 0o700 });
  const store = new BridgeStore(join(options.home, "server.sqlite"), { history: false });
  const daemons = new Map<string, WebSocket>();
  const sessionsBySocket = new Map<WebSocket, string>();
  const deliveryTimers = new Set<NodeJS.Timeout>();
  const historyProxy = new HistoryProxy((id) => store.getSession(id), (machine) => daemons.get(machine), options.historyTimeoutMs);
  const injectedHistory = options.historyRead ? new BoundedHistoryReader(options.historyRead, options.historyTimeoutMs) : undefined;
  const terminalWaiters = new Map<string, TerminalWaiter>();
  const coalescedTerminals = new Map<string, Promise<TerminalContent>>();
  let terminalCallers = 0;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const browserAuth = new WebAuth(options.token, store);
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 });
  const browserSync = new BrowserSync(browserWss, store, browserAuth);
  const server = createHttpService({
    token: options.token, store, submit, historyRead: injectedHistory?.read ?? historyProxy.read,
    terminal, name: "abr-server", web: true,
  });

  async function terminal(sessionId: string, generation: string): Promise<TerminalContent> {
    if (terminalCallers >= 128) throw new HttpError(429, "Too many terminal read requests");
    terminalCallers++;
    try {
      const session = validateTerminalSession(store.getSession(sessionId), sessionId, generation);
      const socket = daemons.get(session.machineId);
      if (!socket || socket.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine is offline");
      const binding = terminalBinding(session);
      const key = JSON.stringify([sessionId, generation]);
      let pending = coalescedTerminals.get(key);
      if (!pending) {
        if (terminalWaiters.size >= 32) throw new HttpError(429, "Too many concurrent terminal read requests");
        const requestId = randomUUID();
        pending = new Promise<TerminalContent>((resolve, reject) => {
          const timer = setTimeout(() => finish(new HttpError(504, "Timed out waiting for terminal content")), 12000);
          function finish(error?: HttpError, content?: TerminalContent): void {
            clearTimeout(timer);
            terminalWaiters.delete(requestId);
            if (error) reject(error);
            else if (content) resolve(content);
          }
          terminalWaiters.set(requestId, { socket, sessionId, generation, binding, finish });
          if (!sendWire(socket, { type: "terminal-read-request", requestId, sessionId, generation })) {
            finish(new HttpError(409, "Machine disconnected during terminal read"));
          }
        }).finally(() => { coalescedTerminals.delete(key); });
        coalescedTerminals.set(key, pending);
      }
      const content = await pending;
      const current = validateTerminalSession(store.getSession(sessionId), sessionId, generation);
      if (daemons.get(current.machineId) !== socket || socket.readyState !== WebSocket.OPEN ||
          terminalBinding(current) !== binding) {
        throw new HttpError(409, "Terminal binding changed during the read");
      }
      return content;
    } finally { terminalCallers--; }
  }

  function invalidateTerminalReads(socket: WebSocket, reason: string, sessionId?: string): void {
    for (const waiter of terminalWaiters.values()) {
      if (waiter.socket === socket && (sessionId === undefined || waiter.sessionId === sessionId)) {
        waiter.finish(new HttpError(409, reason));
      }
    }
  }

  async function submit(command: Command): Promise<CommandResult> {
    const duplicate = existingCommand(store, command);
    if (duplicate) return duplicate;
    const session = validateTarget(store, command);
    const daemon = daemons.get(session.machineId);
    if (!daemon || daemon.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine is offline");
    const result = commandResult(command, "queued");
    store.addCommand(command, result);
    const timer = setTimeout(() => {
      deliveryTimers.delete(timer);
      if (store.command(command.id)?.result.status === "queued") {
        store.setResult(commandResult(command, "delivery_unknown", "No delivery receipt arrived within 30 seconds; the command was not retried"));
      }
    }, 30000);
    deliveryTimers.add(timer);
    if (!sendWire(daemon, { type: "command", command })) {
      const unknown = commandResult(command, "delivery_unknown", "Machine disconnected during submission; command was not retried");
      store.setResult(unknown);
      return unknown;
    }
    return result;
  }

  function checkSession(session: Session, machineId: string): void {
    if (session.machineId !== machineId || session.id !== sessionKey(machineId, session.adapter, session.nativeSessionId)) {
      throw new Error("Session does not belong to the registered machine");
    }
  }

  server.on("upgrade", (request, socket, head) => {
    if (request.url === "/bridge/browser") {
      try {
        browserAuth.authenticate(request, { requireOrigin: true });
      } catch (error) {
        const status = error instanceof WebAuthError ? error.status : 500;
        if (!(error instanceof WebAuthError)) console.error("[abr-server] browser authentication failed");
        socket.end(`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : status === 401 ? "Unauthorized" : "Internal Server Error"}\r\nConnection: close\r\n\r\n`);
        return;
      }
      browserWss.handleUpgrade(request, socket, head, (connection) => browserWss.emit("connection", connection, request));
      return;
    }
    if (request.url !== "/bridge/daemon" || request.headers.origin || !authorized(request, options.token)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (connection) => wss.emit("connection", connection));
  });
  wss.on("connection", (socket) => {
    const registrationTimeout = setTimeout(() => socket.close(1008, "Registration required"), 10000);
    socket.on("message", (data) => {
      try {
        const message = parseWire(data);
        let machineId = sessionsBySocket.get(socket);
        if (message.type === "snapshot") {
          if (machineId && machineId !== message.machineId) throw new Error("Cannot change machine identity");
          if (machineId && daemons.get(machineId) !== socket) throw new Error("Machine connection was replaced");
          machineId = message.machineId;
          for (const session of message.sessions) checkSession(session, machineId);
          const previous = daemons.get(machineId);
          if (previous) {
            invalidateTerminalReads(previous, "Machine inventory or connection changed during terminal read");
            historyProxy.invalidate(previous);
          }
          daemons.set(machineId, socket);
          sessionsBySocket.set(socket, machineId);
          if (previous && previous !== socket) previous.close(1000, "Replaced by a new connection");
          store.registerMachine(machineId, message.hostname);
          store.offline(machineId);
          for (const session of message.sessions) store.putSession(session);
          clearTimeout(registrationTimeout);
          return;
        }
        if (!machineId || daemons.get(machineId) !== socket) throw new Error("Register a machine snapshot first");
        if (message.type === "terminal-read-result") {
          const waiter = terminalWaiters.get(message.requestId);
          if (!waiter) return;
          if (waiter.socket !== socket || waiter.sessionId !== message.sessionId || waiter.generation !== message.generation) {
            throw new Error("Terminal read result target mismatch");
          }
          const current = store.getSession(waiter.sessionId);
          if (!current?.connected || current.machineId !== machineId || terminalBinding(current) !== waiter.binding) {
            waiter.finish(new HttpError(409, "Terminal binding changed during the read"));
          } else if (message.status === "error") {
            waiter.finish(new HttpError(message.httpStatus, message.error));
          } else {
            waiter.finish(undefined, {
              sessionId: message.sessionId, generation: message.generation,
              content: plainTerminalText(message.content), capturedAt: message.capturedAt, truncated: message.truncated,
            });
          }
        } else if (message.type === "history-read-result") {
          historyProxy.receive(socket, message);
        } else if (message.type === "session") {
          checkSession(message.session, machineId);
          const previous = store.getSession(message.session.id);
          if (!previous || terminalBinding(previous) !== terminalBinding(message.session)) {
            invalidateTerminalReads(socket, "Terminal binding changed during the read", message.session.id);
          }
          if (!previous || historyBinding(previous) !== historyBinding(message.session)) {
            historyProxy.invalidate(socket, message.session.id, true);
          }
          store.putSession(message.session);
        } else if (message.type === "history-changed") {
          const session = store.getSession(message.sessionId);
          if (!session || session.machineId !== machineId || session.generation !== message.generation ||
              session.adapter !== "extension") throw new Error("History notification target mismatch");
          store.notifyHistoryChanged(session.id);
        } else if (message.type === "event") {
          if (message.event.type === "terminal.snapshot") {
            sendWire(socket, { type: "error", error: "terminal.snapshot recording is disabled; use on-demand terminal reads" });
            socket.close(1008, "terminal.snapshot recording is disabled");
            return;
          }
          const session = store.getSession(message.event.sessionId);
          if (!session || session.machineId !== machineId || session.generation !== message.event.generation) throw new Error("Event target is not owned by this machine");
          store.notifyHistoryChanged(session.id);
          sendWire(socket, { type: "ack", eventId: message.event.id });
        } else if (message.type === "result") {
          const saved = store.command(message.result.commandId);
          if (!saved) return;
          const session = store.getSession(saved.command.sessionId);
          if (session?.machineId !== machineId ||
              saved.command.sessionId !== message.result.sessionId ||
              saved.command.generation !== message.result.generation) throw new Error("Command result target mismatch");
          store.setResult(message.result);
        } else if (message.type === "heartbeat") {
          sendWire(socket, message);
        } else {
          throw new Error("Unexpected daemon message");
        }
        store.touchMachine(machineId);
      } catch (error) {
        console.error(`[abr-server] bridge protocol: ${errorMessage(error)}`);
        sendWire(socket, { type: "error", error: "Invalid bridge message" });
        socket.close(1008, "Invalid bridge message");
      }
    });
    socket.on("pong", () => {
      const machineId = sessionsBySocket.get(socket);
      if (machineId && daemons.get(machineId) === socket) store.touchMachine(machineId);
    });
    socket.on("error", (error) => console.error(`[abr-server] socket: ${error.message}`));
    socket.on("close", () => {
      clearTimeout(registrationTimeout);
      invalidateTerminalReads(socket, "Machine disconnected during terminal read");
      historyProxy.invalidate(socket);
      const machineId = sessionsBySocket.get(socket);
      sessionsBySocket.delete(socket);
      if (machineId && daemons.get(machineId) === socket) {
        daemons.delete(machineId);
        store.disconnectMachine(machineId);
        const offline = store.offline(machineId);
        store.markUnconfirmed(new Set(offline.map((session) => session.id)), "Machine disconnected before confirming delivery; no automatic retry");
      }
    });
  });
  const heartbeat = heartbeatSockets(wss);
  const browserHeartbeat = heartbeatSockets(browserWss, (socket) => browserSync.authenticate(socket));
  try {
    await listen(server, options.host, options.port);
    store.offline();
    store.recoverPending();
  } catch (error) {
    clearInterval(heartbeat);
    clearInterval(browserHeartbeat);
    browserSync.close();
    historyProxy.close();
    injectedHistory?.close();
    wss.close();
    browserWss.close();
    if (server.listening) await closeServer(server);
    store.close();
    throw error;
  }
  return {
    server, store,
    async close() {
      clearInterval(heartbeat);
      clearInterval(browserHeartbeat);
      browserSync.close();
      historyProxy.close();
      injectedHistory?.close();
      for (const waiter of terminalWaiters.values()) waiter.finish(new HttpError(409, "Server is shutting down"));
      coalescedTerminals.clear();
      for (const timer of deliveryTimers) clearTimeout(timer);
      for (const socket of wss.clients) socket.terminate();
      for (const socket of browserWss.clients) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => browserWss.close(() => resolve()));
      await closeServer(server);
      store.offline();
      store.close();
    },
  };
}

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
