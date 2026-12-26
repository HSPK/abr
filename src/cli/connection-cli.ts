import type { Command as CliCommand } from "commander";
import type { ErgaClient } from "../client.js";
import { printFields, printJson } from "./cli-output.js";
import { display } from "./resource-cli.js";
import { selectSession } from "./session-cli.js";
import { registerBridgeCommands } from "./teams-bridge-cli.js";

interface ConnectionClientOptions { server?: string; tokenFile?: string }
type ConnectionClient = Pick<ErgaClient, "teamsBridge" | "teamsCheck" | "teamsSend" | "teamsStatus" | "teamsAccounts" | "teamsControl" | "sessions">;
type ClientFactory = (options: ConnectionClientOptions) => Promise<ConnectionClient>;

export function registerConnectionCommands(program: CliCommand, clientFor: ClientFactory) {
  const connections = program.command("conn").description("External connections")
    .option("--server <url>", "Server origin")
    .option("--token-file <path>", "Access token file");
  const teams = connections.command("teams").description("Teams connection");
  registerBridgeCommands(teams, clientFor);
  for (const operation of ["status", "accounts"] as const) {
    teams.command(operation).description(operation === "status" ? "Show Teams connection" : "List available Azure accounts")
      .option("--account <id>", "Exact account ID from accounts")
      .option("--json", "Output JSON").action(async (_options, command: CliCommand) => {
        const options = command.optsWithGlobals<ConnectionClientOptions & { json?: boolean; account?: string }>(), client = await clientFor(options);
        display("Teams", operation === "status" ? await client.teamsStatus(options.account) : await client.teamsAccounts(), options.json);
      });
  }
  teams.command("connect").description("Connect Teams to an exact session and optional Azure account")
    .argument("<session>", "Session ID or unique match").option("--account <id>", "Exact account ID from accounts")
    .option("--json", "Output JSON").action(async (target: string, _options, command: CliCommand) => {
      const options = command.optsWithGlobals<ConnectionClientOptions & { json?: boolean; account?: string }>(), client = await clientFor(options);
      const session = selectSession(await client.sessions(), target);
      if (!session.connected || !session.capabilities.read || !session.capabilities.prompt) throw new Error("Session is unavailable for Teams");
      const result = await client.teamsControl("connect", session, options.account);
      display("Teams connection receipt", result, options.json);
      if (result.status === "error") process.exitCode = 1;
    });
  teams.command("disconnect").description("Disconnect the current revision-bound Teams connection")
    .option("--account <id>", "Exact account ID from accounts")
    .option("--json", "Output JSON").action(async (_options, command: CliCommand) => {
      const options = command.optsWithGlobals<ConnectionClientOptions & { json?: boolean; account?: string }>();
      const result = await (await clientFor(options)).teamsControl("disconnect", undefined, options.account);
      display("Teams connection receipt", result, options.json);
      if (result.status === "error") process.exitCode = 1;
    });
  teams.command("check").description("Check Teams connection, Azure account and service without sending messages")
    .option("--account <id>", "Exact account ID from accounts")
    .option("--json", "Output JSON")
    .action(async (_options, command: CliCommand) => {
      const options = command.optsWithGlobals<ConnectionClientOptions & { json?: boolean; account?: string }>();
      const result = await (await clientFor(options)).teamsCheck(options.account);
      const current = result.connection.accountId
        ? result.accounts.accounts.find(account => account.id === result.connection.accountId)
        : result.accounts.accounts.find(account => account.current);
      if (options.json) printJson(result);
      else printFields("Teams", [
        ["Connection", result.connection.status],
        ["Service", result.service.status],
        ["Account", current ? `${current.name} (${current.type})` : result.connection.accountId ? "Selected account unavailable" : result.accounts.status],
        ...(result.connection.sessionId ? [["Session", result.connection.sessionId] as const] : []),
        ...(result.connection.error ? [["Connection error", result.connection.error] as const] : []),
        ...(result.service.error ? [["Service error", result.service.error] as const] : []),
        ...(result.accounts.error ? [["Account error", result.accounts.error] as const] : []),
        ...(result.service.accountMatches === false ? [["Account mismatch", "Azure login differs from the active Teams connection"] as const] : []),
      ]);
      if (result.connection.status !== "connected" || result.service.status !== "reachable" ||
          result.accounts.status !== "user" || result.service.accountMatches === false) process.exitCode = 1;
    });
  teams.command("send").description("Send a new text message directly to the connected Teams chat")
    .argument("<message>", "Message text (up to 8,192 characters)")
    .option("--account <id>", "Exact account ID from accounts")
    .option("--json", "Output JSON")
    .action(async (text: string, _options, command: CliCommand) => {
      if (!text.trim() || text.length > 8192) throw new Error("Enter a Teams message between 1 and 8,192 characters");
      const options = command.optsWithGlobals<ConnectionClientOptions & { json?: boolean; account?: string }>();
      const result = await (await clientFor(options)).teamsSend(text, options.account);
      if (options.json) printJson(result);
      else printFields("Teams delivery", [
        ["Status", result.status], ["Message", result.id],
        ...(result.error ? [["Error", result.error] as const] : []),
      ]);
      if (result.status !== "sent") process.exitCode = 1;
    });
  teams.addHelpText("after", "\nUses the erga server's Teams configuration. Send creates a new bot message, not a Copilot prompt. No automatic retries.");
}
