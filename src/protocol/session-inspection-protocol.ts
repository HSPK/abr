import { z } from "zod";

export const inspectionKindSchema = z.enum(["todos", "schedules", "tasks", "quota", "mcp", "lsp", "skills", "context", "models", "messages", "accounts"]);
export type InspectionKind = z.infer<typeof inspectionKindSchema>;
const text = (size: number) => z.string().max(size);
const common = { truncated: z.boolean(), total: z.number().int().min(0) };
const moment = text(128).optional();
const shellTargetSchema = z.object({ id: text(256).min(1), startedAt: moment }).strict();
export type ShellTarget = z.infer<typeof shellTargetSchema>;
const shellText = z.object({ text: text(8192), truncated: z.boolean(), redacted: z.boolean() }).strict();
const shellDetailSchema = shellTargetSchema.extend({
  disabled: z.literal(true).optional(), command: shellText.optional(), output: shellText.optional(),
  outputSource: z.enum(["recent", "log"]).optional(),
}).strict();
export type ShellDetail = z.infer<typeof shellDetailSchema>;
const tokens = z.number().finite().nonnegative();
export const accountOptionSchema = z.object({
  accountId: text(256).min(1).regex(/^[^\u0000-\u001f\u007f]+$/u).refine(id => id.trim() === id),
  login: text(256).min(1), host: text(256), kind: text(64).min(1), supportsInference: z.boolean(), active: z.boolean(),
  label: text(256).optional(), authSource: text(128).optional(), switchable: z.boolean().optional(),
  health: text(32).optional(), statusMessage: text(512).optional(),
}).strict();
export type AccountOption = z.infer<typeof accountOptionSchema>;
export const modelOptionSchema = z.object({
  id: z.string().min(1).max(512), name: z.string().min(1).max(512),
  supportedReasoningEfforts: z.array(z.string().regex(/^[a-z0-9_-]{1,64}$/i)).max(16).optional(),
  defaultReasoningEffort: z.string().regex(/^[a-z0-9_-]{1,64}$/i).optional(),
  supportsImages: z.boolean().optional(),
  contextWindowTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  contextTiers: z.array(z.object({
    id: z.enum(["default", "long_context"]),
    maxPromptTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    contextWindowTokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  }).strict()).max(2).optional(),
});
export const inspectionSnapshotSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("accounts"), ...common, rows: z.array(accountOptionSchema).max(64) }).strict(),
  z.object({ kind: z.literal("messages"), ...common, historyVersion: text(64).regex(/^[a-f0-9]{64}$/).optional(),
    rows: z.array(z.object({ id: text(256).min(1), messageId: text(256).min(1).optional(), text: text(8192),
      fingerprint: text(64).regex(/^[a-f0-9]{64}$/), editable: z.boolean() }).strict()).max(32) }).strict(),
  z.object({ kind: z.literal("models"), ...common, rows: z.array(modelOptionSchema.strict()).max(128) }).strict(),
  z.object({ kind: z.literal("context"), ...common, summary: z.object({
    totalTokens: tokens, limit: tokens, promptTokenLimit: tokens, bufferTokens: tokens, compactionThreshold: tokens,
    modelId: text(256), modelSource: text(64), compactions: tokens,
    categories: z.object({ systemPrompt: tokens, customInstructions: tokens, systemTools: tokens, mcpTools: tokens,
      messages: tokens, freeSpace: tokens, buffer: tokens }).strict(),
  }).strict().nullable(), rows: z.array(z.object({
    id: text(64).min(1), kind: text(64), label: text(256), tokens, parentId: text(64).min(1).optional(),
  }).strict()).max(128) }).strict(),
  z.object({ kind: z.literal("mcp"), ...common, rows: z.array(z.object({
    id: text(64).min(1), name: text(256), displayName: text(256).optional(), enabled: z.boolean(), status: text(64),
    source: text(64).optional(), sourcePlugin: text(128).optional(), toolsLoaded: z.boolean().optional(), error: text(1024).optional(),
  }).strict()).max(128) }).strict(),
  z.object({ kind: z.literal("lsp"), ...common, notice: text(256).optional(), rows: z.array(z.object({
    id: text(64).min(1), name: text(256), enabled: z.boolean(), extensions: z.array(text(64)).max(32),
    languages: z.array(text(64)).max(32), sourcePlugin: text(128).optional(),
  }).strict()).max(128) }).strict(),
  z.object({ kind: z.literal("skills"), ...common, rows: z.array(z.object({
    id: text(64).min(1), name: text(256), enabled: z.boolean(), description: text(2048).optional(), source: text(64).optional(),
    pluginName: text(128).optional(), commandName: text(256).optional(), userInvocable: z.boolean().optional(),
  }).strict()).max(128) }).strict(),
  z.object({ kind: z.literal("todos"), ...common, rows: z.array(z.object({
    id: text(256).optional(), title: text(256).optional(), description: text(2048).optional(), status: text(64).optional(), createdAt: moment,
    dependsOn: z.array(text(256).min(1)).max(32).optional(),
  }).strict()).max(128) }).strict(),
  z.object({ kind: z.literal("schedules"), ...common, rows: z.array(z.object({
    id: z.number().int().min(0), prompt: text(2048), displayPrompt: text(256).optional(), recurring: z.boolean(),
    selfPaced: z.boolean().optional(), intervalMs: z.number().finite().min(0).optional(), cron: text(128).optional(),
    tz: text(128).optional(), nextRunAt: moment,
  }).strict()).max(128) }).strict(),
  z.object({ kind: z.literal("tasks"), ...common, detail: shellDetailSchema.optional(), rows: z.array(z.object({
    id: text(256).min(1), type: z.enum(["agent", "shell", "client"]), displayName: text(256).optional(),
    description: text(1024).optional(), status: text(64), startedAt: moment, completedAt: moment,
    agentType: text(128).optional(), model: text(128).optional(), resolvedModel: text(128).optional(),
    executionMode: text(32).optional(),
  }).strict()).max(128) }).strict(),
  z.object({ kind: z.literal("quota"), ...common, plan: text(64).optional(), rows: z.array(z.object({
    id: text(128).min(1), unlimited: z.boolean().optional(), limit: z.number().finite().min(0).optional(),
    used: z.number().finite().min(0).optional(), remainingPercentage: z.number().finite().optional(),
    overage: z.number().finite().min(0).optional(), resetAt: z.number().finite().min(0).max(8640000000000000).optional(),
    resetEstimated: z.boolean().optional(),
    label: text(256).optional(), unit: text(64).optional(), available: z.number().finite().optional(),
    access: text(64).optional(), capacity: text(64).optional(), acquisition: text(64).optional(),
    quantityKind: text(64).optional(), observation: text(64).optional(), observedAt: moment,
    monthlyUsed: z.number().finite().min(0).optional(), monthlyUnit: text(64).optional(), monthlyState: text(64).optional(),
  }).strict()).max(16) }).strict(),
]);
export type InspectionSnapshot = z.infer<typeof inspectionSnapshotSchema>;
export type InspectionQuery = InspectionKind | { kind: "tasks"; shell: ShellTarget };
export function matchesInspection(snapshot: InspectionSnapshot, query: InspectionQuery) {
  if (typeof query === "string") return snapshot.kind === query && (snapshot.kind !== "tasks" || !snapshot.detail);
  return snapshot.kind === "tasks" && snapshot.rows.length === 0 && snapshot.detail?.id === query.shell.id &&
    snapshot.detail.startedAt === query.shell.startedAt;
}
const target = { requestId: z.string().uuid(), sessionId: text(512).min(1), generation: text(128).min(1), kind: inspectionKindSchema,
  shell: shellTargetSchema.optional() };
export const inspectionRequestSchema = z.object({ type: z.literal("session-inspection-request"), ...target }).strict();
export const inspectionResultSchema = z.discriminatedUnion("status", [
  z.object({ type: z.literal("session-inspection-result"), ...target, status: z.literal("ok"), snapshot: inspectionSnapshotSchema }).strict(),
  z.object({ type: z.literal("session-inspection-result"), ...target, status: z.literal("error"),
    httpStatus: z.union([z.literal(409), z.literal(429), z.literal(502), z.literal(504)]), error: text(1024) }).strict(),
]);
export type InspectionRequest = z.infer<typeof inspectionRequestSchema>;
export type InspectionResult = z.infer<typeof inspectionResultSchema>;
