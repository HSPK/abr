import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { Option, type Command } from "commander";
import { z } from "zod";
import { commandMetadataSchema, commandSchema, resultSchema, sessionAnnotationsSchema, historyQuerySchema } from "../protocol.js";
import { inspectionKindSchema } from "../protocol/session-inspection-protocol.js";
import { interactionResponseSchema } from "../protocol/interaction-protocol.js";
import { imageInfo, MAX_IMAGE_BYTES, MAX_IMAGES } from "../../extensions/copilot/image-input.mjs";
import { selectSession } from "./session-cli.js";
import { printReceipt } from "./cli-output.js";
import { display, integer, type ClientFactory, type ClientOptions } from "./resource-cli.js";

interface Options extends ClientOptions {
  after?: number; before?: number; limit: number; tail?: boolean; historyEpoch?: string; snapshot?: number;
  name?: string; tags?: string; revision?: number; notify?: "on" | "off"; off?: boolean;
  view?: "all" | "conversation" | "activity" | "user";
}

function pagination(command: Command, maximum: number) {
  return command.option("--after <sequence>", "Forward cursor", integer).option("--before <sequence>", "Backward cursor", integer)
    .option("--tail", "Read the newest page").option("--limit <number>", `Page size (1-${maximum})`, integer, 100)
    .option("--history-epoch <epoch>", "Expected native history epoch").option("--snapshot <sequence>", "Snapshot high watermark", integer);
}

