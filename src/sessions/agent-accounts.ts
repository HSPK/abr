import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import { agentAccountSchema, type AgentAccount, type AgentSettings } from "../protocol/agent-settings.js";
import { readCopilotMetadata } from "./copilot-metadata.js";

type Identity = Pick<AgentSettings, "accounts" | "signedIn" | "apiAuth">;
const exec = promisify(execFile);
const authStatus = z.object({
  isAuthenticated: z.boolean(), login: z.string().optional(), host: z.string().optional(), authType: z.string().optional(),
});
const user = z.object({ authInfo: z.object({
  login: z.string().optional(), host: z.string().optional(),
  copilotUser: z.object({ login: z.string().optional() }).nullish(),
}) });

function hostName(value?: string) {
  if (!value) return "github.com";
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    if (url.protocol === "https:" && !url.username && !url.password) return url.host;
  } catch { return undefined; }
}

export async function copilotAccounts(): Promise<Identity> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(ERGA_|ABR_)|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|AUTHORIZATION|API_KEY/i.test(name)));
  return readCopilotMetadata({ executable: "copilot", env, cwd: homedir(), timeoutMs: 6500, useLoggedInUser: true }, async call => {
    const status = authStatus.parse(await call("auth.getStatus"));
    const accounts = new Map<string, AgentAccount>();
    function add(login: string | undefined, host: string | undefined, active: boolean) {
      const domain = hostName(host);
      if (!domain) return;
      const row = agentAccountSchema.safeParse({ login, host: domain, active });
      if (!row.success) return;
      const key = `${domain}/${row.data.login.toLowerCase()}`;
      if (!accounts.has(key)) accounts.set(key, row.data);
    }
    const apiAuth = status.isAuthenticated && status.authType === "api-key";
    if (status.isAuthenticated && !apiAuth) add(status.login, status.host, true);
    // getAllUsers can include private auth material. Only project display identity;
    // never keep the native row, selection IDs or credential fields.
    const rows = await call("account.getAllUsers").catch(() => undefined);
    if (Array.isArray(rows)) for (const raw of rows) {
      const item = user.safeParse(raw);
      if (!item.success) continue;
      const { login, host, copilotUser } = item.data.authInfo;
      add(login || copilotUser?.login, host, false);
    }
    return { signedIn: status.isAuthenticated || accounts.size > 0, accounts: [...accounts.values()], ...(apiAuth && { apiAuth }) };
  }).catch(() => ({}));
}

export function singleAccount(signedIn: boolean, login?: unknown, apiAuth = false): Identity {
  const row = agentAccountSchema.safeParse({ login, active: true });
  return { signedIn, accounts: signedIn && !apiAuth && row.success ? [row.data] : [], ...(apiAuth && { apiAuth }) };
}

export async function claudeAccounts(): Promise<Identity> {
  try {
    const { stdout } = await exec("claude", ["auth", "status", "--json"], {
      cwd: homedir(), timeout: 3500, maxBuffer: 32768,
      env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    });
    const status = z.object({ loggedIn: z.boolean(), authMethod: z.string().optional(), email: z.string().nullish() })
      .parse(JSON.parse(stdout));
    return singleAccount(status.loggedIn, status.email, status.loggedIn && status.authMethod === "api_key");
  } catch (error) {
    return (error as { code?: number }).code === 1 ? singleAccount(false) : {};
  }
}
