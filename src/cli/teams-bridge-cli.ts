import { randomUUID } from "node:crypto";
import type { Command } from "commander";
import type { ErgaClient } from "../client.js";
import type { BridgeRequest } from "../protocol/teams-bridge.js";
import { configHome } from "../shared/config.js";
import { readBridgeConfig } from "../teams/bridge-config.js";
import { display } from "./resource-cli.js";

interface Options { server?: string; tokenFile?: string; json?: boolean }
type ClientFactory = (options: Options) => Promise<Pick<ErgaClient, "teamsBridge">>;

export function registerBridgeCommands(teams: Command, clientFor: ClientFactory) {
  const bridge = teams.command("bridge").description("Configured Teams Bot routes and private owner drafts")
    .option("--json", "Output JSON");
  async function run(command: Command, query: BridgeRequest) {
    const options = command.optsWithGlobals<Options>();
    const reply = await (await clientFor(options)).teamsBridge(query);
    display("Teams bridge", reply, options.json);
    if ("receipt" in reply && reply.receipt.status !== "sent") process.exitCode = 1;
  }
  bridge.command("login").description("Authorize Graph locally on the erga server host")
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<Options>();
      if (options.server || options.tokenFile) throw new Error("Run login on the server host without remote connection options.");
      const home = configHome(), config = await readBridgeConfig(home);
      if (!config?.graph) throw new Error("Configure Graph in teams-bridge.json first.");
      const { loginBridgeGraph } = await import("../teams/bridge-graph.js");
      await loginBridgeGraph(config.graph, home, message => console.error(message));
      display("Teams bridge", { authorized: true }, options.json);
    });
  for (const action of ["status", "drafts"] as const) {
    bridge.command(action).description(action === "status" ? "Show routes and current revision" : "Review private pending drafts")
      .action((_options, command: Command) => run(command, { action }));
  }
  bridge.command("history <route>").description("Read recent messages in a configured group")
    .option("--limit <count>", "Messages (1-50)", Number, 20)
    .action((routeId: string, options, command: Command) => run(command, { action: "history", routeId, limit: options.limit }));
  for (const action of ["send", "draft"] as const) {
    bridge.command(`${action} <route> <message>`)
      .description(action === "send" ? "Send as the Bot only" : "Prepare a private draft; do not send")
      .requiredOption("--revision <uuid>", "Bridge revision from status")
      .action((routeId: string, text: string, { revision }, command: Command) =>
        run(command, action === "send" ? { action, routeId, text, revision, id: randomUUID() } : { action, routeId, text, revision }));
  }
  for (const action of ["approve", "reject"] as const) {
    bridge.command(`${action} <draft-id>`).description(action === "approve" ? "Send this exact draft once as its owner" : "Discard a pending draft")
      .requiredOption("--revision <uuid>", "Bridge revision shown with the reviewed draft")
      .action((id: string, { revision }, command: Command) => run(command, { action, id, revision }));
  }
  bridge.command("receipt <id>").description("Look up a delivery without resending")
    .action((id: string, _options, command: Command) => run(command, { action: "receipt", id }));
}
