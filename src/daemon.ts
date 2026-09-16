import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { hostname } from "node:os";
import WebSocket, { WebSocketServer } from "ws";
import { BridgeStore } from "./store.js";
import { closeServer, createHttpService, HttpError, listen } from "./http.js";
import { commandResult, existingCommand, validateTarget } from "./commands.js";
import { loadExtensionSettings } from "./config.js";
import { NativeHistoryReader } from "./native-history.js";
import { HistorySourceError, type HistoryRead } from "./history-source.js";
import { BoundedHistoryReader, historyBinding, historyFailure, historySession } from "./history-rpc.js";
import { authorized, parseWire, sendWire, websocketUrl } from "./transport.js";
import { heartbeatSockets, validateListen, type RunningService, type ServiceOptions } from "./server.js";
import { TerminalReader, terminalBinding, validateTerminalSession } from "./terminal-read.js";
import {
  activitySchema, errorMessage, sessionKey, type BridgeEvent, type Command, type CommandResult,
  type HistoryReadRequest, type Session, type TerminalAdapter, type TerminalReadRequest, type TerminalReadResult,
} from "./protocol.js";

export interface DaemonOptions extends ServiceOptions {
  machineId: string;
  upstream?: { url: string; token: string };
  adapters?: TerminalAdapter[];
  pollIntervalMs?: number;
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
  const upstreamUrl = options.upstream ? websocketUrl(options.upstream.url, "/bridge/daemon") : undefined;
  await mkdir(options.home, { recursive: true, mode: 0o700 });
  const store = new BridgeStore(join(options.home, "daemon.sqlite"), { history: false });
  const extensions = new Map<string, WebSocket>();
  const boundSessions = new Map<WebSocket, Session>();
  const adapterMap = new Map<string, TerminalAdapter>((options.adapters ?? []).map((adapter) => [adapter.name, adapter]));
  const discoveredTerminals = new Map<string, Session>();
  const terminalReader = new TerminalReader((sessionId, generation) => {
    const session = validateTerminalSession(store.getSession(sessionId), sessionId, generation, options.machineId);
    const known = discoveredTerminals.get(sessionId);
    const adapter = adapterMap.get(session.adapter);
    if (!known || !adapter || terminalBinding(known) !== terminalBinding(session)) {
      throw new HttpError(409, "Terminal binding is not currently discovered by this daemon");
    }
    return { session, adapter };
  });
  const adapterErrors = new Map<string, string>();
  const commandChains = new Map<string, Promise<void>>();
  const deliveryTimers = new Set<NodeJS.Timeout>();
  const nativeHistory = new NativeHistoryReader({
    secrets: [options.token, options.upstream?.token, process.env.ABR_SERVER_TOKEN],
    canReadToolDetails: async () => (await loadExtensionSettings(options.home)).captureToolDetails,
    onChange: (nativeSessionId) => {
      if (!stopping) {
        const session = store.getSession(sessionKey(options.machineId, "extension", nativeSessionId));
        if (session) notifyHistoryChanged(session.id);
      }
    },
  });
  const boundedHistory = new BoundedHistoryReader(options.historyRead ?? ((session, query) => nativeHistory.read(session, query)), options.historyTimeoutMs);
  let upstream: WebSocket | undefined;
  let reconnect: NodeJS.Timeout | undefined;
  let retryDelay = 500;
  const pendingHistory = new Set<string>();
  let historyFlush: NodeJS.Timeout | undefined;
  let stopping = false;
  let polling = false;
  const wss = new WebSocketServer({
    noServer: true, maxPayload: 1024 * 1024,
    handleProtocols: (protocols) => protocols.has("abr") ? "abr" : false,
  });
  const server = createHttpService({
    token: options.token, store, submit, historyRead: readHistory,
    terminal: (id, generation) => terminalReader.read(id, generation), name: "abr-daemon",
  });

  const historyRequests = new Set<string>();

