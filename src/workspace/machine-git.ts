import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { relative, resolve, sep } from "node:path";
import { HttpError } from "../shared/service.js";
import type { GitLineRange, GitStatusEntry } from "../protocol/machine-workspace-protocol.js";

const exec = promisify(execFile);
const MAX_GIT_OUTPUT = 1024 * 1024;
const GIT_TIMEOUT_MS = 10000;

function gitFailure(error: unknown): never {
  const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
  if (failure.code === "ENOENT") throw new HttpError(409, "Git is unavailable on this machine");
  if (failure.killed) throw new HttpError(502, "Git request timed out");
  if (failure.stderr?.includes("not a git repository")) throw new HttpError(409, "This session is not inside a Git repository");
  throw error;
}

async function git(cwd: string, args: string[]) {
  try {
    const result = await exec("git", ["-C", cwd, ...args], {
      encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT, timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    return result.stdout;
  } catch (error) {
    gitFailure(error);
  }
}

function inside(root: string, path: string) {
  const value = relative(root, path);
  return value === "" || value !== ".." && !value.startsWith(`..${sep}`);
}

function parseStatus(output: string, root: string): GitStatusEntry[] {
  const fields = output.split("\0");
  const entries: GitStatusEntry[] = [];
  for (let index = 0; index < fields.length; index++) {
    const record = fields[index];
    if (!record || record.length < 4) continue;
    const x = record[0]!, y = record[1]!;
    const path = record.slice(3);
    if (x === "R" || x === "C") index++;
    const absolute = resolve(root, path);
    if (!inside(root, absolute)) continue;
    entries.push({
      path: absolute,
      status: x === "?" ? "?" : x !== " " ? x : y,
      staged: x !== " " && x !== "?",
      unstaged: y !== " ",
      untracked: x === "?",
      conflicted: x === "U" || y === "U" || x === "A" && y === "A" || x === "D" && y === "D",
    });
  }
  return entries;
}

export async function gitStatus(cwd: string) {
  const root = resolve((await git(cwd, ["rev-parse", "--show-toplevel"])).trim());
  if (!inside(root, cwd) && !inside(cwd, root)) throw new HttpError(409, "Git returned an invalid repository root");
  const branch = (await git(root, ["branch", "--show-current"])).trim();
  const output = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  return { root, branch, entries: parseStatus(output, root) };
}

export async function gitDiff(cwd: string, file: string) {
  const root = resolve((await git(cwd, ["rev-parse", "--show-toplevel"])).trim()), absolute = resolve(file);
  if (!inside(root, absolute)) throw new HttpError(400, "File is outside the Git repository");
  const args = ["-C", root, "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "HEAD", "--", relative(root, absolute)];
  try {
    const result = await exec("git", args, { encoding: "utf8", maxBuffer: 128 * 1024, timeout: GIT_TIMEOUT_MS, windowsHide: true });
    return { content: result.stdout, truncated: false };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && failure.message.includes("stdout") && typeof failure.stdout === "string")
      return { content: failure.stdout.slice(0, 131072), truncated: true };
    if (/bad revision.*HEAD|ambiguous argument.*HEAD/i.test(failure.stderr ?? ""))
      throw new HttpError(409, "Commit the repository before viewing Git diff.");
    gitFailure(error);
  }
}

export async function gitLines(cwd: string, file: string) {
  const root = resolve((await git(cwd, ["rev-parse", "--show-toplevel"])).trim());
  const absolute = resolve(file);
  if (!inside(root, absolute)) throw new HttpError(400, "File is outside the Git repository");
  const path = relative(root, absolute);
  const output = await git(root, ["diff", "HEAD", "--no-ext-diff", "--unified=0", "--", path]);
  const ranges: GitLineRange[] = [];
  for (const match of output.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const oldCount = Number(match[1] ?? 1), start = Number(match[2]), count = Number(match[3] ?? 1);
    if (count === 0) ranges.push({ start: Math.max(1, start), end: Math.max(1, start), status: "deleted" });
    else ranges.push({ start, end: start + count - 1, status: oldCount === 0 ? "added" : "modified" });
  }
  return ranges;
}
