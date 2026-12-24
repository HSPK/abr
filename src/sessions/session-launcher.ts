import { constants } from "node:fs";
import { access, link, lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { extensionStatus } from "./extension.js";
import { HttpError } from "../shared/service.js";
import { requirePrivate } from "../shared/config.js";
import { herdrProfile, launchWrapper, managerWrapper, sessionManagerName, shellQuote } from "./session-launch-profiles.js";
import { SessionLaunchSettingsFile } from "./session-launch-settings.js";
import { AgentPreferences } from "../workspace/agent-settings.js";
import type { NativeLaunch } from "../protocol/agent-settings.js";
import type { NativeAdapter } from "./native-adapter.js";
import { forkNativeSession } from "./session-fork.js";
import { readNativeSessions } from "./session-recents.js";
import { tmuxTargetSchema, herdrTargetSchema, herdrSessionSchema, launchNamesSchema, resumeSourceSchema, sessionLaunchSchema,
  workspaceReplySchema, type LaunchNames, type ResumeSource, type ForkSource, type SessionLauncherKind, type TmuxTarget,
  type HerdrTarget, type WorkspaceReply } from "../protocol/machine-workspace-protocol.js";
import { HerdrLauncher, herdrLocationSchema } from "./session-launch-herdr.js";
import { forkSessionTitle, launchLabel, launchProject, pendingSessionTitle } from "../protocol/session-names.js";

const exec = promisify(execFile);
type LaunchReply = Extract<WorkspaceReply, { operation: "session-open" | "session-fork" | "session-resume" }>;
const tmuxLocationSchema = z.object({
  socket: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
  session: z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u), window: z.string().regex(/^@\d{1,12}$/),
});
const tmuxLabel = (title: string) => title.replaceAll("#", "＃").replaceAll(";", "；");
interface LauncherOptions {
  adapter?: (agent: NativeLaunch["agent"]) => NativeAdapter | undefined;
  executable?: string;
  copilotHome?: string;
  extensionInstalled?: () => Promise<boolean>;
  executables?: Partial<Record<"tmux" | "herdr" | "systemd-run" | "systemctl" | "claude", string>>;
  serviceScope?: boolean;
  environment?: NodeJS.ProcessEnv;
  resolveForkSource?: (source: ForkSource) => { nativeSessionId: string; cwd: string; title?: string };
  currentTitle?: (nativeSessionId: string) => string | undefined;
  forkNative?: typeof forkNativeSession;
  readNative?: typeof readNativeSessions;
  isSessionConnected?: (nativeSessionId: string) => boolean;
}
export class SessionLauncher {
  readonly settings: SessionLaunchSettingsFile;
  readonly preferences: AgentPreferences;
  private readonly home: string;
  private readonly nativeHome: string;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly work = new Set<Promise<LaunchReply>>();
  private readonly renaming = new Map<string, string | undefined>();
  private listing = 0;
  private closed = false;
  constructor(home: string, private readonly options: LauncherOptions = {}) {
    this.home = resolve(home);
    this.nativeHome = resolve(options.copilotHome ?? process.env.COPILOT_HOME ?? join(homedir(), ".copilot"));
    this.settings = new SessionLaunchSettingsFile(this.home);
    this.preferences = new AgentPreferences(this.settings);
  }
  /** Read only the latest committed launch receipt bound to this native session. */
  async launchInfo(nativeSessionId: string): Promise<Extract<WorkspaceReply, { operation: "session-launch-info" }>> {
    const nativeId = sessionLaunchSchema.shape.nativeSessionId.parse(nativeSessionId).toLowerCase();
    const directory = join(this.home, "session-launches");
    let record;
    try {
      await requirePrivate(directory, true);
      record = await this.readReceipt(join(directory, `${nativeId}.launch`));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      return { operation: "session-launch-info", nativeSessionId, launch: null };
    }
    const reply = workspaceReplySchema.safeParse(record.reply);
    if (!reply.success || (reply.data.operation !== "session-open" && reply.data.operation !== "session-fork" && reply.data.operation !== "session-resume") ||
      reply.data.nativeSessionId.toLowerCase() !== nativeId) {
      throw new HttpError(409, "Invalid session launch receipt");
    }
    if (reply.data.launcher === "app-server") return { operation: "session-launch-info", nativeSessionId, launch: null };
    return { operation: "session-launch-info", nativeSessionId, launch: { launcher: reply.data.launcher, attach: reply.data.attach } };
  }
  /** Bound receipt reads and reject non-private, non-regular or malformed files. */
  private async readReceipt(receipt: string) {
    const file = await open(receipt, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 16384 || process.platform !== "win32" && (info.mode & 0o077) !== 0 ||
        process.getuid && info.uid !== process.getuid()) throw new HttpError(409, "Invalid launch receipt");
      const bytes = Buffer.alloc(16385);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > 16384) throw new HttpError(409, "Invalid launch receipt");
      const record: unknown = JSON.parse(bytes.subarray(0, length).toString("utf8"));
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new HttpError(409, "Invalid launch receipt");
      return { fingerprint: "fingerprint" in record ? record.fingerprint : undefined, reply: "reply" in record ? record.reply : undefined,
        autoTitle: "autoTitle" in record && record.autoTitle === true,
        tmuxLocation: "tmuxLocation" in record ? record.tmuxLocation : undefined,
        herdrLocation: "herdrLocation" in record ? record.herdrLocation : undefined };
    } catch (error) {
      if (error instanceof SyntaxError) throw new HttpError(409, "Invalid launch receipt");
      throw error;
    } finally { await file.close(); }
  }
  /** Only replace the original placeholder, never a user label or a different launch. */
  async syncTitle(nativeId: string, value: string) {
    if (this.closed || !sessionLaunchSchema.shape.nativeSessionId.safeParse(nativeId).success) return;
    if (this.renaming.has(nativeId)) {
      this.renaming.set(nativeId, value);
      return;
    }
    if (this.renaming.size >= 32) return;
    try {
      for (let next: string | undefined = value; next && !this.closed; next = this.renaming.get(nativeId)) {
        this.renaming.set(nativeId, undefined);
        const title = launchLabel(next);
        if (!title || /^(?:Copilot(?:: .*)?|New (?:Copilot )?session|Untitled session)$/i.test(title)) continue;
        await this.renamePending(nativeId, next, title);
      }
    } finally { this.renaming.delete(nativeId); }
  }
  private async renamePending(nativeId: string, value: string, title: string) {
    try {
      const directory = join(this.home, "session-launches");
      await requirePrivate(directory, true);
      const record = await this.readReceipt(join(directory, `${nativeId}.launch`));
      if (!record.autoTitle) return;
      const reply = workspaceReplySchema.parse(record.reply);
      if (reply.operation !== "session-open" || reply.agent || reply.launcher === "app-server" ||
          reply.nativeSessionId !== nativeId || reply.id.toLowerCase() !== nativeId) return;
      const pending = pendingSessionTitle(reply.id);
      const binary = await this.executable(reply.launcher);
      const closed = () => this.closed || !!this.options.currentTitle && this.options.currentTitle(nativeId) !== value;
      if (!binary || closed()) return;
      const env = this.environment();
      if (reply.launcher === "herdr") {
        const location = herdrLocationSchema.parse(record.herdrLocation);
        await new HerdrLauncher(binary, env, location.session).renamePending(location, pending, title, closed);
      } else {
        const { socket, session, window } = tmuxLocationSchema.parse(record.tmuxLocation);
        const target = `=${session}:${window}`, options = { env, timeout: 2000, maxBuffer: 16384 };
        const current = await exec(binary, ["-L", socket, "display-message", "-p", "-t", target,
          "#{session_name}:#{window_id}:#{window_name}"], options);
        if (!closed() && current.stdout === `${session}:${window}:${pending}\n`) {
          await exec(binary, ["-L", socket, "rename-window", "-t", target, tmuxLabel(title)], options);
        }
      }
    } catch { /* External sessions and closed windows have no live launch target. */ }
  }
  private async executable(name: "copilot" | "claude" | "tmux" | "herdr" | "systemd-run" | "systemctl" = "copilot") {
    const override = name === "copilot" ? this.options.executable : this.options.executables?.[name];
    const candidates = override ? [override] :
      [...new Set([...(process.env.PATH ?? "").split(delimiter), dirname(process.execPath), join(homedir(), ".local", "bin")])]
        .filter(isAbsolute).map(path => join(path, name));
    for (const candidate of candidates) {
      try {
        await access(candidate, constants.X_OK);
        const path = await realpath(candidate);
        if ((await lstat(path)).isFile()) return path;
      } catch { /* Try the next installed executable. */ }
    }
    return undefined;
  }
  private async userScope() {
    if (!(this.options.serviceScope ?? Boolean(process.env.INVOCATION_ID))) return null;
    const [runner, control] = await Promise.all([this.executable("systemd-run"), this.executable("systemctl")]);
    if (!runner || !control) return undefined;
    try {
      const { stdout } = await exec(control, ["--user", "show", "--property=Version", "--value"], { timeout: 2000, maxBuffer: 16384 });
      return Number.parseInt(stdout, 10) >= 254 ? runner : undefined;
    } catch { return undefined; }
  }
  private async installed() {
    return this.options.extensionInstalled ? this.options.extensionInstalled() : (await extensionStatus()).installed;
  }
  private async launcherReason(binary: string | undefined, scope: string | null | undefined, kind: SessionLauncherKind) {
    if (!binary) return "Not installed on this machine.";
    if (scope === undefined) return "Independent user units require systemd 254 or newer.";
    if (kind === "herdr") {
      try {
        const { stdout } = await exec(binary, ["--default-config"], { timeout: 2000, maxBuffer: 128 * 1024 });
        if (!stdout.includes("default_shell") || !stdout.includes("resume_agents_on_restore")) throw new Error("Unsupported Herdr");
      } catch { return "Update Herdr to support isolated session launches."; }
    }
    return undefined;
  }
  async capabilities() {
    const launchers: { id: SessionLauncherKind; available: boolean; reason?: string }[] =
      [{ id: "tmux", available: false }, { id: "herdr", available: false }];
    const settings = await this.settings.read();
    const base = { background: true as const, resume: true as const, herdrTargets: true as const, herdrSessionSelection: true as const,
      launchNames: true as const, ...(this.options.resolveForkSource ? { fork: true as const } : {}), settings, launchers };
    if (process.platform === "win32") return { ...base, available: false, reason: "Background session launching requires Linux or macOS." };
    const [tmux, herdr, scope] = await Promise.all([this.executable("tmux"), this.executable("herdr"), this.userScope()]);
    for (const [index, binary] of [[0, tmux], [1, herdr]] as const) {
      const reason = await this.launcherReason(binary, scope, launchers[index]!.id);
      launchers[index]!.available = !reason;
      if (reason) launchers[index]!.reason = reason;
    }
    if (!await this.executable()) return { ...base, available: false, reason: "Install Copilot CLI on this machine." };
    if (!await this.installed()) return { ...base, available: false, reason: "Install the erga extension for this machine's user first." };
    return { ...base, available: launchers.some(item => item.available), reason: undefined };
  }
  async checkAgent(agent: NativeLaunch["agent"]) {
    const adapter = this.options.adapter?.(agent);
    if (!adapter || (agent === "codex" ? !adapter.canLaunch?.() : !await this.executable("claude"))) {
      throw new HttpError(409, "Enable this agent on the selected machine and check its CLI.");
    }
    return this.preferences.check(agent);
  }
  forkSource(source: ForkSource) {
    if (!this.options.resolveForkSource) throw new HttpError(409, "Fork is unavailable on this daemon.");
    return this.options.resolveForkSource(source);
  }
  private environment() {
    return Object.fromEntries(Object.entries(this.options.environment ?? process.env).filter(([key, value]) => value !== undefined &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !/(TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|AUTHORIZATION)/i.test(key) &&
      key !== "TMUX" && key !== "TMUX_PANE" && !key.startsWith("HERDR_"))) as Record<string, string>;
  }
  private nativeEnvironment() {
    const env = this.environment();
    return { ...env, ERGA_HOME: this.home, ABR_HOME: this.home, COPILOT_HOME: this.nativeHome,
      PATH: [dirname(process.execPath), env.PATH ?? process.env.PATH ?? ""].join(delimiter) };
  }
  async recentSessions(cwd: string) {
    if (this.closed) throw new HttpError(409, "Session launcher is stopping");
    if (this.listing >= 2) throw new HttpError(429, "Too many native session inspections");
    this.listing++;
    try {
      const executable = await this.executable();
      if (!executable) throw new HttpError(409, "Install Copilot CLI on this machine.");
      const result = await (this.options.readNative ?? readNativeSessions)(executable, cwd, this.nativeEnvironment());
      for (const session of result.sessions) session.inUse ||= Boolean(this.options.isSessionConnected?.(session.nativeSessionId));
      return { operation: "session-recents" as const, ...result };
    } finally { this.listing--; }
  }
  private async validateResume(executable: string, source: ResumeSource, cwd: string) {
    if (this.options.isSessionConnected?.(source.nativeSessionId)) throw new HttpError(409, "This session is already connected. Open it from the session list.");
    const result = await (this.options.readNative ?? readNativeSessions)(executable, cwd, this.nativeEnvironment(), source.nativeSessionId);
    const session = result.sessions.find(item => item.nativeSessionId === source.nativeSessionId);
    if (!session) throw new HttpError(404, "The saved session is no longer available.");
    if (session.inUse) throw new HttpError(409, "This session is already running on the selected machine.");
    if (session.modifiedAt !== source.modifiedAt || !session.cwd || await realpath(session.cwd) !== cwd) {
      throw new HttpError(409, "The saved session changed. Refresh recent sessions before resuming.");
    }
    if (this.closed || this.options.isSessionConnected?.(source.nativeSessionId)) throw new HttpError(409, "The session or launcher changed before resume.");
    return session.title;
  }
  async herdrWorkspaces(session: string) {
    const parsed = herdrSessionSchema.safeParse(session);
    if (!parsed.success) throw new HttpError(400, "Invalid Herdr session name");
    if (this.closed) throw new HttpError(409, "Session launcher is stopping");
    if (this.listing >= 4) throw new HttpError(429, "Too many Herdr inspections");
    this.listing++;
    try {
      const binary = await this.executable("herdr");
      if (!binary) throw new HttpError(409, "Herdr is not installed on this machine");
      return { operation: "herdr-workspaces" as const, session, ...await new HerdrLauncher(binary, this.environment(), session).list() };
    } finally { this.listing--; }
  }
  async herdrSessions() {
    if (this.closed) throw new HttpError(409, "Session launcher is stopping");
    if (this.listing >= 4) throw new HttpError(429, "Too many Herdr inspections");
    this.listing++;
    try {
      const binary = await this.executable("herdr");
      if (!binary) throw new HttpError(409, "Herdr is not installed on this machine");
      return { operation: "herdr-sessions" as const, sessions: await new HerdrLauncher(binary, this.environment(), "").sessions() };
    } finally { this.listing--; }
  }
  launch(id: string, cwd: string, launcher: SessionLauncherKind = "tmux", target?: TmuxTarget, source?: ForkSource, herdr?: HerdrTarget, resume?: ResumeSource, names?: LaunchNames, native?: NativeLaunch): Promise<LaunchReply> {
    if (this.closed) return Promise.reject(new HttpError(409, "Session launcher is stopping"));
    if (this.work.size >= 8) return Promise.reject(new HttpError(429, "Too many session launches"));
    const operation = this.start(id, cwd, launcher, target, source, herdr, resume, names, native).finally(() => this.work.delete(operation));
    this.work.add(operation);
    return operation;
  }
  private async start(id: string, cwd: string, launcher: SessionLauncherKind, target?: TmuxTarget, source?: ForkSource, herdr?: HerdrTarget, resume?: ResumeSource, names?: LaunchNames, native?: NativeLaunch): Promise<LaunchReply> {
    const deadline = Date.now() + 40000;
    const checkDeadline = () => {
      if (Date.now() >= deadline || this.closed) throw new HttpError(409,
        `${resume ? "Resume launch" : "Session launch"} expired or stopped; no process was launched.`);
    };
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new HttpError(400, "Invalid session ID");
    const codex = native?.agent === "codex";
    if (native && (source || resume || codex && (target || herdr || launcher !== "tmux"))) throw new HttpError(400, "Invalid agent launch target.");
    if (launcher !== "tmux" && launcher !== "herdr") throw new HttpError(400, "Choose tmux or Herdr");
    if (launcher !== "tmux" && target) throw new HttpError(400, "tmux settings cannot be used with Herdr");
    if (launcher !== "herdr" && herdr) throw new HttpError(400, "Herdr settings cannot be used with tmux");
    if (resume && (source || !resumeSourceSchema.safeParse(resume).success || resume.nativeSessionId !== resume.nativeSessionId.toLowerCase() ||
      id.toLowerCase() === resume.nativeSessionId)) throw new HttpError(400, "Invalid resume target or launch ID");
    const parsedHerdr = herdr === undefined ? undefined : herdrTargetSchema.safeParse(herdr);
    if (parsedHerdr && !parsedHerdr.success) throw new HttpError(400, "Invalid Herdr session, Space or tab name");
    const herdrTarget = parsedHerdr?.data;
    let nativeSessionId = resume?.nativeSessionId ?? id.toLowerCase();
    const operation = resume ? "session-resume" : source ? "session-fork" : "session-open";
    const settings = !codex && launcher === "tmux" && !target ? await this.settings.read() : undefined;
    const tmux = tmuxTargetSchema.parse(target ?? settings?.tmux ?? { mode: "isolated" });
    const identity: unknown[] = [cwd, launcher, launcher === "tmux" ? tmux : herdrTarget ?? null];
    if (source) identity.push([source.sessionId, source.generation]);
    if (resume) identity.push(["resume", resume.nativeSessionId, resume.modifiedAt]);
    if (names) identity.push(launchNamesSchema.parse(names));
    if (native) identity.push([native.agent, native.revision]);
    const signature = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const directory = join(this.home, "session-launches"), receipt = join(directory, `${id.toLowerCase()}.json`);
    await mkdir(directory, { recursive: true, mode: 0o700 }); await requirePrivate(directory, true);
    try {
      const existing = await this.readReceipt(receipt);
      if (existing.fingerprint && existing.fingerprint !== signature) throw new HttpError(409, "Launch ID already belongs to another request.");
      const parsed = workspaceReplySchema.safeParse(existing.reply);
      if (existing.fingerprint === signature && parsed.success && parsed.data.operation === operation && parsed.data.id === id) return parsed.data;
      throw new HttpError(409, "This launch was already requested. Check the manager or session list; it was not restarted.");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const defaults = !native && operation === "session-open" ? settings ?? await this.settings.read() : undefined;
    if (!resume && !native) try {
      await lstat(join(this.nativeHome, "session-state", nativeSessionId));
      throw new HttpError(409, "That session already exists. Open it from the session list.");
    } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    if ((await readdir(directory)).filter(name => name.endsWith(".json")).length >= 4096) throw new HttpError(429, "Session launch receipt limit reached.");
    if (process.platform === "win32") throw new HttpError(409, "Background session launching requires Linux or macOS.");
    const config = native ? await this.checkAgent(native.agent) : undefined;
    if (native && (!config?.launchReady || config.revision !== native.revision)) {
      throw new HttpError(400, "Agent settings changed or unavailable. Check the account or test the default model.");
    }
    const [executable, manager, scope, installed] = await Promise.all([
      codex ? undefined : this.executable(native ? "claude" : "copilot"), codex ? undefined : this.executable(launcher),
      codex ? null : this.userScope(), native ? true : this.installed(),
    ]);
    if (!codex && !executable) throw new HttpError(409, `Install ${native ? "Claude Code" : "Copilot CLI"} on this machine.`);
    if (!installed) throw new HttpError(409, "Install the erga extension for this machine's user first.");
    const reason = codex ? undefined : await this.launcherReason(manager, scope, launcher);
    if (reason || !codex && !manager || scope === undefined) throw new HttpError(409, reason ?? "Launch method is no longer available.");
    const resumedTitle = resume ? await this.validateResume(executable!, resume, cwd) : undefined;
    if (this.closed) throw new HttpError(409, "Session launcher is stopping");
    const forkSource = source ? this.forkSource(source) : undefined;
    if (forkSource && await realpath(forkSource.cwd) !== cwd) throw new HttpError(409, "Fork source working directory changed.");
    const record = { nativeSessionId: source || codex ? undefined : nativeSessionId, cwd, launcher: codex ? "app-server" : launcher, fingerprint: signature,
      ...(native && { agent: native.agent }),
      ...(herdrTarget ? { herdr: herdrTarget } : {}),
      ...(resume ? { resume } : {}),
      ...(source ? { source } : {}), createdAt: new Date().toISOString() };
    try {
      const file = await open(receipt, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(JSON.stringify(record)); await file.sync(); } finally { await file.close(); }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new HttpError(409, "This launch was already claimed; no process was repeated.");
      throw error;
    }
    await this.syncDirectory(directory);
    if (codex && config) {
      checkDeadline();
      const adapter = this.options.adapter?.("codex");
      if (!adapter?.openThread) throw new HttpError(409, "Codex App Server unavailable.");
      const thread = await adapter.openThread(cwd, config.model, config.access === "api");
      const reply = workspaceReplySchema.parse({ operation: "session-open", agent: "codex", id, cwd,
        nativeSessionId: thread, launcher: "app-server", attach: `codex resume ${thread}` });
      if (reply.operation !== "session-open") throw new HttpError(502, "Invalid Codex receipt");
      await this.saveReceipt(receipt, { ...record, nativeSessionId: thread, reply });
      return reply;
    }
    if (!executable || !manager) throw new HttpError(409, "Launch method unavailable.");
    if (resume) {
      const revision = createHash("sha256").update(resume.modifiedAt).digest("hex").slice(0, 20);
      const claim = join(directory, `resume-${nativeSessionId}-${revision}.claim`);
      try {
        const file = await open(claim, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await file.writeFile(id); await file.sync(); } finally { await file.close(); }
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new HttpError(409, "This saved session was already claimed for resume. Check the session list or manager; no process was repeated.");
        throw error;
      }
      await this.syncDirectory(directory);
    }
    const env = this.environment();
    const instructions = resolve(import.meta.dirname, "../../docs/session-context");
    const bridgeEnv = { ERGA_HOME: this.home, ABR_HOME: this.home,
      ...(native ? { CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude") } : { COPILOT_HOME: this.nativeHome }),
      ...(!native && !instructions.includes(",") && {
        COPILOT_CUSTOM_INSTRUCTIONS_DIRS: [env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS, instructions].filter(Boolean).join(","),
      }),
      PATH: [dirname(process.execPath), env.PATH ?? process.env.PATH ?? ""].join(delimiter) };
    Object.assign(env, bridgeEnv);
    checkDeadline();
    if (source && forkSource) {
      const current = this.forkSource(source);
      if (current.nativeSessionId !== forkSource.nativeSessionId || current.cwd !== forkSource.cwd) throw new HttpError(409, "Fork source changed before copying.");
      nativeSessionId = await (this.options.forkNative ?? forkNativeSession)(executable, forkSource.nativeSessionId, cwd, env);
      if (this.closed) throw new HttpError(409, `Fork saved as ${nativeSessionId}, but launcher stopped. Resume it locally; no automatic retry.`);
      record.nativeSessionId = nativeSessionId;
      await this.saveReceipt(receipt, record);
      try {
        const history = await lstat(join(this.nativeHome, "session-state", nativeSessionId, "events.jsonl"));
        if (!history.isFile() || history.size === 0) throw new HttpError(502, "Fork history is unavailable; no process was launched.");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new HttpError(502, "Fork history is missing; no process was launched.");
        throw error;
      }
    }
    const launchId = resume ? id.toLowerCase() : nativeSessionId;
    const modelArgs: string[] = [];
    if (defaults?.defaultModel) {
      modelArgs.push(`--model=${defaults.defaultModel}`);
      if (defaults.defaultModel !== "auto") {
        if (defaults.defaultReasoningEffort) modelArgs.push(`--reasoning-effort=${defaults.defaultReasoningEffort}`);
        if (defaults.defaultContextTier) modelArgs.push(`--context=${defaults.defaultContextTier}`);
      }
    }
    const args = native ? ["--session-id", nativeSessionId, ...(config?.model ? ["--model", config.model] : [])]
      : [source || resume ? `--resume=${nativeSessionId}` : `--session-id=${nativeSessionId}`, ...modelArgs, "--yolo"];
    const wrapper = await launchWrapper(directory, launchId, cwd, executable, args, bridgeEnv);
    const namespace = sessionManagerName(launchId);
    const project = launchProject(cwd, names?.project);
    const title = launchLabel(names?.title ?? resumedTitle ?? "") ||
      (forkSource ? forkSessionTitle(forkSource.title ?? "") : pendingSessionTitle(id));
    const autoTitle = !native && !source && !resume && !names?.title && (!herdrTarget || !!names && herdrTarget.tab === pendingSessionTitle(id));
    const beforeLaunch = async () => {
      checkDeadline();
      if (resume) await this.validateResume(executable, resume, cwd);
      checkDeadline();
    };
    let attach: string;
    let herdrLocation: z.infer<typeof herdrLocationSchema> | undefined;
    let tmuxLocation: z.infer<typeof tmuxLocationSchema> | undefined;
    if (launcher === "tmux") {
      const socket = tmux.mode === "shared" ? tmux.socket : namespace;
      const stem = launchLabel(project, 55).replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
      const name = tmux.mode === "shared" ? tmux.session : `${stem || "erga"}-${launchId.slice(0, 8)}`;
      const previous = this.queues.get(socket) ?? Promise.resolve();
      const operation = previous.catch(() => {}).then(async () => {
        await beforeLaunch();
        return this.startTmux(manager, scope, socket, name, tmuxLabel(title), wrapper, cwd, env, launchId);
      });
      this.queues.set(socket, operation);
      try { tmuxLocation = { socket, session: name, window: await operation }; }
      finally { if (this.queues.get(socket) === operation) this.queues.delete(socket); }
      attach = ["tmux", "-L", socket, "attach-session", "-t", `${name}:${tmuxLocation.window}`].map(shellQuote).join(" ");
    } else if (herdrTarget) {
      const key = `herdr:${herdrTarget.session || "default"}`;
      const previous = this.queues.get(key) ?? Promise.resolve();
      const operation = previous.catch(() => {}).then(async () => {
        await beforeLaunch();
        return new HerdrLauncher(manager, env, herdrTarget.session).start({
        target: herdrTarget, cwd, wrapper, directory, nativeId: launchId, scope, bridgeEnv, closed: () => this.closed,
        record: async target => { herdrLocation = target; await this.saveReceipt(receipt, { ...record, herdrLocation }); },
        });
      });
      this.queues.set(key, operation);
      try { attach = await operation; }
      finally { if (this.queues.get(key) === operation) this.queues.delete(key); }
    } else {
      await beforeLaunch();
      env.HERDR_CONFIG_PATH = await herdrProfile(directory, launchId, cwd, wrapper);
      const args = ["--session", namespace, "server"];
      if (this.closed) throw new HttpError(409, "Session launcher stopped before startup. Check the launch receipt.");
      if (scope) {
        const command = await managerWrapper(directory, launchId, manager, args, env);
        await this.execute(scope, ["--user", "--quiet", "--collect", "--no-ask-password", "--expand-environment=no",
          "--property=Type=exec", "--property=Restart=no", `--unit=abr-${launchId}`, "--", command], env);
      } else {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(manager, args, { cwd, env, detached: true, stdio: "ignore" });
          child.once("error", reject); child.once("spawn", () => { child.unref(); resolve(); });
        });
      }
      let ready = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          const { stdout } = await exec(manager, ["--session", namespace, "status", "server", "--json"], { env, timeout: 1000, maxBuffer: 16384 });
          if ((JSON.parse(stdout) as { running?: boolean }).running === true) { ready = true; break; }
        } catch { /* The manager socket may not be ready yet. */ }
        await delay(100);
      }
      if (!ready) throw new HttpError(502, "Herdr did not become ready. Check its server log; the launch was not retried.");
      herdrLocation = await new HerdrLauncher(manager, env, namespace).createIsolated(cwd, project, title, () => this.closed);
      attach = ["herdr", "--session", namespace].map(shellQuote).join(" ");
    }
    const reply: LaunchReply = { operation, id, cwd, nativeSessionId, launcher, attach, ...(native && { agent: native.agent }) };
    await this.saveReceipt(receipt, { ...record, herdrLocation, tmuxLocation, autoTitle, reply });
    const registeredTitle = autoTitle && this.options.currentTitle?.(nativeSessionId);
    if (registeredTitle) void this.syncTitle(nativeSessionId, registeredTitle);
    return reply;
  }
  /** Commit the receipt and optional same-inode session link with one directory sync. */
  private async saveReceipt(receipt: string, record: Record<string, unknown> & { reply?: LaunchReply }) {
    const directory = dirname(receipt), temporary = `${receipt}.${randomUUID()}.tmp`, linked = `${temporary}.launch`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(record)); await file.sync(); } finally { await file.close(); }
      await rename(temporary, receipt);
      if (record.reply) {
        await link(receipt, linked);
        await rename(linked, join(directory, `${record.reply.nativeSessionId}.launch`));
      }
    } finally {
      try { await this.syncDirectory(directory); }
      finally {
        await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
        if (record.reply) await unlink(linked).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    }
  }
  private async startTmux(binary: string, scope: string | null, socket: string, session: string, window: string,
    wrapper: string, cwd: string, env: Record<string, string>, nativeId: string) {
    if (this.closed) throw new HttpError(409, "Session launcher stopped before startup. Check the launch receipt.");
    const prefix = ["-L", socket, "-f", "/dev/null"];
    let exists = false;
    try { await exec(binary, [...prefix, "has-session", "-t", `=${session}`], { env, timeout: 2000, maxBuffer: 16384 }); exists = true; }
    catch (error) {
      const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
      if (!/can't find session|no server running|no sessions|error connecting .*No such file or directory/i.test(stderr)) {
        throw new HttpError(502, "Cannot check the tmux target. Verify its socket and permissions.");
      }
    }
    const args = [...prefix, ...(exists ? ["new-window", "-t", `=${session}:`] : ["new-session", "-s", session, "-x", "100", "-y", "28"]),
      "-d", "-P", "-F", "#{window_id}", "-n", window, "-c", cwd, "--", "/bin/sh", wrapper];
    const output = await this.execute(scope ?? binary, scope
      ? ["--user", "--scope", "--quiet", "--collect", "--no-ask-password", "--expand-environment=no", `--unit=abr-${nativeId}`, "--", binary, ...args] : args, env);
    const result = tmuxLocationSchema.shape.window.safeParse(output.trim());
    if (!result.success) throw new HttpError(502, "tmux did not confirm the window ID. Check the session; no automatic retry.");
    return result.data;
  }
  private async execute(binary: string, args: string[], env: Record<string, string>) {
    try { return (await exec(binary, args, { env, timeout: 8000, maxBuffer: 32768 })).stdout; }
    catch { throw new HttpError(502, "Background launch was not confirmed. Inspect tmux/Herdr or the service log; no automatic retry."); }
  }
  private async syncDirectory(path: string) {
    const directory = await open(path, "r"); try { await directory.sync(); } finally { await directory.close(); }
  }
  close() { this.closed = true; }
}
