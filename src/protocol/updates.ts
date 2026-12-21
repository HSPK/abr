import { z } from "zod";

// Older daemons report preparation failures as text, sometimes prefixed with a hostname.
export const releaseChanged = "The latest release changed. Check again.";
export const releaseVersion = z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/);
export function newer(candidate: string, current: string) {
  const parts = releaseVersion.parse(current).split(".");
  for (const [index, part] of releaseVersion.parse(candidate).split(".").entries()) {
    const diff = Number(part) - Number(parts[index]);
    if (diff) return diff > 0;
  }
  return false;
}

export const updateRequest = z.object({
  type: z.literal("update-request"), machineId: z.string().min(1).max(256),
  id: z.string().uuid(), version: releaseVersion, action: z.enum(["prepare", "activate"]),
}).strict();
export const updateReply = z.object({
  type: z.literal("update-reply"), id: z.string().uuid(), error: z.string().min(1).max(512).optional(),
}).strict();
export const updateAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check") }).strict(),
  z.object({ action: z.literal("install"), version: releaseVersion }).strict(),
]);
export const updateStatus = z.object({
  current: releaseVersion, latest: releaseVersion.nullable(),
  daemons: z.array(z.object({ id: z.string(), hostname: z.string(), version: releaseVersion.nullable() })),
  phase: z.enum(["idle", "checking", "preparing", "daemons", "server", "failed"]),
  error: z.string().nullable(),
});
export type UpdateStatus = z.infer<typeof updateStatus>;
export type UpdateAction = z.infer<typeof updateAction>;
export type UpdateReply = z.infer<typeof updateReply>;
