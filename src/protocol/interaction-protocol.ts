import { z } from "zod";

const valueSchema = z.union([z.string().max(8192), z.number().finite(), z.boolean(), z.array(z.string().max(512)).max(64)]);
export const interactionFieldSchema = z.object({
  name: z.string().min(1).max(128),
  type: z.enum(["string", "number", "integer", "boolean", "select", "multiselect"]),
  title: z.string().max(256),
  description: z.string().max(1024).optional(),
  required: z.boolean(),
  options: z.array(z.object({ value: z.string().max(512), label: z.string().max(512) })).max(64).optional(),
  default: valueSchema.optional(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
  minLength: z.number().int().min(0).max(8192).optional(),
  maxLength: z.number().int().min(0).max(8192).optional(),
});
export const pendingInteractionSchema = z.object({
  requestId: z.string().min(1).max(256),
  kind: z.enum(["permission", "question", "form"]),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  title: z.string().min(1).max(256),
  message: z.string().max(8192),
  details: z.string().max(32768).optional(),
  agentId: z.string().max(256).optional(),
  choices: z.array(z.string().max(512)).max(64).optional(),
  // Forms use this flag for custom select values and one custom multiselect value.
  allowFreeform: z.boolean().optional(),
  fields: z.array(interactionFieldSchema).max(32).optional(),
  canRespond: z.boolean(),
  localReason: z.string().max(1024).optional(),
  truncated: z.boolean().optional(),
  redacted: z.boolean().optional(),
}).strict();
export const interactionSnapshotSchema = z.object({
  requests: z.array(pendingInteractionSchema).max(16),
  incomplete: z.boolean(),
  note: z.string().max(1024).optional(),
}).strict();
export const interactionResponseSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("allow_once") }).strict(),
  z.object({ action: z.literal("deny") }).strict(),
  z.object({ action: z.literal("answer"), answer: z.string().min(1).max(8192), wasFreeform: z.boolean() }).strict(),
  z.object({ action: z.literal("submit"), values: z.record(z.string().max(128), valueSchema).refine(values => Object.keys(values).length <= 32) }).strict(),
  z.object({ action: z.literal("decline") }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
]);
export const interactionCommandFields = {
  requestId: z.string().min(1).max(256),
  requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  response: interactionResponseSchema.refine(value => JSON.stringify(value).length <= 32768, "Response is too large"),
};
const readTarget = z.object({
  requestId: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
});
export const interactionReadRequestSchema = readTarget.extend({ type: z.literal("interaction-read-request") }).strict();
export const interactionReadResultSchema = z.discriminatedUnion("status", [
  readTarget.extend({ type: z.literal("interaction-read-result"), status: z.literal("ok"), snapshot: interactionSnapshotSchema }).strict(),
  readTarget.extend({ type: z.literal("interaction-read-result"), status: z.literal("error"),
    httpStatus: z.union([z.literal(409), z.literal(429), z.literal(502), z.literal(504)]),
    error: z.string().min(1).max(1024) }).strict(),
]);
export type InteractionField = z.infer<typeof interactionFieldSchema>;
export type PendingInteraction = z.infer<typeof pendingInteractionSchema>;
export type InteractionSnapshot = z.infer<typeof interactionSnapshotSchema>;
export type InteractionResponse = z.infer<typeof interactionResponseSchema>;
export type InteractionReadRequest = z.infer<typeof interactionReadRequestSchema>;
export type InteractionReadResult = z.infer<typeof interactionReadResultSchema>;
