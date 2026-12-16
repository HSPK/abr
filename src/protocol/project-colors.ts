import { z } from "zod";
import { projectPath } from "./favorites.js";

export const folderColors = ["default", "red", "orange", "green", "blue", "purple"] as const;
export type FolderColor = typeof folderColors[number];
export const projectColorMutationSchema = z.object({
  machineId: z.string().uuid(), cwd: z.string().max(16384).transform(projectPath), color: z.enum(folderColors),
}).strict();
export const projectColorSchema = projectColorMutationSchema.extend({
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const projectColorsSchema = z.array(projectColorSchema).max(10000);
export type ProjectColorMutation = z.infer<typeof projectColorMutationSchema>;
export type ProjectColor = z.infer<typeof projectColorSchema>;
