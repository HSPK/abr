import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { isIP } from "node:net";
import { configHome } from "./config-home.mjs";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { isUserMessage } from "./message-content.mjs";
import { detailSnapshot } from "./tool-details.mjs";
import { agentFields, eventData, metadata, taskCompletionMessage } from "./event-data.mjs";
import { dispatchSlash, inputCapabilities, InputRejected, normalizeAgentMode, promptModelWaitMs, validateInput, responseIdentity, readWithTimeout } from "./input.mjs";
import { createInteractions } from "./interactions.mjs";
import { createInteractionReads } from "./interaction-reads.mjs";
import { backgroundTaskState, createInspectionReads, projectInspection } from "./session-inspection.mjs";
import extensionManifest from "./version.json" with { type: "json" };
import { imageIdentity, MAX_COMMAND_BYTES, MAX_PENDING_INPUT_BYTES } from "./image-input.mjs";
import { dispatchMessageControl, messageControlIdentity } from "./message-controls.mjs";

if (typeof extensionManifest.version !== "string" || extensionManifest.version.length > 64 ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(extensionManifest.version)) {
  throw new Error("Invalid erga extension version");
}

const uuid = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const statuses = new Set(["accepted", "completed", "rejected", "delivery_unknown"]);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value, maximum) => typeof value === "string" && value.length > 0 && value.length <= maximum;
const missing = (error) => error?.code === "ENOENT";
const describe = (error) => (error instanceof Error ? error.message : String(error)).slice(0, 1000);
const stderr = (message) => process.stderr.write(`[erga] ${message.replace(/[\r\n]/g, " ")}\n`);

async function privatePath(path, directory) {
  const info = await lstat(path);
  if (directory ? !info.isDirectory() : !info.isFile()) {
    throw new Error(`Expected a non-linked erga ${directory ? "directory" : "file"}: ${path}`);
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(`erga requires private permissions on ${path}; use ${directory ? "0700" : "0600"}`);
  }
  if (process.getuid && info.uid !== process.getuid()) throw new Error(`erga path must be owned by the current user: ${path}`);
  return info;
}

export function daemonUrl(endpoint) {
  let host = endpoint.host;
  if (!text(host, 253)) throw new Error("Invalid erga daemon host");
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.includes(":")) {
    if (isIP(host) !== 6) throw new Error("Invalid erga IPv6 host");
    host = `[${host}]`;
  } else if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) {
    throw new Error("Invalid erga daemon host");
  }
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
    throw new Error("Invalid erga daemon port");
  }
  return new URL(`ws://${host}:${endpoint.port}/bridge/extension`).href;
}

export async function readExtensionConfig(home = configHome()) {
  if (!text(home, 4096)) throw new Error("ERGA_HOME must not be empty");
  try {
    await privatePath(home, true);
    const path = join(home, "config.json");
    if ((await privatePath(path, false)).size > 65536) throw new Error("erga configuration is too large");
    const config = JSON.parse(await readFile(path, "utf8"));
    if (!object(config) || config.version !== 1 || typeof config.machineId !== "string" || !uuid.test(config.machineId)) {
      throw new Error("Invalid erga configuration version or machineId");
    }
    for (const name of ["daemon", "server"]) {
      const endpoint = config[name];
      if (!object(endpoint) || typeof endpoint.token !== "string" || !/^[a-f0-9]{64}$/.test(endpoint.token)) {
        throw new Error(`Invalid erga ${name} configuration`);
      }
      daemonUrl(endpoint);
    }
    return config;
  } catch (error) {
    if (missing(error)) throw new Error("erga is not initialized. Run `erga init` first.");
    // Do not include JSON parser errors: they can contain credential fragments.
    if (error instanceof SyntaxError) throw new Error("Invalid JSON in erga configuration");
    throw error;
  }
}

async function writeReceipt(directory, path, record, exclusive) {
  await privatePath(directory, true);
  const temporary = join(directory, `.receipt-${randomUUID()}.tmp`);
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(record)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    if (exclusive) await link(temporary, path);
    else await rename(temporary, path);
    if (process.platform !== "win32") {
      const dir = await open(directory, constants.O_RDONLY);
      try { await dir.sync(); } finally { await dir.close(); }
    }
  } finally {
    await unlink(temporary).catch((error) => { if (!missing(error)) throw error; });
  }
}

async function readReceipt(path) {
  try {
    if ((await privatePath(path, false)).size > 131072) throw new Error("Oversized erga command receipt");
    const record = JSON.parse(await readFile(path, "utf8"));
    if (!object(record) || record.version !== 1 || !/^[a-f0-9]{64}$/.test(record.fingerprint) ||
        !object(record.result) || !uuid.test(record.result.commandId) || !statuses.has(record.result.status) ||
        !text(record.result.sessionId, 512) || !text(record.result.generation, 128) ||
        (record.result.error !== undefined && (typeof record.result.error !== "string" || record.result.error.length > 4096)) ||
        (record.result.output !== undefined && (typeof record.result.output !== "string" || record.result.output.length > 8192)) ||
        (record.result.mode !== undefined && !["auto", "enqueue", "immediate"].includes(record.result.mode))) {
      throw new Error("Invalid erga command receipt; refusing to retry");
    }
    return record;
  } catch (error) {
    if (missing(error)) return undefined;
    if (error instanceof SyntaxError) throw new Error("Corrupt erga command receipt; refusing to retry");
    throw error;
  }
}

function publicUser(status) {
  if (!object(status) || status.isAuthenticated !== true || !text(status.login, 128) ||
      !/^[a-z\d](?:[a-z\d_.-]*[a-z\d])?$/i.test(status.login)) return undefined;
  const user = { login: status.login };
  if (text(status.host, 1024)) {
    try {
      const url = new URL(status.host.includes("://") ? status.host : `https://${status.host}`);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
          url.pathname === "/" && !url.search && !url.hash &&
          text(url.hostname, 253) && /^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(url.hostname)) user.host = url.hostname;
    } catch {}
  }
  return user;
}

