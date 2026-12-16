import { z } from "zod";
import { focusBindingSchema } from "./focus-protocol.js";

const target = focusBindingSchema.extend({ callId: z.uuid() });
// Invalid tool arguments fail the individual call, not the daemon wire parser.
export const focusAgentRequestSchema = target.extend({ type: z.literal("focus-agent-request"),
  tool: z.enum(["read", "evidence", "propose"]), payload: z.string().max(128 * 1024) });
export const focusAgentResultSchema = target.extend({ type: z.literal("focus-agent-result"), ok: z.boolean(), text: z.string().max(1024 * 1024) });
export type FocusAgentRequest = z.infer<typeof focusAgentRequestSchema>;
export type FocusAgentResult = z.infer<typeof focusAgentResultSchema>;
