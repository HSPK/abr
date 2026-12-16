import type { FocusDoc, FocusMemoryItem, FocusOperation, FocusPreferences, FocusPropose, FocusProposal, FocusTask, FocusWorkItem, FocusWorkItemInput } from "../protocol/focus-protocol.js";

export class FocusError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 429 | 503, message: string) { super(message); }
}
export function conflict(message: string): never { throw new FocusError(409, message); }
export function defaultPreferences(): FocusPreferences {
  return { autoApply: true, autoSync: true, language: "", guidance: "" };
}
export function emptyFocus(): FocusDoc {
  return { revision: 0, tasks: [], links: [], proposals: [], comments: [],
    preferences: defaultPreferences(), memory: [],
    coordinator: { enabled: false, syncing: false, pendingHumanChanges: [], sessionCursors: {} } };
}
export function normalizeFocus(raw: Partial<FocusDoc>): FocusDoc {
  const base = emptyFocus();
  return {
    ...base,
    ...raw,
    tasks: Array.isArray(raw.tasks) ? raw.tasks.map(t => ({ ...t, items: Array.isArray(t.items) ? t.items : [] })) : [],
    preferences: { ...base.preferences, ...(raw.preferences ?? {}) },
    memory: Array.isArray(raw.memory) ? raw.memory : [],
    coordinator: { ...base.coordinator, ...(raw.coordinator ?? {}) },
  };
}
function task(doc: FocusDoc, id: string) {
  return doc.tasks.find(t => t.id === id) ?? conflict("Task no longer exists.");
}
function unused(rows: { id: string }[], id: string) {
  if (rows.some(row => row.id === id)) conflict("Focus item ID already exists.");
}
function humanChange(doc: FocusDoc, kind: string, taskId: string | undefined, fields: string[], summary: string) {
  const recent = doc.coordinator.pendingHumanChanges;
  recent.push({ revision: doc.revision, kind, taskId, fields, summary: summary.slice(0, 256) });
  if (recent.length > 128) recent.shift();
}
function stale(doc: FocusDoc, now: string, overlaps: (p: FocusProposal) => boolean) {
  for (const p of doc.proposals) if (p.state === "pending" && p.baseRevision < doc.revision && overlaps(p)) {
    p.state = "stale"; p.resolvedAt = now;
  }
}
function sameWorkItem(a: FocusWorkItem, b: FocusWorkItemInput) {
  return a.id === b.id && a.title === b.title && a.status === (b.status ?? "todo") &&
    a.note === (b.note ?? "") && (a.sessionId ?? undefined) === (b.sessionId ?? undefined);
}
function normalizeWorkItems(existing: FocusWorkItem[], next: FocusWorkItemInput[], now: string): FocusWorkItem[] {
  const prevById = new Map(existing.map(item => [item.id, item]));
  return next.map(item => {
    const prev = prevById.get(item.id);
    const updatedAt = prev && sameWorkItem(prev, item) ? prev.updatedAt : now;
    return {
      id: item.id,
      title: item.title,
      status: item.status ?? "todo",
      note: item.note ?? "",
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      updatedAt,
    };
  });
}
function itemsChanged(prev: FocusWorkItem[], next: FocusWorkItemInput[]) {
  return prev.length !== next.length || prev.some((item, i) => !sameWorkItem(item, next[i]!));
}
function summarizeField(t: FocusTask, k: keyof FocusTask) {
  if (k === "items") {
    const done = t.items.filter(i => i.status === "done").length;
    return `items: ${t.items.length} (${done} done)`;
  }
  return `${k}: ${t[k] ?? "—"}`;
}
function applyCreateTask(doc: FocusDoc, t: Extract<FocusOperation, { type: "add_task" }>["task"], now: string) {
  unused(doc.tasks, t.id);
  const added: FocusTask = { ...t, status: t.status ?? "todo", progressNote: t.progressNote ?? "", nextStep: t.nextStep ?? "",
    context: t.context ?? "", items: t.items ? normalizeWorkItems([], t.items, now) : [],
    pinned: t.pinned ?? true, order: t.order ?? doc.tasks.length,
    revision: doc.revision, createdAt: now, updatedAt: now };
  doc.tasks.push(added);
  stale(doc, now, p => p.kind === "create_task" && p.patch.id === added.id);
  return added;
}
function applyUpdateTask(doc: FocusDoc, taskId: string, patch: Extract<FocusOperation, { type: "update_task" }>["patch"], now: string) {
  const t = task(doc, taskId);
  const changed = (Object.keys(patch) as (keyof typeof patch)[]).filter(k => {
    if (k === "items") return patch.items !== undefined && itemsChanged(t.items, patch.items);
    return t[k] !== (patch[k] ?? undefined);
  });
  if (!changed.length) return { task: t, changed };
  const { items, ...rest } = patch;
  Object.assign(t, rest, { revision: doc.revision, updatedAt: now });
  if (items !== undefined) t.items = normalizeWorkItems(t.items, items, now);
  if (patch.parentId === null) delete t.parentId;
  stale(doc, now, p => p.kind === "update_task" && p.taskId === t.id && changed.some(k => Object.hasOwn(p.patch, k)));
  return { task: t, changed };
}
function applyLinkSession(doc: FocusDoc, taskId: string, link: Extract<FocusOperation, { type: "link_session" }>["link"],
  now: string, known: (id: string) => boolean, upsertExisting: boolean) {
  task(doc, taskId);
  if (!known(link.sessionId)) conflict("Session is not in the inventory.");
  const existing = doc.links.find(l => l.taskId === taskId && l.sessionId === link.sessionId);
  if (existing) {
    if (!upsertExisting) conflict("Session already linked.");
    if (link.role) existing.role = link.role;
    if (link.evidenceRef) existing.evidenceRef = link.evidenceRef;
    return existing;
  }
  unused(doc.links, link.id);
  const added = { ...link, taskId, createdAt: now };
  doc.links.push(added);
  stale(doc, now, p => p.kind === "link_session" && p.taskId === taskId && p.patch.sessionId === link.sessionId);
  return added;
}
export function ownerOperation(doc: FocusDoc, op: FocusOperation, now: string, known: (id: string) => boolean): void {
  switch (op.type) {
    case "add_task": {
      const added = applyCreateTask(doc, op.task, now);
      humanChange(doc, op.type, added.id, ["title"], added.title);
      break;
    }
    case "update_task": {
      const { task: t, changed } = applyUpdateTask(doc, op.taskId, op.patch, now);
      if (changed.length) humanChange(doc, op.type, t.id, changed, changed.map(k => summarizeField(t, k)).join("; "));
      break;
    }
    case "remove_task": {
      const t = task(doc, op.taskId);
      for (const child of doc.tasks.filter(x => x.parentId === t.id)) {
        ownerOperation(doc, { type: "update_task", taskId: child.id, patch: { parentId: t.parentId ?? null } }, now, known);
      }
      doc.tasks = doc.tasks.filter(x => x !== t);
      doc.links = doc.links.filter(l => l.taskId !== t.id);
      doc.comments = doc.comments.filter(c => c.taskId !== t.id);
      stale(doc, now, p => ("taskId" in p && p.taskId === t.id) ||
        ((p.kind === "create_task" || p.kind === "update_task") && p.patch.parentId === t.id));
      humanChange(doc, op.type, t.id, [], t.title);
      break;
    }
    case "link_session": {
      applyLinkSession(doc, op.taskId, op.link, now, known, false);
      humanChange(doc, op.type, op.taskId, ["links"], op.link.role ? `${op.link.role}: ${op.link.sessionId}` : op.link.sessionId);
      break;
    }
    case "update_link": {
      const l = doc.links.find(x => x.id === op.linkId) ?? conflict("Link no longer exists.");
      if (op.role === null) delete l.role;
      else l.role = op.role;
      humanChange(doc, op.type, l.taskId, ["role"], `${l.role ?? "unassigned"}: ${l.sessionId}`);
      break;
    }
    case "unlink_session": {
      const l = doc.links.find(x => x.id === op.linkId) ?? conflict("Link no longer exists.");
      doc.links = doc.links.filter(x => x !== l);
      humanChange(doc, op.type, l.taskId, ["links"], l.sessionId);
      break;
    }
    case "add_comment": {
      const c = op.comment;
      if (c.taskId) task(doc, c.taskId);
      unused(doc.comments, c.id);
      const mentionsCoordinator = c.mentionsCoordinator === true || /(?:^|\s)@agent\b/i.test(c.body);
      doc.comments.push({ ...c, mentionsCoordinator, actor: "owner", createdAt: now });
      if (mentionsCoordinator) humanChange(doc, op.type, c.taskId, ["comment"], c.body);
      break;
    }
    case "resolve_proposal": {
      const p = doc.proposals.find(x => x.id === op.proposalId);
      if (!p || p.state !== "pending") conflict("Proposal is no longer pending.");
      if (op.decisionAnswer !== undefined && (op.action !== "accept" || p.kind !== "decision")) throw new FocusError(400, "Unexpected decision answer.");
      p.state = op.action === "accept" ? "accepted" : "rejected"; p.resolvedAt = now;
      if (op.action === "accept") {
        if (p.kind === "decision") {
          if (!op.decisionAnswer || !p.patch.options.includes(op.decisionAnswer)) throw new FocusError(400, "Choose one of the proposed answers.");
          p.decisionAnswer = op.decisionAnswer;
        } else if (p.kind === "create_task") ownerOperation(doc, { type: "add_task", task: p.patch }, now, known);
        else if (p.kind === "update_task") ownerOperation(doc, { type: "update_task", taskId: p.taskId, patch: p.patch }, now, known);
        else ownerOperation(doc, { type: "link_session", taskId: p.taskId, link: p.patch }, now, known);
      }
      humanChange(doc, op.type, "taskId" in p ? p.taskId : undefined, ["state"], `${p.title}: ${p.decisionAnswer ?? p.state}`);
      break;
    }
    case "update_preferences": {
      const changed = (Object.keys(op.patch) as (keyof FocusPreferences)[]).filter(k => doc.preferences[k] !== op.patch[k]);
      if (!changed.length) break;
      Object.assign(doc.preferences, op.patch);
      if (changed.some(k => k === "guidance" || k === "language")) {
        humanChange(doc, op.type, undefined, changed, `Updated preferences: ${changed.join(", ")}`);
      }
      break;
    }
    case "upsert_memory": {
      const m = op.item;
      if (m.evidenceSessionId && !known(m.evidenceSessionId)) conflict("Session is not in the inventory.");
      const existing = doc.memory.find(x => x.id === m.id);
      if (existing) {
        existing.kind = m.kind;
        existing.title = m.title;
        existing.detail = m.detail;
        if (m.pinned !== undefined) existing.pinned = m.pinned;
        if (m.evidenceSessionId !== undefined) existing.evidenceSessionId = m.evidenceSessionId;
        existing.actor = "owner";
        existing.updatedAt = now;
      } else {
        if (doc.memory.length >= 64) throw new FocusError(429, "Memory limit reached.");
        const item: FocusMemoryItem = {
          id: m.id, kind: m.kind, title: m.title, detail: m.detail,
          pinned: m.pinned ?? true, actor: "owner", updatedAt: now,
          ...(m.evidenceSessionId ? { evidenceSessionId: m.evidenceSessionId } : {}),
        };
        doc.memory.push(item);
      }
      humanChange(doc, op.type, undefined, [m.kind], m.title);
      break;
    }
    case "remove_memory": {
      const existing = doc.memory.find(x => x.id === op.memoryId) ?? conflict("Memory item no longer exists.");
      doc.memory = doc.memory.filter(x => x !== existing);
      humanChange(doc, op.type, undefined, [existing.kind], `Removed memory: ${existing.title}`);
      break;
    }
  }
}
export function checkTree(doc: FocusDoc) {
  const parents = new Map(doc.tasks.map(t => [t.id, t.parentId]));
  const verified = new Set<string>();
  for (const t of doc.tasks) {
    let id: string | undefined = t.id;
    const path = new Set<string>();
    while (id && !verified.has(id)) {
      if (!parents.has(id) || path.has(id)) throw new FocusError(400, "Task parent must exist and cannot form a cycle.");
      path.add(id); id = parents.get(id);
    }
    for (const key of path) verified.add(key);
  }
}
export function agentOperations(doc: FocusDoc, input: FocusPropose, now: string, known: (id: string) => boolean) {
  const autoApply = doc.preferences.autoApply;
  for (const p of input.proposals ?? []) {
    unused(doc.proposals, p.id);
    if ("taskId" in p && p.taskId) task(doc, p.taskId);
    if ((p.kind === "create_task" || p.kind === "update_task") && p.patch.parentId) task(doc, p.patch.parentId);
    if ((p.kind === "create_task" || p.kind === "update_task") &&
      p.patch.items?.some(i => i.sessionId && (!known(i.sessionId) || i.sessionId === doc.coordinator.sessionId)))
      conflict("Work item session reference must point to another known session.");
    if (p.kind === "link_session" && !known(p.patch.sessionId) || p.evidenceRefs.some(e => !known(e.sessionId) || e.sessionId === doc.coordinator.sessionId))
      conflict("Evidence must reference another known session; session links must exist in the inventory.");
    if (autoApply && p.kind !== "decision") {
      if (p.kind === "create_task") applyCreateTask(doc, p.patch, now);
      else if (p.kind === "update_task") applyUpdateTask(doc, p.taskId, p.patch, now);
      else applyLinkSession(doc, p.taskId, p.patch, now, known, true);
      doc.proposals.push({ ...p, state: "accepted", autoApplied: true, resolvedAt: now, actor: "coordinator", createdAt: now, baseRevision: input.baseRevision });
    } else {
      doc.proposals.push({ ...p, state: "pending", actor: "coordinator", createdAt: now, baseRevision: input.baseRevision });
    }
  }
  for (const op of input.memoryOps ?? []) {
    if (op.op === "remove") {
      const existing = doc.memory.find(x => x.id === op.memoryId);
      if (existing && !(existing.pinned && existing.actor === "owner")) {
        doc.memory = doc.memory.filter(x => x !== existing);
      }
      continue;
    }
    if (op.evidenceSessionId && (!known(op.evidenceSessionId) || op.evidenceSessionId === doc.coordinator.sessionId)) {
      conflict("Memory evidence must reference another known session.");
    }
    const existing = doc.memory.find(x => x.id === op.id);
    if (existing) {
      if (existing.pinned && existing.actor === "owner") continue;
      existing.kind = op.kind;
      existing.title = op.title;
      existing.detail = op.detail;
      if (op.evidenceSessionId) existing.evidenceSessionId = op.evidenceSessionId;
      existing.updatedAt = now;
    } else if (doc.memory.length < 64) {
      doc.memory.push({
        id: op.id, kind: op.kind, title: op.title, detail: op.detail,
        pinned: false, actor: "coordinator", updatedAt: now,
        ...(op.evidenceSessionId ? { evidenceSessionId: op.evidenceSessionId } : {}),
      });
    }
  }
  for (const c of input.comments ?? []) {
    unused(doc.comments, c.id);
    if (c.taskId) task(doc, c.taskId);
    doc.comments.push({ ...c, mentionsCoordinator: false, actor: "coordinator", createdAt: now });
  }
  pruneResolvedProposals(doc);
  if (input.completeBatchId) {
    const state = doc.coordinator, batch = state.batch;
    if (!batch || input.completeBatchId !== batch.id) conflict("Sync batch has changed.");
    const cursors = new Map(Object.entries(state.sessionCursors));
    for (const [id, cursor] of Object.entries(batch.cursors)) { cursors.delete(id); cursors.set(id, cursor); }
    state.sessionCursors = Object.fromEntries([...cursors].slice(-512));
    state.pendingHumanChanges = state.pendingHumanChanges.filter(c => c.revision > batch.throughRevision);
    state.lastSyncAt = now; state.syncing = false; delete state.batch; delete state.lastError;
  }
}

const MAX_RESOLVED_PROPOSALS = 64;

/** Keep resolved proposal history bounded by count and total document byte budget without dropping pending decisions. */
export function pruneResolvedProposals(doc: FocusDoc, maxBytes = 480 * 1024): void {
  const pending = doc.proposals.filter(p => p.state === "pending");
  const resolvedCap = Math.max(0, Math.min(MAX_RESOLVED_PROPOSALS, 512 - pending.length));
  let resolved = doc.proposals.filter(p => p.state !== "pending");
  if (resolved.length > resolvedCap) {
    resolved = resolved.slice(-resolvedCap);
    doc.proposals = [...resolved, ...pending];
  }
  while (resolved.length > 0 && Buffer.byteLength(JSON.stringify(doc)) > maxBytes) {
    resolved = resolved.slice(Math.max(1, Math.ceil(resolved.length / 4)));
    doc.proposals = [...resolved, ...pending];
  }
}
