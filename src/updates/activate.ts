import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { owningService, type ServiceName } from "../cli/services.js";

const run = promisify(execFile);
const control = (...args: string[]) => run("systemctl", ["--user", ...args], { timeout: 30000 });
async function replace(file: string, content: string) {
  await writeFile(`${file}.tmp`, content, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

export async function switchRuntime(file: string, content: string, restart: () => Promise<void>, verify: () => Promise<void>) {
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
}

async function activate(name: ServiceName, pid: number, file: string, content: string, url: string, version: string) {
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
      if (health.service === `abr-${name}` && health.version === version && health.status === "ok") return;
    }
    throw new Error("New runtime failed its health check; restoring previous service.");
  });
}

// The transient unit must outlive the service whose cgroup systemd stops.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [name, pid, file, content, url, version] = process.argv.slice(2);
  if ((name !== "server" && name !== "daemon") || !file || !content || !url || !version) throw new Error("Invalid update arguments");
  await activate(name, Number(pid), file, content, url, version);
}
