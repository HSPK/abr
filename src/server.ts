import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { RuntimeStore } from "./runtime-store.js";
import { closeServer, createHttpService, HttpError, listen } from "./http.js";
import { commandResult, existingCommandAsync as existingCommand, validateTarget } from "./commands.js";
import { authorized, parseWire, sendWire } from "./transport.js";
import { errorMessage, sessionKey, type Command, type CommandResult, type Session, type TerminalContent } from "./protocol.js";
import { HistorySourceError, type HistoryRead } from "./history-source.js";
import { BoundedHistoryReader, HistoryProxy, historyBinding } from "./history-rpc.js";
import { WebAuth, WebAuthError } from "./web-auth.js";
import { BrowserSync } from "./browser-sync.js";
import { plainTerminalText, terminalBinding, validateTerminalSession } from "./terminal-read.js";
import { InteractionProxy, type InteractionRead } from "./interaction-rpc.js";
import { MachineWorkspaceProxy } from "./machine-workspace-rpc.js";
import { MachineTerminalRelay } from "./machine-terminal-relay.js";
import type { WorkspaceCall } from "./machine-workspace-protocol.js";
import { TeamsConnections } from "./teams-connections.js";
import type { TeamsTransport } from "./teams-client.js";
import { TeamsAccountReader, type TeamsAccountRead, type TeamsAccountSelection } from "./teams-accounts.js";
import { PersistenceError, type PersistenceOptions } from "./store-persistence.js";
import { LocalFileServer } from "./local-file-server.js";

