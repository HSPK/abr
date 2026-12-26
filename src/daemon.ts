import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { hostname } from "node:os";
import { version } from "./shared/version.js";
import { RuntimeUpdate } from "./updates/runtime.js";
import WebSocket, { WebSocketServer } from "ws";
import { RuntimeStore } from "./storage/runtime-store.js";
import { createHttpService } from "./http/http.js";
import { InteractionProxy, InspectionProxy, type InspectionRead } from "./sessions/session-read-rpc.js";
import type { InteractionReadRequest } from "./protocol/interaction-protocol.js";
import { receiptDeadline, scheduleReceiptTimeout, commandResult, existingCommandAsync as existingCommand, validateTarget } from "./sessions/commands.js";
import { StopChecks } from "./sessions/stop-window.js";
import { loadExtensionSettings, requirePrivate } from "./shared/config.js";
import { PersistenceError } from "./storage/store-persistence.js";
import { NativeHistoryReader } from "./history/native-history.js";
import { enrichNativeTodos } from "./history/native-todos.js";
import { isNativeAdapter, registeredProcessState } from "./sessions/session-visibility.js";
import type { NativeAdapter, NativeHost } from "./sessions/native-adapter.js";
import { startClaude } from "./claude/index.js";
import { manageClaudeMod } from "./claude/install.js";
import { startCodex } from "./codex/index.js";
import { ensureCodexServer } from "./codex/service.js";
import { responseAfterEvent } from "./sessions/session-response.js";
import { MachineWorkspace } from "./workspace/machine-workspace.js";
import { HistorySourceError, historyBinding, historyFailure, historySession, type HistoryRead } from "./history/history-source.js";
import { BoundedHistoryReader } from "./history/history-rpc.js";
import { authorized, parseWire, sendWire, websocketUrl } from "./shared/transport.js";
import { HttpError, closeServer, heartbeatSockets, listen, validateListen, type RunningService, type ServiceOptions } from "./shared/service.js";
import {
  activitySchema, errorMessage, resultSchema, sessionKey, sessionSchema, type BridgeEvent, type Command, type CommandResult,
  type HistoryReadRequest, type Session, type TerminalReadRequest,
} from "./protocol.js";

export interface DaemonOptions extends ServiceOptions {
  machineId: string;
  upstream?: { url: string; token: string };
  workspaceRoot?: string;
  claude?: boolean;
}

function eventActivity(type: string): Session["activity"] | undefined {
  switch (type) {
    case "user.message":
    case "tool.execution_start": return "running";
    case "permission.requested": return "waiting_permission";
    case "user_input.requested": return "waiting_input";
    case "session.idle": return "idle";
    case "session.error": return "unknown";
    default: return undefined;
  }
}

function boundedError(error: unknown): string {
  return errorMessage(error).slice(0, 1024);
}