  async function readHistory(session: Session, query: Parameters<HistoryRead>[1]) {
    if (stopping) throw new HistorySourceError("Daemon is shutting down", 409);
    const current = historySession(store.getSession(session.id));
    if (current.machineId !== options.machineId ||
        current.id !== sessionKey(options.machineId, "extension", current.nativeSessionId)) {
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
    if (!previous || terminalBinding(previous) !== terminalBinding(session)) terminalReader.invalidate(session.id);
    if (!session.connected) discoveredTerminals.delete(session.id);
    store.putSession(session);
    if (upstream) sendWire(upstream, { type: "session", session });
  }

  function flushHistoryChanges(): void {
    if (historyFlush) clearTimeout(historyFlush);
    historyFlush = undefined;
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
    historyFlush ??= setTimeout(flushHistoryChanges, 50);
  }

  function publishEvent(event: BridgeEvent): void {
    if (event.type === "terminal.snapshot") throw new Error("terminal.snapshot recording is disabled");
    const session = store.getSession(event.sessionId);
    const rootEvent = event.data.agentId === undefined && event.data.parentToolCallId === undefined;
    const reportedActivity = activitySchema.safeParse(event.data.activity);
    const activity = rootEvent ? reportedActivity.success ? reportedActivity.data : eventActivity(event.type) : undefined;
    const title = rootEvent && event.type === "session.title_changed" &&
      typeof event.data.title === "string" && event.data.title.trim() ? event.data.title.trim().slice(0, 512) : undefined;
    const changedModel = event.data.newModel ?? event.data.model;
    const model = rootEvent && ["session.model_change", "session.model_changed"].includes(event.type) &&
      typeof changedModel === "string" && changedModel.trim() ? changedModel.trim().slice(0, 512) : undefined;
    const modelName = model && typeof event.data.modelName === "string" && event.data.modelName.trim()
      ? event.data.modelName.trim().slice(0, 512) : undefined;
    if (session && session.generation === event.generation && (activity || title || model)) {
      publishSession({ ...session, ...(activity ? { activity } : {}), ...(title ? { title } : {}),
        ...(model ? { model, modelName } : {}), updatedAt: new Date().toISOString() });
    }
    notifyHistoryChanged(event.sessionId);
  }

  function publishResult(result: CommandResult): void {
    store.setResult(result);
    if (upstream) sendWire(upstream, { type: "result", result });
  }

  async function submit(command: Command): Promise<CommandResult> {
    const duplicate = existingCommand(store, command);
    if (duplicate) return duplicate;
    const session = validateTarget(store, command);
    const result = commandResult(command, "queued");
    store.addCommand(command, result);
    const timer = setTimeout(() => {
      deliveryTimers.delete(timer);
      if (store.command(command.id)?.result.status === "queued") {
        publishResult(commandResult(command, "delivery_unknown", "No delivery receipt arrived within 30 seconds; command was not retried"));
      }
    }, 30000);
    deliveryTimers.add(timer);
    if (session.adapter === "extension") {
      const extension = extensions.get(session.id);
      if (!extension || !sendWire(extension, { type: "command", command })) {
        const rejected = commandResult(command, "rejected", "Extension disconnected before submission");
        publishResult(rejected);
        return rejected;
      }
    } else {
      const adapter = adapterMap.get(session.adapter);
      if (!adapter) {
        const rejected = commandResult(command, "rejected", "Adapter is unavailable");
        publishResult(rejected);
        return rejected;
      }
      const previous = commandChains.get(session.id) ?? Promise.resolve();
      const next = previous.then(async () => {
        try {
          const current = validateTarget(store, command);
          if (command.kind === "prompt") await adapter.send(current, command.text);
          else if (command.kind === "interrupt") await adapter.interrupt(current);
          else throw new Error("Slash commands require the Copilot extension");
          publishResult(commandResult(command, "accepted"));
        } catch (error) {
          publishResult(commandResult(command, "delivery_unknown", `Terminal delivery could not be confirmed: ${errorMessage(error)}`));
        }
      });
      commandChains.set(session.id, next);
      void next.finally(() => {
        if (commandChains.get(session.id) === next) commandChains.delete(session.id);
      });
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
    void terminalReader.read(request.sessionId, request.generation).then((content) => {
      if (upstream === socket && socket.readyState === WebSocket.OPEN) {
        sendWire(socket, { type: "terminal-read-result", requestId: request.requestId, status: "ok", ...content });
      }
    }).catch((error: unknown) => {
      if (upstream !== socket || socket.readyState !== WebSocket.OPEN) return;
      const result: TerminalReadResult = {
        ...request, type: "terminal-read-result", status: "error",
        httpStatus: error instanceof HttpError && [403, 404, 409, 429, 502, 504].includes(error.status)
          ? error.status as 403 | 404 | 409 | 429 | 502 | 504 : 502,
        error: error instanceof HttpError ? boundedError(error) : "Terminal read failed",
      };
      sendWire(socket, result);
    });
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
    socket.on("message", (data) => {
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
          const previous = extensions.get(session.id);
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
            sendWire(socket, { type: "error", error: "terminal.snapshot recording is disabled; use on-demand terminal reads" });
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
          const { user: _user, model: _model, modelName: _modelName, ...binding } = current;
          session = {
            ...binding, ...message.metadata,
            title: message.metadata.title ?? binding.title,
            activity: message.metadata.activity ?? binding.activity,
            updatedAt: new Date().toISOString(),
          };
          boundSessions.set(socket, session);
          publishSession(session);
        } else if (message.type === "result") {
          const original = store.command(message.result.commandId);
          if (!original || original.command.sessionId !== session.id ||
              message.result.sessionId !== session.id ||
              original.command.generation !== message.result.generation ||
              message.result.generation !== session.generation) throw new Error("Command result mismatch");
          publishResult(message.result);
        } else if (message.type === "heartbeat") {
          const current = store.getSession(session.id);
          if (current) publishSession({ ...current, connected: true, updatedAt: new Date().toISOString() });
          sendWire(socket, message);
        } else throw new Error("Unexpected extension message");
      } catch (error) {
        console.error(`[abr-daemon] extension protocol: ${errorMessage(error)}`);
        sendWire(socket, { type: "error", error: "Invalid extension message" });
        socket.close(1008, "Invalid extension message");
      }
    });
    socket.on("error", (error) => console.error(`[abr-daemon] extension socket: ${error.message}`));
    socket.on("close", () => {
      clearTimeout(registrationTimeout);
      const session = boundSessions.get(socket);
      boundSessions.delete(socket);
      if (session && extensions.get(session.id) === socket) {
        extensions.delete(session.id);
        const current = store.getSession(session.id);
        if (current) publishSession({ ...current, connected: false, activity: "unknown", updatedAt: new Date().toISOString() });
        for (const result of store.markUnconfirmed(new Set([session.id]), "Extension disconnected before confirming delivery; no automatic retry")) {
          if (upstream) sendWire(upstream, { type: "result", result });
        }
      }
    });
  });

  function connectUpstream(): void {
    if (stopping || !options.upstream || !upstreamUrl) return;
    const socket = new WebSocket(upstreamUrl, {
      headers: { authorization: `Bearer ${options.upstream.token}` },
      maxPayload: 1024 * 1024, handshakeTimeout: 10000,
    });
    upstream = socket;
    socket.on("open", () => {
      retryDelay = 500;
      sendWire(socket, { type: "snapshot", machineId: options.machineId, hostname: hostname(), sessions: store.sessions() });
      for (const result of store.results()) sendWire(socket, { type: "result", result });
    });
    socket.on("message", (data) => {
      try {
        const message = parseWire(data);
        if (message.type === "ack") {
          // Older servers may acknowledge activity hints. There is no durable event outbox.
        } else if (message.type === "command") {
          void submit(message.command).then((result) => sendWire(socket, { type: "result", result }))
            .catch((error: unknown) => {
              const result = commandResult(message.command, "rejected", errorMessage(error));
              sendWire(socket, { type: "result", result });
            });
        } else if (message.type === "history-read-request") {
          handleHistoryReadRequest(socket, message);
        } else if (message.type === "terminal-read-request") {
          handleTerminalReadRequest(socket, message);
        } else if (message.type === "error") {
          console.error(`[abr-daemon] upstream: ${message.error}`);
        } else if (message.type !== "heartbeat") {
          throw new Error("Unexpected server message");
        }
      } catch (error) {
        console.error(`[abr-daemon] upstream protocol: ${errorMessage(error)}`);
        socket.close(1008, "Invalid server message");
      }
    });
    socket.on("error", (error) => console.error(`[abr-daemon] upstream connection: ${error.message}`));
    socket.on("close", () => {
      if (upstream !== socket) return;
      upstream = undefined;
      terminalReader.invalidate();
      if (!stopping) {
        reconnect = setTimeout(connectUpstream, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15000);
      }
    });
  }

  async function pollAdapters(): Promise<void> {
    if (polling || stopping) return;
    polling = true;
    try {
      for (const adapter of options.adapters ?? []) {
        try {
          const sessions = await adapter.discover();
          if (stopping) return;
          for (const session of sessions) {
            if (session.adapter !== adapter.name || session.machineId !== options.machineId ||
                session.id !== sessionKey(options.machineId, adapter.name, session.nativeSessionId)) {
              throw new Error("Discovered session is not owned by this adapter and machine");
            }
          }
          const found = new Set(sessions.map((session) => session.id));
          for (const previous of store.sessions()) {
            if (previous.adapter === adapter.name && previous.connected && !found.has(previous.id)) {
              publishSession({ ...previous, connected: false, activity: "unknown", updatedAt: new Date().toISOString() });
            }
          }
          for (const session of sessions) {
            publishSession(session);
            if (session.connected) discoveredTerminals.set(session.id, session);
          }
          adapterErrors.delete(adapter.name);
        } catch (error) {
          const description = errorMessage(error);
          if (adapterErrors.get(adapter.name) !== description) {
            console.error(`[abr-daemon] ${adapter.name}: ${description}`);
            adapterErrors.set(adapter.name, description);
          }
          for (const previous of store.sessions()) {
            if (previous.adapter === adapter.name && previous.connected) {
              publishSession({ ...previous, connected: false, activity: "unknown", updatedAt: new Date().toISOString() });
            }
          }
        }
      }
    } finally { polling = false; }
  }

  const heartbeat = heartbeatSockets(wss);
  const poller = setInterval(() => void pollAdapters(), options.pollIntervalMs ?? 3000);
  try {
    await listen(server, options.host, options.port);
    store.offline();
    store.recoverPending();
  } catch (error) {
    clearInterval(heartbeat);
    clearInterval(poller);
    boundedHistory.close();
    nativeHistory.close();
    wss.close();
    if (server.listening) await closeServer(server);
    store.close();
    throw error;
  }
  connectUpstream();
  void pollAdapters();
  return {
    server, store,
    async close() {
      stopping = true;
      terminalReader.close();
      discoveredTerminals.clear();
      if (historyFlush) clearTimeout(historyFlush);
      pendingHistory.clear();
      boundedHistory.close();
      clearInterval(heartbeat);
      clearInterval(poller);
      for (const timer of deliveryTimers) clearTimeout(timer);
      if (reconnect) clearTimeout(reconnect);
      upstream?.terminate();
      nativeHistory.close();
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await closeServer(server);
      while (polling) await new Promise((resolve) => setTimeout(resolve, 10));
      await Promise.all(commandChains.values());
      store.offline();
      store.close();
    },
  };
}
