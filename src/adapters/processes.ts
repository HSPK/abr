import { open, readdir, readlink, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { AdapterUnavailableError, currentUid, errorCode, generation } from "./common.js";

export interface ProcessIdentity {
  pid: number;
  ppid: number;
  group: number;
  session: number;
  tty: number;
  foregroundGroup: number;
  start: string;
  identity: string;
  cwd: string;
  copilot: boolean;
}

export interface ProcessSource {
  list(): Promise<ProcessIdentity[]>;
  inspect(pid: number): Promise<ProcessIdentity | undefined>;
}

async function boundedFile(path: string, max = 262144): Promise<string> {
  const file = await open(path, "r");
  try {
    const data = Buffer.alloc(max + 1);
    let length = 0;
    while (length < data.length) {
      const result = await file.read(data, length, data.length - length, null);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    if (length > max) throw new Error("Process metadata exceeds the read limit");
    return data.subarray(0, length).toString("utf8");
  } finally { await file.close(); }
}

function parseStat(text: string, pid: number) {
  const end = text.lastIndexOf(")");
  if (!text.startsWith(`${pid} (`) || end < 0) throw new Error("Invalid /proc process stat");
  const fields = text.slice(end + 2).trim().split(/\s+/);
  const numbers = [1, 2, 3, 4, 5].map((index) => Number(fields[index]));
  const [ppid, group, session, tty, foregroundGroup] = numbers;
  const start = fields[19];
  if (numbers.some((value) => !Number.isSafeInteger(value)) || !start || !/^\d+$/.test(start) ||
      ppid === undefined || group === undefined || session === undefined ||
      tty === undefined || foregroundGroup === undefined) throw new Error("Invalid /proc process identity");
  return { ppid, group, session, tty, foregroundGroup, start, state: fields[0] };
}

function ownedStatus(status: string, uid: number): boolean {
  const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/m.exec(status);
  if (!uids) throw new Error("Invalid /proc process owner");
  return uids.slice(1).every((value) => Number(value) === uid);
}

export function isCopilot(executable: string, argv: readonly string[]): boolean {
  const exe = executable.replace(/ \(deleted\)$/, "");
  const native = basename(exe) === "copilot";
  const script = argv[1] ?? "";
  const node = /^(node|nodejs|bun)$/.test(basename(exe)) &&
    /(?:^|\/)@github\/copilot\/(?:dist\/)?(?:index|cli|copilot)\.(?:[cm]?js)$/.test(script);
  if (!native && !node) return false;
  const args = argv.slice(node ? 2 : 1);
  // Do not turn MCP/ACP servers or headless task workers into top-level terminal sessions.
  return !args.some((arg) => /^(?:--(?:sub-?agent|mcp-server|stdio|headless|acp|server)(?:=|$)|--agent-mode=subagent$)/.test(arg)) &&
    !["mcp", "mcp-server", "acp", "serve"].includes(args[0] ?? "");
}

export class LinuxProcesses implements ProcessSource {
  constructor(private readonly root = "/proc") {}

  private async bootIdentity(): Promise<string> {
    let boot: string;
    try { boot = (await boundedFile(join(this.root, "sys/kernel/random/boot_id"), 128)).trim(); }
    catch (error) {
      if (["ENOENT", "EACCES", "EPERM"].includes(String(errorCode(error)))) {
        throw new AdapterUnavailableError("process", "cannot read Linux boot identity for safe process generations");
      }
      throw error;
    }
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(boot)) throw new Error("Invalid Linux boot identity");
    return boot;
  }

  async list(): Promise<ProcessIdentity[]> {
    currentUid();
    let entries: string[];
    try { entries = await readdir(this.root); }
    catch (error) {
      if (["ENOENT", "EACCES", "EPERM"].includes(String(errorCode(error)))) {
        throw new AdapterUnavailableError("process", "cannot enumerate Linux /proc for the current user");
      }
      throw error;
    }
    const result: ProcessIdentity[] = [];
    for (const entry of entries) {
      if (!/^[1-9]\d*$/.test(entry)) continue;
      const item = await this.inspect(Number(entry));
      if (item) result.push(item);
    }
    return result;
  }

  async inspect(pid: number): Promise<ProcessIdentity | undefined> {
    const uid = currentUid();
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid process PID");
    const directory = join(this.root, String(pid));
    try {
      if ((await stat(directory)).uid !== uid) return undefined;
      const status = await boundedFile(join(directory, "status"));
      if (!ownedStatus(status, uid)) return undefined;
      const before = parseStat(await boundedFile(join(directory, "stat")), pid);
      if (before.state === "Z" || before.state === "X") return undefined;
      const executable = await readlink(join(directory, "exe"));
      const argv = (await boundedFile(join(directory, "cmdline"))).split("\0").filter(Boolean);
      const cwd = await readlink(join(directory, "cwd"));
      const boot = await this.bootIdentity();
      const after = parseStat(await boundedFile(join(directory, "stat")), pid);
      if (before.start !== after.start || before.group !== after.group || before.tty !== after.tty ||
          before.foregroundGroup !== after.foregroundGroup || before.session !== after.session ||
          after.state === "Z" || after.state === "X" ||
          executable !== await readlink(join(directory, "exe"))) return undefined;
      if ((await stat(directory)).uid !== uid ||
          !ownedStatus(await boundedFile(join(directory, "status")), uid)) return undefined;
      return {
        pid, ppid: after.ppid, group: after.group, session: after.session,
        tty: after.tty, foregroundGroup: after.foregroundGroup, start: after.start,
        identity: generation(boot, String(pid), after.start, executable.replace(/ \(deleted\)$/, "")),
        cwd, copilot: isCopilot(executable, argv),
      };
    } catch (error) {
      // /proc entries routinely vanish mid-scan, and inaccessible entries are not authorized targets.
      if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(String(errorCode(error)))) return undefined;
      throw error;
    }
  }
}

