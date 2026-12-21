import { z } from "zod";
import { projectPath } from "./favorites.js";

export const folderColors = ["default", "red", "orange", "green", "blue", "purple"] as const;
export const projectIcons = ["cube", "folder", "code", "terminal", "fork", "grid", "star", "autopilot", "skills", "agents", "plan", "messages"] as const;
export type FolderColor = typeof folderColors[number];
export type ProjectIcon = typeof projectIcons[number];
const appearance = z.object({
  machineId: z.string().uuid(), cwd: z.string().max(16384).transform(projectPath),
  color: z.enum(folderColors), icon: z.enum(projectIcons).optional(),
}).strict();
export const projectColorMutationSchema = appearance.partial({ color: true })
  .refine(value => value.color !== undefined || value.icon !== undefined);
export const projectColorSchema = appearance.extend({
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const projectColorsSchema = z.array(projectColorSchema).max(10000);
export type ProjectColorMutation = z.infer<typeof projectColorMutationSchema>;
export type ProjectColor = z.infer<typeof projectColorSchema>;
