import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { agentEndpoint, agentSettingsReply, copilotApiProvider as provider, type Agent, type AgentChange,
  type AgentSettings, type ApiTest, type NativeLaunch } from "../protocol/agent-settings.js";
import type { SessionLaunchSettingsFile } from "../sessions/session-launch-settings.js";
import { HttpError } from "../shared/service.js";
import { codexSettings } from "../codex/settings.js";
import { claudeAccounts, copilotAccounts } from "../sessions/agent-accounts.js";
import { inspectAgent } from "./agent-models.js";

const versionKey = randomBytes(32);
type Row = Record<string, unknown>;
const text = (value: unknown) => typeof value === "string" ? value : "";
const invalid = () => new HttpError(409, "Invalid or unsupported native configuration. Check the CLI settings on this machine.");

function object(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Row;
}
function rows(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid();
  return value.map(object);
}
async function load(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw invalid();
  });
  if (!file) return { path, raw: undefined, data: {} as Row };
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 2 * 1024 * 1024 || process.getuid && info.uid !== process.getuid()) throw invalid();
    const raw = await file.readFile("utf8");
    return { path, raw, data: object(JSON.parse(raw)) };
  } catch { throw invalid(); }
  finally { await file.close(); }
}
type Document = Awaited<ReturnType<typeof load>>;

async function checkDirectory(directory: string) {
  const info = await stat(directory).catch(error => {
    if (error.code !== "ENOENT") throw invalid();
  });
  if (info && (!info.isDirectory() || process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022)))) throw invalid();
}

async function replace(path: string, content: string, expected: string | undefined) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await checkDirectory(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  const file = await open(tmp, "wx", 0o600);
  try {
    try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
    if ((await load(path)).raw !== expected) throw changed();
    await rename(tmp, path);
  } finally { await unlink(tmp).catch(() => {}); }
}
function changed() { return new HttpError(409, "Agent settings changed. Reload before saving."); }

// Do not keep an old key when the user points a client at a different provider.
function keyFor(change: AgentChange, current: AgentSettings, key: string) {
  if (change.access === "account" || change.clearKey) return undefined;
  if (change.apiKey) return change.apiKey;
  if (key && current.baseUrl !== change.baseUrl) throw new HttpError(400, "Enter a new API key or remove the saved key before changing the endpoint.");
  return key || undefined;
}

export class AgentPreferences {
  private readonly busy = new Set<Agent>();
  private readonly reading = new Map<Agent, Promise<AgentSettings>>();
  constructor(private readonly launch: SessionLaunchSettingsFile) {}

  async run(agent: Agent, change?: AgentChange): Promise<AgentSettings> {
    if (change) return this.execute(agent, change);
    const pending = this.reading.get(agent);
    if (pending) return pending;
    const read = this.execute(agent);
    this.reading.set(agent, read);
    try { return await read; }
    finally { this.reading.delete(agent); }
  }

  async check(agent: NativeLaunch["agent"], test?: ApiTest) {
    return this.execute(agent, undefined, (settings, key) => inspectAgent(settings, key, test));
  }