export interface ServiceOptions {
  persistence?: PersistenceOptions;
  teamsTransport?: (account?: TeamsAccountSelection) => TeamsTransport;
  teamsIntervalMs?: number;
  teamsAccountRead?: TeamsAccountRead;
  host: string;
  port: number;
  filePort?: number;
  token: string;
  home: string;
  allowRemote?: boolean;
  historyRead?: HistoryRead;
  historyTimeoutMs?: number;
  interactionRead?: InteractionRead;
  inspectionRead?: InspectionRead;
  workspaceCall?: WorkspaceCall;
}
export interface RunningService<TStore = RuntimeStore> {
  server: Server;
  fileServer?: Server;
  store: TStore;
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
  const store = await RuntimeStore.open(join(options.home, "server.sqlite"), options.persistence);
  const daemons = new Map<string, WebSocket>();
  const navigationDaemons = new WeakSet<WebSocket>();
  const imageDaemons = new WeakSet<WebSocket>();
  const workspaceDaemons = new WeakSet<WebSocket>();
  const fileToolDaemons = new WeakSet<WebSocket>();
  const backgroundSessionDaemons = new WeakSet<WebSocket>();
  const forkSessionDaemons = new WeakSet<WebSocket>();
  const terminalDaemons = new WeakSet<WebSocket>();
  const receiptDaemons = new WeakSet<WebSocket>();
  const machineWorkspace = new MachineWorkspaceProxy(id => daemons.get(id), socket => workspaceDaemons.has(socket));
  const sessionsBySocket = new Map<WebSocket, string>();
  const deliveryTimers = new Set<NodeJS.Timeout>();
  const historyProxy = new HistoryProxy((id) => store.getSession(id), (machine) => daemons.get(machine), options.historyTimeoutMs);
  const interactionProxy = new InteractionProxy(id => store.getSession(id), session => daemons.get(session.machineId));
  const inspectionProxy = new InspectionProxy(id => store.getSession(id), session => daemons.get(session.machineId));
  const injectedHistory = options.historyRead ? new BoundedHistoryReader(options.historyRead, options.historyTimeoutMs) : undefined;
  const terminalWaiters = new Map<string, TerminalWaiter>();
  const coalescedTerminals = new Map<string, Promise<TerminalContent>>();
  let terminalCallers = 0;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_COMMAND_BYTES });
  const browserAuth = new WebAuth(options.token, store);
  const machineTerminals = new MachineTerminalRelay(browserAuth, id => daemons.get(id), socket => terminalDaemons.has(socket));
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: 36 * 1024 });
  const browserSync = new BrowserSync(browserWss, store, browserAuth);
  const historyRead: HistoryRead = injectedHistory?.read ?? (async (session, query) => {
      const socket = daemons.get(session.machineId);
      if (query.operation === "image" && socket && !imageDaemons.has(socket)) throw new HistorySourceError("Update the owning daemon to view images", 409);
      if ((query.operation === "user-overview" || query.operation === "user-window") &&
          socket && !navigationDaemons.has(socket)) {
        throw new HistorySourceError("Update the owning daemon to use message navigation", 409);
      }
      return historyProxy.read(session, query);
    });
  const teamsAccounts = new TeamsAccountReader(options.teamsAccountRead);
  const teams = new TeamsConnections({ home: options.home, store, submit, historyRead, accounts: teamsAccounts, changed: () => browserSync.invalidateInventory(),
    ...(options.teamsTransport ? { transport: options.teamsTransport } : {}),
    ...(options.teamsIntervalMs === undefined ? {} : { intervalMs: options.teamsIntervalMs }) });
  const files = options.filePort === undefined ? undefined : new LocalFileServer(options.token, store, options.workspaceCall ?? machineWorkspace.call);
  const server = createHttpService({
    ...(files ? { openLocalFile: files.open.bind(files) } : {}),
    token: options.token, store, submit, historyRead, teams, teamsAccounts: () => teamsAccounts.read(),
    terminal, interactionRead: options.interactionRead ?? interactionProxy.read, inspectionRead: options.inspectionRead ?? inspectionProxy.read,
    workspaceCall: options.workspaceCall ?? (async (machineId, query) => {
      const daemon = daemons.get(machineId);
      if (query.operation === "session-fork" && (!daemon || !forkSessionDaemons.has(daemon))) {
        throw new HttpError(409, "Update the owning daemon for independent session forks.");
      }
      if (["session-capabilities", "session-open", "session-launch-settings", "herdr-workspaces", "herdr-sessions"].includes(query.operation) &&
          daemon?.readyState === WebSocket.OPEN && !backgroundSessionDaemons.has(daemon)) {
        if (query.operation === "session-capabilities") return { operation: query.operation, available: false, reason: "Update the owning daemon for background sessions." };
        throw new HttpError(409, "Update the owning daemon for background sessions.");
      }
      if (["file-capabilities", "file-document", "file-window", "asset", "search", "search-cancel"].includes(query.operation) &&
          daemon?.readyState === WebSocket.OPEN && !fileToolDaemons.has(daemon)) {
        if (query.operation === "file-capabilities") return { operation: query.operation, search: false, assets: false, lineWindows: false };
        throw new HttpError(409, "Update the owning daemon to use file search and preview assets");
      }
      return machineWorkspace.call(machineId, query);
    }), name: "abr-server", web: true,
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
    const duplicate = await existingCommand(store, command);
    if (duplicate) return duplicate;
    const session = validateTarget(store, command);
    const daemon = daemons.get(session.machineId);
    if (!daemon || daemon.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine is offline");
    const result = commandResult(command, "queued");
    const claim = await store.claimCommand(command, result);
    if (!claim.created) return claim.result;
    try {
      const current = validateTarget(store, command);
      if (daemons.get(current.machineId) !== daemon || daemon.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine binding changed before dispatch; nothing was sent.");
    } catch (error) {
      const rejected = commandResult(command, "rejected", errorMessage(error));
      await store.setResult(rejected); return rejected;
    }
    const timer = setTimeout(() => {
      deliveryTimers.delete(timer);
      void (async () => {
        if ((await store.command(command.id))?.result.status === "queued") {
          await store.setResult(commandResult(command, "delivery_unknown", "No delivery receipt arrived within 30 seconds; the command was not retried"));
        }
      })().catch(error => console.error(`[abr-server] receipt timeout: ${errorMessage(error)}`));
    }, 30000);
    deliveryTimers.add(timer);
    if (!sendWire(daemon, { type: "command", command })) {
      const unknown = commandResult(command, "delivery_unknown", "Machine disconnected during submission; command was not retried");
      await store.setResult(unknown);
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
    if (request.url === "/bridge/browser" || request.url === "/bridge/machine-terminal") {
      try {
        browserAuth.authenticate(request, { requireOrigin: true });
      } catch (error) {
        const status = error instanceof WebAuthError || error instanceof PersistenceError ? error.status : 500;
        if (!(error instanceof WebAuthError)) console.error("[abr-server] browser authentication unavailable");
        socket.end(`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : status === 401 ? "Unauthorized" : status === 503 ? "Service Unavailable" : "Internal Server Error"}\r\nConnection: close\r\n\r\n`);
        return;
      }
      const target = request.url === "/bridge/browser" ? browserWss : machineTerminals.wss;
      target.handleUpgrade(request, socket, head, (connection) => target.emit("connection", connection, request));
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
    socket.on("message", async (data) => {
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
            interactionProxy.invalidate(previous);
            inspectionProxy.invalidate(previous);
            machineWorkspace.invalidate(previous);
            machineTerminals.invalidate(previous);
          }
          daemons.set(machineId, socket);
          if (message.historyCapabilities?.userNavigation) navigationDaemons.add(socket);
          else navigationDaemons.delete(socket);
          if (message.historyCapabilities?.images) imageDaemons.add(socket);
          else imageDaemons.delete(socket);
          if (message.workspace && message.workspaceVersion === 2) workspaceDaemons.add(socket);
          else workspaceDaemons.delete(socket);
          if (message.fileTools) fileToolDaemons.add(socket);
          else fileToolDaemons.delete(socket);
          if (message.backgroundSessions) backgroundSessionDaemons.add(socket);
          else backgroundSessionDaemons.delete(socket);
          if (message.forkSessions) forkSessionDaemons.add(socket);
          else forkSessionDaemons.delete(socket);
          if (message.terminalStream) terminalDaemons.add(socket);
          else terminalDaemons.delete(socket);
          sessionsBySocket.set(socket, machineId);
          if (previous && previous !== socket) previous.close(1000, "Replaced by a new connection");
          store.registerMachine(machineId, message.hostname);
          store.offline(machineId);
          for (const session of message.sessions) store.putSession(session);
          if (message.receiptAcknowledgements) {
            receiptDaemons.add(socket);
            sendWire(socket, { type: "result-ack", commandIds: [] });
          }
          clearTimeout(registrationTimeout);
          return;
        }
        if (!machineId || daemons.get(machineId) !== socket) throw new Error("Register a machine snapshot first");
        if (message.type === "machine-terminal-output") {
          machineTerminals.receive(socket, message);
          return;
        } else if (message.type === "machine-workspace-result") {
          machineWorkspace.receive(socket, message);
        } else if (message.type === "terminal-read-result") {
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
        } else if (message.type === "interaction-read-result") {
          interactionProxy.receive(socket, message);
        } else if (message.type === "session-inspection-result") {
          inspectionProxy.receive(socket, message);
        } else if (message.type === "session") {
          checkSession(message.session, machineId);
          const previous = store.getSession(message.session.id);
          if (!previous || terminalBinding(previous) !== terminalBinding(message.session)) {
            invalidateTerminalReads(socket, "Terminal binding changed during the read", message.session.id);
          }
          if (!previous || historyBinding(previous) !== historyBinding(message.session)) {
            historyProxy.invalidate(socket, message.session.id, true);
          }
          if (!previous || !message.session.connected || historyBinding(previous) !== historyBinding(message.session)) {
            interactionProxy.invalidate(socket, message.session.id);
            inspectionProxy.invalidate(socket, message.session.id);
          }
          store.putSession(message.session);
        } else if (message.type === "history-changed") {
          const session = store.getSession(message.sessionId);
          if (!session || session.machineId !== machineId || session.generation !== message.generation ||
              session.adapter !== "extension") throw new Error("History notification target mismatch");
          store.notifyHistoryChanged(session.id);
        } else if (message.type === "event") {
          if (message.event.type === "terminal.snapshot") {
            sendWire(socket, { type: "error", error: "terminal.snapshot recording is disabled; only extension history is available" });
            socket.close(1008, "terminal.snapshot recording is disabled");
            return;
          }
          const session = store.getSession(message.event.sessionId);
          if (!session || session.machineId !== machineId || session.generation !== message.event.generation) throw new Error("Event target is not owned by this machine");
          store.notifyHistoryChanged(session.id);
          sendWire(socket, { type: "ack", eventId: message.event.id });
        } else if (message.type === "result") {
          const saved = await store.command(message.result.commandId);
          if (daemons.get(machineId) !== socket) return;
          if (!saved) {
            if (receiptDaemons.has(socket)) sendWire(socket, { type: "result-ack", commandIds: [message.result.commandId] });
            return;
          }
          const session = store.getSession(saved.command.sessionId);
          if (session?.machineId !== machineId ||
              saved.command.sessionId !== message.result.sessionId ||
              saved.command.generation !== message.result.generation) throw new Error("Command result target mismatch");
          await store.setResult(message.result);
          if (receiptDaemons.has(socket) && daemons.get(machineId) === socket) sendWire(socket, { type: "result-ack", commandIds: [message.result.commandId] });
        } else if (message.type === "heartbeat") {
          sendWire(socket, message);
        } else {
          throw new Error("Unexpected daemon message");
        }
        store.touchMachine(machineId);
      } catch (error) {
        if (error instanceof PersistenceError) { console.error(`[abr-server] ${error.message}`); return; }
        console.error(`[abr-server] bridge protocol: ${errorMessage(error)}`);
        sendWire(socket, { type: "error", error: "Invalid bridge message" });
        socket.close(1008, "Invalid bridge message");
      }
    });
    socket.on("pong", () => {
      const machineId = sessionsBySocket.get(socket);
      try { if (machineId && daemons.get(machineId) === socket) store.touchMachine(machineId); }
      catch (error) { if (error instanceof PersistenceError) console.error(`[abr-server] ${error.message}`); else throw error; }
    });
    socket.on("error", (error) => console.error(`[abr-server] socket: ${error.message}`));
    socket.on("close", () => {
      clearTimeout(registrationTimeout);
      invalidateTerminalReads(socket, "Machine disconnected during terminal read");
      historyProxy.invalidate(socket);
      interactionProxy.invalidate(socket);
      inspectionProxy.invalidate(socket);
      machineWorkspace.invalidate(socket);
      machineTerminals.invalidate(socket);
      const machineId = sessionsBySocket.get(socket);
      sessionsBySocket.delete(socket);
      if (machineId && daemons.get(machineId) === socket) {
        daemons.delete(machineId);
        try {
          store.disconnectMachine(machineId);
          const offline = store.offline(machineId);
          void store.markUnconfirmed(new Set(offline.map((session) => session.id)), "Machine disconnected before confirming delivery; no automatic retry")
            .catch(error => console.error(`[abr-server] disconnect receipts: ${errorMessage(error)}`));
        } catch (error) { if (error instanceof PersistenceError) console.error(`[abr-server] ${error.message}`); else throw error; }
      }
    });
  });
  const heartbeat = heartbeatSockets(wss);
  const browserHeartbeat = heartbeatSockets(browserWss, (socket) => browserSync.authenticate(socket));
  const terminalHeartbeat = heartbeatSockets(machineTerminals.wss, socket => machineTerminals.authenticate(socket));
  try {
    store.offline();
    await store.flush();
    await teams.restore();
    await listen(server, options.host, options.port);
    if (files) await files.start(options.host, options.filePort!);
  } catch (error) {
    await files?.close();
    teamsAccounts.close();
    await teams.close();
    clearInterval(heartbeat);
    clearInterval(browserHeartbeat);
    clearInterval(terminalHeartbeat);
    await machineTerminals.close();
    browserSync.close();
    historyProxy.close();
    interactionProxy.close();
    inspectionProxy.close();
    machineWorkspace.invalidate();
    injectedHistory?.close();
    wss.close();
    browserWss.close();
    if (server.listening) await closeServer(server);
    await store.closeAsync();
    throw error;
  }
  return {
    server, store, ...(files ? { fileServer: files.server } : {}),
    async close() {
      await files?.close();
      teamsAccounts.close();
      await teams.close();
      machineWorkspace.invalidate();
      clearInterval(heartbeat);
      clearInterval(browserHeartbeat);
      clearInterval(terminalHeartbeat);
      await machineTerminals.close();
      browserSync.close();
      historyProxy.close();
      interactionProxy.close();
      inspectionProxy.close();
      injectedHistory?.close();
      for (const waiter of terminalWaiters.values()) waiter.finish(new HttpError(409, "Server is shutting down"));
      coalescedTerminals.clear();
      for (const timer of deliveryTimers) clearTimeout(timer);
      for (const socket of wss.clients) socket.terminate();
      for (const socket of browserWss.clients) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => browserWss.close(() => resolve()));
      await closeServer(server);
      try { store.offline(); } finally { await store.closeAsync(); }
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
import { MAX_COMMAND_BYTES } from "../extensions/copilot/image-input.mjs";
import { InspectionProxy, type InspectionRead } from "./session-inspection-rpc.js";
