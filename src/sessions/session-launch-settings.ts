import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { requirePrivate } from "../shared/config.js";
import { HttpError } from "../shared/service.js";
import { sessionLaunchSettingsSchema, type SessionLaunchSettings } from "../protocol/machine-workspace-protocol.js";

const modelDefaults = { defaultModel: null, defaultReasoningEffort: null, defaultContextTier: null };

export class SessionLaunchSettingsFile {
  private writing: Promise<unknown> = Promise.resolve();
  constructor(private readonly home: string) {}
  async read(): Promise<SessionLaunchSettings> {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    await requirePrivate(this.home, true);
    const path = join(this.home, "session-launch-settings.json");
    try {
      await requirePrivate(path, false);
      const file = await open(path, "r");
      try {
        if ((await file.stat()).size > 4096) throw new Error("Oversized settings");
        const settings = sessionLaunchSettingsSchema.parse(JSON.parse(await file.readFile("utf8")));
        return { ...modelDefaults, ...settings, defaultLauncher: settings.defaultLauncher ?? "tmux" };
      } finally { await file.close(); }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { ...modelDefaults, revision: 0, tmux: { mode: "isolated" }, defaultLauncher: "tmux" };
      throw new HttpError(409, "Session launch settings are invalid or inaccessible. Check session-launch-settings.json on the daemon.");
    }
  }
  write(input: SessionLaunchSettings): Promise<SessionLaunchSettings> {
    const settings = sessionLaunchSettingsSchema.parse(input);
    const operation = this.writing.catch(() => {}).then(async () => {
      const previous = await this.read();
      if (settings.revision !== previous.revision) throw new HttpError(409, "Launch settings changed. Reload before saving.");
      const next = { ...previous, ...settings, revision: settings.revision + 1 };
      if (!next.defaultModel || next.defaultModel === "auto") {
        next.defaultReasoningEffort = next.defaultContextTier = null;
      } else if (next.defaultModel !== previous.defaultModel) {
        next.defaultReasoningEffort = settings.defaultReasoningEffort ?? null;
        next.defaultContextTier = settings.defaultContextTier ?? null;
      }
      const path = join(this.home, "session-launch-settings.json"), temporary = `${path}.${randomUUID()}.tmp`;
      try {
        const file = await open(temporary, "wx", 0o600);
        try { await file.writeFile(JSON.stringify(next)); await file.sync(); } finally { await file.close(); }
        await rename(temporary, path);
        const directory = await open(this.home, "r");
        try { await directory.sync(); } finally { await directory.close(); }
      } finally {
        await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
      return next;
    });
    this.writing = operation;
    return operation;
  }
}