export function registerSessionToolsCommands(group: Command, clientFor: ClientFactory) {
  for (const kind of ["history", "messages", "search"] as const) {
    const command = group.command(kind).description(kind === "search" ? "Search native history (one page)" : `Read native ${kind} (one page)`)
      .argument("<session>", "Session ID or unique match").option("--json", "Output JSON");
    if (kind === "search") command.argument("<query>", "Search text");
    if (kind === "history") command.addOption(new Option("--view <view>", "History event filter").choices(["all", "conversation", "activity", "user"]));
    pagination(command, kind === "messages" ? 1000 : kind === "search" ? 100 : 500);
    command.action(async (...args: unknown[]) => {
      const cmd = args.at(-1) as Command, options = cmd.optsWithGlobals<Options>();
      if (Number(options.after !== undefined) + Number(options.before !== undefined) + Number(options.tail === true) > 1) {
        throw new Error("Choose only one of --after, --before or --tail");
      }
      const query = historyQuerySchema.parse({
        operation: kind === "messages" ? "user-messages" : kind, historyEpoch: options.historyEpoch,
        options: { after: options.after, before: options.before, tail: options.tail,
          limit: options.limit, snapshot: options.snapshot, ...(kind === "search" ? { q: args[1] } : {}),
          ...(options.view === undefined ? {} : { view: options.view }) },
      });
      const client = await clientFor(options);
      display("Native history", await client.readHistory(selectSession(await client.sessions(), String(args[0])), query), options.json);
    });
  }
  for (const kind of ["event", "tool"] as const) {
    group.command(kind).description(kind === "event" ? "Read a native event in full" : "Read explicit tool-call details")
      .argument("<session>", "Session ID or unique match").argument("<id>", kind === "event" ? "Event ID" : "Tool call ID")
      .option("--history-epoch <epoch>", "Expected native history epoch").option("--sequence <number>", "Exact event sequence", integer)
      .option("--agent-id <id>", "Exact tool agent ID").option("--event-id <id>", "Disambiguating tool event ID")
      .option("--json", "Output JSON")
      .action(async (target: string, id: string, _options, command: Command) => {
        const options = command.optsWithGlobals<ClientOptions & { historyEpoch?: string; sequence?: number; agentId?: string; eventId?: string }>();
        if (kind === "event" && (options.agentId !== undefined || options.eventId !== undefined) || kind === "tool" && options.sequence !== undefined) {
          throw new Error("Detail parameters must match the requested event/tool operation");
        }
        const query = historyQuerySchema.parse(kind === "event" ? { operation: "event", eventId: id, sequence: options.sequence, historyEpoch: options.historyEpoch } :
          { operation: "tool-details", toolCallId: id, agentId: options.agentId, eventId: options.eventId, historyEpoch: options.historyEpoch });
        const client = await clientFor(options);
        display("Native detail", await client.readHistory(selectSession(await client.sessions(), target), query), options.json);
      });
  }
  group.command("inspect").description("Inspect advertised native session data")
    .argument("<session>", "Session ID or unique match")
    .argument("<kind>", inspectionKindSchema.options.join(", ")).option("--json", "Output JSON")
    .action(async (target: string, input: string, _options, command: Command) => {
      const kind = inspectionKindSchema.parse(input), options = command.optsWithGlobals<ClientOptions>(), client = await clientFor(options);
      const session = selectSession(await client.sessions(), target);
      if (!session.connected || !session.capabilities.inspection?.includes(kind)) throw new Error("Session does not advertise this inspection capability");
      display("Session data", await client.inspect(session, kind), options.json);
    });
  group.command("requests").description("List pending questions, permissions and forms")
    .argument("<session>", "Session ID or unique match").option("--json", "Output JSON")
    .action(async (target: string, _options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions>(), client = await clientFor(options);
      display("Pending requests", await client.interactions(selectSession(await client.sessions(), target)), options.json);
    });
  group.command("respond").description("Answer an exact pending request once")
    .argument("<session>", "Session ID or unique match").argument("<request-id>", "Pending request ID")
    .requiredOption("--fingerprint <hash>", "Exact fingerprint from requests")
    .requiredOption("--response <json>", 'Response object, e.g. \'{"action":"allow_once"}\'').option("--json", "Output JSON")
    .action(async (target: string, requestId: string, _options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions & { fingerprint: string; response: string }>();
      const response = interactionResponseSchema.parse(JSON.parse(options.response));
      z.string().regex(/^[a-f0-9]{64}$/).parse(options.fingerprint);
      const client = await clientFor(options);
      printReceipt(await client.respond(selectSession(await client.sessions(), target), requestId, options.fingerprint, response), options.json);
    });
  group.command("annotations").description("Read or update name, tags and finish notifications")
    .argument("<session>", "Session ID or unique match").option("--json", "Output JSON")
    .option("--name <name>", "Display name (empty clears it)").option("--tags <csv>", "Comma-separated tags (empty clears them)")
    .option("--revision <number>", "Expected revision (required when updating)", integer)
    .addOption(new Option("--notify <mode>", "Browser finish notifications").choices(["on", "off"]))
    .action(async (target: string, _options, command: Command) => {
      const options = command.optsWithGlobals<Options>(), client = await clientFor(options), inventory = await client.inventory();
      const session = selectSession(inventory.sessions, target);
      const current = inventory.annotations[session.id] ?? { name: "", tags: [], revision: 0 };
      const updating = options.name !== undefined || options.tags !== undefined || options.notify !== undefined;
      if (updating !== (options.revision !== undefined)) throw new Error("Updating annotations requires --revision and at least one changed field");
      const result = updating ? await client.annotations(session.id, sessionAnnotationsSchema.parse({
        ...current, revision: options.revision, ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.tags === undefined ? {} : { tags: options.tags === "" ? [] : options.tags.split(",") }),
        ...(options.notify === undefined ? {} : { notifyWhenFinish: options.notify === "on" }),
      })) : current;
      display("Session annotations", result, options.json);
    });
  group.command("star").description("Star a session").argument("<session>", "Session ID or unique match")
    .option("--off", "Remove star").option("--json", "Output JSON")
    .action(async (target: string, _options, command: Command) => {
      const options = command.optsWithGlobals<Options>(), client = await clientFor(options);
      display("Session favorite", await client.favorite({ kind: "session", sessionId: selectSession(await client.sessions(), target).id }, !options.off), options.json);
    });
  group.command("stars").description("List starred sessions").option("--json", "Output JSON")
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions>(), inventory = await (await clientFor(options)).inventory();
      display("Session favorites", { revision: inventory.favorites.revision,
        items: inventory.favorites.items.filter(target => target.kind === "session") }, options.json);
    });
  group.command("receipt").description("Query a command receipt without replaying its payload")
    .argument("<id>", "Command UUID").option("--json", "Output JSON")
    .action(async (id: string, _options, command: Command) => {
      z.string().uuid().parse(id);
      const options = command.optsWithGlobals<ClientOptions>(), value = await (await clientFor(options)).command(id);
      display("Command receipt", { command: commandMetadataSchema.parse(value.command), result: resultSchema.parse(value.result) }, options.json);
      if (value.result.status === "rejected" || value.result.status === "delivery_unknown") process.exitCode = 1;
    });
  group.command("send-images").description("Send a prompt with local PNG/JPEG attachments")
    .argument("<session>", "Session ID or unique match").argument("<message>", "Prompt text (empty allowed with images)")
    .requiredOption("--image <path...>", `Local PNG/JPEG files (up to ${MAX_IMAGES})`)
    .addOption(new Option("--mode <mode>", "Delivery mode").choices(["immediate", "enqueue"]).default("immediate"))
    .option("--json", "Output JSON")
    .action(async (target: string, text: string, _options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions & { image: string[]; mode: "immediate" | "enqueue" }>();
      if (options.image.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} images are supported`);
      if (text.trimStart().startsWith("/")) throw new Error("Image attachments apply only to prompts");
      const attachments = [];
      for (const path of options.image) {
        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          if (!(await file.stat()).isFile()) throw new Error("Image must be a regular file");
          const bytes = Buffer.alloc(MAX_IMAGE_BYTES + 1);
          let bytesRead = 0;
          while (bytesRead < bytes.length) {
            const chunk = await file.read(bytes, bytesRead, bytes.length - bytesRead);
            if (!chunk.bytesRead) break;
            bytesRead += chunk.bytesRead;
          }
          if (bytesRead > MAX_IMAGE_BYTES) throw new Error("Image exceeds the attachment size limit");
          const data = bytes.subarray(0, bytesRead), info = imageInfo(data);
          if (!info || info.mimeType !== "image/png" && info.mimeType !== "image/jpeg") throw new Error("Image must be PNG or JPEG");
          attachments.push({ mimeType: info.mimeType, data: data.toString("base64"), name: basename(path) });
        } finally { await file.close(); }
      }
      const client = await clientFor(options), session = selectSession(await client.sessions(), target);
      if (!session.connected || !session.capabilities.prompt || !session.capabilities.input?.images ||
          !session.capabilities.input.modes.includes(options.mode)) throw new Error("Session does not advertise image prompts in this mode");
      printReceipt(await client.submit(commandSchema.parse({ id: randomUUID(), sessionId: session.id, generation: session.generation,
        kind: "prompt", text, mode: options.mode, attachments })), options.json);
    });
}
