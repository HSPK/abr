import type { Command } from "commander";
import { manageService, type ServiceName } from "./services.js";
import { printFields, printJson } from "./cli-output.js";

export interface ServiceOptions {
  host?: string;
  port?: number;
  filePort?: number;
  allowRemote?: boolean;
  server?: string;
  tokenFile?: string;
  loginTokenFile?: string;
  offline?: boolean;
  workspaceRoot?: string;
}
function port(value: string) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) throw new Error("Port must be between 1 and 65535");
  return parsed;
}
function runtimeOptions(command: Command, name: ServiceName) {
  command.option("--host <host>", "Listen address").option("--port <port>", "Listen port", port);
  if (name === "server") command.option("--allow-remote", "Allow remote binding")
    .option("--file-port <port>", "Local file serving port", port, 7790)
    .option("--login-token-file <path>", "Additional browser-only login token file (keeps the original access token)");
  else command.option("--server <url>", "Central server origin (HTTP or HTTPS)")
    .option("--token-file <path>", "Server token file")
    .option("--workspace-root <directory>", "Enable machine file browsing and independent terminals, starting in this directory")
    .option("--offline", "Disable upstream connection");
  return command;
}
export function registerServiceCommands(program: Command, name: ServiceName, run: (options: ServiceOptions) => Promise<void>) {
  const title = name === "server" ? "Server" : "Daemon";
  const group = program.command(name).description(title);
  runtimeOptions(group.command("run").description("Run in foreground"), name)
    .action(run);
  for (const operation of ["start", "stop", "restart", "status"] as const) {
    const description = { start: "Start service", stop: "Stop service", restart: "Restart service", status: "Show status" }[operation];
    group.command(operation).description(description).option("--json", "Output JSON")
      .action(async (options: { json?: boolean }) => {
        const status = await manageService(name, operation);
        if (options.json) printJson(status);
        else printFields(title, [
          ["Status", status.installed ? status.state === "active" ? status.substate : status.state : "not installed"],
          ["PID", status.pid || undefined], ["Startup", status.enabled], ["Unit", status.unit],
          ["File", status.path], ...(status.result && status.result !== "success" ? [["Result", status.result] as const] : []),
        ]);
      });
  }
  group.addHelpText("after", "\nService commands use systemd user units. Use run for foreground mode.");
}
