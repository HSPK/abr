import { createHash, randomUUID } from "node:crypto";
import { InputRejected } from "./input.mjs";
import { detailSnapshot, textSnapshot } from "./tool-details.mjs";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const string = (value, limit) => typeof value === "string" && value.length <= limit;
const identity = (kind, requestId, agentId) => JSON.stringify([kind, requestId, agentId ?? null]);
const LIMIT = 32768;
const MEMORY = 262144;
const SNAPSHOT_BYTES = 120 * 1024;
const stale = () => new InputRejected("Interaction is stale or already resolved; refresh pending requests");

// Inspect only a bounded JSON tree before copying or serializing SDK-controlled data.
function boundedCopy(value, maximum = LIMIT) {
  let remaining = maximum;
  let nodes = 0;
  const seen = new WeakSet();
  function copy(item, depth) {
    if (++nodes > 4096 || depth > 12 || remaining < 0) throw new RangeError();
    if (item === null || typeof item === "boolean") { remaining -= 5; return item; }
    if (typeof item === "number" && Number.isFinite(item)) { remaining -= 24; return item; }
    if (typeof item === "string") {
      remaining -= item.length + 2;
      if (remaining < 0) throw new RangeError();
      return item;
    }
    if (typeof item !== "object" || seen.has(item)) throw new RangeError();
    seen.add(item);
    if (Array.isArray(item)) {
      if (item.length > 128) throw new RangeError();
      remaining -= item.length + 2;
      return item.map(child => copy(child, depth + 1));
    }
    const result = Object.create(null);
    let count = 0;
    for (const key in item) {
      if (!Object.hasOwn(item, key) || item[key] === undefined) continue;
      if (++count > 128 || key.length > 256) throw new RangeError();
      remaining -= key.length + 4;
      result[key] = copy(item[key], depth + 1);
    }
    return result;
  }
  try {
    const result = copy(value, 0);
    if (remaining < 0) return undefined;
    return result;
  } catch { return undefined; }
}

function digest(value) {
  function canonical(item) {
    if (Array.isArray(item)) return item.map(canonical);
    if (!object(item)) return item;
    const result = Object.create(null);
    for (const key of Object.keys(item).sort()) result[key] = canonical(item[key]);
    return result;
  }
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function digestRaw(value) {
  const hash = createHash("sha256");
  let remaining = 512 * 1024;
  let nodes = 0;
  const seen = new WeakSet();
  const feed = chunk => {
    const text = String(chunk);
    if (remaining <= 0) return;
    const slice = text.length > remaining ? text.slice(0, remaining) : text;
    remaining -= slice.length;
    hash.update(slice);
  };
  function walk(item, depth) {
    if (remaining <= 0 || ++nodes > 16384 || depth > 16) { feed("[limit]"); return; }
    if (item === null || typeof item === "boolean" || typeof item === "number") { feed(JSON.stringify(item)); return; }
    if (typeof item === "string") { feed("s:"); feed(item.length); feed(":"); feed(item); return; }
    if (typeof item !== "object") { feed("?"); return; }
    if (seen.has(item)) { feed("[cycle]"); return; }
    seen.add(item);
    if (Array.isArray(item)) {
      feed("[");
      for (let i = 0; i < item.length && remaining > 0; i++) {
        if (i) feed(",");
        walk(item[i], depth + 1);
      }
      feed("]");
      return;
    }
    feed("{");
    const keys = Object.keys(item).sort();
    for (let i = 0; i < keys.length && remaining > 0; i++) {
      const key = keys[i];
      if (item[key] === undefined) continue;
      if (i) feed(",");
      feed(JSON.stringify(key));
      feed(":");
      walk(item[key], depth + 1);
    }
    feed("}");
  }
  walk(value, 0);
  return hash.digest("hex");
}

function unsupported() { throw new InputRejected("Unsupported or oversized interaction schema."); }
function keysOnly(value, allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) unsupported();
}

function options(schema, variant) {
  if (!object(schema)) unsupported();
  let result;
  if (Array.isArray(schema.enum)) {
    if (schema.type !== "string" || schema.enumNames !== undefined &&
        (!Array.isArray(schema.enumNames) || schema.enumNames.length !== schema.enum.length)) unsupported();
    result = schema.enum.map((value, i) => ({ value, label: schema.enumNames?.[i] ?? value }));
  } else {
    const entries = variant === "items" ? schema.anyOf : schema.oneOf;
    if (!Array.isArray(entries)) unsupported();
    result = entries.map(entry => {
      if (!object(entry)) unsupported();
      return { value: entry.const, label: entry.title };
    });
  }
  if (!result.length || result.length > 64 || result.some(entry =>
    !string(entry.value, 512) || !string(entry.label, 512)) ||
    new Set(result.map(entry => entry.value)).size !== result.length) unsupported();
  return result;
}

