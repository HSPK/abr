import { createInteractionReads } from "./interaction-reads.mjs";
import { detailSnapshot } from "./tool-details.mjs";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { projectEnvironment } from "./environment-inspection.mjs";
import { projectContext } from "./context-inspection.mjs";
import { modelReasoningOptions, modelContextOptions, projectAccountOption } from "./input.mjs";
import { readMessageControls, projectMessageControls } from "./message-controls.mjs";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const kinds = ["todos", "schedules", "tasks", "quota", "mcp", "lsp", "skills", "context", "models", "messages", "accounts"];

export function backgroundTaskState(task) {
  switch (task?.status) {
    case "running": return "running";
    case "idle": return "idle"; // A resumable task waiting for more input is not executing.
    case "completed": case "failed": case "cancelled": return "settled";
    default: return "unknown";
  }
}

export function projectInspection(kind, value, secrets = []) {
  let shortened = false;
  const clean = (value, limit) => {
    if (typeof value !== "string") return undefined;
    const snapshot = detailSnapshot(value, secrets, { limit });
    shortened ||= snapshot.truncated;
    return snapshot.text.slice(0, limit);
  };
  const fields = (source, spec) => Object.fromEntries(Object.entries(spec).flatMap(([key, limit]) => {
    const value = clean(source[key], limit);
    return value === undefined ? [] : [[key, value]];
  }));
  if (kind !== "accounts" && !object(value)) throw new Error("Missing SDK snapshot");
  if (kind === "messages") return projectMessageControls(value, secrets);
  let rows, total, plan, notice, context;
  if (kind === "accounts") {
    if (!Array.isArray(value)) throw new Error("Missing accounts list");
    total = value.length;
    rows = [];
    for (const item of value) {
      const row = projectAccountOption(item, clean);
      if (row) rows.push(row);
      if (rows.length === 64) break;
    }
  } else if (kind === "models") {
    if (!Array.isArray(value.list)) throw new Error("Missing model catalog");
    total = value.list.length;
    const models = new Map();
    for (const source of value.list.slice(0, 256)) {
      if (!object(source) || typeof source.id !== "string" || !/^[^\s\u0000-\u001f\u007f]{1,512}$/u.test(source.id)) continue;
      const id = clean(source.id, 512);
      if (id !== source.id) continue;
      const name = clean(source.name, 512)?.trim() || id;
      models.set(id, { id, name, ...modelReasoningOptions(source), ...modelContextOptions(source),
        ...(typeof source.capabilities?.supports?.vision === "boolean" ? { supportsImages: source.capabilities.supports.vision } : {}) });
    }
    rows = [...models.values()].slice(0, 128);
  } else if (kind === "context") {
    context = projectContext(value, clean);
    ({ rows, total } = context);
  } else if (["mcp", "lsp", "skills"].includes(kind)) {
    const projected = projectEnvironment(kind, value, clean, fields);
    ({ rows, total, notice } = projected);
    shortened ||= projected.truncated === true;
  } else if (kind === "quota") {
    if (!object(value.snapshots)) throw new Error("Missing quota snapshot");
    const entries = Object.entries(value.snapshots);
    total = entries.length;
    plan = clean(value.planTier, 64);
    rows = entries.slice(0, 16).flatMap(([key, source]) => {
      if (!object(source) || !key || key.length > 128) return [];
      const row = { id: clean(key, 128) };
      for (const [from, to] of [["entitlementRequests", "limit"], ["usedRequests", "used"], ["overage", "overage"], ["remainingPercentage", "remainingPercentage"], ["resetDateEpochMs", "resetAt"]]) {
        const number = source[from];
        if (typeof number === "number" && Number.isFinite(number) && (from === "remainingPercentage" || number >= 0) &&
            (from !== "resetDateEpochMs" || number <= 8640000000000000)) row[to] = number;
      }
      if (typeof source.isUnlimitedEntitlement === "boolean") row.unlimited = source.isUnlimitedEntitlement;
      if (typeof source.resetDateEstimated === "boolean") row.resetEstimated = source.resetDateEstimated;
      return [row];
    });
    const compatibility = new Set();
    const providers = Array.isArray(value.providerQuotas) ? value.providerQuotas : [];
    const providerRows = providers.slice(0, 16).flatMap(source => {
      if (!object(source) || typeof source.quotaId !== "string" || source.quotaId.length > 128 || !object(source.provider) ||
          typeof source.provider.id !== "string" || source.provider.id.length > 512) return [];
      const row = {
        id: createHash("sha256").update(JSON.stringify([source.provider.id, source.quotaId, source.observationKind])).digest("hex"),
        label: clean(`${clean(source.provider.label, 128) ?? clean(source.provider.kind, 64) ?? "Provider"} · ${source.quotaId}`, 256),
        ...fields(source, { unit: 64, quantityKind: 64, observedAt: 128 }),
      };
      for (const [from, to] of [["accessState", "access"], ["capacityState", "capacity"], ["acquisitionStatus", "acquisition"], ["observationKind", "observation"]]) {
        if (typeof source[from] === "string") row[to] = clean(source[from], 64);
      }
      if (typeof source.compatibilityKey === "string") compatibility.add(source.compatibilityKey);
      if (!["failed", "unavailable"].includes(source.acquisitionStatus)) {
        if (Number.isFinite(source.availableQuantity)) row.available = source.availableQuantity;
        const budget = source.budgetMetadata;
        if (source.quantityKind === "authoritative_budget" && object(budget)) {
          for (const [from, to] of [["entitlement", "limit"], ["consumed", "used"], ["overage", "overage"], ["remainingPercentage", "remainingPercentage"], ["resetAtEpochMs", "resetAt"]]) {
            const number = budget[from];
            if (typeof number === "number" && Number.isFinite(number) && (from === "remainingPercentage" || number >= 0) &&
                (from !== "resetAtEpochMs" || number <= 8640000000000000)) row[to] = number;
          }
          if (typeof budget.unlimited === "boolean") row.unlimited = budget.unlimited;
          if (typeof budget.resetEstimated === "boolean") row.resetEstimated = budget.resetEstimated;
        }
        const monthly = source.monthlyUsage;
        if (object(monthly)) {
          row.monthlyState = clean(monthly.state, 64);
          row.monthlyUnit = clean(monthly.unit, 64);
          if (monthly.state === "available" && Number.isFinite(monthly.consumedQuantity) && monthly.consumedQuantity >= 0) row.monthlyUsed = monthly.consumedQuantity;
        }
      }
      return [row];
    });
    total += providers.length - entries.filter(([key]) => compatibility.has(key)).length;
    rows = [...providerRows, ...rows.filter(row => !compatibility.has(row.id))].slice(0, 16);
  } else {
    const source = kind === "todos" ? value.rows : kind === "schedules" ? value.entries : value.tasks;
    if (!Array.isArray(source)) throw new Error("Missing SDK entries");
    total = source.length;
    const topDeps = new Map();
    if (kind === "todos") {
      const rawDeps = Array.isArray(value.deps) ? value.deps : Array.isArray(value.dependencies) ? value.dependencies : [];
      for (const edge of rawDeps) {
        if (!object(edge)) continue;
        const todoId = clean(edge.todo_id ?? edge.todoId, 256);
        const dependsOn = clean(edge.depends_on ?? edge.dependsOn, 256);
        if (!todoId || !dependsOn || todoId === dependsOn) continue;
        let list = topDeps.get(todoId);
        if (!list) { list = []; topDeps.set(todoId, list); }
        if (list.length < 32 && !list.includes(dependsOn)) list.push(dependsOn);
      }
    }
    let selected;
    if (kind === "todos" && source.length <= 128) {
      selected = [];
      for (const item of source) {
        if (!object(item)) { shortened = true; continue; }
        selected.push(item);
      }
    } else {
      const candidates = [];
      const inactive = [];
      const settled = [];
      for (const item of source) {
        if (!object(item)) { shortened = true; continue; }
        const state = kind === "tasks" ? backgroundTaskState(item) : kind === "todos" && item.status === "done" ? "settled" : "running";
        const target = state === "running" ? candidates : state === "settled" ? settled : inactive;
        if (target.length < 128) target.push(item);
        else { if (target === settled) { target.shift(); target.push(item); } shortened = true; }
      }
      selected = [...candidates, ...inactive, ...settled].slice(0, 128);
    }
    rows = selected.flatMap(item => {
      if (kind === "todos") {
        const row = fields(item, { id: 256, title: 256, description: 2048, status: 64, createdAt: 128 });
        const raw = Array.isArray(item.dependsOn) ? item.dependsOn : Array.isArray(item.dependencies) ? item.dependencies : Array.isArray(item.deps) ? item.deps : [];
        const deps = [];
        for (const entry of [...raw, ...(row.id ? (topDeps.get(row.id) ?? []) : [])]) {
          const dep = clean(entry, 256);
          if (dep && dep !== row.id && deps.length < 32 && !deps.includes(dep)) deps.push(dep);
        }
        return [deps.length ? { ...row, dependsOn: deps } : row];
      }
      if (kind === "schedules") {
        if (!Number.isSafeInteger(item.id) || item.id < 0 || typeof item.prompt !== "string" || typeof item.recurring !== "boolean") return [];
        return [{ id: item.id, prompt: clean(item.prompt, 2048), recurring: item.recurring,
          ...fields(item, { displayPrompt: 256, cron: 128, tz: 128, nextRunAt: 128 }),
          ...(typeof item.selfPaced === "boolean" ? { selfPaced: item.selfPaced } : {}),
          ...(Number.isFinite(item.intervalMs) && item.intervalMs >= 0 ? { intervalMs: item.intervalMs } : {}) }];
      }
      if (!["agent", "shell", "client"].includes(item.type) || typeof item.id !== "string" || !item.id || item.id.length > 256) return [];
      return [{ id: item.id, type: item.type, status: clean(item.status, 64) ?? "unknown",
        ...fields(item, { displayName: 256, description: 1024, startedAt: 128, completedAt: 128, agentType: 128,
          model: 128, resolvedModel: 128, executionMode: 32 }) }];
    });
  }
  const snapshot = { ...context, kind, total, truncated: shortened || rows.length < total, rows, ...(plan ? { plan } : {}), ...(notice ? { notice } : {}) };
  let bytes = Buffer.byteLength(JSON.stringify(snapshot));
  while (bytes > 96 * 1024 && rows.length) {
    const row = rows.pop();
    // JSON's false -> true transition removes one byte, alongside the row and its comma.
    bytes -= Buffer.byteLength(JSON.stringify(row)) + Number(rows.length > 0) + Number(!snapshot.truncated);
    snapshot.truncated = true;
  }
  return snapshot;
}

