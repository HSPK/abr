import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { RuntimeStore } from "./storage/runtime-store.js";
import { createHttpService } from "./http/http.js";
import { HttpError, closeServer, heartbeatSockets, listen, validateListen, type RunningService, type ServiceOptions } from "./shared/service.js";
import { receiptDeadline, scheduleReceiptTimeout, commandResult, existingCommandAsync as existingCommand, validateTarget } from "./sessions/commands.js";
import { StopWindows } from "./sessions/stop-window.js";
import { authorized, parseWire, sendWire } from "./shared/transport.js";
import { errorMessage, sessionKey, type Command, type CommandResult, type Session } from "./protocol.js";
import { HistorySourceError, historyBinding, type HistoryRead } from "./history/history-source.js";
import { BoundedHistoryReader, HistoryProxy } from "./history/history-rpc.js";
import { WebAuth, WebAuthError } from "./http/web-auth.js";
import { BrowserPreviews } from "./http/browser-previews.js";
import { PreviewSettings } from "./http/preview-settings.js";
import { BrowserSync } from "./http/browser-sync.js";
import { SessionPush, type PushSender } from "./http/session-push.js";
import { InteractionProxy, InspectionProxy, type InteractionRead, type InspectionRead } from "./sessions/session-read-rpc.js";
import { MachineWorkspaceProxy } from "./workspace/machine-workspace-rpc.js";
import { MachineTerminalRelay } from "./workspace/machine-terminal-relay.js";
import type { WorkspaceCall } from "./protocol/machine-workspace-protocol.js";
import { TeamsConnections } from "./teams/teams-connections.js";
import { readBridgeConfig } from "./teams/bridge-config.js";
import { TeamsBridge } from "./teams/bridge-service.js";
import type { TeamsTransport } from "./teams/teams-client.js";
import { TeamsAccountReader, type TeamsAccountRead, type TeamsAccountSelection } from "./teams/teams-accounts.js";
import { PersistenceError } from "./storage/store-persistence.js";
import { readLoginTokenFile, requirePrivate } from "./shared/config.js";
import { UpdateCoordinator } from "./updates/coordinator.js";
import { RuntimeUpdate } from "./updates/runtime.js";

