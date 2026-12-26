import { releaseVersion, updateReply, updateRequest } from "./protocol/updates.js";
import { z } from "zod";
import { fitsImageCommand, imagePayloadError, MAX_IMAGES, MAX_IMAGE_BYTES } from "../extensions/copilot/image-input.mjs";
import { MAX_HISTORY_IMAGE_TOTAL_BYTES } from "../extensions/copilot/message-images.mjs";
import type { HistoryQuery } from "./history/history-source.js";
import { interactionCommandFields, interactionReadRequestSchema, interactionReadResultSchema } from "./protocol/interaction-protocol.js";
import { workspaceRequestSchema, workspaceResultSchema } from "./protocol/machine-workspace-protocol.js";
import { terminalControlWireSchema, terminalOutputWireSchema } from "./protocol/machine-terminal-protocol.js";
import { previewTarget } from "./protocol/browser-preview.js";
import { inspectionKindSchema, inspectionRequestSchema, inspectionResultSchema, modelOptionSchema } from "./protocol/session-inspection-protocol.js";

export const activitySchema = z.enum([
  "idle", "running", "waiting", "waiting_input", "waiting_permission", "unknown",
]);
export const extensionVersionSchema = z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
export const inputModeSchema = z.enum(["auto", "enqueue", "immediate"]);
export const inputCapabilitiesSchema = z.object({
  promptModel: z.boolean().optional(),
  messageControls: z.object({ queue: z.boolean(), rewind: z.boolean() }).optional(),
  images: z.boolean().optional(),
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
  interactions: z.boolean().optional(),
  inspection: z.array(inspectionKindSchema).max(inspectionKindSchema.options.length).optional(),
  shellDetails: z.boolean().optional(),
});
export const sessionUserSchema = z.object({
  login: z.string().min(1).max(128).regex(/^[a-z\d](?:[a-z\d_.-]*[a-z\d])?$/i),
  displayName: z.string().trim().min(1).max(256),
  host: z.string().min(1).max(253).regex(/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i),
}).partial({ displayName: true, host: true });
export const agentModeSchema = z.enum(["interactive", "plan", "autopilot"]);
export type AgentMode = z.infer<typeof agentModeSchema>;
export const sessionMetadataSchema = z.object({
  pendingInteractions: z.number().int().nonnegative().optional(),
  user: sessionUserSchema.optional(),
  agentMode: agentModeSchema.optional(),
  model: z.string().trim().min(1).max(512).optional(),
  modelName: z.string().trim().min(1).max(512).optional(),
  reasoningEffort: z.string().min(1).max(64).optional(),
  contextTier: z.enum(["default", "long_context"]).optional(),
  models: z.array(modelOptionSchema).max(128).optional(),
  usage: z.object({
    context: z.object({
      currentTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      tokenLimit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      reportedAt: z.string().datetime(),
    }).optional(),
    lastCall: z.object({
      model: z.string().min(1).max(512).optional(),
      durationMs: z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      inputTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      outputTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      cacheReadTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      cacheWriteTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      reportedAt: z.string().datetime(),
    }).optional(),
    turn: z.object({
      startedAt: z.string().datetime(),
      toolCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      activeToolCount: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      currentToolIndex: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
      currentToolName: z.string().min(1).max(128).optional(),
      inputTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      outputTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      reportedAt: z.string().datetime(),
    }).optional(),
  }).optional(),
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
  adapter: z.enum(["extension", "claude", "codex", "tmux", "herdr", "process"]),
  extensionVersion: extensionVersionSchema.optional(),
  title: z.string().max(512),
  cwd: z.string().max(4096),
  pid: z.number().int().positive().optional(),
  nativeDirectory: z.enum(["present", "missing", "unknown"]).optional(),
  historyUpdatedAt: z.string().datetime().optional(),
  processState: z.enum(["present", "missing", "unknown"]).optional(),
  lastResponse: z.object({ id: z.string().min(1).max(128), completed: z.boolean() }).optional(),
  capabilities: capabilitiesSchema,
  activity: activitySchema,
  connected: z.boolean(),
  updatedAt: z.string().datetime(),
}).extend(sessionMetadataSchema.shape);
const annotationText = z.string().trim().max(128).refine(value => !/[\u0000-\u001f\u007f]/u.test(value), "Control characters are not allowed");
export const sessionAnnotationsSchema = z.object({
  name: annotationText,
  tags: z.array(annotationText.min(1).max(32).refine(tag => !tag.includes(","), "Tags cannot contain commas")).max(8)
    .refine(tags => new Set(tags.map(tag => tag.toLowerCase())).size === tags.length, "Tags must be unique"),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
}).strict();
export type SessionAnnotations = z.infer<typeof sessionAnnotationsSchema>;
export const registrationSchema = sessionSchema.omit({
  id: true, machineId: true, adapter: true, connected: true, updatedAt: true, nativeDirectory: true, historyUpdatedAt: true, processState: true, lastResponse: true,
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
const imageList = z.array(z.object({
  mimeType: z.enum(["image/png", "image/jpeg"]),
  data: z.string().max(Math.ceil(MAX_IMAGE_BYTES / 3) * 4),
  name: z.string().min(1).max(128).optional(),
}).strict()).min(1).refine(images => !imagePayloadError(images), "Invalid image attachments");
export const imageAttachmentsSchema = imageList.max(MAX_IMAGES);
export const commandSchema = z.discriminatedUnion("kind", [
  commandTargetSchema.extend({
    kind: z.literal("prompt"), text: z.string().max(65536), literal: z.literal(true).optional(),
    mode: inputModeSchema.optional(), attachments: imageList.optional(),
    model: z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,255}$/i),
      effort: z.string().regex(/^[a-z0-9_-]{1,64}$/i).nullable().optional(),
      tier: z.enum(["default", "long_context"]).optional() }).strict().optional(),
  }).strict(),
  commandTargetSchema.extend({ kind: z.literal("slash"), text: z.string().min(1).max(4096) }).strict(),
  commandTargetSchema.extend({ kind: z.literal("interrupt") }).strict(),
  commandTargetSchema.extend({ kind: z.literal("respond"), ...interactionCommandFields }).strict(),
  commandTargetSchema.extend({
    kind: z.literal("message"), action: z.enum(["edit", "withdraw", "rewind"]),
    targetId: z.string().min(1).max(256), expected: z.string().regex(/^[a-f0-9]{64}$/),
    text: z.string().min(1).max(65536).optional(),
  }).strict().refine(value => value.action === "edit" ? Boolean(value.text?.trim()) : value.text === undefined, "Invalid message edit"),
]).refine(command => command.kind !== "prompt" || Boolean(command.text.trim() || command.attachments?.length), "Prompt must contain text or images")
  .refine(command => command.kind !== "prompt" || fitsImageCommand(command), "Images exceed the command size limit");
