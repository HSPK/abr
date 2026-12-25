import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { arch, homedir, hostname, platform, uptime, userInfo } from "node:os";
import { HttpError } from "../shared/service.js";
import { workspaceQuerySchema, type WorkspaceQuery, type WorkspaceReply } from "../protocol/machine-workspace-protocol.js";
import { MachineFiles } from "./machine-files.js";
import { MachineFileSearch } from "./machine-file-search.js";
import { MachineTerminal, type OutputChannel } from "./machine-terminal.js";
import type { TerminalControl, TerminalSink } from "../protocol/machine-terminal-protocol.js";
import type { SessionLauncher } from "../sessions/session-launcher.js";
import { gitDiff, gitLines, gitStatus } from "./machine-git.js";

const TERMINAL_LIMIT = 8;
const loginCommands = {
  codex: ["login", "--device-auth"],
  claude: ["auth", "login"],
  copilot: ["login", "--device-code"],
};
export class MachineWorkspace {
  private readonly terminals = new Map<string, MachineTerminal>();
  private readonly streams = new Map<string, OutputChannel>();
  private readonly opened = new Set<string>();
  private readonly opening = new Set<string>();
  private readonly backgroundIds = new Set<string>();
  private readonly files: MachineFiles;
  private readonly search: MachineFileSearch;
  private readonly sweep: NodeJS.Timeout;
  private busy = 0;
  private closed = false;
  private updating = false;
  guardUpdate() {
    if (this.opening.size || [...this.terminals.values()].some(terminal => !terminal.exited)) {
      throw new Error("Close active workspace terminals before updating.");
    }
  }
  setUpdating(value: boolean) { this.updating = value; }
  private constructor(readonly root: string, readonly shell: string, private readonly canSearch: boolean, private readonly launcher?: SessionLauncher) {
    this.files = new MachineFiles(root);
    this.search = new MachineFileSearch(path => this.files.resolve(path));
    this.sweep = setInterval(() => {
      for (const [id, terminal] of this.terminals) if (terminal.exited && Date.now() - terminal.lastUsed > 30 * 60 * 1000) this.closeTerminal(id);
    }, 60000);
    this.sweep.unref();
  }
  static async create(root: string, launcher?: SessionLauncher) {
    const directory = await realpath(root);
    if (!(await stat(directory)).isDirectory()) throw new Error("Machine workspace root must be a directory");
    const candidate = process.env.SHELL ?? userInfo().shell;
    return new MachineWorkspace(directory, candidate && isAbsolute(candidate) ? candidate : "/bin/sh", await MachineFileSearch.available(), launcher);
  }
  handleTerminal(channelId: string, command: TerminalControl, send: TerminalSink) {
    try {
      if (command.type === "attach") {
        if (this.closed) throw new HttpError(409, "Machine workspace is stopping");
        if (this.streams.has(channelId)) throw new HttpError(409, "Terminal channel is already attached");
        const terminal = this.terminals.get(command.terminalId);
        if (!terminal) throw new HttpError(404, "Terminal is closed or the daemon restarted. Open a new terminal.");
        const stream = terminal.attach(send, command.cols, command.rows, () => this.streams.delete(channelId));
        this.streams.set(channelId, stream);
      } else {
        const stream = this.streams.get(channelId);
        if (!stream && command.type !== "detach") throw new HttpError(409, "Terminal channel is no longer attached");
        stream?.control(command);
      }
    } catch (error) {
      this.streams.get(channelId)?.close();
      send({ type: "error", message: error instanceof HttpError ? error.message : "Terminal operation failed" });
    }
  }
  disconnectTerminals() { for (const stream of this.streams.values()) stream.close(); }
  private closeTerminal(id: string) {
    if (this.opening.has(id)) this.opened.add(id);
    this.terminals.get(id)?.close();
    this.terminals.delete(id);
  }
  async run(input: WorkspaceQuery): Promise<WorkspaceReply> {
    if (this.closed) throw new HttpError(409, "Machine workspace is stopping");
    if (this.busy >= 16) throw new HttpError(429, "Too many machine workspace requests");
    const query = workspaceQuerySchema.parse(input);
    this.busy++;
    try { return await this.execute(query); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      const code = error instanceof Error && "code" in error ? error.code : "";
      if (code === "ENOENT") throw new HttpError(404, "File or directory no longer exists");
      if (code === "EACCES" || code === "EPERM") throw new HttpError(403, "The daemon user cannot access this path");
      throw new HttpError(502, "Machine operation failed; check the daemon log");
    } finally { this.busy--; }
  }
  private async execute(query: WorkspaceQuery): Promise<WorkspaceReply> {
    const operation = query.operation;
    if (operation === "agent-settings") {
      if (!this.launcher) throw new HttpError(409, "Agent settings unavailable on this machine.");
      if (query.agent !== "copilot") {
        if (query.checkLaunch) return this.launcher.checkAgent(query.agent);
        if (query.test) return this.launcher.preferences.check(query.agent, query.test);
      }
      return this.launcher.preferences.run(query.agent, query.change);
    }
    if (operation === "session-capabilities") {
      if (!this.launcher) return { operation, root: this.root, available: false, reason: "Session creation is unavailable on this daemon." };
      return { operation, root: this.root, ...await this.launcher.capabilities() };
    }
    if (operation === "session-recents") {
      if (!this.launcher) throw new HttpError(409, "Saved sessions are unavailable on this daemon.");
      return this.launcher.recentSessions(this.root);
    }
    if (operation === "session-launch-info") {
      if (!this.launcher) throw new HttpError(409, "Session launch details are unavailable on this daemon.");
      return this.launcher.launchInfo(query.nativeSessionId);
    }
    if (operation === "session-launch-settings") {
      if (!this.launcher) throw new HttpError(409, "Session creation is unavailable on this daemon.");
      return { operation, settings: await this.launcher.settings.write(query.settings) };
    }
    if (operation === "herdr-workspaces") {
      if (!this.launcher) throw new HttpError(409, "Session creation is unavailable on this daemon.");
      return this.launcher.herdrWorkspaces(query.session);
    }
    if (operation === "herdr-sessions") {
      if (!this.launcher) throw new HttpError(409, "Session creation is unavailable on this daemon.");
      return this.launcher.herdrSessions();
    }
    if (operation === "session-open" || operation === "session-fork" || operation === "session-resume") {
      if (!this.launcher) throw new HttpError(409, "Session creation is unavailable on this daemon.");
      if (this.opened.has(query.id) || this.opening.has(query.id)) throw new HttpError(409, "This ID belongs to an existing terminal.");
      const source = operation === "session-fork" ? query.source : undefined;
      const cwd = await this.files.resolveWorkspace(source ? this.launcher.forkSource(source).cwd : query.operation !== "session-fork" ? query.cwd : undefined);
      if (!(await stat(cwd)).isDirectory()) throw new HttpError(400, "Session working directory must be a directory");
      if (this.closed) throw new HttpError(409, "Machine workspace is stopping");
      if (!this.backgroundIds.has(query.id) && this.backgroundIds.size >= 4096) throw new HttpError(429, "Background launch handle limit reached");
      this.backgroundIds.add(query.id);
      return this.launcher.launch(query.id, cwd, query.launcher, query.tmux, source, query.herdr,
        query.operation === "session-resume" ? query.source : undefined, query.operation === "session-resume" ? undefined : query.names,
        query.operation === "session-open" ? query.native : undefined);
    }
    if (operation === "info") return { operation, root: this.root, shell: this.shell, hostname: hostname(),
      platform: platform(), arch: arch(), uptimeSeconds: uptime(), terminalLimit: TERMINAL_LIMIT,
      terminals: [...this.terminals].map(([id, terminal]) => ({ id, cwd: terminal.cwd, exited: terminal.exited })) };
    if (operation === "directory") return this.files.directory(query);
    if (operation === "file") return this.files.file(query.path);
    if (operation === "file-document") return this.files.file(query.path, undefined, 262144, query.trackRevision);
    if (operation === "file-stat") return this.files.fileStat(query.path, query.directory);
    if (operation === "file-serve") return this.files.serve(query);
    if (operation === "file-upload-chunk") return this.files.uploadChunk(query);
    if (operation === "file-upload-abort") return this.files.uploadAbort(query.id);
    if (operation === "file-mkdir") return this.files.createDirectory(query);
    if (operation === "file-window") return this.files.file(query.path, query.line, 65536, query.trackRevision);
    if (operation === "file-capabilities") return { operation, search: this.canSearch, assets: true, lineWindows: true, fileServing: true, fileUploads: true, gitDiff: true, fileRevisions: true };
    if (operation === "git-status") {
      const cwd = await this.files.resolve(query.path);
      return { operation, ...await gitStatus(cwd) };
    }
    if (operation === "git-lines") {
      const cwd = await this.files.resolve(query.cwd);
      const path = await this.files.resolve(query.path);
      return { operation, path, lines: await gitLines(cwd, path) };
    }
    if (operation === "git-diff") {
      const cwd = await this.files.resolve(query.cwd), path = isAbsolute(query.path) ? query.path : resolve(cwd, query.path);
      return { operation, path, ...await gitDiff(cwd, path) };
    }
    if (operation === "asset") return this.files.asset(query.root, query.base, query.url, query.interactive);
    if (operation === "search-cancel") return this.search.cancel(query.id);
    if (operation === "search") {
      if (!this.canSearch) throw new HttpError(409, "Install ripgrep on the owning machine to search file contents");
      return this.search.run(query);
    }
    if (operation === "terminal-close") {
      if (this.backgroundIds.has(query.id)) throw new HttpError(409, "Background sessions are managed by tmux/Herdr, not workspace terminals.");
      if (!this.opened.has(query.id) && this.opened.size >= 4096) throw new HttpError(429, "Terminal handle limit reached");
      this.opened.add(query.id); this.closeTerminal(query.id);
      return { operation, id: query.id };
    }
    if (this.backgroundIds.has(query.id)) throw new HttpError(409, "This ID belongs to a background session, not a terminal.");
    if (query.loginAgent && (!this.launcher || query.cwd)) throw new HttpError(400, "Invalid agent login request");
    const signature = JSON.stringify([operation, query.cwd ?? this.root, query.loginAgent]);
    const existing = this.terminals.get(query.id);
    if (existing) {
      if (existing.signature !== signature && (existing.login || query.loginAgent || query.cwd !== existing.cwd)) {
        throw new HttpError(409, "Terminal ID already belongs to another request");
      }
      return { operation, id: query.id, cwd: existing.cwd };
    }
    if (this.opened.has(query.id) || this.opening.has(query.id)) throw new HttpError(409, "Terminal ID was already used; open a new tab");
    if (this.terminals.size + this.opening.size >= TERMINAL_LIMIT || this.opened.size >= 4096) throw new HttpError(429, "Terminal limit reached. Close an existing terminal.");
    if (this.updating) throw new HttpError(409, "Daemon update in progress.");
    this.opening.add(query.id);
    try {
      const cwd = query.loginAgent ? homedir() : await this.files.resolveWorkspace(query.cwd);
      if (!(await stat(cwd)).isDirectory()) throw new HttpError(400, "Terminal working directory must be a directory");
      const pty = await import("node-pty");
      if (this.closed || this.opened.has(query.id)) throw new HttpError(409, "Terminal was closed while opening");
      const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined &&
        !/(TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|AUTHORIZATION)/i.test(key) &&
        !(query.loginAgent && /API_KEY/i.test(key)))) as Record<string, string>;
      this.opened.add(query.id);
      const child = pty.spawn(query.loginAgent ?? this.shell, query.loginAgent ? loginCommands[query.loginAgent] : ["-i"], {
        name: "xterm-256color", cols: query.cols, rows: query.rows, cwd,
        env: { ...env, TERM: "xterm-256color", HISTFILE: "/dev/null" } });
      try { this.terminals.set(query.id, new MachineTerminal(child, cwd, signature, !!query.loginAgent)); }
      catch (error) { child.kill(); throw error; }
      return { operation, id: query.id, cwd };
    } finally { this.opening.delete(query.id); }
  }
  close() {
    this.closed = true; clearInterval(this.sweep);
    this.launcher?.close();
    this.search.close(); this.files.close(); this.disconnectTerminals();
    for (const id of this.terminals.keys()) this.closeTerminal(id);
  }
}
