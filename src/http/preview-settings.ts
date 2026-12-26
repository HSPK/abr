import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "tldts";
import { z } from "zod";
import { previewDomain, previewSettingsUpdate } from "../protocol/browser-preview.js";
import { requirePrivate, writeSettings } from "../shared/config.js";
import { HttpError } from "../shared/service.js";

const consoleOrigin = z.string().regex(/^https:\/\/[a-z0-9.-]+(?::\d+)?$/).refine(value => {
  try {
    const url = new URL(value);
    return url.origin === value && !url.hostname.startsWith("erga-preview-");
  } catch { return false; }
});
const stored = z.object({ origin: consoleOrigin, domain: previewDomain.nullable() }).strict();

function automaticDomain(host: string | undefined) {
  if (!host || !consoleOrigin.safeParse(`https://${host}`).success) return "";
  const { domain, isIcann, isPrivate } = parse(new URL(`https://${host}`).hostname, { allowPrivateDomains: true });
  if (!domain || !(isIcann || isPrivate)) return "";
  return previewDomain.safeParse(domain).data ?? "";
}

export class PreviewSettings {
  private saving = false;
  private constructor(private readonly home: string, public origin: string, private override: string | null) {}

  static async load(home: string, defaults?: { domain: string; origin: string }) {
    const path = join(home, "browser-preview.json");
    let saved: z.infer<typeof stored> | undefined;
    try {
      await requirePrivate(path, false);
      saved = stored.parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const origin = defaults?.origin ?? process.env.ERGA_PUBLIC_ORIGIN ?? saved?.origin ?? "";
    // A saved empty string disables previews; null explicitly restores automatic mode.
    const domain = saved ? saved.domain : defaults?.domain ?? process.env.ERGA_PREVIEW_DOMAIN ?? null;
    return new PreviewSettings(home, origin ? consoleOrigin.parse(origin) : "", previewDomain.nullable().parse(domain));
  }

  resolve(host: string | undefined) {
    const domain = this.override ?? automaticDomain(host?.toLowerCase());
    return { domain, automatic: this.override === null };
  }

  accepts(origin: string | undefined): origin is string {
    return !!origin && (!this.origin || this.origin === origin) && consoleOrigin.safeParse(origin).success;
  }

  async save(origin: string | undefined, input: unknown) {
    if (!this.accepts(origin)) {
      throw new HttpError(403, "Edit the preview domain from the HTTPS console.");
    }
    const result = previewSettingsUpdate.safeParse(input);
    if (!result.success) throw new HttpError(400, "Enter a domain without a protocol, port or path.");
    const { domain, previous, previousAutomatic } = result.data;
    const current = this.resolve(new URL(origin).host);
    if (this.saving || previous !== current.domain || previousAutomatic !== undefined && previousAutomatic !== current.automatic) {
      throw new HttpError(409, "Preview domain changed. Reopen Settings and try again.");
    }
    if (domain === this.override) return;
    this.saving = true;
    try {
      await writeSettings(this.home, "browser-preview", { origin, domain });
      this.origin = origin;
      this.override = domain;
    } finally { this.saving = false; }
  }
}
