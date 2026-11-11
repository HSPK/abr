import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requirePrivate } from "./config.js";

const stateSchema = z.object({
  version: z.literal(1), mailbox: z.string().uuid(), cursor: z.string().max(512),
  owner: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  ack: z.array(z.string().max(512)).max(128),
});
export type TeamsState = z.infer<typeof stateSchema>;

export class TeamsStateFile {
  private writing: Promise<void> = Promise.resolve();
  constructor(private readonly home: string) {}
  async read(): Promise<TeamsState> {
    await this.writing.catch(() => {});
    const path = join(this.home, "teams-state.json");
    try {
      await requirePrivate(path, false);
      const file = await open(path, "r");
      try {
        if ((await file.stat()).size > 128 * 1024) throw new Error("Teams metadata is too large");
        return stateSchema.parse(JSON.parse(await file.readFile("utf8")));
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const state: TeamsState = { version: 1, mailbox: randomUUID(), cursor: "", ack: [] };
      await this.save(state);
      return state;
    }
  }
  save(state: TeamsState): Promise<void> {
    const content = JSON.stringify(stateSchema.parse(state));
    const save = this.writing.catch(() => {}).then(async () => {
      await requirePrivate(this.home, true);
      const path = join(this.home, "teams-state.json"), temporary = `${path}.${randomUUID()}.tmp`;
      try {
        const file = await open(temporary, "wx", 0o600);
        try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
        await rename(temporary, path);
        if (process.platform !== "win32") {
          const directory = await open(this.home, "r");
          try { await directory.sync(); } finally { await directory.close(); }
        }
      } finally { await unlink(temporary).catch(() => {}); }
    });
    this.writing = save;
    return save;
  }
}
