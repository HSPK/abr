import { execFile } from "node:child_process";
import { z } from "zod";
import { TEAMS_BRIDGE_URL } from "../protocol/teams-protocol.js";
import type { TeamsAccountSelection } from "./teams-accounts.js";

const RESOURCE = "9f042642-14f3-45c4-a0cd-e334dda5d9f7";
const messageSchema = z.object({
  cursor: z.string().min(1).max(512).regex(/^[^\u0000-\u0020,]+$/u),
  text: z.string().max(65536),
  replyActivityId: z.string().max(512).optional(),
});
export type TeamsMessage = z.infer<typeof messageSchema>;
export interface TeamsIdentity { oid: string; tenant: string }
export interface TeamsTransport {
  health(signal: AbortSignal): Promise<void>;
  identity(signal: AbortSignal): Promise<TeamsIdentity>;
  register(agent: string, signal: AbortSignal): Promise<void>;
  poll(agent: string, since: string, ack: string[], wait: number, signal: AbortSignal): Promise<TeamsMessage[]>;
  send(agent: string, text: string, activityId: string | undefined, signal: AbortSignal): Promise<void>;
}
export class TeamsError extends Error {
  constructor(message: string, readonly retryable = false, readonly httpStatus?: number) { super(message); }
}
interface Credential extends TeamsIdentity { token: string; expires: number }
export type TeamsCredentialReader = (signal: AbortSignal, account?: TeamsAccountSelection) => Promise<string>;

const azureToken: TeamsCredentialReader = (signal, account) => new Promise((resolve, reject) => {
  execFile(process.platform === "win32" ? "az.cmd" : "az",
    ["account", "get-access-token", "--resource", RESOURCE, "--query", "accessToken", "-o", "tsv",
      ...(account ? ["--subscription", account.subscription] : [])],
    { timeout: 15000, maxBuffer: 64 * 1024, encoding: "utf8", windowsHide: true, signal, shell: process.platform === "win32" },
    (error, stdout) => {
      if (error) reject(new TeamsError("Azure login unavailable. Install Azure CLI on the erga server and run az login with your Teams work account."));
      else resolve(stdout.trim());
    });
});

