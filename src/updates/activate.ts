import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { owningService, type ServiceName } from "../cli/services.js";

const run = promisify(execFile);
const control = (...args: string[]) => run("systemctl", ["--user", ...args], { timeout: 30000 });
async function replace(file: string, content: string | Buffer) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

interface SkillUpdate { runtime: string; copilotHome: string }

async function updateInstalledSkill({ runtime, copilotHome }: SkillUpdate) {
  const directory = join(copilotHome, "skills", "erga");
  const path = join(directory, "SKILL.md");
  try {
    if (!(await lstat(dirname(directory))).isDirectory() || !(await lstat(directory)).isDirectory()) return;
    const installed = await lstat(path);
    if (!installed.isFile()) return;
    const previous = await readFile(new URL("../../docs/skills/erga/SKILL.md", import.meta.url));
    const next = await readFile(join(runtime, "docs", "skills", "erga", "SKILL.md"));
    if (previous.equals(next)) return;
    if (installed.size !== previous.length || !(await readFile(path)).equals(previous)) {
      console.warn("[erga-update] Skipping erga skill: installed copy differs from the previous bundle.");
      return;
    }
    await replace(path, next);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

export async function switchRuntime(file: string, content: string, restart: () => Promise<void>, verify: () => Promise<void>,
  skill?: SkillUpdate) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const previous = await readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  await replace(file, content);
  try {
    await restart();
    await verify();
  } catch (error) {
    if (previous === null) await rm(file);
    else await replace(file, previous);
    await restart();
    throw error;
  }
  // A local skill failure must not roll back a healthy service.
  if (skill) await updateInstalledSkill(skill).catch(error => console.warn("[erga-update] Could not update the erga skill:", error));
}

async function activate(name: ServiceName, pid: number, file: string, content: string, url: string, version: string,
  skill?: SkillUpdate) {
  const unit = await owningService(await readFile(`/proc/${pid}/cgroup`, "utf8"), pid);
  if (!unit || basename(dirname(file)) !== `${unit}.d`) {
    throw new Error("Service changed before restart.");
  }
  await switchRuntime(file, content, async () => {
    await control("daemon-reload");
    await control("restart", unit);
  }, async () => {
    for (let attempt = 0; attempt < 30; attempt++) {
      await delay(1000);
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1500) }).catch(() => null);
      if (!response?.ok) continue;
      const health = await response.json();
      if (health.service === `erga-${name}` && health.version === version && health.status === "ok") return;
    }
    throw new Error("New runtime failed its health check; restoring previous service.");
  }, skill);
}

// The transient unit must outlive the service whose cgroup systemd stops.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [name, pid, file, content, url, version, runtime, copilotHome] = process.argv.slice(2);
  if ((name !== "server" && name !== "daemon") || !file || !content || !url || !version) throw new Error("Invalid update arguments");
  const skill = name === "daemon" && runtime && copilotHome ? { runtime, copilotHome } : undefined;
  await activate(name, Number(pid), file, content, url, version, skill);
}