function validValue(field, value) {
  if (field.type === "boolean") return typeof value === "boolean";
  if (field.type === "number" || field.type === "integer") {
    return typeof value === "number" && Number.isFinite(value) &&
      (field.type !== "integer" || Number.isInteger(value)) &&
      (field.minimum === undefined || value >= field.minimum) &&
      (field.maximum === undefined || value <= field.maximum);
  }
  if (field.type === "multiselect") {
    return Array.isArray(value) && value.length <= 64 &&
      value.every(item => string(item, 512)) &&
      value.filter(item => !field.options.some(option => option.value === item)).length <= 1 &&
      new Set(value).size === value.length;
  }
  if (!string(value, 8192)) return false;
  const length = [...value].length;
  return (field.minLength === undefined || length >= field.minLength) &&
    (field.maxLength === undefined || length <= field.maxLength);
}

function normalizeFields(schema) {
  if (!object(schema) || (schema.type !== undefined && schema.type !== "object") || !object(schema.properties)) unsupported();
  const entries = Object.entries(schema.properties);
  if (entries.length > 32 || schema.required !== undefined &&
      (!Array.isArray(schema.required) || schema.required.length > 32 ||
       schema.required.some(name => !string(name, 128) || !Object.hasOwn(schema.properties, name)))) unsupported();
  return entries.map(([name, property]) => {
    if (!name || !string(name, 128) || !object(property)) unsupported();
    const field = { name, type: property.type, title: property.title ?? name, required: schema.required?.includes(name) ?? false };
    if (!string(field.title, 256) || property.description !== undefined && !string(property.description, 1024)) unsupported();
    if (property.description !== undefined) field.description = property.description;
    if (property.type === "string" && (property.enum !== undefined || property.oneOf !== undefined)) {
      field.type = "select";
      field.options = options(property);
    } else if (property.type === "array") {
      field.type = "multiselect";
      field.options = options(property.items, "items");
    } else if (property.type === "string") {
      for (const key of ["minLength", "maxLength"]) {
        if (property[key] !== undefined) {
          if (!Number.isInteger(property[key]) || property[key] < 0 || property[key] > 8192) unsupported();
          field[key] = property[key];
        }
      }
      if (field.minLength > field.maxLength) unsupported();
    } else if (property.type === "number" || property.type === "integer") {
      for (const key of ["minimum", "maximum"]) {
        if (property[key] !== undefined) {
          if (!Number.isFinite(property[key])) unsupported();
          field[key] = property[key];
        }
      }
      if (field.minimum > field.maximum) unsupported();
    } else if (property.type !== "boolean") unsupported();
    if (property.default !== undefined) {
      if (!validValue(field, property.default)) unsupported();
      field.default = property.default;
    }
    return field;
  });
}

