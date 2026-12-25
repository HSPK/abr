import { Option, type Command as CliCommand } from "commander";
import type { ErgaClient } from "../client.js";
import type { Session } from "../protocol.js";
import { printJson, printReceipt, printSessionInfo, printSessions } from "./cli-output.js";
import { isNativeAdapter, listedSessions } from "../sessions/session-visibility.js";
import { shortId } from "../shared/short-id.js";
import { inputSyntax } from "../shared/session-input.js";

export interface SessionClientOptions { server?: string; local?: boolean; tokenFile?: string }
type SessionClient = Pick<ErgaClient, "sessions" | "send" | "interrupt">;
type ClientFactory = (options: SessionClientOptions) => Promise<SessionClient>;

export function selectSession(sessions: Session[], target: string): Session {
  if (!target.trim()) throw new Error("Session ID must not be empty");
  const exact = sessions.find(session => session.id === target);
  if (exact) return exact;
  const matches = sessions.filter(session => session.id.includes(target) || session.nativeSessionId === target ||
    target.length === 8 && shortId(session.id) === target);
  if (matches.length !== 1) throw new Error(matches.length ? "Ambiguous session; use the full ID" : "Session not found");
  return matches[0]!;
}

function requireControl(session: Session, capability: "prompt" | "interrupt") {
  if (!isNativeAdapter(session.adapter)) throw new Error("Only native sessions support this command");
  if (!session.connected) throw new Error("Session is offline; no command was sent");
  if (!session.capabilities[capability]) throw new Error(`Session does not support ${capability}; no command was sent`);
}

export function registerSessionCommands(program: CliCommand, clientFor: ClientFactory) {
  const group = program.command("session").description("Sessions")
    .option("--server <url>", "Server origin")
    .option("--local", "Use local daemon")
    .option("--token-file <path>", "Access token file");
  group.command("list").description("List sessions").option("--json", "Output JSON")
    .action(async (_options, command: CliCommand) => {
      const options = command.optsWithGlobals<SessionClientOptions & { json?: boolean }>();
      const sessions = listedSessions(await (await clientFor(options)).sessions());
      if (options.json) printJson({ sessions });
      else printSessions(sessions);
    });
  group.command("info").description("Show session info").option("--json", "Output JSON")
    .argument("<session>", "Session ID or unique match")
    .action(async (target: string, _options, command: CliCommand) => {
      const options = command.optsWithGlobals<SessionClientOptions & { json?: boolean }>();
      const client = await clientFor(options);
      const session = selectSession(await client.sessions(), target);
      if (options.json) printJson(session); else printSessionInfo(session);
    });
  group.command("send").description("Send a message").option("--json", "Output JSON")
    .argument("<session>", "Session ID or unique match")
    .argument("<message>", "Prompt or slash command")
    .addOption(new Option("--mode <mode>", "Delivery mode").choices(["immediate", "enqueue"]).default("immediate"))
    .action(async (target: string, text: string, _options, command: CliCommand) => {
      if (!text.trim() || text.length > 65536) throw new Error("Enter an instruction between 1 and 65,536 characters");
      const options = command.optsWithGlobals<SessionClientOptions & { mode: "immediate" | "enqueue"; json?: boolean }>();
      const client = await clientFor(options);
      const session = selectSession(await client.sessions(), target);
      requireControl(session, "prompt");
      const slash = inputSyntax(session.adapter, text) === "slash";
      if (slash && options.mode === "enqueue") throw new Error("Queue mode applies only to prompts, not slash commands");
      if (!slash && session.capabilities.input && !session.capabilities.input.modes.includes(options.mode)) {
        throw new Error(`Session does not advertise ${options.mode} mode; no command was sent`);
      }
      printReceipt(await client.send(session, text, options.mode), options.json);
    });
  group.command("interrupt").description("Stop current work").option("--json", "Output JSON")
    .argument("<session>", "Session ID or unique match")
    .action(async (target: string, _options, command: CliCommand) => {
      const options = command.optsWithGlobals<SessionClientOptions & { json?: boolean }>();
      const client = await clientFor(options);
      const session = selectSession(await client.sessions(), target);
      requireControl(session, "interrupt");
      printReceipt(await client.interrupt(session), options.json);
    });
  group.addHelpText("after", "\nReceipts confirm delivery, not completion. No automatic retries.");
  return group;
}