export const commandMetadataSchema = z.discriminatedUnion("kind", [
  commandTargetSchema.extend({ kind: z.literal("prompt"), mode: inputModeSchema.optional() }).strict(),
  commandTargetSchema.extend({ kind: z.literal("slash") }).strict(),
  commandTargetSchema.extend({ kind: z.literal("interrupt") }).strict(),
  commandTargetSchema.extend({ kind: z.literal("respond") }).strict(),
  commandTargetSchema.extend({ kind: z.literal("message") }).strict(),
]);
export const resultSchema = z.object({
  commandId: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
  status: z.enum(["queued", "accepted", "completed", "rejected", "delivery_unknown"]),
  error: z.string().max(4096).optional(),
  mode: inputModeSchema.optional(),
  output: z.string().max(8192).optional(),
  messageId: z.string().min(1).max(256).optional(),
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
const agentRefSchema = z.string().min(1).max(256).refine((value) => value.trim().length > 0, "Identifier cannot be blank");
const historyOptionsSchema = z.object({
  after: sequenceSchema.optional(), before: sequenceSchema.min(1).optional(),
  tail: z.boolean().optional(), generation: z.string().min(1).max(128).optional(),
  snapshot: sequenceSchema.optional(), limit: z.number().int().min(1).max(500).optional(),
}).strict();
const epochSchema = z.string().min(1).max(256);
export const historyQuerySchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("user-overview"), historyEpoch: epochSchema.optional() }).strict(),
  z.object({
    operation: z.literal("user-window"), historyEpoch: epochSchema.optional(),
    options: z.object({
      offset: sequenceSchema, limit: z.number().int().min(1).max(64).optional(),
      q: z.string().trim().min(1).max(256).optional(),
    }).strict(),
  }).strict(),
  z.object({
    operation: z.literal("history"), historyEpoch: epochSchema.optional(),
    options: historyOptionsSchema.extend({
      view: z.enum(["all", "conversation", "activity", "terminal", "user"]).optional(),
      visible: z.boolean().optional(), compact: z.boolean().optional(),
      excludeSubagents: z.boolean().optional(),
      excludeTools: z.boolean().optional(),
      agentId: agentRefSchema.optional(),
      parentToolCallId: agentRefSchema.optional(),
    }).refine((options) => !(options.excludeSubagents && (options.agentId !== undefined || options.parentToolCallId !== undefined)),
      "Subagent exclusion cannot be combined with a subagent filter"),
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
      tail: z.boolean().optional(),
      q: z.string().trim().min(1).max(256).optional(),
      generation: z.string().min(1).max(128).optional(), limit: z.number().int().min(1).max(500).optional(),
      excludeSubagents: z.boolean().optional(),
      excludeTools: z.boolean().optional(),
    }).strict().refine(options => !options.tail || (options.after === 0 && options.usersAfter === 0 &&
      options.searchAfter === undefined && options.q === undefined), "Tail sync cannot include forward cursors or search"),
  }).strict(),
  z.object({ operation: z.literal("event"), historyEpoch: epochSchema.optional(), eventId: z.string().min(1).max(128),
    sequence: sequenceSchema.min(1).optional(), offset: sequenceSchema.optional() }).strict()
    .refine(query => query.offset === undefined || Boolean(query.sequence && query.historyEpoch),
      "Message segments require sequence and historyEpoch"),
  z.object({ operation: z.literal("image"), historyEpoch: epochSchema.optional(), eventId: z.string().min(1).max(128),
    sequence: sequenceSchema.min(1), index: sequenceSchema, before: sequenceSchema.optional(),
    offset: sequenceSchema.max(MAX_HISTORY_IMAGE_TOTAL_BYTES - 1).optional() }).strict(),
  z.object({
    operation: z.literal("tool-details"), historyEpoch: epochSchema.optional(),
    toolCallId: z.string().min(1).max(256), agentId: z.string().min(1).max(256).optional(),
    eventId: z.string().min(1).max(128).optional(),
  }).strict(),
]).transform((query) => query as HistoryQuery);
export const historyReadRequestSchema = terminalReadRequestSchema.extend({
  type: z.literal("history-read-request"), query: historyQuerySchema,
}).strict();
const historyResultBaseSchema = terminalReadRequestSchema.extend({
  type: z.literal("history-read-result"), operation: z.enum(["history", "user-messages", "user-overview", "user-window", "search", "sync", "event", "image", "tool-details"]),
});
export const historyReadResultSchema = z.discriminatedUnion("status", [
  historyResultBaseSchema.extend({
    status: z.literal("ok"),
    reply: z.object({ historyEpoch: epochSchema, data: z.unknown() }).strict(),
  }).strict(),
  historyResultBaseSchema.extend({
    status: z.literal("error"),
    httpStatus: z.union([z.literal(403), z.literal(404), z.literal(409), z.literal(429), z.literal(502), z.literal(504)]),
    code: z.enum(["history_changed", "history_unavailable", "history_busy", "history_missing"]),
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
    abrVersion: releaseVersion.optional(),
    hostname: machineSchema.shape.hostname, sessions: z.array(sessionSchema).max(10000),
    historyCapabilities: z.object({ userNavigation: z.literal(true), images: z.literal(true).optional() }).optional(),
    workspace: z.literal(true).optional(),
    workspaceVersion: z.literal(2).optional(),
    agentSettings: z.literal(true).optional(),
    agentLaunch: z.literal(true).optional(),
    fileTools: z.literal(true).optional(),
    fileUploads: z.literal(true).optional(),
    gitDiff: z.literal(true).optional(),
    fileRevisions: z.literal(true).optional(),
    backgroundSessions: z.literal(true).optional(),
    forkSessions: z.literal(true).optional(),
    sessionLaunchInfo: z.literal(true).optional(),
    terminalStream: z.literal(true).optional(),
    browserPreview: z.literal(true).optional(),
    receiptAcknowledgements: z.literal(true).optional(),
    stopCheck: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("session"), session: sessionSchema }),
  z.object({ type: z.literal("event"), event: eventSchema }),
  z.object({ type: z.literal("ack"), eventId: z.string() }),
  z.object({ type: z.literal("command"), command: commandSchema, stopDeadline: sequenceSchema.optional(), stopCheck: z.literal(true).optional() }),
  commandTargetSchema.extend({ type: z.literal("stop-check"), stopDeadline: sequenceSchema }),
  z.object({ type: z.literal("stop-window"), id: z.string().uuid(), remainingMs: sequenceSchema }),
  z.object({ type: z.literal("result"), result: resultSchema }),
  z.object({ type: z.literal("result-ack"), commandIds: z.array(z.string().uuid()).max(32) }),
  z.object({ type: z.literal("heartbeat") }),
  updateRequest,
  updateReply,
  z.object({ type: z.literal("error"), error: z.string() }),
  terminalReadRequestSchema,
  terminalReadResultSchema,
  historyReadRequestSchema,
  historyReadResultSchema,
  historyChangedSchema,
  interactionReadRequestSchema,
  interactionReadResultSchema,
  inspectionRequestSchema,
  inspectionResultSchema,
  workspaceRequestSchema,
  workspaceResultSchema,
  terminalControlWireSchema,
  terminalOutputWireSchema,
  previewTarget.extend({ type: z.literal("browser-preview"), channel: z.string().uuid() }),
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
export type TerminalContent = z.infer<typeof terminalContentSchema>;
export type TerminalReadRequest = z.infer<typeof terminalReadRequestSchema>;
export type TerminalReadResult = z.infer<typeof terminalReadResultSchema>;
export type HistoryReadRequest = z.infer<typeof historyReadRequestSchema>;
export type HistoryReadResult = z.infer<typeof historyReadResultSchema>;

export function sessionKey(machineId: string, adapter: string, nativeId: string): string {
  return `${machineId}:${adapter}:${nativeId}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
