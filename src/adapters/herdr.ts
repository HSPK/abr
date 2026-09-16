import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { Session, TerminalAdapter } from "../protocol.js";
import {
  assertInput, assertTarget, command, errorCode, generation, inspectSocket, limits, makeSession,
  runCommand, terminalLimitations, type AdapterOptions, type CommandRunner, type SocketIdentity, type SocketInspector,
} from "./common.js";
import { inspectForeground, LinuxProcesses, type ProcessSource } from "./processes.js";

export interface HerdrRequest { id: string; method: string; params: Record<string, unknown> }
export type HerdrRequester = (socket: string, request: HerdrRequest) => Promise<string>;

export const requestHerdr: HerdrRequester = (path, request) => new Promise((resolve, reject) => {
  const socket = createConnection(path);
  let bytes = 0;
  const chunks: Buffer[] = [];
  const timer = setTimeout(() => fail(new Error("Herdr socket request timed out")), limits.timeout);
  function fail(error: Error) { clearTimeout(timer); socket.destroy(); reject(error); }
  socket.on("error", (error: NodeJS.ErrnoException) => fail(new Error(`Herdr socket request failed (${error.code ?? "unknown"})`)));
  socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
  socket.on("data", (data: Buffer) => {
    bytes += data.length;
    if (bytes > limits.maxBuffer) { fail(new Error("Herdr response exceeds buffer limit")); return; }
    chunks.push(data);
    if (data.includes(10)) {
      clearTimeout(timer);
      socket.destroy();
      resolve(Buffer.concat(chunks).toString("utf8").split("\n")[0]!);
    }
  });
  socket.on("end", () => fail(new Error("Herdr socket closed before a complete JSON response")));
});

