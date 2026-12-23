import { randomUUID } from "node:crypto";
import type { Command } from "commander";
import { selectSession } from "./session-cli.js";
import { printFields, printJson } from "./cli-output.js";
import { selectMachine, type ClientFactory, type ClientOptions } from "./resource-cli.js";
import { extensionReloadRequestSchema } from "../protocol/session-extension-protocol.js";

export function registerSessionExtensionCommands(group: Command, clientFor: ClientFactory) {
  const extensions = group.command("extension").description("Loaded session extensions");
  extensions.command("reload").description("Reload all extensions in selected idle sessions (does not install files)")
    .argument("[sessions...]", "Session IDs or unique matches")
    .option("--all", "Target all connected extension sessions from one inventory snapshot")
    .option("--machine <machine>", "Restrict --all to a machine ID, hostname or unique ID match")
    .option("--json", "Output JSON")
    .addHelpText("after", "\nAt most 64 targets. Busy, offline, stale and unsupported targets are not sent.\nReload affects every extension in each selected session, not only erga.\nReceipts are not proof of the loaded version. Check session info after reconnect; no automatic retries.")
    .action(async (targets: string[], _options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions & { all?: boolean; machine?: string }>();
      if (Boolean(options.all) === Boolean(targets.length)) throw new Error("Choose explicit session targets or --all, not both");
      if (options.machine && !options.all) throw new Error("--machine requires --all");
      const client = await clientFor(options);
      const inventory = await client.inventory();
      const machine = options.machine ? await selectMachine({ inventory: async () => inventory }, options.machine) : undefined;
      const sessions = options.all ? inventory.sessions.filter(session => session.adapter === "extension" && session.connected &&
        (!machine || session.machineId === machine.id)) : targets.map(target => selectSession(inventory.sessions, target));
      if (!sessions.length) throw new Error("No connected extension sessions matched; nothing was sent");
      if (sessions.length > 64) throw new Error("A batch supports at most 64 sessions; use --machine or explicit session targets");
      const input = extensionReloadRequestSchema.parse({ targets: sessions.map(session => ({
        commandId: randomUUID(), sessionId: session.id, generation: session.generation,
      })) });
      const reply = await client.reloadExtensions(input);
      if (options.json) printJson(reply);
      else {
        for (const result of reply.results) printFields("Extension reload", [
          ["Session", result.sessionId], ["Generation", result.generation], ["Command", result.commandId],
          ["Status", result.status === "submitted" ? result.receipt.status : result.status],
          ["Detail", result.status === "submitted" ? result.receipt.error ?? result.receipt.output : result.error],
        ]);
        console.log("No automatic retries. Check session info for the loaded extension version and new generation.");
      }
      if (reply.results.some(result => result.status !== "submitted" ||
          ["rejected", "delivery_unknown"].includes(result.receipt.status))) process.exitCode = 1;
    });
}
