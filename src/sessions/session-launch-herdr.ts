import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { basename } from "node:path";
import { z } from "zod";
import { HttpError } from "../shared/service.js";
import { herdrSessionSchema, herdrWorkspaceIdSchema as workspaceId, type HerdrTarget } from "../protocol/machine-workspace-protocol.js";
import { managerWrapper, shellQuote } from "./session-launch-profiles.js";

const exec = promisify(execFile);
const pane = z.object({ pane_id: z.string().regex(/^w[0-9A-Za-z]{1,32}:p[0-9A-Za-z]{1,32}$/),
  workspace_id: workspaceId, tab_id: z.string().regex(/^w[0-9A-Za-z]{1,32}:t[0-9A-Za-z]{1,32}$/), agent: z.string().nullable().optional() });
const tab = z.object({ tab_id: pane.shape.tab_id, workspace_id: workspaceId });
const created = z.object({ result: z.object({ tab, root_pane: pane }) });
export const herdrLocationSchema = z.object({
  session: herdrSessionSchema, workspaceId, tabId: tab.shape.tab_id, paneId: pane.shape.pane_id,
});
type HerdrLocation = z.infer<typeof herdrLocationSchema>;
const spaces = z.object({ result: z.object({ workspaces: z.array(z.object({
  workspace_id: workspaceId, label: z.string().min(1).max(128).refine(value => !/[\u0000-\u001f\u007f]/u.test(value)),
})).max(256) }) });
const processes = z.object({ result: z.object({ process_info: z.object({
  pane_id: pane.shape.pane_id, shell_pid: z.number().int().positive().nullable(),
  foreground_process_group_id: z.number().int().positive().nullable(),
  foreground_processes: z.array(z.object({ pid: z.number().int().positive(), name: z.string() })).max(64),
}) }) });
const paneInfo = z.object({ result: z.object({ pane }) });
const sessionList = z.object({ sessions: z.array(z.object({
  name: herdrSessionSchema, running: z.boolean(), default: z.boolean(),
})).max(256) });
const checked = (closed: () => boolean) => { if (closed()) throw new HttpError(409, "Session launcher stopped. Check the launch receipt; nothing was retried."); };

