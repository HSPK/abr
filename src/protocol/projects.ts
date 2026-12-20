import { z } from "zod";
import { projectPath } from "./favorites.js";

export const projectTargetSchema = z.object({
  machineId: z.string().min(1).max(128),
  cwd: z.string().min(1).max(4096).transform(projectPath),
}).strict();
export const projectStatuses = ["Planned", "In progress", "Paused", "Completed", "Canceled"] as const;
export const projectDocumentSchema = z.object({
  id: z.string().uuid(),
  title: z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/),
  markdown: z.string().max(65536),
}).strict();
export const projectSchema = projectTargetSchema.extend({
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - 1),
  summary: z.string().trim().max(280).regex(/^[^\r\n]*$/).optional(),
  status: z.enum(projectStatuses),
  progress: z.number().int().min(0).max(100),
  documents: z.array(projectDocumentSchema).max(32).refine(docs => new Set(docs.map(doc => doc.id)).size === docs.length),
}).refine(value => new TextEncoder().encode(JSON.stringify(value.documents)).length <= 256 * 1024);

export type ProjectTarget = z.infer<typeof projectTargetSchema>;
export type Project = z.infer<typeof projectSchema>;
export type ProjectDocument = z.infer<typeof projectDocumentSchema>;