export async function startBridge({
  session,
  closeHost,
  home = configHome(),
  cwd,
  title,
  log = stderr,
  reconnectMinMs = 500,
  reconnectMaxMs = 30000,
  heartbeatMs = 15000,
  handshakeMs = 10000,
  shutdownGraceMs = 250,
  maxPendingEvents = 512,
  maxPendingBytes = 2 * 1024 * 1024,
  maxCommands = 4096,
  maxQueuedCommands = 128,
  commandTimeoutMs = 20000,
  modelWaitMs = promptModelWaitMs,
  metadataTimeoutMs = 3000,
}) {
  if (typeof globalThis.WebSocket !== "function") throw new Error("erga requires Node.js 22 with native WebSocket support");
  const config = await readExtensionConfig(home);
  const secrets = [config.daemon.token, config.server.token, process.env.ERGA_DAEMON_TOKEN, process.env.ERGA_SERVER_TOKEN,
    process.env.ABR_DAEMON_TOKEN, process.env.ABR_SERVER_TOKEN]
    .filter((value) => typeof value === "string" && value.length >= 8);
  const toolContexts = new Map();
  const agentContexts = new Map();
  const activeTurns = new Map();
  const modelNames = new Map();
  const metadataWarnings = new Set();
  const failedMetadata = new Set();
  const unsettledFailures = new Map();
  let foregroundIdle = false;
  let activityRevision = 0;
  let backgroundRead;
  let backgroundReadAgain = false;
  function metadataWarning(key, reason) {
    if (metadataWarnings.has(key)) return;
    metadataWarnings.add(key);
    log(`Copilot public metadata ${key}: ${reason}; unavailable fields remain absent`);
  }
  if (!Number.isSafeInteger(metadataTimeoutMs) || metadataTimeoutMs <= 0) throw new Error("Invalid erga metadata timeout");
  async function readMetadata(owner, method, label, ...args) {
    if (failedMetadata.has(label) || unsettledFailures.has(label)) return undefined;
    if (typeof owner?.[method] !== "function") {
      metadataWarning(label, "SDK API unsupported");
      return undefined;
    }
    const read = Promise.resolve().then(() => owner[method](...args));
    try {
      return await readWithTimeout(() => read, metadataTimeoutMs);
    } catch {
      // SDK errors can contain authentication details; never serialize them.
      metadataWarning(label, "SDK read failed or timed out");
      failedMetadata.add(label);
      // Forced retries may recover failed reads, but never multiply a timed-out RPC still running in Copilot.
      unsettledFailures.set(label, read);
      const release = () => { if (unsettledFailures.get(label) === read) unsettledFailures.delete(label); };
      void read.then(release, release);
      return undefined;
    }
  }
  const startupSnapshot = readMetadata(session.rpc?.metadata, "snapshot", "metadata.snapshot");
  const startupInputs = inputCapabilities(session, metadataTimeoutMs, closeHost, startupSnapshot);
  let snapshot = await startupSnapshot;
  if (snapshot && (!object(snapshot) || snapshot.sessionId !== session.sessionId ||
      typeof snapshot.workingDirectory !== "string" || snapshot.workingDirectory.length > 4096)) {
    metadataWarning("metadata.snapshot", "SDK returned invalid or mismatched session metadata");
    snapshot = undefined;
  }
  function publicModel(value) {
    return typeof value === "string" && value.trim() ? detailSnapshot(value.trim(), secrets).text.trim().slice(0, 512) || undefined : undefined;
  }
  function modelMetadata(value) {
    const model = publicModel(value);
    return model ? { model, ...(modelNames.has(model) ? { modelName: modelNames.get(model) } : {}) } : {};
  }
  function setActivity(activity) {
    if (stopped) return;
    const turnCleared = activity === "idle" && clearTurn();
    if (registration.activity === activity && !turnCleared) return;
    registration.activity = activity;
    publishMetadata();
  }
  function refreshBackgroundActivity() {
    if (stopped || !foregroundIdle || interactions.pendingCount > 0) return;
    const list = session.rpc?.tasks?.list;
    if (typeof list !== "function") { setActivity("idle"); return; }
    if (backgroundRead) { backgroundReadAgain = true; return; }
    const revision = activityRevision;
    const current = () => !stopped && foregroundIdle && revision === activityRevision && interactions.pendingCount === 0;
    backgroundRead = (async () => {
      try {
        const value = await readWithTimeout(() => list.call(session.rpc.tasks), metadataTimeoutMs);
        if (!current()) return;
        let activity = "unknown";
        if (Array.isArray(value?.tasks)) {
          activity = "idle";
          for (const task of value.tasks) {
            const state = backgroundTaskState(task);
            if (state === "running") { activity = "waiting"; break; }
            if (state === "unknown") activity = "unknown";
          }
        }
        if (activity === "unknown") metadataWarning("tasks.list.activity", "SDK returned unrecognized task data");
        setActivity(activity);
      } catch {
        metadataWarning("tasks.list.activity", "SDK read failed or timed out");
        if (current() && registration.activity !== "waiting") setActivity("idle");
      } finally {
        backgroundRead = undefined;
        if (backgroundReadAgain && !stopped) {
          backgroundReadAgain = false;
          refreshBackgroundActivity();
        }
      }
    })();
    return backgroundRead;
  }
  async function refreshActivity() {
    const owner = session.rpc?.metadata;
    if (stopped || interactions.pendingRootActivity || typeof owner?.isProcessing !== "function") return;
    const revision = activityRevision;
    try {
      // Activity reads are repeatable; a failed startup read must not disable later recovery.
      const value = await readWithTimeout(() => owner.isProcessing(), metadataTimeoutMs);
      if (stopped || revision !== activityRevision || interactions.pendingRootActivity ||
          typeof value?.processing !== "boolean") return;
      foregroundIdle = !value.processing;
      if (foregroundIdle) return refreshBackgroundActivity();
      setActivity("running");
    } catch {
      metadataWarning("metadata.isProcessing", "SDK read failed or timed out");
    }
  }
  async function refreshInteractionActivity() {
    const revision = activityRevision;
    try {
      // Permission events do not update the pending list; refresh its native snapshot first.
      await readWithTimeout(() => interactions.snapshot(), metadataTimeoutMs);
    } catch {
      metadataWarning("interactions.activity", "SDK read failed or timed out");
    }
    if (stopped || revision !== activityRevision) return;
    if (interactions.pendingRootActivity) setActivity(interactions.pendingRootActivity);
    else {
      setActivity("unknown");
      await refreshActivity();
    }
  }
  cwd ??= snapshot?.workingDirectory ?? process.cwd();
  title = [title, snapshot?.workspace?.id === session.sessionId ? snapshot.workspace.name : undefined,
    snapshot?.initialName, snapshot?.summary, `Copilot: ${basename(cwd) || session.sessionId}`]
    .find((value) => typeof value === "string" && value.trim());
  title = detailSnapshot(title, secrets).text.trim().slice(0, 512);
  if (!text(session.sessionId, 256) || typeof cwd !== "string" || cwd.length > 4096) throw new Error("Invalid Copilot session identity or cwd");
  for (const value of [reconnectMinMs, reconnectMaxMs, heartbeatMs, handshakeMs, maxPendingEvents, maxPendingBytes, maxCommands, maxQueuedCommands, commandTimeoutMs, modelWaitMs]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid erga bridge limit");
  }
  if (!Number.isSafeInteger(shutdownGraceMs) || shutdownGraceMs < 0) throw new Error("Invalid erga shutdown grace period");
  const generation = randomUUID();
  const deadlines = new Set();
  async function deadline(work, timeoutMs = commandTimeoutMs) {
    let timer;
    const controller = new AbortController();
    deadlines.add(controller);
    try {
      return await Promise.race([
        work(controller.signal),
        new Promise((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
          timer = setTimeout(() => controller.abort(new Error("Copilot input request timed out; delivery is unconfirmed")), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      deadlines.delete(controller);
    }
  }
  const inputs = await startupInputs;
  const registration = {
    extensionVersion: extensionManifest.version,
    nativeSessionId: session.sessionId, generation, cwd, pid: process.ppid, title: String(title).slice(0, 512),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false, input: inputs }, activity: "unknown", usage: {},
  };
  const receiptsRoot = join(home, "copilot-commands");
  await mkdir(receiptsRoot, { mode: 0o700, recursive: true });
  await privatePath(receiptsRoot, true);
  const directory = join(receiptsRoot, createHash("sha256").update(session.sessionId).digest("hex"));
  await mkdir(directory, { mode: 0o700, recursive: true });
  await privatePath(directory, true);
  const pending = new Map();
  const sent = new Set();
  const results = new Map();
  const commandIds = new Set();
  const activeCommands = new Map();
  const storageFailures = new Map();
  const activeTurnTools = new Map();
  let turnState;
  let pendingBytes = 0;
  let droppedEvents = 0;
  let sessionId;
  let socket;
  let ready = false;
  let stopped = false;
  let closing;
  let retry;
  let handshake;
  let heartbeat;
  let lastReceived = 0;
  let retryDelay = reconnectMinMs;
  let commandChain = Promise.resolve();
  let pinnedPrompts = 0;
  let queuedCommands = 0;
  let queuedInputBytes = 0;
  let retainedImageBytes = 0;
  let controlCommands = 0;
  let modelRevision = 0;
  let modeRevision = 0;
  let modelRead;
  let modelRefreshRequested = false;
  let requestedModel;
  let authRead;
  let authRefreshRequested = false;
  let authForceRetry = false;
  let interactionUpdateQueued = false;
  const interactions = createInteractions({
    session, secrets, log,
    onChange: () => {
      if (interactionUpdateQueued || stopped) return;
      interactionUpdateQueued = true;
      queueMicrotask(() => {
        interactionUpdateQueued = false;
        if (stopped) return;
        registration.pendingInteractions = interactions.pendingCount;
        publishMetadata();
        if (ready) send({ type: "history-changed", sessionId, generation });
      });
    },
  });
  registration.capabilities.interactions = interactions.supported;
  registration.pendingInteractions = interactions.pendingCount;
  const interactionReads = createInteractionReads(() => interactions.snapshot(), { timeoutMs: metadataTimeoutMs });
  function acceptModels(snapshot) {
    if (stopped || snapshot.kind !== "models" || registration.models === snapshot.rows) return;
    registration.models = snapshot.rows;
    for (const model of snapshot.rows) modelNames.set(model.id, model.name);
    while (modelNames.size > 256) modelNames.delete(modelNames.keys().next().value);
    if (registration.model) Object.assign(registration, modelMetadata(registration.model));
    publishMetadata();
  }
  const inspectionReads = createInspectionReads(session, secrets, metadataTimeoutMs, acceptModels);
  if (inspectionReads.kinds.length) registration.capabilities.inspection = inspectionReads.kinds;
  if (inspectionReads.kinds.includes("tasks")) registration.capabilities.shellDetails = true;

  function currentMetadata() {
    return {
      activity: registration.activity, pendingInteractions: interactions.pendingCount,
      ...(registration.user ? { user: registration.user } : {}),
      ...(registration.agentMode ? { agentMode: registration.agentMode } : {}),
      ...modelMetadata(registration.model),
      ...(registration.reasoningEffort ? { reasoningEffort: registration.reasoningEffort } : {}),
      ...(registration.contextTier ? { contextTier: registration.contextTier } : {}),
      ...(registration.models ? { models: registration.models } : {}),
      usage: registration.usage,
    };
  }

  function publishMetadata() {
    if (ready && !stopped) send({ type: "session-metadata", sessionId, generation, metadata: currentMetadata() });
  }

  function syncTurnUsage() {
    if (!turnState) {
      delete registration.usage.turn;
      return;
    }
    const latest = activeTurnTools.size ? [...activeTurnTools.values()].at(-1) : undefined;
    registration.usage.turn = {
      startedAt: turnState.startedAt,
      toolCount: turnState.toolCount,
      activeToolCount: activeTurnTools.size,
      ...(latest ? {
        currentToolIndex: latest.index,
        ...(latest.name ? { currentToolName: latest.name } : {}),
      } : {}),
      inputTokens: turnState.inputTokens,
      outputTokens: turnState.outputTokens,
      reportedAt: turnState.reportedAt,
    };
  }

  function startTurn(at) {
    activeTurnTools.clear();
    turnState = { startedAt: at, toolCount: 0, inputTokens: 0, outputTokens: 0, reportedAt: at };
    syncTurnUsage();
  }

  function clearTurn() {
    if (!turnState && !activeTurnTools.size && !registration.usage.turn) return false;
    activeTurnTools.clear();
    turnState = undefined;
    delete registration.usage.turn;
    return true;
  }

  function setRootMode(value) {
    const mode = normalizeAgentMode(value);
    if (!mode || stopped) return;
    modeRevision++;
    if (registration.agentMode === mode) return;
    registration.agentMode = mode;
    publishMetadata();
  }

  function setRootModel(model, effort, updateEffort = false, contextTier, updateContext = false) {
    if (registration.model && (registration.model !== model || updateContext && registration.contextTier !== contextTier)) {
      delete registration.usage.context;
    }
    if (registration.model !== model) {
      delete registration.contextTier;
      delete registration.reasoningEffort;
    }
    if (updateContext) {
      delete registration.contextTier;
      if (["default", "long_context"].includes(contextTier)) registration.contextTier = contextTier;
    }
    if (updateEffort) {
      if (typeof effort === "string" && /^[a-z0-9_-]{1,64}$/i.test(effort)) registration.reasoningEffort = effort;
      else delete registration.reasoningEffort;
    }
    delete registration.model;
    delete registration.modelName;
    Object.assign(registration, modelMetadata(model));
    modelRevision++;
    publishMetadata();
  }

  function refreshRootModel(expectedModel) {
    requestedModel = expectedModel;
    if (modelRead) { modelRefreshRequested = true; return modelRead; }
    const revision = modelRevision;
    modelRead = readMetadata(session.rpc?.model, "getCurrent", "model.getCurrent").then(async current => {
      const model = publicModel(current?.modelId);
      if (stopped || revision !== modelRevision || !model || expectedModel && expectedModel !== model) return;
      setRootModel(model, current.reasoningEffort, true, current.contextTier, true);
      await refreshRootContext();
    }).finally(() => {
      modelRead = undefined;
      if (modelRefreshRequested && !stopped) {
        modelRefreshRequested = false;
        void refreshRootModel(requestedModel);
      }
    });
    return modelRead;
  }

  async function refreshRootContext() {
    if (stopped || registration.usage.context) return;
    const contextRevision = modelRevision;
    const result = await readMetadata(session.rpc?.metadata, "contextInfo", "metadata.contextInfo", { promptTokenLimit: 0, outputTokenLimit: 0 });
    if (stopped || contextRevision !== modelRevision || registration.usage.context || result?.contextInfo == null) return;
    const { totalTokens, limit } = result.contextInfo;
    if (Number.isSafeInteger(totalTokens) && totalTokens >= 0 && Number.isSafeInteger(limit) && limit > 0) {
      registration.usage.context = { currentTokens: totalTokens, tokenLimit: limit, reportedAt: new Date().toISOString() };
      publishMetadata();
    } else metadataWarning("metadata.contextInfo", "invalid context counters");
  }

  function refreshUser(force = false) {
    if (authRead) {
      authRefreshRequested = true;
      authForceRetry ||= force;
      return authRead;
    }
    authRefreshRequested = true;
    authForceRetry = force;
    authRead = (async () => {
      while (authRefreshRequested) {
        const retry = authForceRetry;
        authRefreshRequested = false;
        authForceRetry = false;
        if (retry) {
          failedMetadata.delete("gitHubAuth.getStatus");
          failedMetadata.delete("accounts.getActive");
        }
        let user;
        let hasActiveAccount = false;
        if (typeof session.rpc?.accounts?.getActive === "function") {
          const active = await readMetadata(session.rpc.accounts, "getActive", "accounts.getActive");
          if (active?.account) {
            hasActiveAccount = true;
            user = publicUser({ isAuthenticated: true, login: active.account.login, host: active.account.host });
          }
        }
        if (!hasActiveAccount) {
          user = publicUser(await readMetadata(session.rpc?.gitHubAuth, "getStatus", "gitHubAuth.getStatus"));
        }
        if (stopped) return;
        if (authRefreshRequested) continue;
        if (!user) metadataWarning("gitHubAuth.identity", "authenticated login not supplied");
        const changed = JSON.stringify(registration.user) !== JSON.stringify(user);
        delete registration.user;
        if (user) registration.user = user;
        if (changed) publishMetadata();
      }
    })().finally(() => { authRead = undefined; });
    return authRead;
  }

  function send(frame) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      log(`Daemon send failed: ${describe(error)}`);
      socket.close();
      return false;
    }
  }

  function makeEvent(type, data, timestamp = new Date().toISOString()) {
    return { id: randomUUID(), generation, type, timestamp, data };
  }

  function remember(event) {
    const bytes = Buffer.byteLength(JSON.stringify(event)) + 1024;
    if (pending.size >= maxPendingEvents || pendingBytes + bytes > maxPendingBytes) return false;
    pending.set(event.id, { event, bytes });
    pendingBytes += bytes;
    return true;
  }

  function flush() {
    if (!ready) return;
    if (droppedEvents) {
      const overflow = makeEvent("session.error", {
        errorType: "abr.event_overflow", droppedEvents,
      });
      if (remember(overflow)) droppedEvents = 0;
    }
    for (const { event } of pending.values()) {
      if (sent.has(event.id)) continue;
      if (socket.bufferedAmount > 1024 * 1024) break;
      if (!send({ type: "event", event: { ...event, sessionId } })) break;
      sent.add(event.id);
    }
  }

  function enqueue(type, data, timestamp) {
    if (!remember(makeEvent(type, data, timestamp))) {
      if (!droppedEvents) log("Activity hint buffer overflow; native history remains authoritative");
      droppedEvents++;
    }
    flush();
  }

  function resultFor(command, status, error) {
    return {
      commandId: command.id, sessionId: command.sessionId, generation: command.generation, status,
      ...(error ? { error: error.slice(0, 4096) } : {}),
      ...(command.kind === "prompt" && ["auto", "enqueue", "immediate"].includes(command.mode) ? { mode: command.mode } : {}),
    };
  }

  function deliverResult(result, retain = true) {
    if (retain) results.set(result.commandId.toLowerCase(), result);
    if (ready) send({ type: "result", result });
  }

  function failStorage(command, signature, status, error) {
    const result = resultFor(command, status, error);
    storageFailures.set(command.id.toLowerCase(), { signature, result });
    deliverResult(result);
  }

  async function preparePromptModel(selection, mode, signal) {
    const rpc = session.rpc;
    const matches = (current, switched = false) => current?.modelId === selection.id &&
      (selection.effort === undefined || (selection.effort === null
        ? switched || current.reasoningEffort == null : current.reasoningEffort === selection.effort)) &&
      (selection.tier === undefined || current.contextTier === selection.tier);
    let switchRequested = false;
    for (;;) {
      signal.throwIfAborted();
      if (mode === "immediate" && !switchRequested) {
        const current = await rpc.model.getCurrent();
        signal.throwIfAborted();
        if (matches(current)) return current;
      }
      const processing = await rpc.metadata.isProcessing();
      signal.throwIfAborted();
      if (typeof processing?.processing !== "boolean") throw new InputRejected("Copilot did not report its activity; no message was sent");
      if (!processing.processing && interactions.pendingCount === 0) {
        const queue = await rpc.queue.pendingItems();
        signal.throwIfAborted();
        if (!Array.isArray(queue?.items)) throw new InputRejected("Copilot did not report its queue; no message was sent");
        if (queue.items.length || queue.steeringMessages?.length) {
          await sleep(250, undefined, { signal });
          continue;
        }
        const latest = await rpc.model.getCurrent();
        signal.throwIfAborted();
        if (matches(latest, switchRequested)) return latest;
        if (!switchRequested) {
          switchRequested = true;
          const effort = selection.effort === null ? " --reasoning-default" : selection.effort ? ` --reasoning ${selection.effort}` : "";
          const tier = selection.tier ? ` --context ${selection.tier}` : "";
          await dispatchSlash(session, { name: "model", input: `${selection.id}${effort}${tier}` }, inputs, registration.activity, signal);
          continue;
        }
      }
      await sleep(250, undefined, { signal });
    }
  }

  async function handleCommand(command, signature, parsedSlash, modelDeadline) {
    if (command.sessionId !== sessionId || command.generation !== generation || stopped) {
      deliverResult(resultFor(command, "rejected", stopped ? "Extension is stopping" : "Invalid command input or stale session/generation"), false);
      return;
    }
    // A failed ID stays final in this bridge; unrelated IDs must still claim durably.
    const failed = storageFailures.get(command.id.toLowerCase());
    if (failed) {
      deliverResult(failed.signature === signature ? { ...failed.result, commandId: command.id }
        : resultFor(command, "rejected", "Command ID was already used with different input"), false);
      return;
    }
    const path = join(directory, `${command.id.toLowerCase()}.json`);
    const identity = [
      command.sessionId, command.kind, command.kind === "message" ? [command.generation, ...messageControlIdentity(command)] : command.kind === "respond" ? [command.generation, ...responseIdentity(command)] : command.text ?? null, command.kind === "prompt" ? command.mode ?? "auto" : null,
    ];
    if (command.attachments?.length) identity.push(imageIdentity(command.attachments));
    if (command.model) identity.push([command.model.id, command.model.effort, command.model.tier, command.model.effort === null]);
    const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const matchesFingerprint = (record) => record.fingerprint === fingerprint ||
      // Old no-mode receipts remain final across upgrades; never re-send them.
      (!command.model && !command.attachments?.length && command.kind !== "respond" && command.kind !== "message" && command.mode === undefined && record.fingerprint === createHash("sha256").update(JSON.stringify([
        command.sessionId, command.kind, command.text ?? null,
      ])).digest("hex"));
    const duplicate = await readReceipt(path);
    if (duplicate) {
      if (duplicate.result.commandId.toLowerCase() !== command.id.toLowerCase()) throw new Error("Command receipt ID mismatch");
      if (matchesFingerprint(duplicate)) {
        deliverResult({ ...duplicate.result, commandId: command.id, sessionId, generation });
      } else {
        deliverResult(resultFor(command, "rejected", "Command ID was already used with different input"), false);
      }
      return;
    }
    // Claim the ID durably before entering Copilot. A crash here must never cause a resend.
    const uncertain = resultFor(command, "delivery_unknown", parsedSlash?.name === "extensions"
      ? "Extension reload outcome is unconfirmed. Check the loaded version and generation after reconnect; no automatic retry."
      : "Delivery started but acceptance is unconfirmed; not automatically retried");
    try {
      await writeReceipt(directory, path, { version: 1, fingerprint, result: uncertain }, true);
    } catch (error) {
      if (error?.code === "EEXIST") {
        const existing = await readReceipt(path);
        if (!existing) throw new Error("Command receipt disappeared; refusing to send");
        if (existing.result.commandId.toLowerCase() !== command.id.toLowerCase()) throw new Error("Command receipt ID mismatch");
        if (matchesFingerprint(existing)) {
          deliverResult({ ...existing.result, commandId: command.id, sessionId, generation });
        } else {
          deliverResult(resultFor(command, "rejected", "Command ID was already used with different input"), false);
        }
        return;
      }
      log(`Cannot persist command claim: ${describe(error)}`);
      failStorage(command, signature, "rejected", "Could not persist command ID; no task was sent. Check receipt storage access and available space.");
      return;
    }
    let result;
    let deliveryMode;
    let slashExecution;
    let enteredPrompt = false;
    let imageOperationPending = false;
    let imageHold = 0;
    try {
      result = await deadline(async (signal) => {
        if (stopped) throw new InputRejected("Extension is stopping; no input was sent");
        if (command.kind === "message") {
          const outcome = await dispatchMessageControl(session, command, signal,
            () => !stopped && (command.action !== "rewind" || registration.activity === "idle" && interactions.pendingCount === 0 && activeCommands.size === 1));
          if (ready) send({ type: "history-changed", sessionId, generation });
          return { ...resultFor(command, outcome.status), output: outcome.output };
        }
        if (command.kind === "respond") {
          signal.throwIfAborted();
          const outcome = await interactions.respond(command);
          return { ...resultFor(command, outcome.status), ...(outcome.output ? { output: detailSnapshot(outcome.output, secrets).text.slice(0, 8192) } : {}) };
        }
        if (command.kind === "prompt") {
          // Keep the async boundary so deadline/shutdown guards are armed before SDK entry.
          deliveryMode = await (command.mode && command.mode !== "auto" ? command.mode : "immediate");
          if (command.model) {
            if (Date.now() >= modelDeadline) throw new InputRejected("Timed out waiting for the selected model; no message was sent");
            const current = await preparePromptModel(command.model, deliveryMode, signal);
            signal.throwIfAborted();
            if (!ready || Date.now() >= modelDeadline) throw new InputRejected("The session disconnected or the model wait expired; no message was sent");
            const model = publicModel(current.modelId);
            if (registration.model !== model || registration.reasoningEffort !== current.reasoningEffort || registration.contextTier !== current.contextTier) {
              setRootModel(model, current.reasoningEffort, true, current.contextTier, true);
            }
          }
          signal.throwIfAborted();
          if (stopped) throw new InputRejected("Extension is stopping; no input was sent");
          if (command.attachments?.length && registration.models?.find(model => model.id === registration.model)?.supportsImages === false) {
            throw new InputRejected("The selected model does not support images");
          }
          let messageId;
          imageOperationPending = Boolean(command.attachments?.length);
          try {
            enteredPrompt = true;
            messageId = await session.send({ prompt: command.text, mode: deliveryMode,
              ...(command.attachments?.length ? { attachments: command.attachments.map(image => ({
                type: "blob", data: image.data, mimeType: image.mimeType, ...(image.name ? { displayName: image.name } : {}),
              })) } : {}) });
          } finally {
            imageOperationPending = false;
            retainedImageBytes -= imageHold;
            imageHold = 0;
          }
          return { ...resultFor(command, "accepted"), mode: deliveryMode,
            ...(text(messageId, 256) ? { messageId } : {}) };
        }
        if (command.kind === "slash") {
          const beforeSwitch = modelRevision;
          slashExecution = dispatchSlash(session, parsedSlash, inputs, registration.activity, signal,
            () => !stopped && registration.activity === "idle" && interactions.pendingCount === 0 && activeCommands.size === 1, closeHost, secrets).then(async outcome => {
            if (parsedSlash.name === "model" && outcome.status === "completed" && !stopped) {
              const switched = publicModel(outcome.switchedModel);
              // A running turn can still report its previous model during readback.
              if (switched && beforeSwitch === modelRevision && registration.model !== switched) setRootModel(switched);
              void refreshRootModel(switched);
            }
            if (parsedSlash.name === "mode" && outcome.status === "completed") {
              if (outcome.mode) setRootMode(outcome.mode);
              if (outcome.modelChanged) void refreshRootModel();
            }
            if (parsedSlash.name === "user" && /^switch\s/i.test(parsedSlash.input) && outcome.status === "completed") {
              const switched = !/^Already signed in\b/i.test(outcome.output);
              const hadModels = switched && registration.models !== undefined;
              if (hadModels) delete registration.models;
              const beforeUser = JSON.stringify(registration.user);
              await refreshUser(true);
              if (hadModels && JSON.stringify(registration.user) === beforeUser) publishMetadata();
              failedMetadata.delete("model.getCurrent");
              void refreshRootModel();
            }
            return { ...resultFor(command, outcome.status), output: detailSnapshot(stripVTControlCharacters(outcome.output), secrets).text.slice(0, 8192) };
          });
          return await slashExecution;
        }
        await session.abort();
        return resultFor(command, "completed");
      }, modelDeadline === undefined ? undefined : Math.max(1, modelDeadline - Date.now()));
    } catch (error) {
      if (imageOperationPending) {
        // A delivery timeout does not release the SDK's outstanding image payload.
        imageHold = Buffer.byteLength(JSON.stringify(command.attachments));
        retainedImageBytes += imageHold;
      }
      result = error instanceof InputRejected
        ? resultFor(command, "rejected", describe(error))
        : command.model && !enteredPrompt
          ? resultFor(command, "rejected", "Could not confirm the selected model before delivery; no message was sent")
        : resultFor(command, "delivery_unknown", "Copilot delivery could not be confirmed; not automatically retried");
      if (deliveryMode) result.mode = deliveryMode;
      log(result.error);
    }
    try {
      await writeReceipt(directory, path, { version: 1, fingerprint, result }, false);
    } catch (error) {
      log(`Cannot persist command receipt: ${describe(error)}`);
      failStorage(command, signature, "delivery_unknown", "Delivery receipt could not be persisted; not automatically retried");
      return;
    }
    deliverResult(result);
    if (slashExecution && result.status === "delivery_unknown") {
      // Compaction can outlast the delivery deadline. Settle its original claim, never invoke it again.
      void slashExecution.then(async outcome => {
        if (stopped || storageFailures.has(command.id.toLowerCase())) return;
        try {
          await writeReceipt(directory, path, { version: 1, fingerprint, result: outcome }, false);
          deliverResult(outcome);
        } catch {
          log("Cannot persist late slash-command receipt; delivery remains unconfirmed");
          failStorage(command, signature, "delivery_unknown", "Delivery receipt could not be persisted; not automatically retried");
        }
      }, () => {});
    }
  }

  function receive(raw) {
    if (typeof raw !== "string") throw new Error("Invalid daemon frame");
    const inputBytes = Buffer.byteLength(raw);
    if (inputBytes > MAX_COMMAND_BYTES) throw new Error("Invalid daemon frame");
    let frame;
    try { frame = JSON.parse(raw); } catch { throw new Error("Invalid daemon JSON"); }
    if (!object(frame)) throw new Error("Invalid daemon message");
    if (frame.type === "registered") {
      if (ready || !text(frame.sessionId, 512) || (sessionId && sessionId !== frame.sessionId)) throw new Error("Invalid registered session");
      sessionId = frame.sessionId;
      ready = true;
      retryDelay = reconnectMinMs;
      clearTimeout(handshake);
      publishMetadata();
      for (const result of results.values()) send({ type: "result", result });
      flush();
    } else if (frame.type === "ack") {
      if (!ready || !text(frame.eventId, 128)) throw new Error("Invalid event acknowledgement");
      const entry = pending.get(frame.eventId);
      if (entry) {
        pendingBytes -= entry.bytes;
        pending.delete(frame.eventId);
        sent.delete(frame.eventId);
      }
      flush();
    } else if (frame.type === "interaction-read-request") {
      if (!ready || !uuid.test(frame.requestId) || frame.sessionId !== sessionId || frame.generation !== generation) throw new Error("Invalid interaction read target");
      const owner = socket;
      interactionReads.read(frame, result => { if (!stopped && ready && socket === owner) send(result); });
    } else if (frame.type === "session-inspection-request") {
      if (!ready || !uuid.test(frame.requestId) || frame.sessionId !== sessionId || frame.generation !== generation ||
          !inspectionReads.kinds.includes(frame.kind)) throw new Error("Invalid session inspection target");
      const owner = socket;
      inspectionReads.read(frame, result => { if (!stopped && ready && socket === owner) send(result); });
    } else if (frame.type === "command") {
      const command = frame.command;
      if (!ready || !object(command) || typeof command.id !== "string" || !uuid.test(command.id) ||
          !text(command.sessionId, 512) || !text(command.generation, 128)) throw new Error("Invalid command target or ID");
      const id = command.id.toLowerCase();
      let parsedSlash;
      try { parsedSlash = validateInput(command, inputs); }
      catch (error) {
        deliverResult(resultFor(command, "rejected", describe(error)), false);
        return;
      }
      const signature = createHash("sha256").update(JSON.stringify([command.sessionId, command.generation, command.kind, command.kind === "message" ? messageControlIdentity(command) : command.kind === "respond" ? responseIdentity(command) : command.text ?? null, command.mode ?? null, imageIdentity(command.attachments),
        command.model && [command.model.id, command.model.effort, command.model.tier, command.model.effort === null]])).digest("hex");
      if (activeCommands.has(id)) {
        if (activeCommands.get(id) !== signature) {
          deliverResult(resultFor(command, "rejected", "Command ID is already in flight with different input"), false);
        }
        return;
      }
      const control = command.kind === "interrupt" || command.kind === "respond" || (command.kind === "prompt" && !command.model && command.mode === "immediate" && pinnedPrompts === 0);
      const needsInputBudget = command.kind === "prompt" || command.kind === "slash" || command.kind === "message";
      if ((control ? controlCommands >= 8 : queuedCommands >= maxQueuedCommands) ||
          needsInputBudget && queuedInputBytes + retainedImageBytes + inputBytes > MAX_PENDING_INPUT_BYTES) {
        deliverResult(resultFor(command, "rejected", "Command queue capacity reached; no task was sent"), false);
        log("Command queue capacity reached; refusing additional commands");
        return;
      }
      if (!commandIds.has(id)) {
        if (commandIds.size >= maxCommands + (control ? 64 : 0)) {
          deliverResult(resultFor(command, "rejected", "Command queue/receipt capacity reached; no task was sent"), false);
          log("Command capacity reached; refusing new IDs");
          return;
        }
        commandIds.add(id);
      }
      if (control) controlCommands++;
      else queuedCommands++;
      if (command.model) pinnedPrompts++;
      const modelDeadline = command.model ? Date.now() + modelWaitMs : undefined;
      activeCommands.set(id, signature);
      queuedInputBytes += inputBytes;
      const work = (control ? Promise.resolve() : commandChain).then(() => handleCommand(command, signature, parsedSlash, modelDeadline)).catch((error) => {
        log(`Command failed closed: ${describe(error)}`);
        failStorage(command, signature, "delivery_unknown", "Command receipt could not be read; refusing to retry");
      }).finally(() => {
        if (control) controlCommands--;
        else queuedCommands--;
        if (command.model) pinnedPrompts--;
        activeCommands.delete(id);
        queuedInputBytes -= inputBytes;
      });
      if (!control) commandChain = work;
    } else if (frame.type === "error") {
      throw new Error(`Daemon rejected bridge traffic: ${typeof frame.error === "string" ? frame.error.slice(0, 1000) : "unknown error"}`);
    } else if (frame.type !== "heartbeat" || !ready) {
      throw new Error("Unexpected daemon message");
    }
  }

  function reconnect() {
    if (stopped || retry) return;
    retry = setTimeout(() => { retry = undefined; connect(); }, retryDelay + Math.floor(Math.random() * retryDelay * 0.2));
    retryDelay = Math.min(retryDelay * 2, reconnectMaxMs);
  }

  function connect() {
    if (stopped) return;
    ready = false;
    sent.clear();
    const current = new WebSocket(daemonUrl(config.daemon), ["abr", `abr-token.${config.daemon.token}`]);
    socket = current;
    let reported = false;
    handshake = setTimeout(() => {
      if (socket === current && !ready) {
        log(`Daemon registration timed out (no acknowledgement within ${handshakeMs}ms)`);
        current.close();
      }
    }, handshakeMs);
    current.addEventListener("open", () => {
      if (socket !== current || stopped) { current.close(); return; }
      lastReceived = Date.now();
      send({ type: "register", session: registration });
      heartbeat = setInterval(() => {
        if (!ready) return;
        if (Date.now() - lastReceived > heartbeatMs * 3) {
          log(`Daemon heartbeat timed out (no daemon message for ${Date.now() - lastReceived}ms)`);
          current.close();
          return;
        }
        send({ type: "heartbeat" });
        flush();
      }, heartbeatMs);
    });
    current.addEventListener("message", (event) => {
      if (socket !== current) return;
      lastReceived = Date.now();
      try { receive(event.data); } catch (error) {
        log(`Daemon protocol error: ${describe(error)}`);
        current.close(3008, "Invalid daemon message");
      }
    });
    current.addEventListener("error", () => {
      if (!reported && !stopped) log("Daemon WebSocket connection failed; reconnecting with backoff");
      reported = true;
    });
    current.addEventListener("close", (event) => {
      if (socket !== current) return;
      const registrationTimeout = !ready && event.code === 1008 && event.reason === "Registration required";
      ready = false;
      clearTimeout(handshake);
      clearInterval(heartbeat);
      const closure = `code ${event.code}, reason ${JSON.stringify(event.reason.slice(0, 123))}`;
      if ((event.code === 1008 && !registrationTimeout) || event.reason === "Replaced") {
        log(`Daemon closed this extension registration; bridge stopped (${closure})`);
        void stop();
      } else {
        if (!stopped) log(`Daemon connection closed; reconnecting with backoff (${closure})`);
        reconnect();
      }
    });
  }

  const unsubscribe = session.on((event) => {
    if (stopped) return;
    event = taskCompletionMessage(event);
    if (!object(event) || !object(event.data)) return;
    if (event.agentId !== undefined && (!text(event.agentId, 256) || !event.agentId.trim())) {
      log("Invalid sub-agent identifier; event omitted instead of attributing it to the root session");
      return;
    }
    const rootEvent = event.agentId === undefined && event.data.parentToolCallId === undefined;
    if (interactions.observe(event)) {
      if (rootEvent && event.data.resolvedByHook !== true) {
        activityRevision++;
        if (event.type.endsWith(".requested")) {
          foregroundIdle = false;
          setActivity(event.type === "permission.requested" ? "waiting_permission" : "waiting_input");
        } else if (event.type.endsWith(".completed") && ["waiting_input", "waiting_permission"].includes(registration.activity)) {
          foregroundIdle = false;
          setActivity(interactions.pendingRootActivity ?? "unknown");
          void refreshInteractionActivity();
        }
      }
    }
    if (event.type === "permission.requested" && event.data.resolvedByHook === true) return;
    if (["session.usage_info", "assistant.usage"].includes(event.type)) {
      if (!rootEvent) return;
      const reportedAt = typeof event.timestamp === "string" && Number.isFinite(Date.parse(event.timestamp))
        ? new Date(event.timestamp).toISOString() : new Date().toISOString();
      const validCount = value => Number.isSafeInteger(value) && value >= 0;
      if (event.type === "session.usage_info") {
        const { currentTokens, tokenLimit } = event.data;
        if (!validCount(currentTokens) || !validCount(tokenLimit) || tokenLimit === 0) {
          metadataWarning(event.type, "invalid context counters");
          return;
        }
        registration.usage.context = { currentTokens, tokenLimit, reportedAt };
      } else {
        const counts = {};
        for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]) {
          if (event.data[key] === undefined) continue;
          if (!validCount(event.data[key])) { metadataWarning(event.type, "invalid token counters"); return; }
          counts[key] = event.data[key];
        }
        const duration = event.data.duration;
        const durationMs = typeof duration === "number" && Number.isFinite(duration) && duration >= 0 && duration <= Number.MAX_SAFE_INTEGER ? duration : undefined;
        if (duration !== undefined && durationMs === undefined) metadataWarning(`${event.type}.duration`, "invalid request duration");
        if (!Object.keys(counts).length && durationMs === undefined) return;
        const model = publicModel(event.data.model);
        registration.usage.lastCall = { ...counts, ...(model ? { model } : {}), ...(durationMs === undefined ? {} : { durationMs }), reportedAt };
        const callInput = counts.inputTokens ?? ((counts.cacheReadTokens ?? 0) + (counts.cacheWriteTokens ?? 0));
        const callOutput = counts.outputTokens ?? 0;
        // A join in the middle of a reply can report lastCall, but not a whole-reply total.
        if (turnState && (callInput > 0 || callOutput > 0)) {
          turnState.inputTokens = Math.min(Number.MAX_SAFE_INTEGER, turnState.inputTokens + callInput);
          turnState.outputTokens = Math.min(Number.MAX_SAFE_INTEGER, turnState.outputTokens + callOutput);
          turnState.reportedAt = reportedAt;
          syncTurnUsage();
        }
      }
      publishMetadata();
      return;
    }
    if (rootEvent && event.type === "session.info" && event.data.infoType === "authentication") {
      void refreshUser(true);
      return;
    }
    if (rootEvent && event.type === "session.mode_changed") {
      setRootMode(event.data.newMode);
      return;
    }
    if (event.type === "assistant.idle") {
      if (rootEvent && interactions.pendingCount === 0) {
        activityRevision++;
        foregroundIdle = true;
        refreshBackgroundActivity();
      }
      return;
    }
    if (rootEvent && event.type === "session.background_tasks_changed") {
      if (foregroundIdle) {
        activityRevision++;
        refreshBackgroundActivity();
      }
      return;
    }
    const turnKey = rootEvent ? "" : event.agentId;
    if (event.type === "assistant.turn_start") {
      if (turnKey === undefined || !text(event.data.turnId, 256)) return;
      if (activeTurns.size >= 512) activeTurns.delete(activeTurns.keys().next().value);
      const model = publicModel(event.data.model) ?? (rootEvent ? registration.model : agentContexts.get(event.agentId)?.model);
      activeTurns.set(turnKey, { ...modelMetadata(model), turnId: event.data.turnId });
      if (rootEvent) {
        activityRevision++;
        foregroundIdle = false;
        registration.activity = "running";
        publishMetadata();
      }
      return;
    }
    if (event.type === "assistant.turn_end") {
      if (activeTurns.get(turnKey)?.turnId === event.data.turnId) activeTurns.delete(turnKey);
      return;
    }
    const data = eventData(event, secrets, true);
    if (data === undefined) return;
    if (event.data.parentToolCallId !== undefined) {
      if (!text(event.data.parentToolCallId, 256) || !event.data.parentToolCallId.trim()) {
        log("Invalid parent tool identifier; event omitted instead of attributing it to the root session");
        return;
      }
      data.parentToolCallId = event.data.parentToolCallId;
    }
    // The SDK stamps the subject child's ID here, even when the parent session emits the lifecycle event.
    if (["subagent.started", "subagent.configured", "session.model_change"].includes(event.type) && event.agentId !== undefined) {
      const context = { ...agentContexts.get(event.agentId) };
      for (const field of agentFields) if (data[field] !== undefined) context[field] = data[field];
      if (data.toolCallId !== undefined) context.parentToolCallId = data.toolCallId;
      const model = publicModel(event.type === "session.model_change" ? event.data.newModel : data.model);
      if (model) {
        delete context.modelName;
        Object.assign(context, modelMetadata(model));
      }
      if (!agentContexts.has(event.agentId) && agentContexts.size >= 512) {
        agentContexts.delete(agentContexts.keys().next().value);
        log("Sub-agent metadata buffer full; older agents may be displayed without names");
      }
      agentContexts.set(event.agentId, context);
    }
    const agentContext = agentContexts.get(event.agentId);
    if (agentContext) {
      const inherited = { ...agentContext };
      delete inherited.model;
      delete inherited.modelName;
      if (event.type.startsWith("subagent.")) delete inherited.parentToolCallId;
      Object.assign(data, { ...inherited, ...data });
    }
    if (event.type === "session.model_change") {
      const model = publicModel(event.data.newModel);
      if (rootEvent) {
        const tiered = registration.contextTier !== undefined || registration.models?.some(item => item.id === model && item.contextTiers?.length);
        setRootModel(model, event.data.reasoningEffort, Object.hasOwn(event.data, "reasoningEffort"), event.data.contextTier, true);
        if (ready && tiered && !Object.hasOwn(event.data, "contextTier")) void refreshRootModel(model);
        else if (ready && tiered) void refreshRootContext();
      }
      Object.assign(data, modelMetadata(model));
      for (const field of ["newModel", "previousModel"]) {
        const value = publicModel(data[field]);
        if (value) data[field] = value;
        else delete data[field];
      }
    }
    const senderEvent = ["user.message", "assistant.message", "tool.execution_start", "tool.execution_complete"].includes(event.type);
    if (senderEvent) {
      if (rootEvent && registration.user && (event.type !== "user.message" || isUserMessage(event))) data.user = { ...registration.user };
      const turn = turnKey === undefined ? undefined : activeTurns.get(turnKey);
      const fallback = event.type !== "user.message" && turn ? turn.model : rootEvent ? registration.model : agentContext?.model;
      const explicitModel = event.type === "user.message" ? undefined : publicModel(event.data.model);
      Object.assign(data, modelMetadata(explicitModel ?? fallback));
    } else if (data.model) Object.assign(data, modelMetadata(data.model));
    if (event.type === "tool.execution_start" || event.type === "tool.execution_complete") {
      const key = JSON.stringify([event.agentId ?? "", event.agentId === undefined ? event.data.parentToolCallId ?? "" : "", event.data.toolCallId]);
      if (event.type === "tool.execution_start") {
        data.startedAt = typeof event.timestamp === "string" && Number.isFinite(Date.parse(event.timestamp))
          ? new Date(event.timestamp).toISOString() : new Date().toISOString();
        if (toolContexts.size >= 512) {
          toolContexts.delete(toolContexts.keys().next().value);
          log("Tool context buffer full; an older tool may finish without its starting details");
        }
        toolContexts.set(key, { ...data });
      } else {
        const context = toolContexts.get(key);
        toolContexts.delete(key);
        if (context) {
          if (event.data.model === undefined) {
            delete data.model;
            delete data.modelName;
          }
          if (context.user) data.user = context.user;
          Object.assign(data, { ...context, ...data });
        }
        if (typeof data.toolName !== "string" && object(event.data.toolDescription)) {
          Object.assign(data, metadata(event.data.toolDescription, ["name"]));
          if (typeof data.name === "string") { data.toolName = data.name; delete data.name; }
        }
      }
      if (senderEvent) {
        delete data.modelName;
        Object.assign(data, modelMetadata(data.model));
      }
    }
    if (text(event.agentId, 256)) data.agentId = event.agentId;
    if (text(event.id, 128)) data.nativeEventId = event.id;
    if (rootEvent && event.type === "session.title_changed" && typeof data.title === "string") registration.title = data.title.slice(0, 512);
    const activities = {
      "user.message": "running", "tool.execution_start": "running", "permission.requested": "waiting_permission",
      "user_input.requested": "waiting_input", "session.idle": "idle", "session.error": "unknown",
    };
    if (rootEvent && activities[event.type]) {
      activityRevision++;
      foregroundIdle = event.type === "session.idle";
      if (foregroundIdle) backgroundReadAgain = false;
      registration.activity = activities[event.type];
      if (event.type === "session.error") void refreshActivity();
    }
    const timestamp = typeof event.timestamp === "string" && Number.isFinite(Date.parse(event.timestamp))
      ? new Date(event.timestamp).toISOString() : new Date().toISOString();
    let turnMetadataChanged = false;
    if (rootEvent) {
      if (event.type === "user.message" && isUserMessage(event)) {
        startTurn(timestamp);
        turnMetadataChanged = true;
      } else if (event.type === "tool.execution_start" && turnState) {
        turnState.toolCount = Math.min(Number.MAX_SAFE_INTEGER, turnState.toolCount + 1);
        const callKey = text(data.toolCallId, 256) ? data.toolCallId : `tool-${turnState.toolCount}`;
        const rawName = text(data.mcpToolName, 128) ? data.mcpToolName.trim()
          : text(data.toolName, 128) ? data.toolName.trim() : "";
        if (activeTurnTools.size >= 64) activeTurnTools.delete(activeTurnTools.keys().next().value);
        activeTurnTools.set(callKey, { index: turnState.toolCount, ...(rawName ? { name: rawName.slice(0, 128) } : {}) });
        turnState.reportedAt = timestamp;
        syncTurnUsage();
        turnMetadataChanged = true;
      } else if (event.type === "tool.execution_complete") {
        if (turnState) {
          const callKey = text(data.toolCallId, 256) ? data.toolCallId : undefined;
          if (callKey) activeTurnTools.delete(callKey);
          turnState.reportedAt = timestamp;
          syncTurnUsage();
          turnMetadataChanged = true;
        }
      } else if (event.type === "session.idle" || event.type === "session.shutdown") {
        turnMetadataChanged = clearTurn();
      } else if (event.type === "session.error" && turnState && activeTurnTools.size > 0) {
        activeTurnTools.clear();
        turnState.reportedAt = timestamp;
        syncTurnUsage();
        turnMetadataChanged = true;
      }
    }
    if (turnMetadataChanged) publishMetadata();
    enqueue(event.type, data, timestamp);
    if (rootEvent && event.type === "session.shutdown") void stop(false);
  });

  function stop(emitDetach = true) {
    if (closing) return closing;
    stopped = true;
    for (const controller of deadlines) controller.abort(new Error("Extension stopped before input acceptance was confirmed"));
    unsubscribe();
    interactionReads.close();
    inspectionReads.close();
    interactions.close();
    activeTurns.clear();
    clearTurn();
    clearTimeout(retry);
    clearTimeout(handshake);
    clearInterval(heartbeat);
    if (emitDetach) enqueue("bridge.detached", { reason: "extension_stop" });
    closing = new Promise((resolveStop) => {
      setTimeout(() => {
        ready = false;
        if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, "Extension stopped");
        resolveStop();
      }, shutdownGraceMs);
    });
    return closing;
  }

  connect();
  const initialModelRevision = modelRevision;
  const initialModeRevision = modeRevision;
  await Promise.all([
    refreshActivity(),
    refreshUser(),
    ...(typeof session.rpc?.mode?.get === "function" ? [readMetadata(session.rpc.mode, "get", "mode.get").then((current) => {
      if (modeRevision !== initialModeRevision || stopped) return;
      setRootMode(current);
    })] : []),
    readMetadata(session.rpc?.model, "getCurrent", "model.getCurrent").then((current) => {
      if (modelRevision !== initialModelRevision || stopped) return;
      const model = publicModel(current?.modelId) ?? publicModel(snapshot?.selectedModel);
      if (!model) metadataWarning("model.identity", "selected model not supplied");
      setRootModel(model, current?.reasoningEffort, true, current?.contextTier, true);
    }),
    readMetadata(session.rpc?.model, "list", "model.list").then((catalog) => {
      if (!Array.isArray(catalog?.list)) {
        metadataWarning("model.list", "model catalog not supplied");
        return;
      }
      acceptModels(projectInspection("models", catalog, secrets));
    }),
  ]);
  await refreshRootContext();
  return { generation, registration, stop };
}
