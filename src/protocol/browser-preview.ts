import { z } from "zod";

export const previewDomain = z.string().trim().toLowerCase().transform(value => value.replace(/^\*\.(?=.)/, ""))
  .pipe(z.string().max(210).regex(/^(?:$|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/));
export const previewSettings = z.object({ domain: previewDomain, automatic: z.boolean() }).strict();
export const previewSettingsUpdate = z.object({
  domain: previewDomain.nullable(), previous: previewDomain, previousAutomatic: z.boolean().optional(),
}).strict();
export type PreviewSettingsUpdate = z.infer<typeof previewSettingsUpdate>;

export const previewTarget = z.object({
  machineId: z.string().min(1).max(128),
  host: z.enum(["localhost", "127.0.0.1", "[::1]"]),
  port: z.number().int().min(1).max(65535),
}).strict();
export type PreviewTarget = z.infer<typeof previewTarget>;

export function previewAddress(input: string) {
  const value = input.trim();
  if (value.length > 8192 || /[\x00-\x1f\\]/.test(value)) return;
  const href = /^\d+(?:[/?#]|$)/.test(value) ? `localhost:${value}` : value;
  if (!/^(?:http:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(href)) return;
  try {
    const url = new URL(/^http:\/\//i.test(href) ? href : `http://${href}`);
    if (url.port !== "0") return url;
  } catch { /* Invalid port */ }
}
