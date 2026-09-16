import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Session, TerminalAdapter } from "../protocol.js";
import {
  assertInput, assertTarget, command, generation, inspectSocket, makeSession, runCommand,
  terminalLimitations, type AdapterOptions, type CommandRunner, type SocketIdentity, type SocketInspector,
} from "./common.js";
import { inspectForeground, LinuxProcesses, type ProcessSource } from "./processes.js";

export interface TmuxOptions extends AdapterOptions { sockets?: string[] }
interface Pane {
  socket: string; serverPid: number; pane: string; shellPid: number; tty: string;
  dead: boolean; inMode: boolean; synchronized: boolean; inputOff: boolean;
}
interface Target { session: Session; pane: Pane; socket: SocketIdentity }

// tmux replaces literal tabs/control characters in a format with underscores.
const delimiter = "|abr|";
const format = [
  "#{socket_path}", "#{pid}", "#{pane_id}", "#{pane_pid}", "#{pane_tty}",
  "#{pane_current_command}", "#{pane_dead}", "#{pane_in_mode}", "#{synchronize-panes}", "#{pane_input_off}",
].join(delimiter);

function parsePanes(output: string): Pane[] {
  if (!output.trim()) return [];
  return output.trimEnd().split("\n").map((line) => {
    const fields = line.split(delimiter);
    const [socket, serverPid, pane, shellPid, tty, foreground, dead, inMode, synchronized, inputOff] = fields;
    if (fields.length !== 10 || !socket?.startsWith("/") || !/^[1-9]\d*$/.test(serverPid ?? "") ||
        !/^%\d+$/.test(pane ?? "") || !/^[1-9]\d*$/.test(shellPid ?? "") ||
        !tty?.startsWith("/dev/") || foreground === undefined ||
        !/^[01]$/.test(dead ?? "") || !/^\d+$/.test(inMode ?? "") ||
        !/^[01]$/.test(synchronized ?? "") || !/^[01]$/.test(inputOff ?? "")) {
      throw new Error("Invalid tmux list-panes response; expected socket, server/pane PID, TTY and foreground metadata");
    }
    return {
      socket, serverPid: Number(serverPid), pane: pane!, shellPid: Number(shellPid), tty,
      dead: dead === "1", inMode: inMode !== "0", synchronized: synchronized === "1", inputOff: inputOff === "1",
    };
  });
}

function noServer(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("stderr" in error) || typeof error.stderr !== "string") return false;
  return /^(?:no server running on [^\n]+|no sessions|error connecting to [^\n]+ \(No such file or directory\))\s*$/.test(error.stderr);
}

export class TmuxAdapter implements TerminalAdapter {
  readonly name = "tmux" as const;
  readonly limitations = terminalLimitations;
  private readonly runner: CommandRunner;
  private readonly processes: ProcessSource;
  private readonly socketInfo: SocketInspector;
  private targets = new Map<string, Target>();

  constructor(private readonly options: TmuxOptions, dependencies: {
    runner?: CommandRunner; processes?: ProcessSource; inspectSocket?: SocketInspector;
  } = {}) {
    this.runner = dependencies.runner ?? runCommand;
    this.processes = dependencies.processes ?? new LinuxProcesses();
    this.socketInfo = dependencies.inspectSocket ?? inspectSocket;
  }

  private exec(args: string[], input?: string): Promise<string> {
    return command(this.runner, this.name, "tmux", args, input);
  }

  private async panes(selector: string[]): Promise<Pane[]> {
    try { return parsePanes(await this.exec([...selector, "list-panes", "-a", "-F", format])); }
    catch (error) { if (noServer(error)) return []; throw error; }
  }

  private async bind(pane: Pane, socket: SocketIdentity): Promise<Target | undefined> {
    if (pane.dead) return undefined;
    const server = await this.processes.inspect(pane.serverPid);
    const foreground = await inspectForeground(this.processes, pane.shellPid);
    if (!server || !foreground) return undefined;
    const { shell, copilot } = foreground;
    const nativeId = JSON.stringify([socket.path, pane.pane]);
    return {
      pane, socket,
      session: makeSession(this.options, this.name, nativeId,
        generation(socket.identity, server.identity, shell.identity, copilot.identity,
          String(copilot.group), String(copilot.session), String(copilot.tty), pane.tty),
        copilot.pid, copilot.cwd, true),
    };
  }

  async discover(): Promise<Session[]> {
    const panes = await this.panes(["-L", "default"]);
    const seen = new Set<string>();
    for (const path of this.options.sockets ?? []) {
      if (!path || /[\0\r\n\t]/.test(path) || path.includes(delimiter)) throw new Error("Invalid tmux socket path");
      const socket = await this.socketInfo(resolve(path));
      if (socket && !seen.has(socket.path)) {
        seen.add(socket.path);
        panes.push(...await this.panes(["-S", socket.path]));
      }
    }
    const next = new Map<string, Target>();
    for (const pane of panes) {
      const socket = await this.socketInfo(pane.socket);
      if (!socket) continue;
      const target = await this.bind(pane, socket);
      if (target) next.set(target.session.nativeSessionId, target);
    }
    this.targets = next;
    return [...next.values()].map((target) => target.session);
  }

  private async verify(session: Session, input = false): Promise<Target> {
    const known = this.targets.get(session.nativeSessionId);
    assertTarget(session, known?.session);
    if (!known) throw new Error("Unknown tmux target");
    const socket = await this.socketInfo(known.socket.path);
    if (!socket || socket.identity !== known.socket.identity) throw new Error("Stale tmux socket");
    const pane = (await this.panes(["-S", socket.path])).find((item) => item.pane === known.pane.pane);
    const live = pane && await this.bind(pane, socket);
    assertTarget(session, live?.session);
    if (!live) throw new Error("Stale tmux foreground process");
    if (input && (live.pane.inMode || live.pane.synchronized || live.pane.inputOff)) {
      throw new Error("Unsafe tmux target: copy mode, synchronized panes, or disabled pane input");
    }
    return live;
  }

  async read(session: Session): Promise<string> {
    const target = await this.verify(session);
    const text = await this.exec(["-S", target.socket.path, "capture-pane", "-p", "-t", target.pane.pane]);
    await this.verify(session);
    return text;
  }

  async send(session: Session, text: string): Promise<void> {
    assertInput(this.options, text);
    const target = await this.verify(session, true);
    const selector = ["-S", target.socket.path];
    const buffer = `abr-${randomUUID()}`;
    await this.exec([...selector, "load-buffer", "-b", buffer, "-"], text);
    let pasted = false;
    try {
      await this.verify(session, true);
      await this.exec([...selector, "paste-buffer", "-p", "-r", "-d", "-b", buffer, "-t", target.pane.pane]);
      pasted = true;
      await this.verify(session, true);
      await this.exec([...selector, "send-keys", "-t", target.pane.pane, "Enter"]);
    } catch (error) {
      if (!pasted) {
        try { await this.exec([...selector, "delete-buffer", "-b", buffer]); }
        catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Tmux input failed and its temporary buffer could not be removed");
        }
      }
      throw error;
    }
  }

  async interrupt(session: Session): Promise<void> {
    assertInput(this.options);
    const target = await this.verify(session, true);
    await this.exec(["-S", target.socket.path, "send-keys", "-t", target.pane.pane, "C-c"]);
  }
}