  private async execute(agent: Agent, change?: AgentChange,
    inspect?: (settings: AgentSettings, key: string) => Promise<AgentSettings>): Promise<AgentSettings> {
    if (this.busy.has(agent)) throw new HttpError(409, "Agent settings are busy. Try again.");
    this.busy.add(agent);
    try {
      if (agent === "codex") {
        await checkDirectory(process.env.CODEX_HOME || join(homedir(), ".codex"));
        return await codexSettings(change, keyFor, inspect);
      }
      const root = agent === "copilot" ? process.env.COPILOT_HOME || join(homedir(), ".copilot") :
        process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
      await checkDirectory(root);
      const file = await load(resolve(root, "settings.json"));
      const catalog = agent === "copilot" ? await load(resolve(process.env.COPILOT_PROVIDERS_CONFIG || join(root, "providers.json"))) : undefined;
      if (catalog?.path === file.path) throw invalid();
      const launch = catalog ? await this.launch.read() : undefined;
      const settings = file.data;
      const env = object(settings.env ?? {});
      const providers = rows(catalog?.data.providers), models = rows(catalog?.data.models);
      const own = providers.find(item => item.name === provider);
      const nativeModel = text(settings.model);
      const qualified = catalog && nativeModel.startsWith(`${provider}/`);
      const api = catalog ? !!qualified || settings.modelProviderId === provider : !!(env.ANTHROPIC_BASE_URL || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
      const endpoint = text(catalog ? own?.baseUrl : env.ANTHROPIC_BASE_URL);
      const key = text(catalog ? own?.apiKey : env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
      const model = qualified ? nativeModel.slice(provider.length + 1) : catalog ? nativeModel : text(env.ANTHROPIC_MODEL || settings.model);
      const revision = createHmac("sha256", versionKey).update(JSON.stringify([agent, file.raw, catalog?.raw, launch?.revision])).digest("hex");
      const current = agentSettingsReply.parse({ operation: "agent-settings", agent, revision,
        model, access: api ? "api" : "account", hasKey: !!key,
        baseUrl: agentEndpoint.safeParse(endpoint).success ? endpoint : "",
        protocol: catalog ? own?.type === "anthropic" ? "anthropic" : own?.wireApi === "completions" ? "completions" : "responses"
          : env.ANTHROPIC_AUTH_TOKEN ? "bearer" : "anthropic",
      });
      if (!change) {
        if (inspect && api) return await inspect(current, key);
        const result = { ...current, ...await (agent === "claude" ? claudeAccounts() : copilotAccounts()) };
        return inspect ? await inspect(result, key) : result;
      }
      if (revision !== change.revision) throw changed();
      const nextKey = keyFor(change, current, key);
      const custom = change.access === "api";
      const nextModel = custom && catalog ? `${provider}/${change.model}` : change.model;
      if (nextModel) settings.model = nextModel;
      else delete settings.model;
      if (catalog && launch) {
        if (custom) {
          const entry = { name: provider, baseUrl: change.baseUrl,
            ...(change.protocol === "anthropic" ? { type: "anthropic" } : { type: "openai", wireApi: change.protocol }),
            ...(nextKey && { apiKey: nextKey }) };
          catalog.data.providers = [...providers.filter(item => item.name !== provider), entry];
          catalog.data.models = [...models.filter(item => item.provider !== provider), { id: change.model, provider }];
          settings.modelProviderId = provider;
        } else {
          delete settings.modelProviderId;
          if (api && own) {
            catalog.data.providers = providers.filter(item => item.name !== provider);
            catalog.data.models = models.filter(item => item.provider !== provider);
          }
        }
      } else {
        if (env.ANTHROPIC_MODEL !== undefined) {
          if (change.model) env.ANTHROPIC_MODEL = change.model;
          else delete env.ANTHROPIC_MODEL;
        }
        delete env.ANTHROPIC_BASE_URL;
        delete env.ANTHROPIC_API_KEY;
        delete env.ANTHROPIC_AUTH_TOKEN;
        if (custom) {
          env.ANTHROPIC_BASE_URL = change.baseUrl;
          if (nextKey) env[change.protocol === "bearer" ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY"] = nextKey;
        }
        if (settings.env || custom) settings.env = env;
      }
      const written: { doc: Document; content: string }[] = [];
      try {
        for (const doc of [...(catalog && (custom || api) ? [catalog] : []), file]) {
          const content = JSON.stringify(doc.data, null, 2) + "\n";
          await replace(doc.path, content, doc.raw);
          written.push({ doc, content });
        }
        if (launch) {
          const next = nextModel || null;
          if (launch.defaultModel !== next) await this.launch.write({ ...launch, defaultModel: next,
            defaultReasoningEffort: null, defaultContextTier: null });
        }
      } catch (error) {
        for (const { doc, content } of written.reverse()) {
          if (doc.raw !== undefined) await replace(doc.path, doc.raw, content);
          else if ((await load(doc.path)).raw === content) await unlink(doc.path);
        }
        throw error;
      }
      const version = createHmac("sha256", versionKey)
        .update(JSON.stringify([agent, (await load(file.path)).raw, catalog && (await load(catalog.path)).raw,
          catalog ? (await this.launch.read()).revision : undefined])).digest("hex");
      return { ...current, revision: version, access: change.access, model: change.model, protocol: change.protocol,
        baseUrl: change.baseUrl, hasKey: !!nextKey };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, "Could not read or update native agent settings. Check the CLI and file permissions.");
    } finally { this.busy.delete(agent); }
  }
}
