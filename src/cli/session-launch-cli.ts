import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Option, type Command } from "commander";
import { sessionKey } from "../protocol.js";
import { selectSession } from "./session-cli.js";
import { display, integer, selectMachine, type ClientFactory, type ClientOptions } from "./resource-cli.js";
import { workspaceQuerySchema, tmuxTargetSchema, herdrTargetSchema } from "../protocol/machine-workspace-protocol.js";
import { forkSessionTitle, launchProject, pendingSessionTitle } from "../protocol/session-names.js";
import { projectKey } from "../protocol/favorites.js";

interface LaunchOptions extends ClientOptions {
  cwd?: string; launcher: "tmux" | "herdr"; tmuxMode?: string; tmuxSocket?: string; tmuxSession?: string;
  herdrSession?: string; herdrNewSession?: boolean; herdrSpace?: string; herdrNewSpace?: string; herdrTab?: string;
  revision?: number; defaultLauncher?: "tmux" | "herdr";
}

function tmux(options: LaunchOptions) {
  if (options.tmuxMode === undefined && options.tmuxSocket === undefined && options.tmuxSession === undefined) return undefined;
  return tmuxTargetSchema.parse(options.tmuxMode === "isolated"
    ? { mode: "isolated", ...(options.tmuxSocket === undefined ? {} : { socket: options.tmuxSocket }),
      ...(options.tmuxSession === undefined ? {} : { session: options.tmuxSession }) }
    : { mode: options.tmuxMode, socket: options.tmuxSocket, session: options.tmuxSession });
}

function launchOptions(command: Command) {
  return command.addOption(new Option("--launcher <launcher>", "Background session manager").choices(["tmux", "herdr"]).default("tmux"))
    .addOption(new Option("--tmux-mode <mode>", "Override saved tmux target").choices(["isolated", "shared"]))
    .option("--tmux-socket <name>", "Shared tmux socket").option("--tmux-session <name>", "Shared tmux session")
    .option("--herdr-session <name>", "Exact Herdr session (empty means default)")
    .option("--herdr-new-session", "Create the named Herdr session")
    .option("--herdr-space <id>", "Existing Herdr Space ID")
    .option("--herdr-new-space <name>", "Create a named Herdr Space")
    .option("--herdr-tab <name>", "New Herdr tab name");
}

