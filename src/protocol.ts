import { z } from "zod";
import type { HistoryQuery } from "./history-source.js";

export const activitySchema = z.enum([
  "idle", "running", "waiting_input", "waiting_permission", "unknown",
]);
export const inputModeSchema = z.enum(["auto", "enqueue", "immediate"]);
export const inputCapabilitiesSchema = z.object({
  modes: z.array(inputModeSchema).min(1).max(3),
  defaultMode: inputModeSchema,
  slashCommands: z.array(z.object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    description: z.string().min(1).max(512),
    usage: z.string().max(256).optional(),
  })).max(64),
});
export const capabilitiesSchema = z.object({
  read: z.boolean(),
  prompt: z.boolean(),
  interrupt: z.boolean(),
  terminal: z.boolean(),
  input: inputCapabilitiesSchema.optional(),
});
export const sessionUserSchema = z.object({
  login: z.string().min(1).max(128).regex(/^[a-z\d](?:[a-z\d_.-]*[a-z\d])?$/i),
  displayName: z.string().trim().min(1).max(256),
  host: z.string().min(1).max(253).regex(/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i),
}).partial({ displayName: true, host: true });
export const sessionMetadataSchema = z.object({
  user: sessionUserSchema.optional(),
  model: z.string().trim().min(1).max(512).optional(),
  modelName: z.string().trim().min(1).max(512).optional(),
});
export const sessionUpdateMetadataSchema = sessionMetadataSchema.extend({
  activity: activitySchema.optional(),
  title: z.string().max(512).optional(),
});
export const machineSchema = z.object({
  id: z.string().min(1).max(128),
  hostname: z.string().trim().min(1).max(255).optional(),
  connected: z.boolean(),
  lastSeenAt: z.string().datetime().optional(),
});
export const sessionSchema = z.object({
  id: z.string().min(1).max(512),
  nativeSessionId: z.string().min(1).max(256),
  machineId: z.string().min(1).max(128),
  generation: z.string().min(1).max(128),
  adapter: z.enum(["extension", "tmux", "herdr", "process"]),
  title: z.string().max(512),
  cwd: z.string().max(4096),
  pid: z.number().int().positive().optional(),
  capabilities: capabilitiesSchema,
  activity: activitySchema,
  connected: z.boolean(),
  updatedAt: z.string().datetime(),
}).extend(sessionMetadataSchema.shape);
export const registrationSchema = sessionSchema.omit({
  id: true, machineId: true, adapter: true, connected: true, updatedAt: true,
});
export const eventSchema = z.object({
  id: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
  type: z.string().min(1).max(128),
  timestamp: z.string().datetime(),
  data: z.record(z.string(), z.unknown()),
});
const commandTargetSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
});
export const commandSchema = z.discriminatedUnion("kind", [
  commandTargetSchema.extend({
    kind: z.literal("prompt"), text: z.string().min(1).max(65536), mode: inputModeSchema.optional(),
  }).strict(),
  commandTargetSchema.extend({ kind: z.literal("slash"), text: z.string().min(1).max(4096) }).strict(),
  commandTargetSchema.extend({ kind: z.literal("interrupt") }).strict(),
]);
export const commandMetadataSchema = z.discriminatedUnion("kind", [
  commandTargetSchema.extend({ kind: z.literal("prompt"), mode: inputModeSchema.optional() }).strict(),
  commandTargetSchema.extend({ kind: z.literal("slash") }).strict(),
  commandTargetSchema.extend({ kind: z.literal("interrupt") }).strict(),
]);
export const resultSchema = z.object({
  commandId: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
  status: z.enum(["queued", "accepted", "completed", "rejected", "delivery_unknown"]),
  error: z.string().max(4096).optional(),
  mode: inputModeSchema.optional(),
  output: z.string().max(8192).optional(),
});
export const toolDetailsSchema = z.object({
  toolCallId: z.string().min(1).max(256),
  toolName: z.string().max(512).optional(),
  agentId: z.string().max(256).optional(),
  parentToolCallId: z.string().max(256).optional(),
  arguments: z.string().max(16384).optional(),
  output: z.string().max(16384).optional(),
  error: z.string().max(16384).optional(),
  success: z.boolean().optional(),
  startedAt: z.string().datetime().optional(),
  endedAt: z.string().datetime().optional(),
  detailsCaptured: z.boolean().optional(),
  detailsTruncated: z.boolean().optional(),
  detailsRedacted: z.boolean().optional(),
  recovered: z.boolean().optional(),
});
export const toolDetailRequestSchema = z.object({
  type: z.literal("tool-detail-request"),
  requestId: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
  toolCallId: z.string().min(1).max(256),
  agentId: z.string().max(256).optional(),
});
export const toolDetailResultSchema = z.object({
  type: z.literal("tool-detail-result"),
  requestId: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
  toolCallId: z.string().min(1).max(256),
  status: z.enum(["found", "missing", "unavailable"]),
  details: toolDetailsSchema.optional(),
  error: z.string().max(1024).optional(),
});
export const terminalContentSchema = z.object({
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
  content: z.string().max(65536),
  capturedAt: z.string().datetime(),
  truncated: z.boolean(),
});
export const terminalReadRequestSchema = commandTargetSchema.omit({ id: true }).extend({
  type: z.literal("terminal-read-request"),
  requestId: z.string().uuid(),
});
export const terminalReadResultSchema = z.discriminatedUnion("status", [
  terminalContentSchema.extend({
    type: z.literal("terminal-read-result"),
    requestId: z.string().uuid(),
    status: z.literal("ok"),
  }),
  terminalReadRequestSchema.extend({
    type: z.literal("terminal-read-result"),
    status: z.literal("error"),
    httpStatus: z.union([z.literal(403), z.literal(404), z.literal(409), z.literal(429), z.literal(502), z.literal(504)]),
    error: z.string().min(1).max(1024),
  }),
]);
const sequenceSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const historyOptionsSchema = z.object({
  after: sequenceSchema.optional(), before: sequenceSchema.min(1).optional(),
  tail: z.boolean().optional(), generation: z.string().min(1).max(128).optional(),
  snapshot: sequenceSchema.optional(), limit: z.number().int().min(1).max(500).optional(),
}).strict();
const epochSchema = z.string().min(1).max(256);
export const historyQuerySchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("history"), historyEpoch: epochSchema.optional(),
    options: historyOptionsSchema.extend({
      view: z.enum(["all", "conversation", "activity", "terminal", "user"]).optional(),
      visible: z.boolean().optional(), compact: z.boolean().optional(),
    }),
  }).strict(),
  z.object({
    operation: z.literal("user-messages"), historyEpoch: epochSchema.optional(),
    options: historyOptionsSchema.extend({ limit: z.number().int().min(1).max(1000).optional() }),
  }).strict(),
  z.object({
    operation: z.literal("search"), historyEpoch: epochSchema.optional(),
    options: historyOptionsSchema.extend({ q: z.string().trim().min(1).max(256), limit: z.number().int().min(1).max(100).optional() }),
  }).strict(),
  z.object({
    operation: z.literal("sync"), historyEpoch: epochSchema.optional(),
    options: z.object({
      after: sequenceSchema, usersAfter: sequenceSchema, searchAfter: sequenceSchema.optional(),
      q: z.string().trim().min(1).max(256).optional(),
      generation: z.string().min(1).max(128).optional(), limit: z.number().int().min(1).max(500).optional(),
    }).strict(),
  }).strict(),
  z.object({ operation: z.literal("event"), historyEpoch: epochSchema.optional(), eventId: z.string().min(1).max(128) }).strict(),
  z.object({
    operation: z.literal("tool-details"), historyEpoch: epochSchema.optional(),
    toolCallId: z.string().min(1).max(256), agentId: z.string().min(1).max(256).optional(),
  }).strict(),
]).transform((query) => query as HistoryQuery);
export const historyReadRequestSchema = terminalReadRequestSchema.extend({
  type: z.literal("history-read-request"), query: historyQuerySchema,
}).strict();
const historyResultBaseSchema = terminalReadRequestSchema.extend({
  type: z.literal("history-read-result"), operation: z.enum(["history", "user-messages", "search", "sync", "event", "tool-details"]),
});
export const historyReadResultSchema = z.discriminatedUnion("status", [
  historyResultBaseSchema.extend({
    status: z.literal("ok"),
    reply: z.object({ historyEpoch: epochSchema, data: z.unknown() }).strict(),
  }).strict(),
  historyResultBaseSchema.extend({
    status: z.literal("error"),
    httpStatus: z.union([z.literal(403), z.literal(404), z.literal(409), z.literal(429), z.literal(502), z.literal(504)]),
    code: z.enum(["history_changed", "history_unavailable", "history_busy"]),
    error: z.string().min(1).max(1024),
  }).strict(),
]);
export const historyChangedSchema = commandTargetSchema.omit({ id: true }).extend({
  type: z.literal("history-changed"),
}).strict();
export const wireSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("register"), session: registrationSchema }),
  z.object({
    type: z.literal("session-metadata"),
    sessionId: z.string().min(1).max(512),
    generation: z.string().min(1).max(128),
    metadata: sessionUpdateMetadataSchema,
  }).strict(),
  z.object({ type: z.literal("registered"), sessionId: z.string() }),
  z.object({
    type: z.literal("snapshot"), machineId: machineSchema.shape.id,
    hostname: machineSchema.shape.hostname, sessions: z.array(sessionSchema).max(10000),
  }),
  z.object({ type: z.literal("session"), session: sessionSchema }),
  z.object({ type: z.literal("event"), event: eventSchema }),
  z.object({ type: z.literal("ack"), eventId: z.string() }),
  z.object({ type: z.literal("command"), command: commandSchema }),
  z.object({ type: z.literal("result"), result: resultSchema }),
  z.object({ type: z.literal("heartbeat") }),
  z.object({ type: z.literal("error"), error: z.string() }),
  toolDetailRequestSchema,
  toolDetailResultSchema,
  terminalReadRequestSchema,
  terminalReadResultSchema,
  historyReadRequestSchema,
  historyReadResultSchema,
  historyChangedSchema,
]);
export type Session = z.infer<typeof sessionSchema>;
export type Machine = z.infer<typeof machineSchema>;
export type Registration = z.infer<typeof registrationSchema>;
export type BridgeEvent = z.infer<typeof eventSchema>;
export type Command = z.infer<typeof commandSchema>;
export type CommandMetadata = z.infer<typeof commandMetadataSchema>;
export type InputMode = z.infer<typeof inputModeSchema>;
export type CommandResult = z.infer<typeof resultSchema>;
export type WireMessage = z.infer<typeof wireSchema>;
export type ToolDetails = z.infer<typeof toolDetailsSchema>;
export type ToolDetailRequest = z.infer<typeof toolDetailRequestSchema>;
export type ToolDetailResult = z.infer<typeof toolDetailResultSchema>;
export type TerminalContent = z.infer<typeof terminalContentSchema>;
export type TerminalReadRequest = z.infer<typeof terminalReadRequestSchema>;
export type TerminalReadResult = z.infer<typeof terminalReadResultSchema>;
export type HistoryReadRequest = z.infer<typeof historyReadRequestSchema>;
export type HistoryReadResult = z.infer<typeof historyReadResultSchema>;

export interface TerminalAdapter {
  readonly name: "tmux" | "herdr" | "process";
  discover(): Promise<Session[]>;
  read(session: Session): Promise<string>;
  send(session: Session, text: string): Promise<void>;
  interrupt(session: Session): Promise<void>;
}

export function sessionKey(machineId: string, adapter: string, nativeId: string): string {
  return `${machineId}:${adapter}:${nativeId}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