export function topLevelCopilots(processes: readonly ProcessIdentity[]): ProcessIdentity[] {
  const byPid = new Map(processes.map((item) => [item.pid, item]));
  return processes.filter((item) => {
    if (!item.copilot) return false;
    const seen = new Set([item.pid]);
    let parent = byPid.get(item.ppid);
    while (parent && !seen.has(parent.pid)) {
      if (parent.copilot) return false;
      seen.add(parent.pid);
      parent = byPid.get(parent.ppid);
    }
    return true;
  });
}

export function foregroundCopilot(
  shell: ProcessIdentity, processes: readonly ProcessIdentity[],
): ProcessIdentity | undefined {
  if (!shell.tty || shell.foregroundGroup <= 0) return undefined;
  return topLevelCopilots(processes).find((item) =>
    item.pid === shell.foregroundGroup && item.group === shell.foregroundGroup &&
    item.foregroundGroup === item.group && item.tty === shell.tty && item.session === shell.session);
}

export async function inspectForeground(
  source: ProcessSource, shellPid: number,
): Promise<{ shell: ProcessIdentity; copilot: ProcessIdentity } | undefined> {
  const shell = await source.inspect(shellPid);
  if (!shell?.tty || shell.foregroundGroup <= 0) return undefined;
  const copilot = await source.inspect(shell.foregroundGroup);
  if (!copilot || !foregroundCopilot(shell, [copilot])) return undefined;
  const seen = new Set([copilot.pid]);
  let parentPid = copilot.ppid;
  while (parentPid > 0 && !seen.has(parentPid)) {
    seen.add(parentPid);
    if (seen.size > 256) throw new Error("Process ancestry exceeds the safety limit");
    const parent = await source.inspect(parentPid);
    if (!parent) break;
    if (parent.copilot) return undefined;
    parentPid = parent.ppid;
  }
  const freshShell = await source.inspect(shellPid);
  const freshCopilot = await source.inspect(copilot.pid);
  if (!freshShell || !freshCopilot || freshShell.identity !== shell.identity ||
      freshCopilot.identity !== copilot.identity || !foregroundCopilot(freshShell, [freshCopilot])) return undefined;
  return { shell: freshShell, copilot: freshCopilot };
}
