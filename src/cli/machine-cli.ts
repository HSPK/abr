import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { Option, type Command } from "commander";
import { connectionOptions, display, integer, selectMachine, type ClientFactory, type ClientOptions } from "./resource-cli.js";
import { workspaceQuerySchema, type WorkspaceQuery } from "../protocol/machine-workspace-protocol.js";
import { FILE_SERVE_CHUNK_BYTES } from "../protocol/local-report-protocol.js";

interface Options extends ClientOptions {
  path?: string; cwd?: string; offset?: number; revision?: string; query?: string; hidden?: boolean;
  sort?: "name" | "size" | "modified"; order?: "asc" | "desc"; refresh?: boolean; line?: number; document?: boolean;
  regex?: boolean; caseSensitive?: boolean; glob?: string; cols?: number; rows?: number;
  id?: string;
}

export function registerMachineCommands(program: Command, clientFor: ClientFactory) {
  const group = connectionOptions(program.command("machine").description("Machines, workspaces, files and independent terminals"));
  group.command("list").description("List machines, including those with no sessions").option("--json", "Output JSON")
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions>();
      display("Machines", { machines: (await (await clientFor(options)).inventory()).machines }, options.json);
    });
  const workspace = group.command("workspace").description("Machine workspace");
  const file = group.command("file").description("Read and search machine files");
  const terminal = group.command("terminal").description("Independent workspace terminals (browser handles interactive attachment)");

  function register(parent: Command, name: string, description: string, query: (options: Options, args: string[]) => WorkspaceQuery) {
    return parent.command(name).description(description).argument("<machine>", "Machine ID, hostname or unique match")
      .option("--json", "Output JSON").action(async (...args: unknown[]) => {
        const command = args.at(-1) as Command;
        const options = command.optsWithGlobals<Options>();
        const positional = args.slice(0, -2) as string[];
        const input = workspaceQuerySchema.parse(query(options, positional.slice(1)));
        const client = await clientFor(options), machine = await selectMachine(client, positional[0]!);
        const result = await client.workspace(machine.id, input);
        display(description, result, options.json);
      });
  }
  register(workspace, "info", "Show workspace and active terminals", () => ({ operation: "info" }));
  register(file, "capabilities", "Show file capabilities", () => ({ operation: "file-capabilities" }));
  register(file, "list", "List one directory page", options => ({
    operation: "directory", path: options.path, offset: options.offset ?? 0, revision: options.revision,
    q: options.query, hidden: options.hidden, sort: options.sort,
    order: options.order, refresh: options.refresh,
  })).option("--path <directory>", "Directory (defaults to workspace root)")
    .option("--offset <number>", "Page offset", integer).option("--revision <revision>", "Expected directory revision")
    .option("--query <text>", "Filter entry names").option("--hidden", "Include hidden entries")
    .addOption(new Option("--sort <field>", "Sort entries").choices(["name", "size", "modified"]))
    .addOption(new Option("--order <order>", "Sort direction").choices(["asc", "desc"])).option("--refresh", "Refresh directory listing");
  register(file, "read", "Read a bounded file or line window", (options, [path]) => {
    if (options.document && options.line !== undefined) throw new Error("Choose --document or --line, not both");
    return workspaceQuerySchema.parse(options.line !== undefined ? { operation: "file-window", path, line: options.line } :
      { operation: options.document ? "file-document" : "file", path });
  }).argument("<path>", "File path accessible to the daemon user").option("--line <number>", "Start line", integer)
    .option("--document", "Read a larger bounded document (256 KiB)");
  register(file, "search", "Search machine file contents", (options, [query]) => workspaceQuerySchema.parse({
    operation: "search", id: options.id ?? randomUUID(), path: options.path, query, regex: options.regex, caseSensitive: options.caseSensitive,
    hidden: options.hidden, glob: options.glob,
  })).argument("<query>", "Search text or regular expression").option("--path <directory>", "Search directory")
    .option("--regex", "Use a regular expression").option("--case-sensitive", "Match case").option("--hidden", "Search hidden files")
    .option("--glob <pattern>", "File glob").option("--id <uuid>", "Preselected search UUID for cancellation from another client");
  register(file, "cancel", "Cancel a file search", (_options, [id]) => workspaceQuerySchema.parse({ operation: "search-cancel", id }))
    .argument("<id>", "Search UUID returned by search");
  file.command("download").description("Download original file bytes in revision-bound chunks; never overwrite")
    .argument("<machine>", "Machine ID, hostname or unique match").argument("<path>", "Remote file path")
    .requiredOption("--output <path>", "New local output file").option("--cwd <directory>", "Remote base directory for relative paths")
    .option("--json", "Output JSON").action(async (target: string, path: string, _options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions & { output: string; cwd?: string }>(), client = await clientFor(options);
      const machine = await selectMachine(client, target);
      const info = options.cwd === undefined ? await client.workspace(machine.id, { operation: "info" }) : undefined;
      const cwd = options.cwd ?? (info?.operation === "info" ? info.root : undefined);
      const initial = workspaceQuerySchema.parse({ operation: "file-serve", path, cwd, offset: 0, length: FILE_SERVE_CHUNK_BYTES });
      if (initial.operation !== "file-serve") throw new Error("Unexpected file query");
      const output = await open(options.output, "wx", 0o600);
      let completed = false;
      try {
        let offset = 0, revision: string | undefined, size: number | undefined, remotePath: string | undefined, root: string | undefined;
        do {
          const result = await client.workspace(machine.id, { ...initial, offset, revision, ...(remotePath ? { path: remotePath, root } : {}) });
          if (result.operation !== "file-serve" || result.offset !== offset ||
              size !== undefined && result.size !== size || remotePath !== undefined && result.path !== remotePath ||
              revision !== undefined && result.revision !== revision || root !== undefined && result.root !== root) {
            throw new Error("File transfer binding changed");
          }
          const bytes = Buffer.from(result.data, "base64");
          if (bytes.toString("base64") !== result.data || bytes.length > FILE_SERVE_CHUNK_BYTES ||
              offset + bytes.length > result.size || bytes.length === 0 && offset < result.size) throw new Error("Invalid file transfer chunk");
          await output.writeFile(bytes);
          offset += bytes.length; revision = result.revision; size = result.size; remotePath = result.path; root = result.root;
        } while (offset < size);
        await output.sync();
        completed = true;
        display("File download", { machineId: machine.id, path: remotePath, output: options.output, size, revision }, options.json);
      } finally {
        await output.close();
        if (!completed) await unlink(options.output);
      }
    });
  register(terminal, "list", "List independent terminals", () => ({ operation: "info" }));
  register(terminal, "open", "Open an independent terminal", options => workspaceQuerySchema.parse({
    operation: "terminal-open", id: randomUUID(), cwd: options.cwd, cols: options.cols ?? 100, rows: options.rows ?? 30,
  })).option("--cwd <directory>", "Terminal start directory").option("--cols <number>", "Columns (2-400)", integer)
    .option("--rows <number>", "Rows (1-200)", integer);
  register(terminal, "close", "Close an independent terminal", (_options, [id]) => workspaceQuerySchema.parse({ operation: "terminal-close", id }))
    .argument("<id>", "Exact terminal UUID");
  group.command("star").description("Star a machine project").argument("<machine>", "Machine ID, hostname or unique match")
    .argument("<cwd>", "Exact project directory").option("--off", "Remove star").option("--json", "Output JSON")
    .action(async (target: string, cwd: string, _options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions & { off?: boolean }>(), client = await clientFor(options);
      display("Project favorite", await client.favorite({ kind: "project", machineId: (await selectMachine(client, target)).id, cwd }, !options.off), options.json);
    });
  group.command("stars").description("List starred machine projects").option("--json", "Output JSON")
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<ClientOptions>(), inventory = await (await clientFor(options)).inventory();
      display("Project favorites", { revision: inventory.favorites.revision,
        items: inventory.favorites.items.filter(target => target.kind === "project") }, options.json);
    });
  group.addHelpText("after", "\nPaths follow daemon OS permissions; workspace root is a default, not a browsing boundary. Mutations never retry automatically.");
}