export interface ServerOptions extends ServiceOptions {
  preview?: { domain: string; origin: string };
  pushSender?: PushSender;
  checkUpdates?: boolean;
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
  const preview = await PreviewSettings.load(options.home, options.preview);
  const bridgeConfig = await readBridgeConfig(options.home);
  const store = await RuntimeStore.open(join(directory, "server.sqlite"), options.persistence);
  const daemons = new Map<string, WebSocket>();
  const navigationDaemons = new WeakSet<WebSocket>();
  const imageDaemons = new WeakSet<WebSocket>();
  const workspaceDaemons = new WeakSet<WebSocket>();
  const agentSettingsDaemons = new WeakSet<WebSocket>();
  const agentLaunchDaemons = new WeakSet<WebSocket>();
  const fileToolDaemons = new WeakSet<WebSocket>();
  const fileUploadDaemons = new WeakSet<WebSocket>();
  const gitDiffDaemons = new WeakSet<WebSocket>();
  const fileRevisionDaemons = new WeakSet<WebSocket>();
  const backgroundSessionDaemons = new WeakSet<WebSocket>();
  const forkSessionDaemons = new WeakSet<WebSocket>();
  const launchInfoDaemons = new WeakSet<WebSocket>();
  const terminalDaemons = new WeakSet<WebSocket>();
  const receiptDaemons = new WeakSet<WebSocket>();
  const stopWindows = new WeakMap<WebSocket, StopWindows>();
  const machineWorkspace = new MachineWorkspaceProxy(id => daemons.get(id), socket => workspaceDaemons.has(socket));
  const sessionsBySocket = new Map<WebSocket, string>();
  const deliveryTimers = new Set<NodeJS.Timeout>();
  const launchReceipts = new Map<string, (result: CommandResult) => void>();
  const historyProxy = new HistoryProxy((id) => store.getSession(id), (machine) => daemons.get(machine), options.historyTimeoutMs);
  const interactionProxy = new InteractionProxy(id => store.getSession(id), session => daemons.get(session.machineId));
  const inspectionProxy = new InspectionProxy(id => store.getSession(id), session => daemons.get(session.machineId));
  const injectedHistory = options.historyRead ? new BoundedHistoryReader(options.historyRead, options.historyTimeoutMs) : undefined;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_COMMAND_BYTES });
  const browserAuth = new WebAuth(options.token, store, loginToken);
  const previews = new BrowserPreviews(preview, browserAuth, id => daemons.get(id), options.token);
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
  const push = new SessionPush(options.home, store, browserAuth, historyRead, options.pushSender);
  store.onSessionCommitted = session => push.committed(session);
  const teamsAccounts = new TeamsAccountReader(options.teamsAccountRead);
  const teams = new TeamsConnections({ home: options.home, store, submit, historyRead, accounts: teamsAccounts, changed: () => browserSync.invalidateInventory(),
    reservedSessions: new Set(bridgeConfig?.routes.map(route => route.sessionId)),
    ...(options.teamsTransport ? { transport: options.teamsTransport } : {}),
    ...(options.teamsIntervalMs === undefined ? {} : { intervalMs: options.teamsIntervalMs }) });
  const bridge = bridgeConfig && new TeamsBridge(bridgeConfig, { store, submit, historyRead,
    agencyBound: id => teams.statuses().some(status => status.sessionId === id) });
  const updates = new UpdateCoordinator(new RuntimeUpdate("server", options), () => {
    if (teams.delivering || bridge?.delivering) throw new Error("Wait for Teams delivery to finish.");
  });
  const server = createHttpService({
    previews,
    updates, checkUpdates: Boolean(options.checkUpdates),
    token: options.token, webAuth: browserAuth, store, submit, historyRead, push, teams, teamsAccounts: () => teamsAccounts.read(),
    ...(bridge ? { teamsBridge: bridge } : {}),
    interactionRead: options.interactionRead ?? interactionProxy.read, inspectionRead: options.inspectionRead ?? inspectionProxy.read,
    workspaceCall: options.workspaceCall ?? (async (machineId, query) => {
      const daemon = daemons.get(machineId);
      if (daemon && !agentLaunchDaemons.has(daemon) && (query.operation === "session-open" && query.native ||
          query.operation === "agent-settings" && (query.test || query.checkLaunch))) {
        throw new HttpError(409, "Agent launches require an updated daemon connected over HTTPS or loopback.");
      }
      if ((query.operation === "agent-settings" || query.operation === "terminal-open" && query.loginAgent) &&
          daemon && !agentSettingsDaemons.has(daemon)) throw new HttpError(409, "Agent settings require an updated daemon connected over HTTPS or loopback.");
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
    }), name: "erga-server", web: true,
  });

  async function submit(command: Command, waitForReceipt = false): Promise<CommandResult> {
    const duplicate = await existingCommand(store, command);
    if (duplicate) return duplicate;
    const session = validateTarget(store, command);
    const daemon = daemons.get(session.machineId);
    if (!daemon || daemon.readyState !== WebSocket.OPEN) throw new HttpError(409, "Machine is offline");
    const remoteStop = session.adapter === "claude" && command.kind === "interrupt";
    const windows = remoteStop ? stopWindows.get(daemon) : undefined;
    if (remoteStop && !windows) throw new HttpError(409, "Update the daemon to confirm Claude Stop timing.");
    const result = commandResult(command, "queued");
    const claim = await store.claimCommand(command, result);
    if (!claim.created) return claim.result;
    try {
      const current = validateTarget(store, command);
      if (daemons.get(current.machineId) !== daemon || daemon.readyState !== WebSocket.OPEN ||
          windows && windows !== stopWindows.get(daemon)) throw new HttpError(409, "Machine binding changed before dispatch; nothing was sent.");
    } catch (error) {
      const rejected = commandResult(command, "rejected", errorMessage(error));
      await store.setResult(rejected); return rejected;
    }
    const deadline = receiptDeadline(command, session.adapter);
    scheduleReceiptTimeout(deadline, deliveryTimers, () => {
      windows?.expire(command.id);
      void (async () => {
        if ((await store.commandReceipt(command.id))?.result.status === "queued") {
          const unknown = commandResult(command, "delivery_unknown", "No delivery receipt arrived before the deadline; the command was not retried");
          await store.setResult(unknown);
        }
      })().catch(error => console.error(`[erga-server] receipt timeout: ${errorMessage(error)}`));
    });
    const window = windows && command.kind === "interrupt" && deadline !== undefined ? windows.issue(command, deadline) : undefined;
    if (!sendWire(daemon, { type: "command", command, ...window })) {
      windows?.expire(command.id);
      const unknown = commandResult(command, "delivery_unknown", "Machine disconnected during submission; command was not retried");
      await store.setResult(unknown);
      return unknown;
    }
    // Launch settings gate the first prompt. Return a fast committed result on
    // this request; slow or deferred commands still use normal receipt reads.
    if (waitForReceipt && command.kind === "slash" && /^\/(?:model|mode) /.test(command.text) && launchReceipts.size < 64) {
      return new Promise(resolve => {
        const finish = (receipt: CommandResult) => {
          clearTimeout(timeout);
          launchReceipts.delete(command.id);
          resolve(receipt);
        };
        const timeout = setTimeout(() => finish(result), 250);
        launchReceipts.set(command.id, finish);
      });
    }
    return result;
  }

  function checkSession(session: Session, machineId: string): void {
    if (session.machineId !== machineId || session.id !== sessionKey(machineId, session.adapter, session.nativeSessionId)) {
      throw new Error("Session does not belong to the registered machine");
    }
  }

  server.on("upgrade", (request, socket, head) => {
    if (previews.upgrade(request, socket, head)) return;
    if (request.url === "/bridge/browser" || request.url === "/bridge/machine-terminal") {
      try {
        browserAuth.authenticate(request, { requireOrigin: true });
      } catch (error) {
        const status = error instanceof WebAuthError || error instanceof PersistenceError ? error.status : 500;
        if (!(error instanceof WebAuthError)) console.error("[erga-server] browser authentication unavailable");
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
            previews.invalidate(previous);
          }
          daemons.set(machineId, socket);
          if (message.stopCheck) {
            if (!stopWindows.has(socket)) stopWindows.set(socket, new StopWindows());
          } else stopWindows.delete(socket);
          updates.register(machineId, socket, message.hostname ?? machineId, message.abrVersion);
          if (message.historyCapabilities?.userNavigation) navigationDaemons.add(socket);
          else navigationDaemons.delete(socket);
          if (message.historyCapabilities?.images) imageDaemons.add(socket);
          else imageDaemons.delete(socket);
          if (message.workspace && message.workspaceVersion === 2) workspaceDaemons.add(socket);
          else workspaceDaemons.delete(socket);
          if (message.agentSettings) agentSettingsDaemons.add(socket);
          else agentSettingsDaemons.delete(socket);
          if (message.agentLaunch) agentLaunchDaemons.add(socket);
          else agentLaunchDaemons.delete(socket);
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
          if (message.browserPreview && message.workspace) previews.capable.add(socket);
          else previews.capable.delete(socket);
          sessionsBySocket.set(socket, machineId);
          if (previous && previous !== socket) previous.close(1000, "Replaced by a new connection");
          store.registerMachine(machineId, message.hostname);
          const offline = store.offline(machineId);
          if (previous && previous !== socket) {
            // The superseded socket's close handler no longer owns this machine.
            const ids = new Set(offline.filter(s => s.adapter === "claude").map(s => s.id));
            if (ids.size) void store.markUnconfirmed(ids, "Machine connection replaced before confirming delivery; no automatic retry")
              .catch(error => console.error(`[erga-server] replacement receipts: ${errorMessage(error)}`));
          }
          for (const session of message.sessions) store.putSession(session);
          if (message.receiptAcknowledgements) {
            receiptDaemons.add(socket);
            sendWire(socket, { type: "result-ack", commandIds: [] });
          }
          clearTimeout(registrationTimeout);
          return;
        }
        if (!machineId || daemons.get(machineId) !== socket) throw new Error("Register a machine snapshot first");
        if (message.type === "stop-check") {
          const remainingMs = stopWindows.get(socket)?.remaining(message) ?? 0;
          sendWire(socket, { type: "stop-window", id: message.id, remainingMs });
        } else if (message.type === "update-reply") {
          updates.receive(socket, message);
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
              !isNativeAdapter(session.adapter)) throw new Error("History notification target mismatch");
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
          const committed = await store.setResult(message.result);
          if (committed && message.result.status !== "queued") launchReceipts.get(message.result.commandId)?.(message.result);
          if (receiptDaemons.has(socket) && daemons.get(machineId) === socket) sendWire(socket, { type: "result-ack", commandIds: [message.result.commandId] });
        } else if (message.type === "heartbeat") {
          sendWire(socket, message);
        } else {
          throw new Error("Unexpected daemon message");
        }
        store.touchMachine(machineId);
      } catch (error) {
        if (error instanceof PersistenceError) { console.error(`[erga-server] ${error.message}`); return; }
        console.error(`[erga-server] bridge protocol: ${errorMessage(error)}`);
        sendWire(socket, { type: "error", error: "Invalid bridge message" });
        socket.close(1008, "Invalid bridge message");
      }
    });
    socket.on("pong", () => {
      const machineId = sessionsBySocket.get(socket);
      try { if (machineId && daemons.get(machineId) === socket) store.touchMachine(machineId); }
      catch (error) { if (error instanceof PersistenceError) console.error(`[erga-server] ${error.message}`); else throw error; }
    });
    socket.on("error", (error) => console.error(`[erga-server] socket: ${error.message}`));
    socket.on("close", () => {
      clearTimeout(registrationTimeout);
      historyProxy.invalidate(socket);
      interactionProxy.invalidate(socket);
      inspectionProxy.invalidate(socket);
      machineWorkspace.invalidate(socket);
      machineTerminals.invalidate(socket);
      previews.invalidate(socket);
      const machineId = sessionsBySocket.get(socket);
      sessionsBySocket.delete(socket);
      if (machineId && daemons.get(machineId) === socket) {
        daemons.delete(machineId);
        updates.disconnect(machineId, socket);
        try {
          store.disconnectMachine(machineId);
          const offline = store.offline(machineId);
          void store.markUnconfirmed(new Set(offline.map((session) => session.id)), "Machine disconnected before confirming delivery; no automatic retry")
            .catch(error => console.error(`[erga-server] disconnect receipts: ${errorMessage(error)}`));
        } catch (error) { if (error instanceof PersistenceError) console.error(`[erga-server] ${error.message}`); else throw error; }
      }
    });
  });
  const heartbeat = heartbeatSockets(wss);
  const browserHeartbeat = heartbeatSockets(browserWss, (socket) => browserSync.authenticate(socket));
  const terminalHeartbeat = heartbeatSockets(machineTerminals.wss, socket => machineTerminals.authenticate(socket));
  try {
    store.offline();
    await store.flush();
    await push.restore();
    await teams.restore();
    if (bridge && bridgeConfig) {
      const { bot, graph, routes } = bridgeConfig;
      await bridge.start({
        ...(bot ? { bot: (await import("./teams/bridge-bot.js")).createBridgeBot(bot, routes.filter(r => r.mode === "bot"),
          (event, serviceUrl) => bridge.ingest(event, serviceUrl), id => bridge.remove(id)) } : {}),
        ...(graph ? { graph: (await import("./teams/bridge-graph.js")).createBridgeGraph(graph, options.home,
          routes.filter(r => r.tenant === graph.tenant && r.ownerOid === graph.ownerOid && r.kind === "groupChat"),
          (id, messageId) => bridge.notify(id, messageId)) } : {}),
      });
    }
    await listen(server, options.host, options.port);
    if (options.checkUpdates) void updates.check();
  } catch (error) {
    previews.close();
    await bridge?.close();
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
      previews.close();
      updates.close();
      await bridge?.close();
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
import { isNativeAdapter } from "./sessions/session-visibility.js";
