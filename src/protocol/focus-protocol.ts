import { z } from "zod";

const uuid = z.uuid(), rev = z.number().int().nonnegative().safe(), date = z.iso.datetime();
const label = (n: number) => z.string().trim().min(1).max(n);
const sessionId = z.string().min(1).max(512).regex(/^.+:(?:extension|tmux|herdr|process):.+$/);
const generation = label(128);
export const focusBindingSchema = z.strictObject({ sessionId, generation });
export const focusStatusSchema = z.enum(["planning", "todo", "doing", "blocked", "decision", "done", "paused"]);
export const focusMemoryKindSchema = z.enum(["intent", "preference", "fact", "project"]);
export const focusPreferencesSchema = z.strictObject({
  autoApply: z.boolean(),
  autoSync: z.boolean(),
  language: z.string().trim().max(32),
  guidance: z.string().max(4096),
});
const memoryInput = z.strictObject({
  id: uuid,
  kind: focusMemoryKindSchema,
  title: label(128),
  detail: label(1024),
  pinned: z.boolean().optional(),
  evidenceSessionId: sessionId.optional(),
});
export const focusMemoryItemSchema = z.strictObject({
  id: uuid,
  kind: focusMemoryKindSchema,
  title: label(128),
  detail: label(1024),
  pinned: z.boolean(),
  actor: z.enum(["owner", "coordinator"]),
  evidenceSessionId: sessionId.optional(),
  updatedAt: date,
});
const memoryAgentOp = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("upsert"), id: uuid, kind: focusMemoryKindSchema, title: label(128), detail: label(1024), evidenceSessionId: sessionId.optional() }),
  z.strictObject({ op: z.literal("remove"), memoryId: uuid }),
]);
export const focusWorkItemInputSchema = z.strictObject({
  id: uuid,
  title: label(256),
  status: focusStatusSchema.default("todo"),
  note: z.string().max(512).default(""),
  sessionId: sessionId.optional(),
});
export const focusWorkItemSchema = focusWorkItemInputSchema.extend({ updatedAt: date });
const workItemListInput = z.array(focusWorkItemInputSchema).max(64)
  .refine(items => new Set(items.map(i => i.id)).size === items.length, "Work item IDs must be unique.");
const fields = z.strictObject({
  title: label(256), parentId: uuid.optional(), status: focusStatusSchema,
  progressNote: z.string().max(1024), nextStep: z.string().max(1024), context: z.string().max(16384),
  items: z.array(focusWorkItemSchema).max(64).default([]),
  pinned: z.boolean().default(true), order: z.number().finite(),
});
const createTask = fields.omit({ items: true }).partial().extend({ id: uuid, title: fields.shape.title, items: workItemListInput.optional() });
const updateTask = fields.omit({ items: true }).partial().extend({ parentId: uuid.nullable().optional(), pinned: z.boolean().optional(), items: workItemListInput.optional() })
  .refine(p => Object.keys(p).length > 0);
export const focusTaskSchema = fields.extend({ id: uuid, createdAt: date, updatedAt: date, revision: rev });
const eventRefs = { eventId: label(256).optional(), messageId: label(256).optional() };
const link = z.strictObject({ id: uuid, sessionId, role: label(64).optional(),
  evidenceRef: z.strictObject({ ...eventRefs, summary: label(512).optional() }).optional() });
export const focusSessionLinkSchema = link.extend({ taskId: uuid, createdAt: date });
const evidence = z.strictObject({ sessionId, ...eventRefs, excerpt: label(512).optional() });
const proposal = { id: uuid, title: label(256), reason: label(2048), evidenceRefs: z.array(evidence).max(12) };
const kinds = [
  z.strictObject({ ...proposal, kind: z.literal("update_task"), taskId: uuid, patch: updateTask }),
  z.strictObject({ ...proposal, kind: z.literal("create_task"), taskId: uuid.optional(), patch: createTask }),
  z.strictObject({ ...proposal, kind: z.literal("link_session"), taskId: uuid, patch: link }),
  z.strictObject({ ...proposal, kind: z.literal("decision"), taskId: uuid.optional(), patch: z.strictObject({
    options: z.array(label(256)).min(2).max(8).refine(a => new Set(a).size === a.length),
  }) }),
] as const;
const proposalInput = z.discriminatedUnion("kind", kinds);
const resolution = { state: z.enum(["pending", "accepted", "rejected", "stale"]), actor: z.literal("coordinator"),
  baseRevision: rev, createdAt: date, resolvedAt: date.optional(), decisionAnswer: label(256).optional(), autoApplied: z.boolean().optional() };
export const focusProposalSchema = z.discriminatedUnion("kind", [
  kinds[0].extend(resolution), kinds[1].extend(resolution), kinds[2].extend(resolution), kinds[3].extend(resolution),
]);
const comment = z.strictObject({ id: uuid, taskId: uuid.optional(), body: label(4096) });
export const focusCommentSchema = comment.extend({ actor: z.enum(["owner", "coordinator"]), mentionsCoordinator: z.boolean(), createdAt: date });
const cursor = z.strictObject({ updatedAt: date.optional(), historyUpdatedAt: date.optional(), lastEventId: label(256).optional() });
const cursors = (n: number) => z.record(sessionId, cursor).refine(o => Object.keys(o).length <= n);
const humanChange = z.strictObject({ revision: rev, taskId: uuid.optional(), kind: label(32),
  fields: z.array(label(32)).max(12), summary: z.string().max(256) });