async function readShellDetail(tasks, target, secrets) {
  const current = async () => {
    const matches = (await tasks.list()).tasks.filter(item => item?.id === target.id);
    if (matches.length !== 1 || matches[0].type !== "shell" || matches[0].startedAt !== target.startedAt) {
      throw new Error("Shell task changed");
    }
    return matches[0];
  };
  const task = await current();
  const detail = { id: task.id, startedAt: task.startedAt };
  const snapshot = text => detailSnapshot(text, secrets, { limit: 8192 });
  if (typeof task.command === "string") detail.command = snapshot(task.command);
  if (typeof tasks.getProgress === "function") {
    const { progress } = await tasks.getProgress({ id: task.id }).catch(() => ({}));
    if (progress?.type === "shell" && typeof progress.recentOutput === "string") {
      detail.output = snapshot(stripVTControlCharacters(progress.recentOutput));
      detail.outputSource = "recent";
    }
  }
  if (!detail.output?.text && task.attachmentMode === "detached" && typeof tasks.readOutput === "function") {
    const page = await tasks.readOutput({ id: task.id, waitMs: 0 }).catch(() => null);
    if (typeof page?.text === "string") {
      detail.output = snapshot(stripVTControlCharacters(page.text));
      detail.output.truncated ||= !page.exit;
      detail.outputSource = "log";
    }
  }
  // The progress RPC accepts only an ID, which a later command can reuse.
  if (detail.output) await current();
  return { kind: "tasks", rows: [], total: 0, truncated: Boolean(detail.command?.truncated || detail.output?.truncated), detail };
}

