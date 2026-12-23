import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { owningService, type ServiceName } from "../cli/services.js";
import { newer, releaseChanged } from "../protocol/updates.js";
import { endpointUrl } from "../shared/config.js";
import type { ServiceOptions } from "../shared/service.js";
import { version } from "../shared/version.js";
import { latestRelease, preparationTimeoutMs, unpackRuntime } from "./release.js";

const run = promisify(execFile);
export const manualUpdate = (name: ServiceName) =>
  `Automatic updates require erga ${name} run as the main process of a persistent user systemd service.`;
function quote(value: string) {
  if (/[\x00-\x1f]/.test(value)) throw new Error("Unsupported service argument.");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
}

export class RuntimeUpdate {
  private prepared?: { version: string; digest: string; directory: string; unit: string };
  private preparing = false;
  private activating = false;
  constructor(private name: ServiceName, private options: ServiceOptions) {}

  private async checkUnit() {
    if (process.platform === "linux" && process.argv[2] === this.name && process.argv[3] === "run") {
      const unit = await owningService(await readFile("/proc/self/cgroup", "utf8"), process.pid);
      if (unit) return unit;
    }
    throw new Error(manualUpdate(this.name));
  }

  async prepare(target: string) {
    if (this.preparing || this.activating) throw new Error("Another update is in progress.");
    if (!newer(target, version)) throw new Error("Refusing to reinstall or downgrade.");
    this.preparing = true;
    const deadline = performance.now() + preparationTimeoutMs;
    try {
      const unit = await this.checkUnit();
      // Never accept a download URL, digest or executable from a bridge peer.
      const release = await latestRelease();
      if (release.version !== target) throw new Error(releaseChanged);
      if (this.prepared?.version !== target || this.prepared.digest !== release.digest || this.prepared.unit !== unit) {
        const directory = await unpackRuntime(this.options.home, release, deadline);
        this.prepared = { version: target, digest: release.digest, directory, unit };
      }
    } catch (error) {
      console.error(`[erga-${this.name}] update preparation:`, error);
      throw new Error(error instanceof Error && !("code" in error) ? error.message : "Runtime preparation failed. Check the service log.");
    } finally { this.preparing = false; }
  }

  async activate(target: string, guard: () => void) {
    if (this.preparing || this.activating || this.prepared?.version !== target) throw new Error("Update is not ready.");
    this.activating = true;
    try {
      const unit = await this.checkUnit();
      if (unit !== this.prepared.unit) throw new Error("Service changed after preparation.");
      const file = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user",
        `${unit}.d`, "99-erga-release.conf");
      const args = [process.execPath, join(this.prepared.directory, "dist/cli.js"), ...process.argv.slice(2)];
      const content = `[Service]\nExecStart=\nExecStart=:${args.map(quote).join(" ")}\n`;
      const { host, port } = this.options;
      const url = endpointUrl({ host: host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host, port });
      // The transient unit doesn't inherit the daemon's --copilot-home or environment.
      const copilotHome = process.env.COPILOT_HOME ?? join(homedir(), ".copilot");
      const skill = this.name === "daemon" && copilotHome.trim() ? [this.prepared.directory, resolve(copilotHome)] : [];
      guard();
      await run("systemd-run", ["--user", "--collect", "--quiet", `--unit=erga-update-${this.name}-${process.pid}`,
        process.execPath, fileURLToPath(new URL("./activate.js", import.meta.url)), this.name, String(process.pid),
        file, content, `${url}/health`, target, ...skill], { timeout: 10000 });
      setTimeout(() => { this.activating = false; }, 120000).unref();
    } catch (error) {
      this.activating = false;
      console.error(`[erga-${this.name}] activation:`, error);
      throw new Error(error instanceof Error && !("code" in error) ? error.message : "Could not start the service update. Check the service log.");
    }
  }
}