async function conflictHint(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 8192) { await reader.cancel(); return ""; }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!object(body)) return "";
    const detail = [body.code, body.error, body.message].filter(value => typeof value === "string").join(" ").toLowerCase();
    if (["no conversation reference", "conversation reference not found", "missing conversation reference", "no conversation found"].some(text => detail.includes(text))) {
      return "Teams bot chat is not linked. Send a 1:1 message to OMR Harness Bot using the selected Azure account, then reconnect.";
    }
    return "";
  } catch {
    // Keep the HTTP conflict explicit when its optional detail is unreadable.
    return "";
  } finally { reader.releaseLock(); }
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export class TeamsClient implements TeamsTransport {
  private cached: Credential | undefined;
  private owner: TeamsIdentity | undefined;
  constructor(private readonly readCredential: TeamsCredentialReader = azureToken,
    private readonly request: typeof fetch = fetch,
    private readonly selection?: { account: TeamsAccountSelection; validate: () => Promise<void> }) {}

  private async credential(signal: AbortSignal): Promise<Credential> {
    signal.throwIfAborted();
    if (this.cached && this.cached.expires > Date.now()) return this.cached;
    if (this.selection) await this.selection.validate();
    signal.throwIfAborted();
    const token = await this.readCredential(signal, this.selection?.account);
    if (this.selection) await this.selection.validate();
    signal.throwIfAborted();
    let claims: unknown;
    try { claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")); }
    catch { throw new TeamsError("Azure CLI returned an invalid Teams credential. Run az login again."); }
    const parsed = z.object({ oid: z.string().uuid(), tid: z.string().uuid(), exp: z.number().int() }).safeParse(claims);
    if (!parsed.success || parsed.data.exp * 1000 <= Date.now() + 10000) throw new TeamsError("Azure login has expired. Run az login on the erga server.");
    const identity = { oid: parsed.data.oid, tenant: parsed.data.tid };
    if (this.selection) {
      const account = this.selection.account;
      const names = object(claims) ? [claims.preferred_username, claims.upn, claims.unique_name].filter((value): value is string => typeof value === "string") : [];
      if (identity.tenant.toLowerCase() !== account.tenant.toLowerCase() ||
          names.length > 0 && !names.some(name => name.toLowerCase() === account.name.toLowerCase())) {
        throw new TeamsError("Azure returned a credential for a different account. Reconnect Teams; nothing was sent.");
      }
    }
    if (this.owner && (identity.oid !== this.owner.oid || identity.tenant !== this.owner.tenant)) {
      throw new TeamsError("Azure account changed. Disconnect Teams and connect again.");
    }
    this.owner ??= identity;
    // Claims pin routing identity; authentication is performed by the shared service.
    return this.cached = { ...identity, token, expires: Math.min(Date.now() + 60000, parsed.data.exp * 1000 - 10000) };
  }

  async identity(signal: AbortSignal): Promise<TeamsIdentity> {
    const { oid, tenant } = await this.credential(signal);
    return { oid, tenant };
  }

  private async api(path: string, query: Record<string, string>, data: object | undefined, signal: AbortSignal, timeout = 15000): Promise<unknown> {
    const credential = await this.credential(signal);
    const url = new URL(path, TEAMS_BRIDGE_URL);
    url.search = new URLSearchParams(query).toString();
    try {
      const response = await this.request(url, {
        method: data ? "POST" : "GET",
        headers: { authorization: `Bearer ${credential.token}`, "content-type": "application/json" },
        ...(data ? { body: JSON.stringify(data) } : {}),
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      });
      if (!response.ok) {
        if (response.status === 409) {
          const hint = await conflictHint(response);
          const operation = path === "/api/register" ? "registration" : path === "/api/inbox" ? "inbox read" : "reply delivery";
          throw new TeamsError(hint || `Teams ${operation} conflict (HTTP 409). Reconnect this session; nothing was automatically retried.`, false, 409);
        }
        await response.body?.cancel();
        if ([401, 403].includes(response.status)) {
          this.cached = undefined;
          throw new TeamsError("Teams authorization failed. Check az login and CorpNet/VPN on the erga server.", false, response.status);
        }
        throw new TeamsError(`Teams service returned HTTP ${response.status}.`, response.status === 429 || response.status >= 500, response.status);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new TeamsError("Teams returned an empty response.");
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > 256 * 1024) { await reader.cancel(); throw new TeamsError("Teams response exceeded the size limit."); }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TeamsError) throw error;
      throw new TeamsError("Teams service unreachable. Check CorpNet/VPN on the erga server.", true);
    }
  }

  async register(agent: string, signal: AbortSignal) {
    const { oid } = await this.identity(signal);
    const result = await this.api("/api/register", {}, { userOid: oid, agentName: agent }, signal);
    if (!z.object({ ok: z.literal(true) }).safeParse(result).success) throw new TeamsError("Teams machine registration was not confirmed.");
  }
  async health(signal: AbortSignal) {
    const result = await this.api("/healthz", {}, undefined, signal);
    if (!z.object({ status: z.literal("ok") }).safeParse(result).success) throw new TeamsError("Teams service health was not confirmed.");
  }
  async poll(agent: string, since: string, ack: string[], wait: number, signal: AbortSignal) {
    const result = await this.api("/api/inbox", { agent, since, wait: String(wait), ...(ack.length ? { ack: ack.join(",") } : {}) },
      undefined, signal, (wait + 15) * 1000);
    const parsed = z.array(messageSchema).max(128).safeParse(result);
    if (!parsed.success || new Set(parsed.data.map(item => item.cursor)).size !== parsed.data.length) throw new TeamsError("Teams returned an invalid inbox.");
    return parsed.data;
  }
  async send(agent: string, text: string, activityId: string | undefined, signal: AbortSignal) {
    const result = await this.api("/api/send", { agent }, { agent, text: text.slice(0, 8192), ...(activityId ? { activityId } : {}) }, signal);
    if (typeof result === "object" && result !== null && ("error" in result || "ok" in result && result.ok === false)) {
      throw new TeamsError("Teams could not deliver the reply. Install the Teams bot and send it a first DM.");
    }
    if (!result || typeof result !== "object" || Array.isArray(result) || !Object.keys(result).length) {
      throw new TeamsError("Teams delivery was not confirmed. No automatic retry.");
    }
  }
}