export const focusCoordinatorStateSchema = z.strictObject({
  enabled: z.boolean(), sessionId: sessionId.optional(), generation: generation.optional(), machineId: label(128).optional(),
  cwd: label(4096).optional(), lastSyncAt: date.optional(), lastError: label(512).optional(), syncing: z.boolean(),
  sessionCursors: cursors(512), pendingHumanChanges: z.array(humanChange).max(128),
  batch: z.strictObject({ id: uuid, throughRevision: rev, cursors: cursors(32) }).optional(),
});
export const focusDocSchema = z.strictObject({ revision: rev, tasks: z.array(focusTaskSchema).max(512),
  links: z.array(focusSessionLinkSchema).max(1024), proposals: z.array(focusProposalSchema).max(512),
  comments: z.array(focusCommentSchema).max(1024), preferences: focusPreferencesSchema,
  memory: z.array(focusMemoryItemSchema).max(64), coordinator: focusCoordinatorStateSchema });
const preferencesPatch = focusPreferencesSchema.partial().refine(p => Object.keys(p).length > 0);
const operations = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("add_task"), task: createTask }),
  z.strictObject({ type: z.literal("update_task"), taskId: uuid, patch: updateTask }),
  z.strictObject({ type: z.literal("remove_task"), taskId: uuid }),
  z.strictObject({ type: z.literal("link_session"), taskId: uuid, link }),
  z.strictObject({ type: z.literal("update_link"), linkId: uuid, role: label(64).nullable() }),
  z.strictObject({ type: z.literal("unlink_session"), linkId: uuid }),
  z.strictObject({ type: z.literal("add_comment"), comment: comment.extend({ mentionsCoordinator: z.boolean().optional() }) }),
  z.strictObject({ type: z.literal("resolve_proposal"), proposalId: uuid, action: z.enum(["accept", "reject"]), decisionAnswer: label(256).optional() }),
  z.strictObject({ type: z.literal("update_preferences"), patch: preferencesPatch }),
  z.strictObject({ type: z.literal("upsert_memory"), item: memoryInput }),
  z.strictObject({ type: z.literal("remove_memory"), memoryId: uuid }),
]);
export const focusRequestSchema = z.strictObject({ requestId: uuid, baseRevision: rev });
export const focusOpsSchema = focusRequestSchema.extend({ operations: z.array(operations).min(1).max(32) });
export const focusConfigSchema = z.discriminatedUnion("action", [
  focusRequestSchema.extend({ action: z.literal("bind"), ...focusBindingSchema.shape }),
  focusRequestSchema.extend({ action: z.literal("start"), machineId: label(128), cwd: label(4096).optional(),
    launcher: z.enum(["tmux", "herdr"]).optional() }),
  focusRequestSchema.extend({ action: z.literal("disable") }),
  focusRequestSchema.extend({ action: z.literal("reset_sync") }),
]);
export const focusEvidenceSchema = z.strictObject({ sessionId, limit: z.number().int().min(1).max(20).optional() });
export const focusProposeSchema = focusRequestSchema.extend({ proposals: z.array(proposalInput).max(16).optional(),
  comments: z.array(comment).max(16).optional(), memoryOps: z.array(memoryAgentOp).max(16).optional(), completeBatchId: uuid.optional(),
}).refine(v => Boolean(v.proposals?.length || v.comments?.length || v.memoryOps?.length || v.completeBatchId));
export type FocusPreferences = z.infer<typeof focusPreferencesSchema>;
export type FocusMemoryKind = z.infer<typeof focusMemoryKindSchema>;
export type FocusMemoryItem = z.infer<typeof focusMemoryItemSchema>;
export type FocusStatus = z.infer<typeof focusStatusSchema>;
export type FocusWorkItemInput = z.infer<typeof focusWorkItemInputSchema>;
export type FocusWorkItem = z.infer<typeof focusWorkItemSchema>;
export type FocusTask = z.infer<typeof focusTaskSchema>;
export type FocusSessionLink = z.infer<typeof focusSessionLinkSchema>;
export type FocusProposal = z.infer<typeof focusProposalSchema>;
export type FocusComment = z.infer<typeof focusCommentSchema>;
export type FocusCoordinatorState = z.infer<typeof focusCoordinatorStateSchema>;
export type FocusDoc = z.infer<typeof focusDocSchema>;
export type FocusOperation = z.infer<typeof operations>;
export type FocusOps = z.infer<typeof focusOpsSchema>;
export type FocusPropose = z.infer<typeof focusProposeSchema>;
export type FocusConfig = z.infer<typeof focusConfigSchema>;
export type FocusRequest = z.infer<typeof focusRequestSchema>;
export type FocusBinding = z.infer<typeof focusBindingSchema>;
