import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { TeamsAccounts } from "../protocol/teams-protocol.js";

export type TeamsAccountRead = (signal: AbortSignal) => Promise<unknown>;
export class AccountReadError extends Error {}
export interface TeamsAccountSelection { id: string; name: string; tenant: string; subscription: string }

const readAzureAccounts: TeamsAccountRead = signal => new Promise((resolve, reject) => {
  execFile(process.platform === "win32" ? "az.cmd" : "az",
    ["account", "list", "--query", "[].{name:user.name,type:user.type,current:isDefault,subscription:id,tenant:tenantId}", "--output", "json", "--only-show-errors"],
    { timeout: 10000, maxBuffer: 128 * 1024, encoding: "utf8", windowsHide: true, signal, shell: process.platform === "win32" },
    (error, stdout) => {
      if (error) {
        reject(new AccountReadError(error.code === "ENOENT"
          ? "Install Azure CLI on the erga server."
          : "Cannot read Azure accounts. Check az login on the erga server."));
        return;
      }
      try { resolve(JSON.parse(stdout) as unknown); }
      catch { reject(new AccountReadError("Azure CLI returned an invalid account list.")); }
    });
});
const sourceSchema = z.array(z.object({
  name: z.string().trim().min(1).max(256).refine(value => !/[\u0000-\u001f\u007f]/u.test(value)),
  type: z.string().max(64), current: z.boolean(),
  subscription: z.string().uuid().optional(), tenant: z.string().uuid().optional(),
})).max(2048);

export class TeamsAccountReader {
  private readonly controller = new AbortController();
  private pending: Promise<TeamsAccounts> | undefined;
  private choices = new Map<string, TeamsAccountSelection>();
  private profiles: z.infer<typeof sourceSchema> = [];
  constructor(private readonly source: TeamsAccountRead = readAzureAccounts) {}

  read(): Promise<TeamsAccounts> {
    if (!this.pending) this.pending = this.inspect().finally(() => { this.pending = undefined; });
    return this.pending;
  }
  async resolve(id?: string): Promise<TeamsAccountSelection> {
    const result = await this.read();
    if (result.status === "unavailable") throw new AccountReadError(result.error ?? "Azure account list unavailable.");
    const selected = id ?? result.accounts.find(account => account.current && account.type === "user")?.id;
    const account = selected ? this.choices.get(selected) : undefined;
    if (!account) throw new AccountReadError(id
      ? "The selected Azure account is no longer available. Refresh accounts and select it again."
      : "Choose a signed-in Azure user account for Teams.");
    return { ...account };
  }
  async validate(account: TeamsAccountSelection): Promise<void> {
    const result = await this.read();
    if (result.status === "unavailable") throw new AccountReadError(result.error ?? "Azure account list unavailable.");
    const matches = this.profiles.filter(item => item.subscription?.toLowerCase() === account.subscription.toLowerCase());
    if (!matches.length || matches.some(item => item.type.toLowerCase() !== "user" ||
        item.tenant?.toLowerCase() !== account.tenant.toLowerCase() || item.name.toLowerCase() !== account.name.toLowerCase())) {
      throw new AccountReadError("The selected Azure account changed or was removed. Reconnect Teams; the active account was not substituted.");
    }
  }
  private async inspect(): Promise<TeamsAccounts> {
    try {
      this.controller.signal.throwIfAborted();
      const source = sourceSchema.safeParse(await this.source(this.controller.signal));
      this.controller.signal.throwIfAborted();
      if (!source.success) throw new AccountReadError("Azure CLI returned an invalid account list.");
      const choices = new Map<string, TeamsAccountSelection>();
      const accounts = new Map<string, TeamsAccounts["accounts"][number]>();
      for (const item of source.data) {
        const type = item.type.toLowerCase() === "user" ? "user"
          : ["serviceprincipal", "managedidentity"].includes(item.type.toLowerCase()) ? "service" : "unknown";
        const key = JSON.stringify([type, item.name.toLowerCase(), item.tenant?.toLowerCase() ?? ""]);
        const previous = accounts.get(key);
        const id = type === "user" && item.subscription && item.tenant
          ? createHash("sha256").update(key).digest("hex") : undefined;
        if (id && (!choices.has(id) || item.subscription!.localeCompare(choices.get(id)!.subscription) < 0)) {
          choices.set(id, { id, name: item.name, tenant: item.tenant!.toLowerCase(), subscription: item.subscription!.toLowerCase() });
        }
        accounts.set(key, { name: item.name, type, current: item.current || previous?.current === true,
          ...(id ? { id, tenant: item.tenant!.toLowerCase() } : {}) });
        if (accounts.size > 32) throw new AccountReadError("Too many cached Azure accounts. Check az account list on the erga server.");
      }
      const list = [...accounts.values()].sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
      this.choices = choices;
      this.profiles = source.data;
      return { status: list.some(item => item.type === "user" && (item.id || item.current)) ? "user" : list.length ? "no_user" : "signed_out", accounts: list };
    } catch (error) {
      this.choices.clear(); this.profiles = [];
      return { status: "unavailable", accounts: [], error: error instanceof AccountReadError ? error.message : "Azure account check failed. Check Azure CLI on the erga server." };
    }
  }
  close() { this.controller.abort(); this.choices.clear(); this.profiles = []; }
}
