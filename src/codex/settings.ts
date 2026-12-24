import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { agentEndpoint, agentSettingsReply, type AgentChange, type AgentSettings } from "../protocol/agent-settings.js";
import { HttpError } from "../shared/service.js";
import { version } from "../shared/version.js";
import { singleAccount } from "../sessions/agent-accounts.js";
import { fields, type Fields } from "./rpc.js";

const provider = "erga-api";
const unavailable = () => new HttpError(502, "Codex settings unavailable. Check the installed Codex CLI and config.toml.");

// Use the native TOML editor, including its expectedVersion check. This short-lived
// stdio client never starts or resumes a thread and never returns raw CLI output.
export async function codexSettings(change: AgentChange | undefined,
  keyFor: (change: AgentChange, current: AgentSettings, key: string) => string | undefined,
  inspect?: (current: AgentSettings, key: string) => Promise<AgentSettings>): Promise<AgentSettings> {
  const path = resolve(process.env.CODEX_HOME || resolve(homedir(), ".codex"), "config.toml");
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
    cwd: homedir(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  let counter = 0, buffer = "", closed = false;
  let pending: { id: number; resolve(value: Fields): void; reject(error: Error): void } | undefined;
  function finish() {
    if (closed) return;
    closed = true;
    pending?.reject(unavailable());
    child.stdin.end();
    child.kill();
  }
  function request(method: string, params: Fields): Promise<Fields> {
    if (closed) throw unavailable();
    return new Promise((resolve, reject) => {
      pending = { id: ++counter, resolve, reject };
      child.stdin.write(JSON.stringify({ method, id: counter, params }) + "\n");
    });
  }
  child.on("error", finish);
  child.on("exit", finish);
  child.stdin.on("error", finish);
  child.stdout.on("error", finish);
  child.stdout.setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    if (buffer.length > 4 * 1024 * 1024) return finish();
    for (let end; (end = buffer.indexOf("\n")) !== -1;) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        const message = fields(JSON.parse(line));
        if (!pending || pending.id !== message.id) continue;
        if (message.error) pending.reject(unavailable());
        else pending.resolve(fields(message.result));
        pending = undefined;
      } catch { return finish(); }
    }
  });
  const timer = setTimeout(finish, 8000);
  try {
    await request("initialize", { clientInfo: { name: "erga", title: "erga", version } });
    child.stdin.write('{"method":"initialized"}\n');
    async function read() {
      const { layers } = await request("config/read", { includeLayers: true });
      const layer = Array.isArray(layers) && layers.map(fields).find(row => fields(row.name).type === "user" && !fields(row.name).profile);
      if (!layer || fields(layer.name).file !== path || typeof layer.version !== "string") throw unavailable();
      const config = fields(layer.config), custom = fields(fields(config.model_providers)[provider]);
      const key = typeof custom.experimental_bearer_token === "string" ? custom.experimental_bearer_token : "";
      const current = agentSettingsReply.parse({ operation: "agent-settings", agent: "codex",
        revision: layer.version.replace(/^sha256:/, ""), protocol: "responses", model: config.model ?? "",
        access: config.model_provider === provider ? "api" : "account", hasKey: !!key,
        baseUrl: agentEndpoint.safeParse(custom.base_url).success ? custom.base_url : "",
      });
      return { current, key, expectedVersion: layer.version };
    }
    const { current, key, expectedVersion } = await read();
    if (!change) {
      if (inspect && current.access === "api") return inspect(current, key);
      const reply = await request("account/read", { refreshToken: false }).catch(() => undefined);
      if (!reply || !("account" in reply)) return inspect ? inspect(current, key) : current;
      const account = fields(reply.account);
      const settings = { ...current, ...singleAccount(!!reply.account, account.email, account.type === "apiKey") };
      return inspect ? inspect(settings, key) : settings;
    }
    if (current.revision !== change.revision) throw new HttpError(409, "Codex settings changed. Reload before saving.");
    const api = change.access === "api", nextKey = keyFor(change, current, key);
    const edit = (keyPath: string, value: unknown) => ({ keyPath, value, mergeStrategy: "replace" });
    const edits = [edit("model", change.model || null), edit("model_provider", api ? provider : null)];
    if (api || current.access === "api") edits.push(edit(`model_providers.${provider}`, api ? {
      name: provider, base_url: change.baseUrl, wire_api: "responses", ...(nextKey && { experimental_bearer_token: nextKey }),
    } : null));
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(error => { if (error.code !== "ENOENT") throw unavailable(); });
    if (file) {
      try {
        const info = await file.stat();
        if (!info.isFile() || process.getuid && info.uid !== process.getuid()) throw unavailable();
        if (nextKey && (info.mode & 0o077)) await file.chmod(0o600);
      } finally { await file.close(); }
    }
    const result = await request("config/batchWrite", { expectedVersion, edits });
    if (result.status !== "ok" || typeof result.version !== "string") {
      throw new HttpError(409, "Codex settings were not confirmed or are overridden. Reload before continuing.");
    }
    const saved = await read();
    if (saved.current.access !== change.access || saved.current.model !== change.model ||
        api && (saved.current.baseUrl !== change.baseUrl || saved.key !== (nextKey ?? ""))) {
      throw new HttpError(409, "Codex settings changed. Reload before continuing.");
    }
    return saved.current;
  } finally { clearTimeout(timer); finish(); }
}
