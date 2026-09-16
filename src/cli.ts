#!/usr/bin/env node
import { Command as CliCommand } from "commander";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { configHome, endpointUrl, initialize, loadConfig, loadExtensionSettings, readTokenFile, setToolDetailCapture } from "./config.js";
import { startDaemon } from "./daemon.js";
import { startServer, type RunningService } from "./server.js";
import { AbrClient } from "./client.js";
import { connect, selectSession } from "./connect.js";
import { errorMessage, type TerminalAdapter } from "./protocol.js";
import { installExtension, extensionStatus, removeExtension } from "./extension.js";
import { HerdrAdapter, ProcessAdapter, TmuxAdapter } from "./adapters/index.js";
import { compactStorage } from "./storage-maintenance.js";

const program = new CliCommand().name("abr").description("Agent Bridge: connect existing Copilot sessions without modifying Copilot")
  .version("0.1.0").showHelpAfterError();

program.command("init").description("Create private local configuration and authentication tokens")
  .action(async () => {
    await initialize();
    console.log(`Configuration ready: ${join(configHome(), "config.json")}`);
  });

program.command("token").argument("[service]", "server or daemon", "server")
  .description("Print an authentication token explicitly (keep it private)")
  .action(async (service: string) => {
    if (service !== "server" && service !== "daemon") throw new Error("Choose server or daemon");
    console.log((await loadConfig())[service].token);
  });

program.command("storage").description("Maintain lightweight abr metadata")
  .command("compact").description("Discard old abr history copies while preserving metadata, command receipts and browser sign-ins")
  .option("--drop-history", "Confirm permanent deletion of abr-only conversation, tool and terminal history")
  .action(async (options: { dropHistory?: boolean }) => {
    const databases = await compactStorage(configHome(), { dropHistory: options.dropHistory === true });
    console.log(JSON.stringify({ databases, copilotFilesModified: false }, null, 2));
  });

const extension = program.command("extension").description("Manage the official Copilot abr extension");
extension.command("details").argument("[mode]", "on or off; omit to show current setting")
  .description("Opt in to bounded, best-effort-redacted tool arguments and output")
  .action(async (mode: string | undefined) => {
    await loadConfig();
    if (mode === undefined) {
      console.log(`Tool detail capture: ${(await loadExtensionSettings()).captureToolDetails ? "on" : "off"}`);
      return;
    }
    if (mode !== "on" && mode !== "off") throw new Error("Choose on or off");
    await setToolDetailCapture(mode === "on");
    console.log(`Tool detail capture ${mode}. Reload the abr extension to apply.`);
    if (mode === "on") console.log("Tool details may contain source code. Credential redaction is best effort, not a data-loss-prevention boundary.");
  });
for (const operation of ["install", "status", "remove"] as const) {
  extension.command(operation).option("--project", "Use this project's .github/extensions instead of the user scope")
    .option("--force", "Replace an existing abr extension when installing")
    .action(async (options: { project?: boolean; force?: boolean }) => {
      const settings = { scope: options.project ? "project" as const : "user" as const,
        projectDir: process.cwd(), force: options.force ?? false };
      if (operation === "install") {
        await initialize();
        console.log(`Installed: ${await installExtension(settings)}\nReload extensions in existing Copilot sessions, or start a new session.`);
      } else if (operation === "status") {
        console.log(JSON.stringify(await extensionStatus(settings), null, 2));
      } else {
        await removeExtension(settings);
        console.log("abr extension removed. Existing sessions require an extension reload.");
      }
    });
}

function port(value: string): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error("Port must be between 1 and 65535");
  return number;
}

