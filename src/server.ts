import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { RuntimeStore } from "./storage/runtime-store.js";
import { createHttpService } from "./http/http.js";
import { HttpError, closeServer, heartbeatSockets, listen, validateListen, type RunningService, type ServiceOptions } from "./shared/service.js";
import { commandResult, existingCommandAsync as existingCommand, validateTarget } from "./sessions/commands.js";
import { spaceAgentReply } from "./sessions/space-agent-relay.js";
import { executeSpaceTool } from "./sessions/space-agent-service.js";
import { executeFocusTool } from "./sessions/focus-agent-service.js";
import { focusAgentReply } from "./sessions/focus-agent-relay.js";
import { FocusCoordinator } from "./sessions/focus-coordinator.js";
import { authorized, parseWire, sendWire } from "./shared/transport.js";
import { errorMessage, sessionKey, type Command, type CommandResult, type Session } from "./protocol.js";
import { HistorySourceError, historyBinding, type HistoryRead } from "./history/history-source.js";
import { BoundedHistoryReader, HistoryProxy } from "./history/history-rpc.js";
import { WebAuth, WebAuthError } from "./http/web-auth.js";
import { BrowserSync } from "./http/browser-sync.js";
import { InteractionProxy, InspectionProxy, type InteractionRead, type InspectionRead } from "./sessions/session-read-rpc.js";
import { MachineWorkspaceProxy } from "./workspace/machine-workspace-rpc.js";
import { MachineTerminalRelay } from "./workspace/machine-terminal-relay.js";
import type { WorkspaceCall } from "./protocol/machine-workspace-protocol.js";
import { TeamsConnections } from "./teams/teams-connections.js";
import type { TeamsTransport } from "./teams/teams-client.js";
import { TeamsAccountReader, type TeamsAccountRead, type TeamsAccountSelection } from "./teams/teams-accounts.js";
import { PersistenceError } from "./storage/store-persistence.js";
import { readLoginTokenFile, requirePrivate } from "./shared/config.js";