export async function startDaemon(options: DaemonOptions): Promise<RunningService> {
  validateListen(options);
  const upstreamUrl = options.upstream ? websocketUrl(options.upstream.url, "/bridge/daemon", { allowRemoteHttp: true }) : undefined;
  await mkdir(options.home, { recursive: true, mode: 0o700 });
  const directory = options.storageHome ?? options.home;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await requirePrivate(directory, true);
  const store = await RuntimeStore.open(join(directory, "daemon.sqlite"), options.persistence);
  const extensions = new Map<string, WebSocket>();
  const adapters = new Map<Session["adapter"], NativeAdapter>();
  let workspace: MachineWorkspace | undefined;
  let launcher: SessionLauncher | undefined;
  try {
    launcher = options.workspaceRoot ? new SessionLauncher(options.home, {
      adapter: agent => adapters.get(agent),
      isSessionConnected: nativeId => extensions.get(sessionKey(options.machineId, "extension", nativeId))?.readyState === WebSocket.OPEN,
      currentTitle: nativeId => {
        const session = store.getSession(sessionKey(options.machineId, "extension", nativeId));
        return session?.connected ? session.title : undefined;
      },
      resolveForkSource: source => {
        const session = store.getSession(source.sessionId);
        if (!session || session.adapter !== "extension" || session.machineId !== options.machineId ||
            session.generation !== source.generation || !session.connected || extensions.get(session.id)?.readyState !== WebSocket.OPEN) {
          throw new HttpError(409, "Fork source disconnected or changed. Reopen Fork for the current session.");
        }
        return { nativeSessionId: session.nativeSessionId, cwd: session.cwd, title: session.title };
      },
    }) : undefined;
    workspace = options.workspaceRoot ? await MachineWorkspace.create(options.workspaceRoot, launcher) : undefined;
  } catch (error) { await store.closeAsync(); throw error; }
  const boundSessions = new Map<WebSocket, Session>();
  const update = new RuntimeUpdate("daemon", options);
  let preparedFor: WebSocket | undefined;
  const deliveryTimers = new Set<NodeJS.Timeout>();
  function adapterHost(adapter: "claude" | "codex"): NativeHost {
    return {
      machineId: options.machineId,
      publish(value) {
        if (stopping) return;
        const session = sessionSchema.parse(value);
        if (session.adapter !== adapter || session.machineId !== options.machineId ||
            session.id !== sessionKey(options.machineId, adapter, session.nativeSessionId)) throw new Error("Invalid native binding");
        if (!session.connected && store.getSession(session.id)?.generation !== session.generation) return;
        publishSession(session);
      },
      changed(id, generation) {
        const session = store.getSession(id);
        if (session?.adapter === adapter && session.generation === generation) notifyHistoryChanged(id);
      },
    };
  }
  const secrets = [options.token, options.upstream?.token, process.env.ERGA_SERVER_TOKEN, process.env.ABR_SERVER_TOKEN]
    .filter((value): value is string => Boolean(value));
  const canReadToolDetails = async () => (await loadExtensionSettings(options.home)).captureToolDetails;
  const nativeHistory = new NativeHistoryReader({
    secrets,
    canReadToolDetails,
    onChange: (nativeSessionId) => {
      if (!stopping) {
        const session = store.getSession(sessionKey(options.machineId, "extension", nativeSessionId));
        if (session) notifyHistoryChanged(session.id);
      }
    },
  });
  const boundedHistory = new BoundedHistoryReader(options.historyRead ?? (async (session, query) => {
    if (session.adapter === "extension") return nativeHistory.read(session, query);
    const adapter = adapters.get(session.adapter);
    if (!adapter) throw new HistorySourceError("Native adapter is offline", 409);
    return adapter.read(session, query);
  }), options.historyTimeoutMs);
  let upstream: WebSocket | undefined;
  const receiptAcks = new WeakMap<WebSocket, Set<string>>();
  const replayJobs = new WeakMap<WebSocket, { again: boolean; promise: Promise<void> }>();
  let reconnect: NodeJS.Timeout | undefined;
  let retryDelay = 500;
  const pendingHistory = new Set<string>();
  let historyFlush: NodeJS.Timeout | undefined;
  let lastHistoryFlush = -Infinity;
  let stopping = false;
  let inventoryCheck: NodeJS.Timeout | undefined;
  let checkingInventory = false;
  const wss = new WebSocketServer({
    noServer: true, maxPayload: MAX_COMMAND_BYTES,
    handleProtocols: (protocols) => protocols.has("abr") ? "abr" : false,
  });
  const interactionProxy = new InteractionProxy(id => store.getSession(id), session => extensions.get(session.id));
  const inspectionProxy = new InspectionProxy(id => store.getSession(id), session => extensions.get(session.id));
  async function readInteractions(session: Session) {
    if (session.adapter === "extension") return interactionProxy.read(session);
    const adapter = adapters.get(session.adapter);
    if (!adapter || !session.connected || !session.capabilities.interactions) throw new HttpError(409, "Adapter is unavailable");
    const result = await adapter.interactions(session);
    const current = store.getSession(session.id);
    if (!current?.connected || historyBinding(current) !== historyBinding(session)) throw new HttpError(409, "Interaction binding changed");
    return result;
  }
  const readInspection: InspectionRead = async (session, query) => {
    if (typeof query !== "string" && !(await loadExtensionSettings(options.home)).captureToolDetails) {
      return { kind: "tasks", rows: [], total: 0, truncated: false, detail: { ...query.shell, disabled: true } };
    }
    const snapshot = await inspectionProxy.read(session, query);
    return query === "todos" && snapshot.kind === "todos" ? enrichNativeTodos(session.nativeSessionId, snapshot) : snapshot;
  };
  const server = createHttpService({
    token: options.token, store, submit: command => submit(command), historyRead: readHistory,
    interactionRead: readInteractions, inspectionRead: readInspection, name: "erga-daemon",
  });
  const inspectionRequests = new Set<string>();
  const interactionRequests = new Set<string>();

  /** Relay bounded snapshots while retaining each operation's independent admission limit. */
  function handleSessionRead(socket: WebSocket, request: InspectionRequest | InteractionReadRequest) {
    if (socket !== upstream || stopping) return;
    const inspection = request.type === "session-inspection-request";
    const requests = inspection ? inspectionRequests : interactionRequests;
    const target = inspection ? { ...request, type: "session-inspection-result" as const } :
      { ...request, type: "interaction-read-result" as const };
    if (requests.has(request.requestId)) throw new Error(inspection ? "Duplicate active session inspection" : "Duplicate active interaction read");
    if (requests.size >= 32) {
      sendWire(socket, { ...target, status: "error", httpStatus: 429,
        error: inspection ? "Too many session readers" : "Too many pending interaction reads" });
      return;
    }
    requests.add(request.requestId);
    void Promise.resolve().then(async () => {
      const session = store.getSession(request.sessionId);
      if (!session || session.generation !== request.generation) throw new HttpError(409, inspection ? "Session binding changed" : "Interaction binding changed");
      if (request.type === "session-inspection-request") {
        if (request.shell && request.kind !== "tasks") throw new HttpError(409, "Invalid shell task request");
        const snapshot = await readInspection(session, request.shell ? { kind: "tasks", shell: request.shell } : request.kind);
        if (!stopping && socket === upstream) sendWire(socket, { ...request, type: "session-inspection-result", status: "ok", snapshot });
      } else {
        const snapshot = await readInteractions(session);
        if (!stopping && socket === upstream) sendWire(socket, { ...request, type: "interaction-read-result", status: "ok", snapshot });
      }
    }).catch((error: unknown) => {
      if (stopping || socket !== upstream) return;
      const httpStatus = error instanceof HttpError && [409, 429, 502, 504].includes(error.status) ? error.status : 502;
      const message = inspection ? "Session data is unavailable" :
        error instanceof HttpError ? error.message : "Could not read pending requests";
      sendWire(socket, { ...target, status: "error", httpStatus: httpStatus as 409 | 429 | 502 | 504, error: message.slice(0, 1024) });
    }).finally(() => requests.delete(request.requestId));
  }

  const historyRequests = new Set<string>();

  async function readHistory(session: Session, query: Parameters<HistoryRead>[1]) {
    if (stopping) throw new HistorySourceError("Daemon is shutting down", 409);
    const current = historySession(store.getSession(session.id));
    if (current.machineId !== options.machineId ||
        current.id !== sessionKey(options.machineId, current.adapter, current.nativeSessionId)) {
      throw new HistorySourceError("Session is not owned by this daemon", 403);
    }
    if (historyBinding(current) !== historyBinding(session)) throw new HistorySourceError("History binding changed", 409, "history_changed");
    const reply = await boundedHistory.read(current, query);
    const latest = store.getSession(session.id);
    if (!latest || historyBinding(latest) !== historyBinding(current)) throw new HistorySourceError("History binding changed", 409, "history_changed");
    return reply;
  }

  function publishSession(session: Session): void {
    const previous = store.getSession(session.id);
    store.putSession(session);
    if (session.adapter === "extension" && session.connected && (!previous?.connected || previous.title !== session.title)) {
      void launcher?.syncTitle(session.nativeSessionId, session.title);
    }
    if (upstream) sendWire(upstream, { type: "session", session });
    if (!previous || previous.connected !== session.connected || previous.generation !== session.generation ||
        previous.pid !== session.pid || previous.cwd !== session.cwd) scheduleInventoryCheck();
  }

  function scheduleInventoryCheck() {
    if (stopping || inventoryCheck) return;
    inventoryCheck = setTimeout(() => {
      inventoryCheck = undefined;
      void checkInventory().catch(error => console.error(`[erga-daemon] inventory check: ${boundedError(error)}`));
    }, 100);
  }

  async function checkInventory() {
    if (stopping || checkingInventory) return;
    checkingInventory = true;
    try {
      const sessions = store.sessions();
      const processes = new Map<number, Session["processState"]>();
      for (const session of sessions) {
        if (session.adapter !== "extension" || session.machineId !== options.machineId || !session.pid) continue;
        if (!processes.has(session.pid)) processes.set(session.pid, registeredProcessState(session.pid));
        const processState = processes.get(session.pid)!;
        if (session.processState !== processState) publishSession({ ...session, processState });
      }
      const candidates = sessions.filter(session => session.machineId === options.machineId && session.adapter === "extension");
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
        while (!stopping) {
          const observed = candidates[next++];
          if (!observed) return;
          const { nativeDirectory, historyUpdatedAt } = await nativeHistory.inventoryMetadata(observed.nativeSessionId);
          if (stopping) return;
          const current = store.getSession(observed.id);
          if (!current || current.generation !== observed.generation || current.connected !== observed.connected ||
              current.pid !== observed.pid || current.cwd !== observed.cwd ||
              (current.nativeDirectory === nativeDirectory && current.historyUpdatedAt === historyUpdatedAt)) continue;
          publishSession({ ...current, nativeDirectory, historyUpdatedAt });
        }
      }));
    } finally { checkingInventory = false; }
  }

  function flushHistoryChanges(): void {
    if (historyFlush) clearTimeout(historyFlush);
    historyFlush = undefined;
    lastHistoryFlush = performance.now();
    for (const id of pendingHistory) {
      const session = store.getSession(id);
      if (!session) continue;
      store.notifyHistoryChanged(id);
      if (upstream) sendWire(upstream, { type: "history-changed", sessionId: id, generation: session.generation });
    }
    pendingHistory.clear();
  }

  function notifyHistoryChanged(sessionId: string): void {
    if (stopping) return;
    if (pendingHistory.size >= 256 && !pendingHistory.has(sessionId)) flushHistoryChanges();
    pendingHistory.add(sessionId);
    historyFlush ??= setTimeout(flushHistoryChanges, Math.max(0, 50 - (performance.now() - lastHistoryFlush)));
  }

  function publishEvent(event: BridgeEvent): void {
    if (event.type === "terminal.snapshot") throw new Error("terminal.snapshot recording is disabled");
    if (event.data.agentId === undefined && event.data.parentToolCallId === undefined) {
      const session = store.getSession(event.sessionId);
      const reportedActivity = activitySchema.safeParse(event.data.activity);
      const activity = reportedActivity.success ? reportedActivity.data : eventActivity(event.type);
      const title = event.type === "session.title_changed" &&
        typeof event.data.title === "string" && event.data.title.trim() ? event.data.title.trim().slice(0, 512) : undefined;
      const changedModel = event.data.newModel ?? event.data.model;
      const model = ["session.model_change", "session.model_changed"].includes(event.type) &&
        typeof changedModel === "string" && changedModel.trim() ? changedModel.trim().slice(0, 512) : undefined;
      const modelName = model && typeof event.data.modelName === "string" && event.data.modelName.trim()
        ? event.data.modelName.trim().slice(0, 512) : undefined;
      const lastResponse = responseAfterEvent(session?.lastResponse, event);
      if (session && session.generation === event.generation && (activity || title || model || lastResponse !== session.lastResponse)) {
        publishSession({ ...session, lastResponse, ...(activity ? { activity } : {}), ...(title ? { title } : {}),
          ...(model ? { model, modelName } : {}), updatedAt: new Date().toISOString() });
      }
    }
    notifyHistoryChanged(event.sessionId);
  }

  async function publishResult(result: CommandResult): Promise<void> {
    if (await store.setResult(result) && upstream && !stopping) sendWire(upstream, { type: "result", result });
  }

  function replayResults(socket: WebSocket): Promise<void> {
    const active = replayJobs.get(socket);
    if (active) { active.again = true; return active.promise; }
    const job = { again: false, promise: Promise.resolve() };
    job.promise = (async () => {
      // Older servers ignore the optional capability and retain their legacy replay.
      const deadline = Date.now() + 1000;
      while (!receiptAcks.has(socket) && Date.now() < deadline && upstream === socket && !stopping) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      do { job.again = false; await replayPages(socket); } while (job.again && upstream === socket && !stopping);
    })().finally(() => replayJobs.delete(socket));
    replayJobs.set(socket, job);
    return job.promise;
  }

  async function replayPages(socket: WebSocket): Promise<void> {
    receiptAcks.get(socket)?.clear();
    let after = "";
    do {
      if (upstream !== socket || stopping || socket.readyState !== WebSocket.OPEN) return;
      const page = await store.resultPage(after);
      if (upstream !== socket || stopping || socket.readyState !== WebSocket.OPEN) return;
      for (let offset = 0; offset < page.results.length; offset += 32) {
        const pending = receiptAcks.get(socket);
        for (const result of page.results.slice(offset, offset + 32)) {
          pending?.add(result.commandId);
          if (!sendWire(socket, { type: "result", result })) return;
        }
        const deadline = Date.now() + 10000;
        while (pending?.size) {
          if (upstream !== socket || stopping || socket.readyState !== WebSocket.OPEN) return;
          if (Date.now() >= deadline) throw new PersistenceError("Replayed receipt persistence was not confirmed.");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      if (!page.next) return;
      after = page.next;
    } while (true);
  }

  async function submit(command: Command, confirmStop?: () => Promise<number>): Promise<CommandResult> {
    const duplicate = await existingCommand(store, command);
    if (duplicate) return duplicate;
    const session = validateTarget(store, command);
    const extension = extensions.get(session.id);
    const adapter = adapters.get(session.adapter);
    const stopTurn = command.kind === "interrupt" ? adapter?.stopTurn?.(session.id) : undefined;
    if (!adapter && extension?.readyState !== WebSocket.OPEN) throw new HttpError(409, "Session adapter is offline");
    const result = commandResult(command, "queued");
    const claim = await store.claimCommand(command, result);
    if (!claim.created) return claim.result;
    let deadline = receiptDeadline(command, session.adapter);
    try {
      if (confirmStop && session.adapter === "claude" && command.kind === "interrupt") {
        deadline = await confirmStop();
        if (deadline <= performance.now()) throw new HttpError(409, "Claude Stop expired or timing unconfirmed; nothing was sent.");
      }
      const current = validateTarget(store, command);
      if (command.kind === "interrupt" && adapter?.stopTurn && (!stopTurn || adapter.stopTurn(session.id) !== stopTurn)) {
        throw new HttpError(409, "Claude turn changed before Stop; nothing was sent.");
      }
      if (stopping || historyBinding(current) !== historyBinding(session) || (adapter ? adapters.get(session.adapter) !== adapter :
          extensions.get(session.id) !== extension || extension?.readyState !== WebSocket.OPEN)) {
        throw new HttpError(409, "Session binding changed before dispatch; nothing was sent.");
      }
    } catch (error) {
      const rejected = commandResult(command, "rejected", errorMessage(error));
      await publishResult(rejected); return rejected;
    }
    const timer = scheduleReceiptTimeout(deadline, deliveryTimers, () => {
      void (async () => {
        if ((await store.commandReceipt(command.id))?.result.status === "queued") {
          await publishResult(commandResult(command, "delivery_unknown", "No delivery receipt arrived before the deadline; command was not retried"));
        }
      })().catch(error => console.error(`[erga-daemon] receipt timeout: ${errorMessage(error)}`));
    });
    if (adapter) {
      void (async () => {
        try {
          const receipt = resultSchema.parse(await adapter.dispatch(command, deadline));
          if (receipt.commandId !== command.id || receipt.sessionId !== session.id ||
              receipt.generation !== command.generation || receipt.status === "queued") throw new Error("Invalid adapter receipt");
          return receipt;
        } catch { return commandResult(command, "delivery_unknown", "Native delivery was not confirmed; command was not retried"); }
      })().then(async receipt => {
        if (timer) {
          clearTimeout(timer);
          deliveryTimers.delete(timer);
        }
        if (!stopping) await publishResult(receipt);
      }).catch(() => console.error("[erga-daemon] native receipt was not durably confirmed"));
    } else if (!extension || !sendWire(extension, { type: "command", command })) {
      const rejected = commandResult(command, "rejected", "Extension disconnected before submission");
      await publishResult(rejected);
      return rejected;
    }
    return result;
  }

  function handleHistoryReadRequest(socket: WebSocket, request: HistoryReadRequest): void {
    if (upstream !== socket || socket.readyState !== WebSocket.OPEN || stopping) return;
    const target = {
      type: "history-read-result" as const, requestId: request.requestId,
      sessionId: request.sessionId, generation: request.generation, operation: request.query.operation,
    };
    if (historyRequests.has(request.requestId)) throw new Error("Duplicate active history request ID");
    if (historyRequests.size >= 128) {
      sendWire(socket, { ...target, status: "error", httpStatus: 429, code: "history_busy", error: "Too many history requests" });
      return;
    }
    historyRequests.add(request.requestId);
    void Promise.resolve().then(async () => {
      const session = historySession(store.getSession(request.sessionId));
      if (session.generation !== request.generation) throw new HistorySourceError("History binding changed", 409, "history_changed");
      const reply = await readHistory(session, request.query);
      if (upstream === socket && socket.readyState === WebSocket.OPEN && !stopping) sendWire(socket, { ...target, status: "ok", reply });
    }).catch((error: unknown) => {
      if (upstream !== socket || socket.readyState !== WebSocket.OPEN || stopping) return;
      const failure = historyFailure(error);
      sendWire(socket, { ...target, status: "error", httpStatus: failure.httpStatus, code: failure.code, error: boundedError(failure) });
    }).finally(() => { historyRequests.delete(request.requestId); });
  }

  function handleTerminalReadRequest(socket: WebSocket, request: TerminalReadRequest): void {
    if (upstream !== socket || socket.readyState !== WebSocket.OPEN) return;
    sendWire(socket, { ...request, type: "terminal-read-result", status: "error", httpStatus: 409, error: "Terminal sessions are no longer supported" });
  }

  server.on("upgrade", (request, socket, head) => {
    if (request.url !== "/bridge/extension" || request.headers.origin || !authorized(request, options.token, true)) {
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
        let session = boundSessions.get(socket);
        if (message.type === "register") {
          if (session) throw new Error("Connection is already registered");
          session = {
            ...message.session,
            id: sessionKey(options.machineId, "extension", message.session.nativeSessionId),
            machineId: options.machineId, adapter: "extension",
            connected: true, updatedAt: new Date().toISOString(),
          };
          const previousSession = store.getSession(session.id);
          session.lastResponse = previousSession?.lastResponse;
          session.historyUpdatedAt = previousSession?.historyUpdatedAt;
          const previous = extensions.get(session.id);
          if (previous) { interactionProxy.invalidate(previous, session.id); inspectionProxy.invalidate(previous, session.id); }
          extensions.set(session.id, socket);
          boundSessions.set(socket, session);
          if (previous && previous !== socket) previous.close(1000, "Replaced");
          publishSession(session);
          clearTimeout(registrationTimeout);
          sendWire(socket, { type: "registered", sessionId: session.id });
          return;
        }
        if (!session || extensions.get(session.id) !== socket) throw new Error("Register first");
        if (message.type === "event") {
          if (message.event.type === "terminal.snapshot") {
            sendWire(socket, { type: "error", error: "terminal.snapshot recording is disabled; only extension history is available" });
            socket.close(1008, "terminal.snapshot recording is disabled");
            return;
          }
          if (message.event.sessionId !== session.id || message.event.generation !== session.generation) throw new Error("Event target mismatch");
          publishEvent(message.event);
          sendWire(socket, { type: "ack", eventId: message.event.id });
        } else if (message.type === "history-changed") {
          if (message.sessionId !== session.id || message.generation !== session.generation) throw new Error("History notification target mismatch");
          notifyHistoryChanged(session.id);
        } else if (message.type === "session-metadata") {
          if (message.sessionId !== session.id || message.generation !== session.generation) throw new Error("Metadata target mismatch");
          const current = store.getSession(session.id);
          if (!current || current.generation !== session.generation) throw new Error("Stale metadata target");
          const { user: _user, agentMode: _agentMode, model: _model, modelName: _modelName, reasoningEffort: _reasoningEffort, contextTier: _contextTier, models: _models, usage: _usage, pendingInteractions: _pendingInteractions, ...binding } = current;
          session = {
            ...binding, ...message.metadata,
            title: message.metadata.title ?? binding.title,
            activity: message.metadata.activity ?? binding.activity,
            updatedAt: new Date().toISOString(),
          };
          boundSessions.set(socket, session);
          publishSession(session);
        } else if (message.type === "interaction-read-result") {
          interactionProxy.receive(socket, message);
        } else if (message.type === "session-inspection-result") {
          inspectionProxy.receive(socket, message);
        } else if (message.type === "result") {
          const original = await store.commandReceipt(message.result.commandId);
          if (extensions.get(session.id) !== socket) return;
          if (!original || original.command.sessionId !== session.id ||
              message.result.sessionId !== session.id ||
              original.command.generation !== message.result.generation ||
              message.result.generation !== session.generation) throw new Error("Command result mismatch");
          await publishResult(message.result);
        } else if (message.type === "heartbeat") {
          sendWire(socket, message);
          const current = store.getSession(session.id);
          if (current) publishSession({ ...current, connected: true, updatedAt: new Date().toISOString() });
        } else throw new Error("Unexpected extension message");
      } catch (error) {
        if (error instanceof PersistenceError) { console.error(`[erga-daemon] ${error.message}`); return; }
        console.error(`[erga-daemon] extension protocol: ${errorMessage(error)}`);
        sendWire(socket, { type: "error", error: "Invalid extension message" });
        socket.close(1008, "Invalid extension message");
      }
    });
    socket.on("error", (error) => console.error(`[erga-daemon] extension socket: ${error.message}`));
    socket.on("close", () => {
      clearTimeout(registrationTimeout);
      interactionProxy.invalidate(socket);
      inspectionProxy.invalidate(socket);
      const session = boundSessions.get(socket);
      boundSessions.delete(socket);
      if (session && extensions.get(session.id) === socket) {
        extensions.delete(session.id);
        try {
          const current = store.getSession(session.id);
          if (current) publishSession({ ...current, connected: false, activity: "unknown", updatedAt: new Date().toISOString() });
          void store.markUnconfirmed(new Set([session.id]), "Extension disconnected before confirming delivery; no automatic retry").then(async () => {
            if (upstream && !stopping) await replayResults(upstream);
          }).catch(() => console.error("[erga-daemon] disconnect receipts were not durably confirmed"));
        } catch (error) { if (error instanceof PersistenceError) console.error(`[erga-daemon] ${error.message}`); else throw error; }
      }
    });
  });

  function connectUpstream(): void {
    if (stopping || !options.upstream || !upstreamUrl) return;
    const bridge = new URL(upstreamUrl);
    const allowAgentSettings = bridge.protocol === "wss:" || ["localhost", "127.0.0.1", "[::1]"].includes(bridge.hostname);
    const socket = new WebSocket(upstreamUrl, {
      headers: { authorization: `Bearer ${options.upstream.token}` },
      maxPayload: MAX_COMMAND_BYTES, handshakeTimeout: 10000,
    });
    upstream = socket;
    const previews = workspace && allowAgentSettings ? new BrowserPreviewChannels(options.upstream) : undefined;
    const stopChecks = new StopChecks(check => sendWire(socket, check));
    socket.on("open", () => {
      retryDelay = 500;
      const allSessions = store.sessions()
        .filter(session => isNativeAdapter(session.adapter))
        .sort((a, b) => Number(b.connected) - Number(a.connected));
      const base = {
        type: "snapshot" as const, machineId: options.machineId, hostname: hostname(), receiptAcknowledgements: true as const,
        abrVersion: version, stopCheck: true as const,
        historyCapabilities: { userNavigation: true as const, images: true as const },
        ...(workspace && allowAgentSettings ? { agentSettings: true as const, agentLaunch: true as const } : {}),
        ...(previews ? { browserPreview: true as const } : {}),
        ...(workspace ? { workspace: true as const, workspaceVersion: 2 as const, terminalStream: true as const, fileTools: true as const, fileUploads: true as const, gitDiff: true as const, fileRevisions: true as const, backgroundSessions: true as const, forkSessions: true as const, sessionLaunchInfo: true as const } : {}),
        sessions: [] as Session[],
      };
      // Keep inventory snapshots compatible with servers using the original 2 MiB frame limit.
      const budget = 1536 * 1024;
      let used = Buffer.byteLength(JSON.stringify(base));
      const overflow: Session[] = [];
      for (const session of allSessions) {
        const size = Buffer.byteLength(JSON.stringify(session)) + 1;
        if (base.sessions.length > 0 && used + size > budget) overflow.push(session);
        else { base.sessions.push(session); used += size; }
      }
      sendWire(socket, base);
      for (const session of overflow) sendWire(socket, { type: "session", session });
      void replayResults(socket).catch(() => console.error("[erga-daemon] restored receipts are not durably confirmed"));
    });
    socket.on("message", (data) => {
      try {
        const message = parseWire(data);
        if (message.type === "ack") {
          // Older servers may acknowledge activity hints. There is no durable event outbox.
        } else if (message.type === "result-ack") {
          const pending = receiptAcks.get(socket) ?? new Set<string>();
          for (const id of message.commandIds) pending.delete(id);
          receiptAcks.set(socket, pending);
        } else if (message.type === "stop-window") {
          stopChecks.finish(message.id, message.remainingMs);
        } else if (message.type === "command") {
          void submit(message.command, () => stopChecks.check(message)).then((result) => sendWire(socket, { type: "result", result }))
            .catch((error: unknown) => {
              const result = commandResult(message.command, error instanceof PersistenceError ? "delivery_unknown" : "rejected", errorMessage(error));
              sendWire(socket, { type: "result", result });
            });
        } else if (message.type === "update-request") {
          if (message.machineId !== options.machineId || socket !== upstream) throw new Error("Update target mismatch");
          const reply = { type: "update-reply" as const, id: message.id };
          void (async () => {
            workspace?.guardUpdate();
            if (message.action === "prepare") {
              await update.prepare(message.version);
              workspace?.guardUpdate();
              preparedFor = socket;
            } else {
              if (socket !== preparedFor) throw new Error("Update connection changed.");
              preparedFor = undefined;
              await update.activate(message.version, () => {
                if (socket !== upstream || socket.readyState !== WebSocket.OPEN || stopping) throw new Error("Update connection changed.");
                workspace?.guardUpdate();
                workspace?.setUpdating(true);
              }).catch(error => { workspace?.setUpdating(false); throw error; });
              setTimeout(() => workspace?.setUpdating(false), 120000).unref();
            }
            sendWire(socket, reply);
          })().catch(error => sendWire(socket, { ...reply, error: errorMessage(error).slice(0, 512) }));
        } else if (message.type === "browser-preview") {
          if (!previews || message.machineId !== options.machineId || socket !== upstream || stopping) throw new Error("Browser preview target mismatch");
          previews.open(message);
        } else if (message.type === "machine-terminal-control") {
          if (message.machineId !== options.machineId || socket !== upstream) throw new Error("Terminal stream target mismatch");
          const send = (event: import("./protocol/machine-terminal-protocol.js").TerminalEvent) =>
            !stopping && socket === upstream && sendWire(socket, { type: "machine-terminal-output",
              machineId: options.machineId, channelId: message.channelId, event });
          if (!workspace) send({ type: "error", message: "Machine workspace is not enabled" });
          else workspace.handleTerminal(message.channelId, message.command, send);
        } else if (message.type === "machine-workspace-request") {
          if (message.machineId !== options.machineId || socket !== upstream) throw new Error("Machine workspace target mismatch");
          const target = { type: "machine-workspace-result" as const, requestId: message.requestId, machineId: options.machineId };
          void Promise.resolve().then(async () => {
            if (!workspace || stopping) throw new HttpError(409, "Machine workspace is not enabled");
            const data = await workspace.run(message.query);
            if (socket === upstream && !stopping) sendWire(socket, { ...target, result: { status: "ok", data } });
          }).catch((error: unknown) => {
            if (socket !== upstream || stopping) return;
            const status = error instanceof HttpError && [400, 403, 404, 409, 429].includes(error.status) ? error.status : 502;
            sendWire(socket, { ...target, result: { status: "error", httpStatus: status as 400 | 403 | 404 | 409 | 429 | 502,
              error: error instanceof HttpError ? error.message.slice(0, 1024) : "Machine workspace request failed" } });
          });
        } else if (message.type === "history-read-request") {
          handleHistoryReadRequest(socket, message);
        } else if (message.type === "interaction-read-request" || message.type === "session-inspection-request") {
          handleSessionRead(socket, message);
        } else if (message.type === "terminal-read-request") {
          handleTerminalReadRequest(socket, message);
        } else if (message.type === "error") {
          console.error(`[erga-daemon] upstream: ${message.error}`);
        } else if (message.type !== "heartbeat") {
          throw new Error("Unexpected server message");
        }
      } catch (error) {
        console.error(`[erga-daemon] upstream protocol: ${errorMessage(error)}`);
        socket.close(1008, "Invalid server message");
      }
    });
    socket.on("error", (error) => console.error(`[erga-daemon] upstream connection: ${error.message}`));
    socket.on("close", () => {
      stopChecks.close();
      previews?.close();
      if (upstream !== socket) return;
      workspace?.disconnectTerminals();
      upstream = undefined;
      if (!stopping) {
        reconnect = setTimeout(connectUpstream, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15000);
      }
    });
  }

  const heartbeat = heartbeatSockets(wss);
  try {
    await listen(server, options.host, options.port);
    store.offline();
    await store.flush();
    const autoAgents = await loadExtensionSettings(options.home).then(settings => settings.autoAgents, () => {
      console.error("[erga-daemon] Cannot read extension settings; automatic integrations disabled.");
      return undefined;
    });
    const automatic = autoAgents === true && process.platform !== "win32";
    const claude = options.claude ?? (process.env.ERGA_CLAUDE === undefined ? automatic : process.env.ERGA_CLAUDE === "1");
    if (claude) {
      try {
        adapters.set("claude", await startClaude(adapterHost("claude"), options.home, secrets, canReadToolDetails, store));
      } catch (error) {
        if (!automatic) throw error;
        console.error(`[erga-daemon] Claude Code unavailable: ${boundedError(error)}`);
      }
    }
    if (autoAgents !== undefined && process.platform !== "win32") {
      await manageClaudeMod(options.home, automatic && claude).catch(error =>
        console.error(`[erga-daemon] Claude Code plugin: ${boundedError(error)}`));
    }
    if (process.env.ERGA_CODEX_SOCKET || automatic) {
      adapters.set("codex", startCodex(adapterHost("codex"), secrets, canReadToolDetails, automatic ? ensureCodexServer : undefined));
    }
  } catch (error) {
    stopping = true;
    for (const adapter of adapters.values()) await adapter.close();
    clearInterval(heartbeat);
    workspace?.close();
    boundedHistory.close();
    interactionProxy.close();
    inspectionProxy.close();
    nativeHistory.close();
    wss.close();
    if (server.listening) await closeServer(server);
    await store.closeAsync();
    throw error;
  }
  connectUpstream();
  const inventoryPoll = setInterval(scheduleInventoryCheck, 15000);
  inventoryPoll.unref();
  scheduleInventoryCheck();
  return {
    server, store,
    async close() {
      stopping = true;
      for (const adapter of adapters.values()) await adapter.close();
      workspace?.close();
      clearInterval(inventoryPoll);
      if (inventoryCheck) clearTimeout(inventoryCheck);
      if (historyFlush) clearTimeout(historyFlush);
      pendingHistory.clear();
      boundedHistory.close();
      interactionProxy.close();
      inspectionProxy.close();
      clearInterval(heartbeat);
      for (const timer of deliveryTimers) clearTimeout(timer);
      if (reconnect) clearTimeout(reconnect);
      upstream?.terminate();
      nativeHistory.close();
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await closeServer(server);
      try { store.offline(); } finally { await store.closeAsync(); }
    },
  };
}
import { MAX_COMMAND_BYTES } from "../extensions/copilot/image-input.mjs";
import { SessionLauncher } from "./sessions/session-launcher.js";
import type { InspectionRequest } from "./protocol/session-inspection-protocol.js";
import { BrowserPreviewChannels } from "./workspace/browser-preview.js";
