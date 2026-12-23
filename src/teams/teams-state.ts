import { open, opendir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requirePrivate } from "../shared/config.js";

const bindingSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128),
  title: z.string().max(256),
  accountId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  owner: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  resetMailbox: z.boolean(),
}).strict();
export type TeamsBinding = z.infer<typeof bindingSchema>;
const stateSchema = z.object({
  version: z.literal(1), mailbox: z.string().uuid(), cursor: z.string().max(512),
  owner: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  ack: z.array(z.string().max(512)).max(128),
  binding: bindingSchema.optional(),
});
export type TeamsState = z.infer<typeof stateSchema>;

export class TeamsStateFile {
  private writing: Promise<void> = Promise.resolve();
  private readonly path: string;
  constructor(private readonly home: string, private readonly accountId?: string) {
    if (accountId !== undefined && !/^[a-f0-9]{64}$/.test(accountId)) throw new Error("Invalid Teams state account");
    this.path = join(home, accountId ? `teams-state-${accountId}.json` : "teams-state.json");
  }
  static async accounts(home: string): Promise<string[]> {
    await requirePrivate(home, true);
    const accounts: string[] = [];
    let scanned = 0;
    for await (const entry of await opendir(home)) {
      if (++scanned > 4096) throw new Error("Too many erga metadata files to restore Teams connections.");
      const match = /^teams-state-([a-f0-9]{64})\.json$/.exec(entry.name);
      if (!match) continue;
      if (accounts.length >= 1024) throw new Error("Too many saved Teams accounts.");
      accounts.push(match[1]!);
    }
    return accounts.sort();
  }
  private async readPath(path: string): Promise<TeamsState | undefined> {
    try {
      await requirePrivate(path, false);
      const file = await open(path, "r");
      try {
        if ((await file.stat()).size > 128 * 1024) throw new Error("Teams metadata is too large");
        return stateSchema.parse(JSON.parse(await file.readFile("utf8")));
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  }
  async load(): Promise<TeamsState | undefined> {
    await this.writing.catch(() => {});
    return this.readPath(this.path);
  }
  async read(owner?: string): Promise<TeamsState> {
    const saved = await this.load();
    if (saved && (saved.owner || !this.accountId || !owner)) return saved;
    const legacy = this.accountId && owner ? await this.readPath(join(this.home, "teams-state.json")) : undefined;
    const state: TeamsState = legacy && owner && legacy.owner === owner
      ? { ...legacy, binding: saved?.binding }
      : saved ?? { version: 1, mailbox: randomUUID(), cursor: "", ack: [] };
    await this.save(state);
    return state;
  }
  save(state: TeamsState): Promise<void> {
    const content = JSON.stringify(stateSchema.parse(state));
    const save = this.writing.catch(() => {}).then(async () => {
      await requirePrivate(this.home, true);
      const path = this.path, temporary = `${path}.${randomUUID()}.tmp`;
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