export class HerdrLauncher {
  constructor(private readonly binary: string, private readonly env: Record<string, string>, readonly session: string) {
    herdrSessionSchema.parse(session);
  }
  private get prefix() { return this.session && this.session !== "default" ? ["--session", this.session] : []; }
  async running(): Promise<boolean> {
    let stdout: string;
    try { stdout = (await exec(this.binary, [...this.prefix, "status", "server", "--json"], { env: this.env, timeout: 2000, maxBuffer: 32768 })).stdout; }
    catch (error) {
      if (!error || typeof error !== "object" || !("stdout" in error) || typeof error.stdout !== "string") {
        throw new HttpError(502, "Cannot check this Herdr session. Verify its socket and permissions.");
      }
      stdout = error.stdout;
    }
    try { return z.object({ running: z.boolean() }).parse(JSON.parse(stdout)).running; }
    catch { throw new HttpError(502, "Herdr did not confirm its server state. No server was started."); }
  }
  private async command(args: string[], closed: () => boolean = () => false, acknowledgementOnly = false): Promise<unknown> {
    checked(closed);
    try {
      const { stdout } = await exec(this.binary, [...this.prefix, ...args], { env: this.env, timeout: 5000, maxBuffer: 256 * 1024 });
      if (acknowledgementOnly && !stdout.trim()) return;
      const result: unknown = JSON.parse(stdout);
      if (result && typeof result === "object" && "error" in result) throw new Error("Herdr rejected request");
      return result;
    } catch (cause) {
      throw Object.assign(new HttpError(502, "Herdr operation was not confirmed. Inspect the selected session; no automatic retry."), { cause });
    }
  }
  async list() {
    const running = await this.running();
    if (!running) return { running, spaces: [] };
    const result = spaces.safeParse(await this.command(["workspace", "list"]));
    if (!result.success) throw new HttpError(502, "Herdr returned an unsupported or oversized space list.");
    return { running, spaces: result.data.result.workspaces.map(space => ({ id: space.workspace_id, name: space.label })) };
  }
  async sessions() {
    const result = sessionList.safeParse(await this.command(["session", "list", "--json"]));
    if (!result.success) throw new HttpError(502, "Herdr returned an unsupported or oversized session list.");
    const sessions = result.data.sessions.map(session => ({ name: session.default ? "" : session.name, running: session.running }));
    if (new Set(sessions.map(session => session.name)).size !== sessions.length) throw new HttpError(502, "Herdr returned duplicate session names.");
    return sessions;
  }
  async createIsolated(cwd: string, project: string, title: string, closed: () => boolean): Promise<HerdrLocation> {
    const reply = created.parse(await this.command(["workspace", "create", "--cwd", cwd, "--label", project, "--no-focus"], closed));
    const { tab, root_pane: pane } = reply.result;
    if (pane.workspace_id !== tab.workspace_id || pane.tab_id !== tab.tab_id ||
        !tab.tab_id.startsWith(`${tab.workspace_id}:`) || !pane.pane_id.startsWith(`${tab.workspace_id}:`)) {
      throw new HttpError(502, "Herdr did not confirm the new tab. Check the launch receipt.");
    }
    await this.command(["tab", "rename", tab.tab_id, title], closed);
    return { session: this.session, workspaceId: tab.workspace_id, tabId: tab.tab_id, paneId: pane.pane_id };
  }
  async renamePending(location: HerdrLocation, pending: string, title: string, closed: () => boolean) {
    const { tabId, paneId, workspaceId } = location;
    const current = z.object({ result: z.object({ tab: tab.extend({ label: z.string() }) }) })
      .parse(await this.command(["tab", "get", tabId], closed)).result.tab;
    if (current.tab_id !== tabId || current.workspace_id !== workspaceId || current.label !== pending) return;
    const owner = paneInfo.parse(await this.command(["pane", "get", paneId], closed)).result.pane;
    if (owner.pane_id !== paneId || owner.workspace_id !== workspaceId || owner.tab_id !== tabId) return;
    await this.command(["tab", "rename", tabId, title], closed);
  }
  async start(options: {
    target: HerdrTarget; cwd: string; wrapper: string; directory: string; nativeId: string; scope: string | null;
    bridgeEnv: Record<string, string>; closed(): boolean; record(value: HerdrLocation): Promise<void>;
  }) {
    const { target, cwd, wrapper, directory, nativeId, scope, bridgeEnv, closed, record } = options;
    if (target.sessionMode) {
      const sessions = await this.sessions(), name = this.session === "default" ? "" : this.session;
      const exists = sessions.some(session => session.name === name);
      if (target.sessionMode === "new" && exists) throw new HttpError(409, "That Herdr session already exists. Select it from the list; nothing was launched.");
      if (target.sessionMode === "existing" && !exists) throw new HttpError(409, "The selected Herdr session no longer exists. Refresh sessions; nothing was launched.");
    }
    const running = await this.running();
    if (target.sessionMode === "new" && running) throw new HttpError(409, "That Herdr session is already running. Refresh sessions; nothing was launched.");
    if (!running) {
      if (target.space.mode === "existing") throw new HttpError(409, "The selected Herdr session is stopped. Refresh Spaces; nothing was launched.");
      checked(closed);
      const args = [...this.prefix, "server"];
      if (scope) {
        const command = await managerWrapper(directory, nativeId, this.binary, args, this.env);
        try {
          await exec(scope, ["--user", "--quiet", "--collect", "--no-ask-password", "--expand-environment=no",
            "--property=Type=exec", "--property=Restart=no", `--unit=abr-${nativeId}`, "--", command],
          { env: this.env, timeout: 5000, maxBuffer: 32768 });
        } catch { throw new HttpError(502, "Herdr server startup was not confirmed. Check its session; nothing was retried."); }
      } else {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(this.binary, args, { cwd, env: this.env, detached: true, stdio: "ignore" });
          child.once("error", reject); child.once("spawn", () => { child.unref(); resolve(); });
        });
      }
      const deadline = Date.now() + 5000;
      while (!await this.running()) {
        checked(closed);
        if (Date.now() >= deadline) throw new HttpError(502, "Herdr did not become ready. Check its session; nothing was retried.");
        await delay(100);
      }
    }
    if (target.space.mode === "existing") {
      const id = target.space.id;
      const current = await this.list();
      if (!current.spaces.some(space => space.id === id)) throw new HttpError(409, "The selected Space no longer exists. Refresh Spaces; nothing was launched.");
    }
    const envArgs = Object.entries(bridgeEnv).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    const args = target.space.mode === "new"
      ? ["workspace", "create", "--label", target.space.name]
      : ["tab", "create", "--workspace", target.space.id, "--label", target.tab];
    const result = created.safeParse(await this.command([...args, "--cwd", cwd, ...envArgs, "--no-focus"], closed));
    if (!result.success) throw new HttpError(502, "Herdr created no confirmed tab/pane. Inspect its session; no retry.");
    const { tab, root_pane: pane } = result.data.result;
    if (pane.workspace_id !== tab.workspace_id || pane.tab_id !== tab.tab_id ||
        !pane.pane_id.startsWith(`${tab.workspace_id}:`) || !tab.tab_id.startsWith(`${tab.workspace_id}:`) ||
        target.space.mode === "existing" && tab.workspace_id !== target.space.id) {
      throw new HttpError(502, "Herdr returned a different Space. No command was sent.");
    }
    await record({ session: this.session, workspaceId: tab.workspace_id, tabId: tab.tab_id, paneId: pane.pane_id });
    if (target.space.mode === "new") await this.command(["tab", "rename", tab.tab_id, target.tab], closed);
    const deadline = Date.now() + 5000;
    for (;;) {
      checked(closed);
      const [processReply, paneReply] = await Promise.all([
        this.command(["pane", "process-info", "--pane", pane.pane_id], closed),
        this.command(["pane", "get", pane.pane_id], closed),
      ]);
      const process = processes.safeParse(processReply);
      const observed = paneInfo.safeParse(paneReply);
      if (!process.success || !observed.success) throw new HttpError(502, "Herdr cannot confirm the new pane's shell. Nothing was sent.");
      const info = process.data.result.process_info, owner = observed.data.result.pane;
      if (info.pane_id !== pane.pane_id || owner.pane_id !== pane.pane_id || owner.tab_id !== tab.tab_id || owner.workspace_id !== tab.workspace_id || owner.agent) {
        throw new HttpError(409, "The new Herdr pane changed or already runs an agent. Nothing was sent.");
      }
      const shell = info.foreground_processes[0];
      if (info.shell_pid && info.foreground_process_group_id === info.shell_pid && info.foreground_processes.length === 1 &&
          shell?.pid === info.shell_pid && /^(?:ba|da|z|fi|k|tc|c)?sh$/.test(basename(shell.name).replace(/^-/, ""))) break;
      if (Date.now() >= deadline) throw new HttpError(409, "The new Herdr pane is not an available shell. Nothing was sent.");
      await delay(100);
    }
    // Only the freshly created pane receives input; the wrapper durably excludes a second start.
    await this.command(["pane", "run", pane.pane_id, `exec /bin/sh ${shellQuote(wrapper)}`], closed, true);
    return ["herdr", ...this.prefix].map(shellQuote).join(" ");
  }
}
