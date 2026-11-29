import { z } from "zod";
import { projectKey } from "./favorites.js";

export const inventoryAliasTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("machine"), machineId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal("project"), machineId: z.string().uuid(), cwd: z.string().max(16384) }).strict(),
]).transform(target => target.kind === "project" ? { ...target, cwd: target.cwd.replace(/[\\/]+$/, "") || target.cwd } : target);
export const inventoryAliasSchema = z.object({
  target: inventoryAliasTargetSchema,
  name: z.string().trim().max(128).regex(/^[^\u0000-\u001f\u007f]*$/),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict();
export const inventoryAliasesSchema = z.array(inventoryAliasSchema).max(10000);
export type InventoryAliasTarget = z.infer<typeof inventoryAliasTargetSchema>;
export type InventoryAlias = z.infer<typeof inventoryAliasSchema>;

export function inventoryAliasKey(target: InventoryAliasTarget) {
  return target.kind === "machine" ? JSON.stringify(["machine", target.machineId])
    : JSON.stringify(["project", projectKey(target.machineId, target.cwd)]);
}
