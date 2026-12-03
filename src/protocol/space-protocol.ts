import { z } from "zod";

export const MAX_SPACE_DOC_BYTES = 1024 * 1024;
export const MAX_SPACE_NODES = 512;
export const MAX_SPACE_LINKS = 1024;
export const MAX_SPACE_CHANGES = 96;
export const MAX_SPACES = 128;
export const spaceIdSchema = z.uuid();
const title = z.string().trim().min(1).max(256);
const sessionId = z.string().min(1).max(512);
const generation = z.string().min(1).max(128);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
const position = z.number().min(-1_000_000).max(1_000_000);
const dimension = z.number().min(1).max(32_768);
const url = z.url({ protocol: /^https?$/ }).max(2048).refine(raw => {
  try { const parsed = new URL(raw); return !parsed.username && !parsed.password; }
  catch { return false; }
});
const status = z.enum(["todo", "doing", "decision", "done"]);
const editable = {
  title: z.string().max(256), body: z.string().max(16_384),
  x: position, y: position, width: dimension, height: dimension,
};
const optional = {
  frameId: spaceIdSchema, sessionId, generation, url, status,
  next: z.string().max(2048), owner: z.string().max(512), collapsed: z.boolean(),
  decisionOptions: z.array(z.string().trim().min(1).max(256)).min(2).max(8)
    .refine(values => new Set(values).size === values.length),
  decisionAnswer: z.string().trim().min(1).max(1024),
};
export function validSpaceDecision(node: { kind: string; decisionOptions?: string[] | undefined; decisionAnswer?: string | undefined }) {
  if (!node.decisionOptions && node.decisionAnswer === undefined) return true;
  return node.kind === "work" && (!node.decisionOptions || node.decisionAnswer === undefined || node.decisionOptions.includes(node.decisionAnswer));
}
export const spaceNodeSchema = z.strictObject({
  id: spaceIdSchema, kind: z.enum(["note", "work", "session", "reference", "frame"]), ...editable,
  ...z.object(optional).partial().shape,
}).refine(validSpaceDecision);
export const spaceLinkSchema = z.strictObject({
  id: spaceIdSchema, from: spaceIdSchema, to: spaceIdSchema, label: z.string().max(256),
});
const patch = z.strictObject({
  ...editable,
  frameId: optional.frameId.nullable(), sessionId: sessionId.nullable(), generation: generation.nullable(),
  url: url.nullable(), status: status.nullable(), next: optional.next.nullable(), owner: optional.owner.nullable(),
  collapsed: optional.collapsed.nullable(), decisionOptions: optional.decisionOptions.nullable(), decisionAnswer: optional.decisionAnswer.nullable(),
}).partial().refine(value => Object.keys(value).length > 0 && Object.values(value).every(field => field !== undefined));
export const spaceOpSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("add"), node: spaceNodeSchema }),
  z.strictObject({ type: z.literal("update"), id: spaceIdSchema, patch }),
  z.strictObject({ type: z.literal("remove"), id: spaceIdSchema }),
  z.strictObject({ type: z.literal("link"), link: spaceLinkSchema }),
  z.strictObject({ type: z.literal("unlink"), id: spaceIdSchema }),
]);
export const spaceOpsRequestSchema = z.strictObject({
  requestId: spaceIdSchema, baseRevision: revision, operations: z.array(spaceOpSchema).min(1).max(64),
});
const summary = z.strictObject({ id: spaceIdSchema, title, revision });
export const spaceListSchema = z.strictObject({ spaces: z.array(summary).max(MAX_SPACES) });
export const spaceDocSchema = summary.extend({
  nodes: z.array(spaceNodeSchema).max(MAX_SPACE_NODES),
  links: z.array(spaceLinkSchema).max(MAX_SPACE_LINKS),
  changes: z.array(z.strictObject({
    revision, at: z.iso.datetime(), actor: z.string().min(1).max(768),
    summary: z.string().min(1).max(512), nodeIds: z.array(spaceIdSchema).max(MAX_SPACE_NODES * 2),
  })).max(MAX_SPACE_CHANGES),
});
export const spaceSelectionSchema = spaceDocSchema.pick({ id: true, revision: true, nodes: true, links: true, changes: true });
export const spaceCreateSchema = z.strictObject({ title, requestId: spaceIdSchema.optional() });
export const spaceGrantSchema = z.strictObject({
  requestId: spaceIdSchema, sessionId, generation, baseRevision: revision.optional(),
  nodeIds: z.array(spaceIdSchema).min(1).max(64).refine(ids => new Set(ids).size === ids.length),
});
export const spaceAgentBindingSchema = z.strictObject({ handoffId: spaceIdSchema, sessionId, generation });
export type SpaceNode = z.infer<typeof spaceNodeSchema>;
export type SpaceLink = z.infer<typeof spaceLinkSchema>;
export type SpaceOp = z.infer<typeof spaceOpSchema>;
export type SpaceDoc = z.infer<typeof spaceDocSchema>;
export type SpaceSelection = z.infer<typeof spaceSelectionSchema>;
export type SpaceList = z.infer<typeof spaceListSchema>;
export type SpaceCreate = z.infer<typeof spaceCreateSchema>;
export type SpaceOpsRequest = z.infer<typeof spaceOpsRequestSchema>;
export type SpaceGrant = z.infer<typeof spaceGrantSchema>;
export type SpaceAgentBinding = z.infer<typeof spaceAgentBindingSchema>;