const paneId = z.string().max(128).regex(/^w[0-9A-Za-z]+:p[0-9A-Za-z]+$/);
const pid = z.number().int().positive();
const sessionsSchema = z.object({ sessions: z.array(z.object({
  name: z.string().min(1).max(128), default: z.boolean(), running: z.boolean(),
  socket_path: z.string().min(1), session_dir: z.string().min(1),
})).max(10000) });
const snapshotSchema = z.object({
  type: z.literal("session_snapshot"),
  snapshot: z.object({
    version: z.string(), protocol: z.number().int(),
    panes: z.array(z.object({ pane_id: paneId })).max(10000),
  }),
});
const processSchema = z.object({
  type: z.literal("pane_process_info"),
  process_info: z.object({
    pane_id: paneId, shell_pid: pid.nullish(), foreground_process_group_id: pid.nullish(),
    foreground_processes: z.array(z.object({ pid, name: z.string() })).optional(),
  }),
});
const readSchema = z.object({
  type: z.literal("pane_read"),
  read: z.object({ pane_id: paneId, source: z.literal("visible"), format: z.literal("text"), text: z.string() }),
});
const envelopeSchema = z.object({
  id: z.string(), result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

function parse<T>(schema: z.ZodType<T>, text: string, context: string): T {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error(`Invalid Herdr ${context}: expected JSON`); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`Invalid Herdr ${context}: unexpected response schema`);
  return parsed.data;
}

interface Target { session: Session; socket: SocketIdentity; name: string; pane: string }

export class HerdrAdapter implements TerminalAdapter {
  readonly name = "herdr" as const;
  readonly limitations = terminalLimitations;
  private readonly runner: CommandRunner;
  private readonly processes: ProcessSource;
  private readonly socketInfo: SocketInspector;
  private readonly requester: HerdrRequester;
  private targets = new Map<string, Target>();

  constructor(private readonly options: AdapterOptions, dependencies: {
    runner?: CommandRunner; processes?: ProcessSource; inspectSocket?: SocketInspector; request?: HerdrRequester;
  } = {}) {
    this.runner = dependencies.runner ?? runCommand;
    this.processes = dependencies.processes ?? new LinuxProcesses();
    this.socketInfo = dependencies.inspectSocket ?? inspectSocket;
    this.requester = dependencies.request ?? requestHerdr;
  }

  private async binary(): Promise<string> {
    const local = join(homedir(), ".local/bin/herdr");
    try { await access(local); return local; }
    catch (error) { if (errorCode(error) === "ENOENT") return "herdr"; throw error; }
  }

  private async api<T>(socket: SocketIdentity, method: string, params: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    const current = await this.socketInfo(socket.path);
    if (!current || current.identity !== socket.identity) throw new Error("Stale or unauthorized Herdr session socket");
    const request = { id: `abr:${randomUUID()}`, method, params };
    const text = await this.requester(socket.path, request);
    if (Buffer.byteLength(text) > limits.maxBuffer) throw new Error("Herdr response exceeds buffer limit");
    const response = parse(envelopeSchema, text, method);
    if (response.id !== request.id) throw new Error("Herdr response request ID mismatch");
    if (response.error) throw new Error(`Herdr ${method} failed (${response.error.code})`);
    const result = schema.safeParse(response.result);
    if (!result.success) throw new Error(`Invalid Herdr ${method}: unexpected result schema`);
    return result.data;
  }

  private async bind(name: string, pane: string, socket: SocketIdentity): Promise<Target | undefined> {
    const response = await this.api(socket, "pane.process_info", { pane_id: pane }, processSchema);
    const info = response.process_info;
    if (info.pane_id !== pane) throw new Error("Herdr process-info pane mismatch");
    if (!info.shell_pid || !info.foreground_process_group_id) return undefined;
    const foreground = await inspectForeground(this.processes, info.shell_pid);
    if (!foreground || foreground.shell.foregroundGroup !== info.foreground_process_group_id) return undefined;
    const { shell, copilot } = foreground;
    if (!info.foreground_processes?.some((item) => item.pid === copilot.pid)) return undefined;
    return {
      name, pane, socket,
      session: makeSession(this.options, this.name, JSON.stringify([name, pane]),
        generation(socket.path, socket.identity, shell.identity, copilot.identity,
          String(copilot.group), String(copilot.session), String(copilot.tty)),
        copilot.pid, copilot.cwd, true),
    };
  }

  async discover(): Promise<Session[]> {
    const sessions = parse(sessionsSchema,
      await command(this.runner, this.name, await this.binary(), ["session", "list", "--json"]), "session list");
    const next = new Map<string, Target>();
    for (const session of sessions.sessions) {
      if (!session.running) continue;
      if (!isAbsolute(session.socket_path)) throw new Error("Invalid Herdr session socket path");
      const socket = await this.socketInfo(session.socket_path);
      if (!socket) continue;
      const snapshot = await this.api(socket, "session.snapshot", {}, snapshotSchema);
      for (const pane of snapshot.snapshot.panes) {
        const target = await this.bind(session.name, pane.pane_id, socket);
        if (target) next.set(target.session.nativeSessionId, target);
      }
    }
    this.targets = next;
    return [...next.values()].map((target) => target.session);
  }

  private async verify(session: Session): Promise<Target> {
    const known = this.targets.get(session.nativeSessionId);
    assertTarget(session, known?.session);
    if (!known) throw new Error("Unknown Herdr target");
    const live = await this.bind(known.name, known.pane, known.socket);
    assertTarget(session, live?.session);
    if (!live) throw new Error("Stale Herdr foreground process");
    return live;
  }

  async read(session: Session): Promise<string> {
    const target = await this.verify(session);
    const response = await this.api(target.socket, "pane.read",
      { pane_id: target.pane, source: "visible", format: "text" }, readSchema);
    if (response.read.pane_id !== target.pane) throw new Error("Herdr read pane mismatch");
    await this.verify(session);
    return response.read.text;
  }

  async send(session: Session, text: string): Promise<void> {
    assertInput(this.options, text);
    const target = await this.verify(session);
    await this.api(target.socket, "pane.send_input",
      { pane_id: target.pane, text, keys: ["enter"] }, z.object({ type: z.literal("ok") }));
  }

  async interrupt(session: Session): Promise<void> {
    assertInput(this.options);
    const target = await this.verify(session);
    await this.api(target.socket, "pane.send_input",
      { pane_id: target.pane, keys: ["ctrl+c"] }, z.object({ type: z.literal("ok") }));
  }
}
