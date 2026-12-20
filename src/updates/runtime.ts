import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serviceStatus, type ServiceName } from "../cli/services.js";
import { newer } from "../protocol/updates.js";
import { endpointUrl } from "../shared/config.js";
import type { ServiceOptions } from "../shared/service.js";
import { version } from "../shared/version.js";
import { latestRelease, unpackRuntime } from "./release.js";

const run = promisify(execFile);
function quote(value: string) {
  if (/[\x00-\x1f]/.test(value)) throw new Error("Unsupported service argument.");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
}

export class RuntimeUpdate {
  private prepared?: { version: string; digest: string; directory: string };
  private preparing = false;
  private activating = false;
  constructor(private name: ServiceName, private options: ServiceOptions) {}

  private async checkUnit() {
    if (process.platform !== "linux" || process.argv[2] !== this.name || process.argv[3] !== "run" ||
        (await serviceStatus(this.name)).pid !== process.pid) {
      throw new Error(`Automatic updates require abr-${this.name}.service under user systemd.`);
    }
  }

  async prepare(target: string) {
    if (this.preparing || this.activating) throw new Error("Another update is in progress.");
    if (!newer(target, version)) throw new Error("Refusing to reinstall or downgrade.");
    this.preparing = true;
    try {
      await this.checkUnit();
      // Never accept a download URL, digest or executable from a bridge peer.
      const release = await latestRelease();
      if (release.version !== target) throw new Error("The latest release changed. Check again.");
      if (this.prepared?.version !== target || this.prepared.digest !== release.digest) {
        const directory = await unpackRuntime(this.options.home, release);
        this.prepared = { version: target, digest: release.digest, directory };
      }
    } catch (error) {
      console.error(`[abr-${this.name}] update preparation:`, error);
      throw new Error(error instanceof Error && !("code" in error) ? error.message : "Runtime preparation failed. Check the service log.");
    } finally { this.preparing = false; }
  }

  async activate(target: string, guard: () => void) {
    if (this.preparing || this.activating || this.prepared?.version !== target) throw new Error("Update is not ready.");
    this.activating = true;
    try {
      await this.checkUnit();
      const file = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user",
        `abr-${this.name}.service.d`, "99-abr-release.conf");
      const args = [process.execPath, join(this.prepared.directory, "dist/cli.js"), ...process.argv.slice(2)];
      const content = `[Service]\nExecStart=\nExecStart=:${args.map(quote).join(" ")}\n`;
      const { host, port } = this.options;
      const url = endpointUrl({ host: host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host, port });
      guard();
      await run("systemd-run", ["--user", "--collect", "--quiet", `--unit=abr-update-${this.name}`,
        process.execPath, fileURLToPath(new URL("./activate.js", import.meta.url)), this.name, String(process.pid),
        file, content, `${url}/health`, target], { timeout: 10000 });
      setTimeout(() => { this.activating = false; }, 120000).unref();
    } catch (error) {
      this.activating = false;
      console.error(`[abr-${this.name}] activation:`, error);
      throw new Error(error instanceof Error && !("code" in error) ? error.message : "Could not start the service update. Check the service log.");
    }
  }
}
