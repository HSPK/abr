#!/usr/bin/env node
import { Command as CliCommand } from "commander";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { configHome, endpointUrl, initialize, loadConfig, loadExtensionSettings, readTokenFile, setAutoAgents, setToolDetailCapture, storageHome } from "./shared/config.js";
import type { RunningService } from "./shared/service.js";
import { AbrClient } from "./client.js";
import { errorMessage } from "./protocol.js";
import { installExtension, extensionStatus, removeExtension } from "./sessions/extension.js";
import { registerServiceCommands } from "./cli/service-cli.js";
import { version } from "./shared/version.js";
import { registerSessionCommands } from "./cli/session-cli.js";
import { registerConnectionCommands } from "./cli/connection-cli.js";
import { formatBytes, printFields, printJson } from "./cli/cli-output.js";
import { plainTerminalText } from "./shared/terminal-text.js";
import { registerMachineCommands } from "./cli/machine-cli.js";
import { registerProjectCommands } from "./cli/project-cli.js";
import { registerSessionLaunchCommands } from "./cli/session-launch-cli.js";
import { registerSessionToolsCommands } from "./cli/session-tools-cli.js";
import { registerSessionExtensionCommands } from "./cli/session-extension-cli.js";

const program = new CliCommand().name("erga").description("Get Your Work Done. Manage projects, issues and Copilot CLI sessions across machines.")
  .version(version).showHelpAfterError();

program.command("init").description("Initialize configuration").option("--json", "Output JSON")
  .action(async (options: { json?: boolean }) => {
    await initialize();
    const path = join(configHome(), "config.json");
    if (options.json) printJson({ path }); else printFields("Configuration", [["Status", "ready"], ["File", path]]);
  });

program.command("token").argument("[service]", "server or daemon", "server")
  .description("Print an access token")
  .action(async (service: string) => {
    if (service !== "server" && service !== "daemon") throw new Error("Choose server or daemon");
    console.log((await loadConfig())[service].token);
  });

const storage = program.command("storage").description("Storage");
storage.command("migrate").argument("<directory>", "Absolute database destination")
  .description("Move offline databases without deleting the originals").option("--json", "Output JSON")
  .action(async (directory: string, options: { json?: boolean }) => {
    const { migrateStorage } = await import("./storage/storage-maintenance.js");
    const result = await migrateStorage(configHome(), directory);
    if (options.json) printJson(result);
    else printFields("Storage", [["Directory", result.directory], ["Databases", result.databases.join(", ") || "already configured"]],
      "Original databases were kept. Start the server and daemon to use the new location.");
  });
storage.command("compact").description("Compact bridge storage").option("--json", "Output JSON")
  .option("--drop-history", "Delete obsolete erga history copies")
  .action(async (options: { dropHistory?: boolean; json?: boolean }) => {
    const { compactStorage } = await import("./storage/storage-maintenance.js");
    const databases = await compactStorage(configHome(), { dropHistory: options.dropHistory === true });
    if (options.json) printJson({ databases, copilotFilesModified: false });
    else printFields("Storage", [
      ...databases.map(database => [database.database, `${formatBytes(database.beforeBytes)} -> ${formatBytes(database.afterBytes)}`] as const),
      ["Copilot files", "unchanged"],
    ], databases.length ? undefined : "No databases found.");
  });

const extension = program.command("ext").description("Agent integrations and Copilot extension");
extension.command("auto").argument("[mode]", "on or off")
  .description("Manage automatic Codex and Claude Code integration on this machine").option("--json", "Output JSON")
  .action(async (mode: string | undefined, options: { json?: boolean }) => {
    await loadConfig();
    if (mode !== undefined && mode !== "on" && mode !== "off") throw new Error("Choose on or off");
    if (mode !== undefined) await setAutoAgents(mode === "on");
    const enabled = (await loadExtensionSettings()).autoAgents === true;
    if (options.json) printJson({ enabled });
    else printFields("Automatic agent integration", [["Codex and Claude Code", enabled ? "on" : "off"]],
      mode === undefined ? undefined : "Takes effect on the next daemon start. Existing Claude terminals need /reload-plugins.");
  });
extension.command("details").argument("[mode]", "on or off")
  .description("Show or set tool detail capture").option("--json", "Output JSON")
  .action(async (mode: string | undefined, options: { json?: boolean }) => {
    await loadConfig();
    if (mode !== undefined && mode !== "on" && mode !== "off") throw new Error("Choose on or off");
    if (mode !== undefined) await setToolDetailCapture(mode === "on");
    const settings = await loadExtensionSettings();
    if (options.json) printJson(settings);
    else printFields("Tool details", [["Capture", settings.captureToolDetails ? "on" : "off"]],
      mode === "on" ? "Details may contain source code. Redaction is best effort." : undefined);
  });