export function createInteractions({ session, secrets = [], log = () => {}, onChange = () => {} }) {
  const permissions = session.rpc?.permissions;
  const ui = session.rpc?.ui;
  const permissionRead = typeof permissions?.pendingRequests === "function";
  const permissionWrite = typeof permissions?.handlePendingPermissionRequest === "function";
  const questionWrite = typeof ui?.handlePendingUserInput === "function";
  const formWrite = typeof ui?.handlePendingElicitation === "function";
  const supported = permissionRead || questionWrite || formWrite;
  const pending = new Map();
  const hookResolved = new Map();
  const settledPermissions = new Map();
  let hookOverflow = false;
  let settledOverflow = false;
  let permissionEntries = [];
  let permissionFlight;
  let closed = false;
  let overflow = false;
  let permissionOverflow = false;
  let bytes = 0;

  function notify() {
    if (!closed) {
      try { onChange(); } catch { log("Pending interaction change notification failed"); }
    }
  }

  function make(kind, requestId, agentId, raw, nonce = "") {
    const copied = boundedCopy(raw);
    const sourceHash = copied === undefined ? digestRaw(raw) : digest(copied);
    const publicRequest = {
      requestId, kind,
      fingerprint: digest([kind, requestId, agentId ?? null, nonce, copied ?? sourceHash]),
      title: kind === "permission" ? "Permission requested" : kind === "question" ? "Question" : "Information requested",
      message: "",
      ...(agentId === undefined ? {} : { agentId }),
      canRespond: kind === "permission" ? permissionRead && permissionWrite : kind === "question" ? questionWrite : formWrite,
    };
    const reason = message => {
      publicRequest.canRespond = false;
      publicRequest.localReason = message;
    };
    const text = (value, limit) => {
      if (typeof value !== "string") return "";
      const clean = textSnapshot(value, secrets, limit);
      if (clean.truncated) publicRequest.truncated = true;
      if (clean.redacted) publicRequest.redacted = true;
      return clean.text;
    };
    if (!publicRequest.canRespond) reason("This SDK does not support responding to this request.");
    if (copied === undefined) publicRequest.truncated = true;
    if (kind === "permission") {
      const detail = detailSnapshot(copied ?? raw, secrets,
        { limit: 32768, maxDepth: 12, maxItems: 128 });
      publicRequest.details = text(detail.text, 32768);
      publicRequest.message = "Allow this operation once, or deny it.";
      if (detail.truncated) publicRequest.truncated = true;
      if (detail.redacted) publicRequest.redacted = true;
      if (!object(raw) || !string(raw.kind, 128)) reason("Invalid permission request.");
    } else if (kind === "question") {
      publicRequest.message = text(raw?.question, 8192);
      if (typeof raw?.question !== "string" || !raw.question.trim() ||
          raw.allowFreeform !== undefined && typeof raw.allowFreeform !== "boolean") reason("Invalid question.");
      const source = copied ?? raw;
      if (object(source)) {
        if (source.choices !== undefined && (!Array.isArray(source.choices) || source.choices.length > 64 ||
            source.choices.some(choice => !string(choice, 512)))) reason("Unsupported question choices.");
        else {
          if (source.choices) publicRequest.choices = source.choices.map(choice => text(choice, 512));
          publicRequest.allowFreeform = source.allowFreeform ?? !source.choices?.length;
          if (publicRequest.allowFreeform === false && !publicRequest.choices?.length) reason("Question has no answer options.");
        }
      }
    } else {
      publicRequest.message = text(raw?.message, 8192);
      if (typeof raw?.message !== "string") reason("Invalid form message.");
      const source = copied ?? raw;
      const schema = copied ? copied.requestedSchema : boundedCopy(raw?.requestedSchema);
      if (object(source)) {
        try {
          if (source.mode !== undefined && source.mode !== "form" || source.url !== undefined) unsupported();
          const fields = normalizeFields(schema);
          publicRequest.allowFreeform = true;
          publicRequest.fields = fields.map(field => ({
            ...field, name: text(field.name, 128), title: text(field.title, 256),
            ...(field.description === undefined ? {} : { description: text(field.description, 1024) }),
            ...(field.options === undefined ? {} : { options: field.options.map(option => ({ value: text(option.value, 512), label: text(option.label, 512) })) }),
            ...(field.default === undefined ? {} : { default: typeof field.default === "string" ? text(field.default, 8192) :
              Array.isArray(field.default) ? field.default.map(value => text(value, 512)) : field.default }),
          }));
        } catch { reason("Unsupported or oversized form schema."); }
      }
    }
    return {
      publicRequest,
      root: agentId === undefined && raw?.parentToolCallId === undefined,
      sourceHash,
    };
  }

  function remove(key, expected) {
    const current = pending.get(key);
    if (current && (expected === undefined || current === expected)) {
      bytes -= current.size;
      pending.delete(key);
    }
  }

  function blockHookResolved(entry) {
    const request = entry.publicRequest;
    const blocked = hookOverflow || [...hookResolved.values()].some(marker =>
      marker.requestId === request.requestId && (request.agentId === undefined || marker.agentId === request.agentId));
    if (blocked && !entry.hookBlocked) {
      entry.hookBlocked = true;
      request.fingerprint = digest([request.fingerprint, "resolved-by-hook"]);
      request.canRespond = false;
      request.localReason = "This permission was resolved by a hook, or cannot be safely distinguished from a hook-resolved request.";
    }
  }

  function observePermission(event) {
    if (!closed && event.type === "permission.completed" && string(event.data?.requestId, 256) &&
        (event.agentId === undefined || string(event.agentId, 256))) {
      const marker = hookResolved.get(identity("permission", event.data.requestId, event.agentId));
      if (marker) marker.completed = true;
    }
    if (!closed && event.type === "permission.requested" && event.data?.resolvedByHook === true) {
      const before = pendingSignature();
      const requestId = event.data.requestId;
      const agentId = event.agentId;
      if (!string(requestId, 256) || !requestId || agentId !== undefined && !string(agentId, 256)) hookOverflow = true;
      else {
        const key = identity("permission", requestId, agentId);
        if (hookResolved.size >= 64 && !hookResolved.has(key)) hookOverflow = true;
        else hookResolved.set(key, { requestId, agentId });
      }
      for (const entry of permissionEntries) blockHookResolved(entry);
      if (pendingSignature() !== before) notify();
    }
    return true;
  }

  function observe(event) {
    if (event?.type === "permission.requested" || event?.type === "permission.completed") return observePermission(event);
    const kind = event?.type?.startsWith("user_input.") ? "question" :
      event?.type?.startsWith("elicitation.") ? "form" : undefined;
    if (!kind || !["user_input.requested", "user_input.completed", "elicitation.requested", "elicitation.completed"].includes(event.type)) return false;
    if (closed) return true;
    const data = event.data;
    const agentId = event.agentId;
    if (!object(data) || !string(data.requestId, 256) || !data.requestId ||
        agentId !== undefined && (!string(agentId, 256) || !agentId)) {
      overflow = true;
      return true;
    }
    const before = pendingSignature();
    const key = identity(kind, data.requestId, agentId);
    if (event.type.endsWith(".completed")) {
      remove(key);
    } else {
      const previous = pending.get(key);
      const entry = make(kind, data.requestId, agentId, data, randomUUID());
      if (previous?.sourceHash && previous.sourceHash === entry.sourceHash) return true;
      remove(key);
      entry.size = JSON.stringify(entry.publicRequest).length + 256;
      while (pending.size >= 32 || bytes + entry.size > MEMORY) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
        overflow = true;
      }
      pending.set(key, entry);
      bytes += entry.size;
    }
    if (pendingSignature() !== before) notify();
    return true;
  }

  function hydratePermissions() {
    if (!permissionRead || closed) return Promise.resolve();
    if (permissionFlight) return permissionFlight;
    permissionFlight = (async () => {
      const result = await permissions.pendingRequests();
      if (closed) return;
      if (!Array.isArray(result?.items)) throw new Error("Invalid pending permission response from Copilot");
      if (result.items.length === 0) settledOverflow = false;
      // Completion notifications alone cannot release tombstones while the native list lags.
      if (result.items.length <= 32) {
        for (const [key, marker] of hookResolved) {
          if (marker.completed && !result.items.some(item => item?.requestId === marker.requestId)) hookResolved.delete(key);
        }
        for (const [fingerprint, marker] of settledPermissions) {
          if (!result.items.some(item => item?.requestId === marker.requestId &&
              (item.agentId === undefined || item.agentId === marker.agentId))) settledPermissions.delete(fingerprint);
        }
      }
      const next = [];
      let total = 0;
      permissionOverflow = result.items.length > 32;
      for (let i = 0; i < Math.min(result.items.length, 32); i++) {
        const item = result.items[i];
        if (!object(item) || !string(item.requestId, 256) || !item.requestId ||
            item.agentId !== undefined && !string(item.agentId, 256)) { permissionOverflow = true; continue; }
        const entry = make("permission", item.requestId, item.agentId, item.request);
        if (settledPermissions.has(entry.publicRequest.fingerprint)) continue;
        blockHookResolved(entry);
        if (settledOverflow) {
          entry.publicRequest.fingerprint = digest([entry.publicRequest.fingerprint, "settled-limit"]);
          entry.publicRequest.canRespond = false;
          entry.publicRequest.localReason = "Settled permission tracking reached its safety limit.";
        }
        total += JSON.stringify(entry.publicRequest).length + 256;
        if (total > MEMORY) { permissionOverflow = true; break; }
        next.push(entry);
      }
      const before = pendingSignature();
      permissionEntries = next;
      if (pendingSignature() !== before) notify();
    })().finally(() => { permissionFlight = undefined; });
    return permissionFlight;
  }

  function currentEntries() { return [...permissionEntries, ...pending.values()]; }
  function pendingSignature() {
    return currentEntries().map(entry => entry.publicRequest.fingerprint).sort().join(":");
  }

  async function snapshot() {
    await hydratePermissions();
    const entries = currentEntries();
    const requests = [];
    let byteLength = 2048;
    let omitted = false;
    for (const entry of entries) {
      if (requests.length === 16) { omitted = true; break; }
      const request = entry.publicRequest;
      const ambiguous = entries.some(other => other !== entry && other.publicRequest.kind === request.kind && other.publicRequest.requestId === request.requestId);
      const projected = ambiguous ? { ...request, canRespond: false, localReason: "Request identity is ambiguous." } : request;
      const size = Buffer.byteLength(JSON.stringify(projected), "utf8") + 1;
      if (byteLength + size > SNAPSHOT_BYTES) { omitted = true; continue; }
      byteLength += size;
      requests.push(structuredClone(projected));
    }
    return {
      requests, incomplete: true,
      note: `${overflow || permissionOverflow || hookOverflow || settledOverflow || omitted ? "Some pending requests exceed bridge limits. " : ""}Questions and forms are available only when observed by this extension; requests predating extension startup cannot be recovered.${permissionRead ? "" : " Permission listing is unavailable in this SDK."}`,
    };
  }

  async function respond(command) {
    if (closed) throw stale();
    const copied = boundedCopy(command?.response);
    if (!object(copied) || JSON.stringify(copied).length > LIMIT || !string(command?.requestId, 256) ||
        !string(command?.requestFingerprint, 64)) throw new InputRejected("Invalid interaction response");
    const action = copied.action;
    const kind = ["allow_once", "deny"].includes(action) ? "permission" :
      action === "answer" ? "question" : ["submit", "decline", "cancel"].includes(action) ? "form" : undefined;
    if (!kind) throw new InputRejected("Unsupported interaction response");
    if (kind === "permission") {
      // An existing read may predate the user's decision. Await it, then request a fresh check.
      if (permissionFlight) await permissionFlight;
      await hydratePermissions();
      if (settledOverflow) throw new InputRejected("Settled permission tracking reached its safety limit.");
    }
    if (closed) throw stale();
    const matches = currentEntries().filter(entry => entry.publicRequest.kind === kind && entry.publicRequest.requestId === command.requestId);
    if (matches.length !== 1) throw stale();
    const entry = matches[0];
    const request = entry.publicRequest;
    if (request.fingerprint !== command.requestFingerprint) throw stale();
    if (!request.canRespond) throw new InputRejected(request.localReason ?? "This request cannot be answered.");
    let operation;
    if (kind === "permission") {
      keysOnly(copied, ["action"]);
      operation = () => permissions.handlePendingPermissionRequest({
        requestId: request.requestId, result: { kind: action === "allow_once" ? "approve-once" : "reject" },
      });
    } else if (kind === "question") {
      keysOnly(copied, ["action", "answer", "wasFreeform"]);
      if (!string(copied.answer, 8192) || !copied.answer.trim() || typeof copied.wasFreeform !== "boolean" ||
          (copied.wasFreeform ? !request.allowFreeform : !request.choices?.includes(copied.answer))) throw new InputRejected("Answer must match an offered choice or permitted freeform input");
      operation = () => ui.handlePendingUserInput({
        requestId: request.requestId, response: { answer: copied.answer, wasFreeform: copied.wasFreeform },
      });
    } else {
      keysOnly(copied, action === "submit" ? ["action", "values"] : ["action"]);
      if (action === "submit") {
        if (!object(copied.values) || Object.keys(copied.values).length > 32 ||
            Object.keys(copied.values).some(name => !request.fields.some(field => field.name === name)) ||
            request.fields.some(field => Object.hasOwn(copied.values, field.name) ?
              !validValue(field, copied.values[field.name]) : field.required)) throw new InputRejected("Form values do not satisfy the requested fields");
      }
      operation = () => ui.handlePendingElicitation({
        requestId: request.requestId,
        result: { action: action === "submit" ? "accept" : action, ...(action === "submit" ? { content: copied.values } : {}) },
      });
    }
    const result = await operation();
    if (result?.success !== true && result?.success !== false) throw new Error("Copilot did not confirm the interaction response");
    const before = pendingSignature();
    if (kind === "permission") {
      if (settledPermissions.size >= 64 && !settledPermissions.has(request.fingerprint)) settledOverflow = true;
      else settledPermissions.set(request.fingerprint, { requestId: request.requestId, agentId: request.agentId });
      permissionEntries = permissionEntries.filter(item => item !== entry);
    }
    else remove(identity(kind, request.requestId, request.agentId), entry);
    if (pendingSignature() !== before) notify();
    if (!result.success) throw stale();
    return { status: "completed" };
  }

  function close() {
    closed = true;
    pending.clear();
    hookResolved.clear();
    settledPermissions.clear();
    permissionEntries = [];
    bytes = 0;
  }
  return {
    supported,
    get pendingCount() { return pending.size + permissionEntries.length; },
    get pendingRootActivity() {
      const roots = currentEntries().filter(entry => entry.root);
      if (roots.some(entry => entry.publicRequest.kind === "permission")) return "waiting_permission";
      if (roots.length) return "waiting_input";
    },
    observe, snapshot, respond, close,
  };
}
