import { z } from "zod";
import { connectionDeliverySchema } from "./connection-delivery.js";

const oid = z.string().uuid().toLowerCase();
const id = z.string().uuid();
const routeId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const text = z.string().max(8192).refine(value => value.trim().length > 0);
export const bridgeRouteSchema = z.object({
  id: routeId, tenant: oid, ownerOid: oid, chatId: z.string().regex(/^[^\s/?#]{1,512}$/),
  kind: z.enum(["personal", "groupChat"]), mode: z.enum(["bot", "draft"]),
  trigger: z.enum(["mention", "all"]).default("mention"),
  senders: z.array(oid).min(1).max(128),
  sessionId: z.string().min(1).max(512), generation: z.string().min(1).max(128),
}).strict();
export type BridgeRoute = z.infer<typeof bridgeRouteSchema>;
export const bridgeEventSchema = z.object({
  routeId, messageId: z.string().min(1).max(512), senderOid: oid, text,
  occurredAt: z.string().datetime({ offset: true }),
}).strict();
export type BridgeEvent = z.infer<typeof bridgeEventSchema>;

// Graph notifications carry only IDs; Bot text is retained until the command is claimed.
export const bridgePendingSchema = z.object({
  id, routeId, messageId: bridgeEventSchema.shape.messageId, binding: z.string().regex(/^[0-9a-f]{64}$/),
  expires: z.number().int().positive(),
  event: bridgeEventSchema.optional(), serviceUrl: z.string().max(512).optional(),
}).strict();
export type BridgePending = z.infer<typeof bridgePendingSchema>;

const draftSchema = z.object({
  id, routeId, chatId: bridgeRouteSchema.shape.chatId, ownerOid: oid, tenant: oid,
  revision: id, text, expiresAt: z.string().datetime(),
}).strict();
export type BridgeDraft = z.infer<typeof draftSchema>;
export const bridgeRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }).strict(),
  z.object({ action: z.literal("history"), routeId, limit: z.number().int().min(1).max(50) }).strict(),
  z.object({ action: z.literal("drafts") }).strict(),
  z.object({ action: z.literal("draft"), routeId, text, revision: id }).strict(),
  z.object({ action: z.literal("send"), routeId, text, revision: id, id }).strict(),
  z.object({ action: z.literal("approve"), id, revision: id }).strict(),
  z.object({ action: z.literal("reject"), id, revision: id }).strict(),
  z.object({ action: z.literal("receipt"), id }).strict(),
]);
export type BridgeRequest = z.infer<typeof bridgeRequest>;
export const bridgeResponse = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status"), revision: id, routes: z.array(bridgeRouteSchema.omit({ senders: true }).extend({
    connected: z.boolean(), busy: z.boolean(), error: z.string().optional(),
    botReady: z.boolean().optional(), discoveredChatId: bridgeRouteSchema.shape.chatId.optional(),
    subscribed: z.boolean().optional(),
  })), allowSend: z.boolean(), pending: z.number() }),
  z.object({ action: z.literal("history"), messages: z.array(bridgeEventSchema).max(50) }),
  z.object({ action: z.literal("drafts"), drafts: z.array(draftSchema) }),
  z.object({ action: z.literal("draft"), draft: draftSchema }),
  z.object({ action: z.literal("reject"), id }),
  z.object({ action: z.enum(["approve", "send", "receipt"]), receipt: connectionDeliverySchema }),
]);
export type BridgeResponse = z.infer<typeof bridgeResponse>;
