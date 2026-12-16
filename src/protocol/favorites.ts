import { z } from "zod";

export function projectPath(cwd: string) { return cwd.replace(/[\\/]+$/, "") || cwd; }
export function projectKey(machineId: string, cwd: string) {
  return JSON.stringify([machineId, projectPath(cwd)]);
}
export const favoriteTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("session"), sessionId: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal("project"), machineId: z.string().uuid(), cwd: z.string().max(16384) }).strict(),
]).transform(target => target.kind === "project" ? { ...target, cwd: projectPath(target.cwd) } : target);
export const favoriteMutationSchema = z.object({ target: favoriteTargetSchema, starred: z.boolean() }).strict();
export const favoritesSchema = z.object({
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  items: z.array(favoriteTargetSchema).max(10000),
}).strict();
export type FavoriteTarget = z.infer<typeof favoriteTargetSchema>;
export type Favorites = z.infer<typeof favoritesSchema>;
export interface FavoriteChange { target: FavoriteTarget; starred: boolean; revision: number }
export function favoriteKey(target: FavoriteTarget) {
  return target.kind === "session" ? JSON.stringify(["session", target.sessionId])
    : JSON.stringify(["project", projectKey(target.machineId, target.cwd)]);
}
