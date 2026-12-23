import { z } from "zod";

export const MAX_MESSAGE_PINS = 64;
const sessionId = z.string().min(1).max(512);
export const messagePositionSchema = z.object({
  eventId: z.string().min(1).max(128),
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();
export const messagePinMutationSchema = messagePositionSchema.extend({ sessionId, pinned: z.boolean() });
export const messagePinsSchema = z.object({
  sessionId, revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  items: z.array(messagePositionSchema).max(MAX_MESSAGE_PINS),
}).strict();
export const messagePinInventorySchema = z.array(messagePinsSchema).max(16384);
export type MessagePosition = z.infer<typeof messagePositionSchema>;
export type MessagePinMutation = z.infer<typeof messagePinMutationSchema>;
export type MessagePins = z.infer<typeof messagePinsSchema>;

export function applyMessagePin(items: MessagePosition[], { eventId, sequence, pinned }: MessagePinMutation) {
  const existing = items.find(item => item.eventId === eventId);
  if (!pinned) return existing ? items.filter(item => item !== existing) : items;
  if (existing) return existing.sequence === sequence ? items : items.map(item => item === existing ? { eventId, sequence } : item);
  return [{ eventId, sequence }, ...items];
}