async function hold(service: RunningService, label: string): Promise<void> {
  const address = service.server.address();
  console.log(`${label} listening on ${typeof address === "object" && address ? `${address.address}:${address.port}` : String(address)}`);
  await new Promise<void>((resolve) => {
    const stop = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); resolve(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await service.close();
}

program.command("server").description("Run the authenticated central server and browser UI")
  .option("--host <host>").option("--port <port>", "Listen port", port)
  .option("--allow-remote", "Allow non-loopback binding behind a trusted TLS reverse proxy")
  .action(async (options: { host?: string; port?: number; allowRemote?: boolean }) => {
    const config = await loadConfig();
    const service = await startServer({ ...config.server, host: options.host ?? config.server.host,
      port: options.port ?? config.server.port, home: configHome(), allowRemote: options.allowRemote ?? false });
    await hold(service, "abr server");
  });

program.command("daemon").description("Run the local extension bridge and process/terminal discovery")
  .option("--host <host>").option("--port <port>", "Listen port", port)
  .option("--server <url>", "Central server origin (default: configured local server)")
  .option("--token-file <path>", "Read the upstream server token from a private file")
  .option("--offline", "Do not connect to a central server")
  .option("--no-tmux", "Disable tmux discovery")
  .option("--no-herdr", "Disable herdr discovery")
  .option("--no-processes", "Disable read-only process discovery")
  .option("--terminal-input", "Explicitly allow best-effort input to verified tmux/herdr Copilot panes")
  .action(async (options: { host?: string; port?: number; server?: string; tokenFile?: string; offline?: boolean;
    tmux: boolean; herdr: boolean; processes: boolean; terminalInput?: boolean }) => {
    const config = await loadConfig();
    const adapterOptions = { machineId: config.machineId, allowInput: options.terminalInput ?? false };
    const adapters: TerminalAdapter[] = [];
    if (options.tmux) adapters.push(new TmuxAdapter(adapterOptions));
    if (options.herdr) adapters.push(new HerdrAdapter(adapterOptions));
    if (options.processes) adapters.push(new ProcessAdapter(adapterOptions));
    const token = options.tokenFile ? await readTokenFile(options.tokenFile) :
      process.env.ABR_SERVER_TOKEN ?? config.server.token;
    const upstream = options.offline ? undefined : { url: options.server ?? endpointUrl(config.server), token };
    const service = await startDaemon({
      ...config.daemon, host: options.host ?? config.daemon.host, port: options.port ?? config.daemon.port,
      home: configHome(), machineId: config.machineId, adapters, ...(upstream ? { upstream } : {}),
    });
    await hold(service, "abr daemon");
  });

async function clientFor(options: { server?: string; local?: boolean; tokenFile?: string }): Promise<AbrClient> {
  const config = await loadConfig();
  const endpoint = options.local ? config.daemon : config.server;
  const token = options.tokenFile ? await readTokenFile(options.tokenFile) :
    (options.local ? process.env.ABR_DAEMON_TOKEN : process.env.ABR_SERVER_TOKEN) ?? endpoint.token;
  return new AbrClient(options.server ?? endpointUrl(endpoint), token);
}

program.command("list").description("List registered sessions and actual capabilities")
  .option("--server <url>").option("--local", "Query the local daemon").option("--token-file <path>").option("--json")
  .action(async (options: { server?: string; local?: boolean; tokenFile?: string; json?: boolean }) => {
    const sessions = await (await clientFor(options)).sessions();
    if (options.json) console.log(JSON.stringify({ sessions }, null, 2));
    else console.table(sessions.map((session) => ({
      id: session.id, adapter: session.adapter, connected: session.connected, activity: session.activity,
      input: session.capabilities.prompt, title: session.title,
    })));
  });

program.command("connect").argument("<session>", "Exact session ID or an unambiguous substring")
  .description("Read and send messages to an explicitly selected session")
  .option("--server <url>").option("--local").option("--token-file <path>")
  .option("-m, --message <text>", "Submit one message and print the delivery receipt")
  .action(async (target: string, options: { server?: string; local?: boolean; tokenFile?: string; message?: string }) => {
    await connect(await clientFor(options), target, options.message);
  });

program.command("web").description("Connect to the browser UI without exposing credentials")
  .option("--server <url>").option("--token-file <path>").option("--open", "Open the URL in the default browser")
  .action(async (options: { server?: string; tokenFile?: string; open?: boolean }) => {
    const client = await clientFor(options);
    await client.sessions();
    console.log(`${client.url}/\nStart abr server if needed. Use \`abr token server\` to retrieve the token privately.`);
    if (options.open) {
      if (process.platform === "win32") throw new Error("Open the printed URL in your browser; --open currently supports Linux and macOS");
      await promisify(execFile)(process.platform === "darwin" ? "open" : "xdg-open", [`${client.url}/`]);
    }
  });

function terminalCommand(name: "tmux" | "herdr"): void {
  const command = program.command(name).description(`Inspect ${name} Copilot panes; input is opt-in`)
    .argument("[action]", "list, read, send or interrupt", "list").argument("[target]").argument("[text]")
    .option("--allow-input", "Allow best-effort input after foreground process validation")
    .option("--socket <path...>", "Additional tmux server sockets");
  command.action(async (action: string, target: string | undefined, text: string | undefined,
    options: { allowInput?: boolean; socket?: string[] }) => {
    const config = await loadConfig();
    const settings = { machineId: config.machineId, allowInput: options.allowInput ?? false,
      ...(options.socket ? { sockets: options.socket } : {}) };
    const adapter = name === "tmux" ? new TmuxAdapter(settings) : new HerdrAdapter(settings);
    const sessions = await adapter.discover();
    if (action === "list") { console.log(JSON.stringify({ sessions }, null, 2)); return; }
    if (!target) throw new Error("A target session is required");
    const session = selectSession(sessions, target);
    if (action === "read") console.log(await adapter.read(session));
    else if (action === "send") {
      if (!text) throw new Error("Text is required");
      await adapter.send(session, text);
      console.log("Terminal input submitted; task completion is not implied.");
    } else if (action === "interrupt") await adapter.interrupt(session);
    else throw new Error("Choose list, read, send or interrupt");
  });
}
terminalCommand("tmux");
terminalCommand("herdr");

program.parseAsync().catch((error: unknown) => {
  console.error(`abr: ${errorMessage(error)}`);
  process.exitCode = 1;
});