export function registerSessionLaunchCommands(group: Command, clientFor: ClientFactory) {
  for (const operation of ["create", "fork"] as const) {
    const command = group.command(operation).description(operation === "create" ? "Create a background Copilot session" : "Fork a native session into a new background session")
      .argument(operation === "create" ? "<machine>" : "<session>", operation === "create" ? "Machine ID, hostname or unique match" : "Session ID or unique match")
      .option("--json", "Output JSON");
    if (operation === "create") command.option("--cwd <directory>", "Session start directory (defaults to workspace root)");
    launchOptions(command).action(async (target: string, _options, cmd: Command) => {
      const options = cmd.optsWithGlobals<LaunchOptions>();
      const tmuxTarget = tmux(options);
      const hasHerdr = [options.herdrSession, options.herdrSpace, options.herdrNewSpace, options.herdrTab].some(value => value !== undefined) || options.herdrNewSession;
      if (options.launcher !== "herdr" && hasHerdr || options.launcher !== "tmux" && tmuxTarget) {
        throw new Error("Launcher parameters must match --launcher");
      }
      if (options.herdrSpace !== undefined && options.herdrNewSpace !== undefined) throw new Error("Choose --herdr-space or --herdr-new-space, not both");
      if (options.herdrNewSession && !options.herdrSession) throw new Error("Set --herdr-session to a new session name");
      const client = await clientFor(options);
      const inventory = await client.inventory();
      const source = operation === "fork" ? selectSession(inventory.sessions, target) : undefined;
      const machineId = source?.machineId ?? (await selectMachine({ inventory: async () => inventory }, target)).id;
      const id = randomUUID();
      const cwd = source?.cwd ?? options.cwd;
      const aliases = inventory.aliases?.filter(({ target, name }) => name && target.kind === "project" && target.machineId === machineId);
      const defaults = hasHerdr && (options.herdrTab === undefined || !options.herdrSpace && !options.herdrNewSpace);
      const capabilities = aliases?.length || defaults ? await client.workspace(machineId, { operation: "session-capabilities" }) : undefined;
      const root = capabilities?.operation === "session-capabilities" ? capabilities.root : undefined;
      const path = root ? posix.resolve(root, cwd ?? "") : cwd ?? "";
      const alias = aliases?.find(({ target }) => target.kind === "project" &&
        projectKey(machineId, target.cwd) === projectKey(machineId, path))?.name;
      const project = launchProject(path, alias);
      const title = source ? forkSessionTitle(source.title) : undefined;
      const herdr = hasHerdr ? herdrTargetSchema.parse({
        session: options.herdrSession ?? "", ...(options.herdrNewSession ? { sessionMode: "new" } : {}),
        space: options.herdrSpace !== undefined ? { mode: "existing", id: options.herdrSpace } : { mode: "new", name: options.herdrNewSpace ?? project },
        tab: options.herdrTab ?? title ?? pendingSessionTitle(id),
      }) : undefined;
      const query = workspaceQuerySchema.parse({
        operation: operation === "create" ? "session-open" : "session-fork", id, launcher: options.launcher,
        ...(capabilities?.operation === "session-capabilities" && capabilities.launchNames && (alias || defaults) && options.herdrTab === undefined
          ? { names: { project, title } } : {}),
        ...(source ? { source: { sessionId: source.id, generation: source.generation } } : options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(tmuxTarget ? { tmux: tmuxTarget } : {}), ...(herdr ? { herdr } : {}),
      });
      const result = await client.workspace(machineId, query);
      if (result.operation !== "session-open" && result.operation !== "session-fork") throw new Error("Unexpected launch response");
      // Attach strings are shell commands and can embed private host configuration.
      const { attach: _attach, ...receipt } = result;
      display("Session launch", { ...receipt, machineId, sessionId: sessionKey(machineId, "extension", result.nativeSessionId),
        status: "launched", note: "Launch receipt, not extension registration or task completion. No automatic retries." }, options.json);
    });
  }
  const launch = group.command("launch").description("Background launch capabilities and defaults");
  launch.command("capabilities").argument("<machine>", "Machine ID, hostname or unique match").option("--json", "Output JSON")
    .action(async (target: string, _options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions>(), client = await clientFor(options);
      display("Launch capabilities", await client.workspace((await selectMachine(client, target)).id, { operation: "session-capabilities" }), options.json);
    });
  const settings = launch.command("settings").description("Read or update revision-bound session launch defaults")
    .argument("<machine>", "Machine ID, hostname or unique match").option("--json", "Output JSON")
    .option("--revision <number>", "Expected revision (required when updating)", integer)
    .addOption(new Option("--default-launcher <launcher>", "Default browser session manager").choices(["tmux", "herdr"]))
    .addOption(new Option("--tmux-mode <mode>", "Saved tmux target").choices(["isolated", "shared"]))
    .option("--tmux-socket <name>", "Shared tmux socket").option("--tmux-session <name>", "Shared tmux session");
  settings.action(async (target: string, _options, command: Command) => {
    const options = command.optsWithGlobals<LaunchOptions>(), targetSettings = tmux(options);
    const updating = targetSettings !== undefined || options.defaultLauncher !== undefined;
    if (updating !== (options.revision !== undefined)) throw new Error("Updating settings requires --revision and --tmux-mode or --default-launcher");
    const client = await clientFor(options), machine = await selectMachine(client, target);
    if (updating) {
      let savedTarget = targetSettings;
      if (!savedTarget) {
        const current = await client.workspace(machine.id, { operation: "session-capabilities" });
        if (current.operation !== "session-capabilities" || !current.settings) throw new Error("Launch settings are unavailable");
        savedTarget = current.settings.tmux;
      }
      display("Launch settings", await client.workspace(machine.id, { operation: "session-launch-settings",
        settings: { revision: options.revision!, tmux: savedTarget,
          ...(options.defaultLauncher === undefined ? {} : { defaultLauncher: options.defaultLauncher }) } }), options.json);
    } else {
      const result = await client.workspace(machine.id, { operation: "session-capabilities" });
      if (result.operation !== "session-capabilities" || !result.settings) throw new Error("Launch settings are unavailable");
      display("Launch settings", result.settings, options.json);
    }
  });
  for (const operation of ["herdr-sessions", "herdr-workspaces"] as const) {
    const command = launch.command(operation).description(operation === "herdr-sessions" ? "List Herdr sessions" : "List Spaces in an exact Herdr session")
      .argument("<machine>", "Machine ID, hostname or unique match").option("--json", "Output JSON");
    if (operation === "herdr-workspaces") command.requiredOption("--herdr-session <name>", "Exact Herdr session (empty means default)");
    command.action(async (target: string, _options, cmd: Command) => {
      const options = cmd.optsWithGlobals<LaunchOptions>(), client = await clientFor(options);
      const query = workspaceQuerySchema.parse(operation === "herdr-sessions" ? { operation } : { operation, session: options.herdrSession });
      display("Herdr", await client.workspace((await selectMachine(client, target)).id, query), options.json);
    });
  }
}