export function createInspectionReads(session, secrets = [], timeoutMs = 3000, onSnapshot = () => {}) {
  const rpc = session.rpc;
  const readers = {
    accounts: typeof rpc?.accounts?.list === "function" ? () => rpc.accounts.list() : undefined,
    messages: typeof rpc?.queue?.pendingItems === "function" ? () => readMessageControls(session) : undefined,
    todos: typeof rpc?.plan?.readSqlTodos === "function" ? () => rpc.plan.readSqlTodos() : undefined,
    schedules: typeof rpc?.schedule?.list === "function" ? () => rpc.schedule.list() : undefined,
    tasks: typeof rpc?.tasks?.list === "function" ? () => rpc.tasks.list() : undefined,
    quota: typeof rpc?.quota?.get === "function" ? () => rpc.quota.get() : undefined,
    mcp: typeof rpc?.mcp?.listConfigured === "function" ? () => rpc.mcp.listConfigured() : undefined,
    lsp: typeof rpc?.lsp?.list === "function" ? () => rpc.lsp.list({}) : undefined,
    skills: typeof rpc?.skills?.list === "function" ? () => rpc.skills.list() : undefined,
    context: typeof rpc?.metadata?.getContextAttribution === "function" ? () => rpc.metadata.getContextAttribution() : undefined,
    models: typeof rpc?.model?.list === "function" ? () => rpc.model.list() : undefined,
  };
  const available = kinds.filter(kind => readers[kind]);
  const batches = new Map(available.map(kind => [kind,
    createInteractionReads(async () => projectInspection(kind, await readers[kind](), secrets), { timeoutMs })]));
  const shells = new Map();
  return {
    kinds: available,
    read(frame, reply) {
      let batch = batches.get(frame.kind);
      if (batch && frame.shell) {
        const target = frame.shell;
        if (frame.kind !== "tasks" || typeof target.id !== "string" || !target.id || target.id.length > 256) {
          reply({ ...frame, type: "session-inspection-result", status: "error", httpStatus: 409, error: "Invalid shell task" });
          return;
        }
        const key = JSON.stringify([target.id, target.startedAt]);
        batch = shells.get(key);
        if (!batch) {
          if (shells.size >= 8) {
            reply({ ...frame, type: "session-inspection-result", status: "error", httpStatus: 429, error: "Too many shell reads" });
            return;
          }
          batch = createInteractionReads(() => readShellDetail(rpc.tasks, target, secrets).finally(() => shells.delete(key)), { timeoutMs });
          shells.set(key, batch);
        }
      }
      if (!batch) {
        reply({ ...frame, type: "session-inspection-result", status: "error", httpStatus: 409, error: "This SDK does not expose the requested data" });
        return;
      }
      batch.read({ ...frame, type: "interaction-read-request" }, result => {
        if (result.status === "ok") onSnapshot(result.snapshot);
        reply({ ...result, type: "session-inspection-result", kind: frame.kind, ...(frame.shell ? { shell: frame.shell } : {}),
          ...(result.status === "error" ? { error: "Session data is unavailable" } : {}) });
      });
    },
    close() {
      for (const batch of batches.values()) batch.close();
      for (const batch of shells.values()) batch.close();
      shells.clear();
      batches.clear();
    },
  };
}