export interface ServerOptions extends ServiceOptions {
  loginTokenFile?: string;
  teamsTransport?: (account?: TeamsAccountSelection) => TeamsTransport;
  teamsIntervalMs?: number;
  teamsAccountRead?: TeamsAccountRead;
  interactionRead?: InteractionRead;
  inspectionRead?: InspectionRead;
  workspaceCall?: WorkspaceCall;
}
export async function startServer(options: ServerOptions): Promise<RunningService> {
  validateListen(options);
  const loginToken = options.loginTokenFile === undefined ? undefined : await readLoginTokenFile(options.loginTokenFile);
  await mkdir(options.home, { recursive: true, mode: 0o700 });
  const directory = options.storageHome ?? options.home;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await requirePrivate(directory, true);
  const store = await RuntimeStore.open(join(directory, "server.sqlite"), options.persistence);
  const daemons = new Map<string, WebSocket>();
  const navigationDaemons = new WeakSet<WebSocket>();
  const imageDaemons = new WeakSet<WebSocket>();
  const workspaceDaemons = new WeakSet<WebSocket>();
  const fileToolDaemons = new WeakSet<WebSocket>();
  const fileUploadDaemons = new WeakSet<WebSocket>();
  const gitDiffDaemons = new WeakSet<WebSocket>();
  const fileRevisionDaemons = new WeakSet<WebSocket>();
  const backgroundSessionDaemons = new WeakSet<WebSocket>();
  const forkSessionDaemons = new WeakSet<WebSocket>();
  const launchInfoDaemons = new WeakSet<WebSocket>();
  const terminalDaemons = new WeakSet<WebSocket>();
  const receiptDaemons = new WeakSet<WebSocket>();
  const spaceDaemons = new WeakSet<WebSocket>();
  const focusDaemons = new WeakSet<WebSocket>();
  const focusAvailable = (s: Session) => {
    const daemon = daemons.get(s.machineId);
    return s.connected && s.adapter === "extension" && s.capabilities.focusTools === true && s.capabilities.prompt &&
      daemon?.readyState === WebSocket.OPEN && focusDaemons.has(daemon);
  };
  const focusCoordinator = new FocusCoordinator(store, submit, focusAvailable);
  let activeSpaceCalls = 0;
  const spaceAgentAvailable = (session: Session) => {
    const daemon = daemons.get(session.machineId);
    return session.connected && session.adapter === "extension" && session.capabilities.spaceTools === true &&
      daemon?.readyState === WebSocket.OPEN && spaceDaemons.has(daemon);
  };
  const machineWorkspace = new MachineWorkspaceProxy(id => daemons.get(id), socket => workspaceDaemons.has(socket));
  const sessionsBySocket = new Map<WebSocket, string>();
  const deliveryTimers = new Set<NodeJS.Timeout>();
  const historyProxy = new HistoryProxy((id) => store.getSession(id), (machine) => daemons.get(machine), options.historyTimeoutMs);
  const interactionProxy = new InteractionProxy(id => store.getSession(id), session => daemons.get(session.machineId));
  const inspectionProxy = new InspectionProxy(id => store.getSession(id), session => daemons.get(session.machineId));
  const injectedHistory = options.historyRead ? new BoundedHistoryReader(options.historyRead, options.historyTimeoutMs) : undefined;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_COMMAND_BYTES });
  const browserAuth = new WebAuth(options.token, store, loginToken);
  const machineTerminals = new MachineTerminalRelay(browserAuth, id => daemons.get(id), socket => terminalDaemons.has(socket));
  const browserWss = new WebSocketServer({ noServer: true, maxPayload: 36 * 1024,
    perMessageDeflate: {
      threshold: 256,
      zlibDeflateOptions: { level: 3 },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
    },
  });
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
  const server = createHttpService({
    token: options.token, webAuth: browserAuth, store, submit, historyRead, teams, teamsAccounts: () => teamsAccounts.read(), spaceAgentAvailable, focusCoordinator,
    interactionRead: options.interactionRead ?? interactionProxy.read, inspectionRead: options.inspectionRead ?? inspectionProxy.read,
    workspaceCall: options.workspaceCall ?? (async (machineId, query) => {
      const daemon = daemons.get(machineId);
      if ((query.operation === "file-upload-chunk" || query.operation === "file-upload-abort" || query.operation === "file-mkdir") &&
          daemon?.readyState === WebSocket.OPEN && !fileUploadDaemons.has(daemon)) {
        throw new HttpError(409, "Update the owning daemon to upload files.");
      }
      if ((query.operation === "file-stat" || ("trackRevision" in query && query.trackRevision)) &&
          daemon?.readyState === WebSocket.OPEN && !fileRevisionDaemons.has(daemon)) {
        throw new HttpError(409, "Update the owning daemon for file revision checks.");
      }
      if (query.operation === "git-diff" && daemon?.readyState === WebSocket.OPEN && !gitDiffDaemons.has(daemon)) {
        throw new HttpError(409, "Update the owning daemon to view Git diffs.");
      }
      if (query.operation === "session-launch-info" && daemon?.readyState === WebSocket.OPEN && !launchInfoDaemons.has(daemon)) {
        throw new HttpError(409, "Update the owning daemon to view session launch details.");
      }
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

  async function submit(command: Command, beforeDispatch?: () => void): Promise<CommandResult> {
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
      beforeDispatch?.();
      if (daemons.get(current.machineId) !== daemon || daemon.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine binding changed before dispatch; nothing was sent.");
    } catch (error) {
      const rejected = commandResult(command, "rejected", errorMessage(error));
      await store.setResult(rejected); return rejected;
    }
    const timer = setTimeout(() => {
      deliveryTimers.delete(timer);
      void (async () => {
        if ((await store.commandReceipt(command.id))?.result.status === "queued") {
          const unknown = commandResult(command, "delivery_unknown", "No delivery receipt arrived within 30 seconds; the command was not retried");
          if (await store.setResult(unknown)) await focusCoordinator.delivery(unknown);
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
          if (message.fileUploads) fileUploadDaemons.add(socket);
          else fileUploadDaemons.delete(socket);
          if (message.gitDiff) gitDiffDaemons.add(socket);
          else gitDiffDaemons.delete(socket);
          if (message.fileRevisions) fileRevisionDaemons.add(socket);
          else fileRevisionDaemons.delete(socket);
          if (message.backgroundSessions) backgroundSessionDaemons.add(socket);
          else backgroundSessionDaemons.delete(socket);
          if (message.forkSessions) forkSessionDaemons.add(socket);
          else forkSessionDaemons.delete(socket);
          if (message.sessionLaunchInfo) launchInfoDaemons.add(socket);
          else launchInfoDaemons.delete(socket);
          if (message.terminalStream) terminalDaemons.add(socket);
          else terminalDaemons.delete(socket);
          sessionsBySocket.set(socket, machineId);
          if (previous && previous !== socket) previous.close(1000, "Replaced by a new connection");
          store.registerMachine(machineId, message.hostname);
          store.offline(machineId);
          for (const session of message.sessions) store.putSession(session);
          if (message.spaceTools) {
            spaceDaemons.add(socket);
            sendWire(socket, { type: "space-agent-ready" });
          } else spaceDaemons.delete(socket);
          if (message.focusTools) { focusDaemons.add(socket); sendWire(socket, { type: "focus-agent-ready" }); }
          else focusDaemons.delete(socket);
          if (message.receiptAcknowledgements) {
            receiptDaemons.add(socket);
            sendWire(socket, { type: "result-ack", commandIds: [] });
          }
          clearTimeout(registrationTimeout);
          return;
        }
        if (!machineId || daemons.get(machineId) !== socket) throw new Error("Register a machine snapshot first");
        if (message.type === "focus-agent-request") {
          const current = store.getSession(message.sessionId);
          if (!current || current.machineId !== machineId || current.generation !== message.generation || !focusAvailable(current) || activeSpaceCalls >= 32) {
            sendWire(socket, focusAgentReply(message, false, "Focus binding unavailable or bridge busy.")); return;
          }
          activeSpaceCalls++;
          try {
            const reply = await executeFocusTool(store, message, historyRead, focusCoordinator);
            const latest = store.getSession(message.sessionId);
            if (daemons.get(machineId) === socket && latest?.generation === message.generation && focusAvailable(latest)) sendWire(socket, reply);
          } finally { activeSpaceCalls--; }
          return;
        } else if (message.type === "space-agent-request") {
          const current = store.getSession(message.sessionId);
          if (!current || current.machineId !== machineId || current.generation !== message.generation || !spaceAgentAvailable(current)) {
            sendWire(socket, spaceAgentReply(message, false, "Space tool binding changed. No work was submitted."));
            return;
          }
          if (activeSpaceCalls >= 32) {
            sendWire(socket, spaceAgentReply(message, false, "Space bridge is busy. No work was submitted."));
            return;
          }
          activeSpaceCalls++;
          try {
            const reply = await executeSpaceTool(store, message);
            const latest = store.getSession(message.sessionId);
            if (daemons.get(machineId) === socket && latest?.generation === message.generation && spaceAgentAvailable(latest)) {
              sendWire(socket, reply);
            }
          } finally { activeSpaceCalls--; }
          return;
        } else if (message.type === "machine-terminal-output") {
          machineTerminals.receive(socket, message);
          return;
        } else if (message.type === "machine-workspace-result") {
          machineWorkspace.receive(socket, message);
        } else if (message.type === "terminal-read-result") {
          // Ignore legacy capture replies; no session terminal reads are issued.
          return;
        } else if (message.type === "history-read-result") {
          historyProxy.receive(socket, message);
        } else if (message.type === "interaction-read-result") {
          interactionProxy.receive(socket, message);
        } else if (message.type === "session-inspection-result") {
          inspectionProxy.receive(socket, message);
        } else if (message.type === "session") {
          checkSession(message.session, machineId);
          const previous = store.getSession(message.session.id);
          const historyChanged = !previous || historyBinding(previous) !== historyBinding(message.session);
          if (historyChanged) {
            historyProxy.invalidate(socket, message.session.id, true);
          }
          if (historyChanged || !message.session.connected) {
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
          const saved = await store.commandReceipt(message.result.commandId);
          if (daemons.get(machineId) !== socket) return;
          if (!saved) {
            if (receiptDaemons.has(socket)) sendWire(socket, { type: "result-ack", commandIds: [message.result.commandId] });
            return;
          }
          const session = store.getSession(saved.command.sessionId);
          if (session?.machineId !== machineId ||
              saved.command.sessionId !== message.result.sessionId ||
              saved.command.generation !== message.result.generation) throw new Error("Command result target mismatch");
          if (await store.setResult(message.result)) await focusCoordinator.delivery(message.result);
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
    await focusCoordinator.restore();
    await listen(server, options.host, options.port);
  } catch (error) {
    focusCoordinator.close();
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
    server, store,
    async close() {
      focusCoordinator.close();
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

import { MAX_COMMAND_BYTES } from "../extensions/copilot/image-input.mjs";