for (const operation of ["install", "update", "status", "remove"] as const) {
  const descriptions = { install: "Install extension", update: "Update installed extension", status: "Show status", remove: "Remove extension" };
  const command = extension.command(operation).description(descriptions[operation])
    .option("--project", "Use project scope").option("--json", "Output JSON");
  if (operation === "install" || operation === "remove") command.option("--force", "Replace or remove modified files");
  command.action(async (options: { project?: boolean; force?: boolean; json?: boolean }) => {
      const settings = { scope: options.project ? "project" as const : "user" as const,
        projectDir: process.cwd(), force: operation === "update" || (options.force ?? false) };
      if (operation === "install" || operation === "update") {
        await initialize();
        const path = await installExtension(settings);
        const status = await extensionStatus(settings);
        if (options.json) printJson({ operation, ...status });
        else printFields("Extension", [["Status", operation === "update" ? "updated" : "installed"],
          ["Version", status.installedVersion], ["Path", path]], "Reload the extension in existing Copilot sessions.");
      } else if (operation === "status") {
        const status = await extensionStatus(settings);
        if (options.json) printJson(status);
        else printFields("Extension", [
          ["Status", !status.installed ? "not installed" : status.upToDate ? "up to date" : "differs from bundle"],
          ["Version", status.installedVersion], ["Bundle", status.bundledVersion], ["Path", status.path],
          ...(status.missingFiles.length ? [["Missing", status.missingFiles.join(", ")] as const] : []),
          ...(status.versionError ? [["Issue", status.versionError] as const] : []),
        ]);
      } else {
        await removeExtension(settings);
        if (options.json) printJson({ removed: true });
        else printFields("Extension", [["Status", "removed"]], "Reload extensions in existing Copilot sessions.");
      }
    });
}

async function hold(service: RunningService, label: string): Promise<void> {
  const address = service.server.address();
  printFields(label, [["Status", "listening"], ["Address", typeof address === "object" && address ? `${address.address}:${address.port}` : String(address)]]);
  await new Promise<void>((resolve) => {
    const stop = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); resolve(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await service.close();
}

registerServiceCommands(program, "server", async options => {
    const { startServer } = await import("./server.js");
    const config = await loadConfig();
    const loginTokenFile = options.loginTokenFile ?? config.server.loginTokenFile;
    const service = await startServer({ checkUpdates: true, token: config.server.token, host: options.host ?? config.server.host,
      ...(loginTokenFile === undefined ? {} : { loginTokenFile }),
      port: options.port ?? config.server.port, home: configHome(),
      storageHome: await storageHome(), allowRemote: options.allowRemote ?? false });
    await hold(service, "Server");
  });

registerServiceCommands(program, "daemon", async options => {
    if (options.copilotHome) process.env.COPILOT_HOME = options.copilotHome;
    const { startDaemon } = await import("./daemon.js");
    const config = await loadConfig();
    const token = options.tokenFile ? await readTokenFile(options.tokenFile) :
      process.env.ERGA_SERVER_TOKEN ?? process.env.ABR_SERVER_TOKEN ?? config.server.token;
    const upstream = options.offline ? undefined : { url: options.server ?? endpointUrl(config.server), token };
    const service = await startDaemon({
      ...config.daemon, host: options.host ?? config.daemon.host, port: options.port ?? config.daemon.port,
      home: configHome(), storageHome: await storageHome(), machineId: config.machineId, ...(upstream ? { upstream } : {}),
      ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    });
    await hold(service, "Daemon");
  });

async function clientFor(options: { server?: string; local?: boolean; tokenFile?: string }): Promise<AbrClient> {
  const config = await loadConfig();
  const endpoint = options.local ? config.daemon : config.server;
  const token = options.tokenFile ? await readTokenFile(options.tokenFile) :
    (options.local ? process.env.ERGA_DAEMON_TOKEN ?? process.env.ABR_DAEMON_TOKEN
      : process.env.ERGA_SERVER_TOKEN ?? process.env.ABR_SERVER_TOKEN) ?? endpoint.token;
  return new AbrClient(options.server ?? endpointUrl(endpoint), token);
}

const sessions = registerSessionCommands(program, clientFor);
registerSessionLaunchCommands(sessions, clientFor);
registerSessionToolsCommands(sessions, clientFor);
registerSessionExtensionCommands(sessions, clientFor);
registerMachineCommands(program, clientFor);
registerProjectCommands(program, clientFor);
registerConnectionCommands(program, clientFor);

program.command("web").description("Show or open Web UI")
  .option("--server <url>", "Server origin").option("--token-file <path>", "Access token file")
  .option("--open", "Open in browser").option("--json", "Output JSON")
  .action(async (options: { server?: string; tokenFile?: string; open?: boolean; json?: boolean }) => {
    const client = await clientFor(options);
    await client.sessions();
    if (options.json) printJson({ url: `${client.url}/` });
    else printFields("Web", [["URL", `${client.url}/`]], "Use erga token server to retrieve your sign-in token.");
    if (options.open) {
      if (process.platform === "win32") throw new Error("Open the printed URL in your browser; --open currently supports Linux and macOS");
      await promisify(execFile)(process.platform === "darwin" ? "open" : "xdg-open", [`${client.url}/`]);
    }
  });

program.parseAsync().catch((error: unknown) => {
  console.error(`erga: ${plainTerminalText(errorMessage(error))}`);
  process.exitCode = 1;
});
