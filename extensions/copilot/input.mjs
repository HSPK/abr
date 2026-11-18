const modes = ["auto", "enqueue", "immediate"];
const bounded = (value, maximum = 8192) => String(value).slice(0, maximum);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nativeCommands = new Set(["compact", "every", "after", "usage", "env", "session", "list-dirs"]);
const nativeAliases = new Map([["loop", "every"], ["sessions", "session"]]);
const commandSources = { includeBuiltins: true, includeSkills: false, includeClientCommands: false };

export class InputRejected extends Error {}

export function visibleSlashCommands(commands) {
  return commands.filter(command => !["model", "models", "context"].includes(command.name));
}

function nativeCatalog(result) {
  if (!Array.isArray(result?.commands)) return [];
  return result.commands.filter(command => object(command) && command.kind === "builtin" &&
    nativeCommands.has(command.name) && typeof command.description === "string" &&
    typeof command.allowDuringAgentExecution === "boolean");
}

async function localCommandExecutionAvailable(session) {
  if (typeof session.rpc?.commands?.execute !== "function" || typeof session.rpc?.metadata?.snapshot !== "function") return false;
  return (await session.rpc.metadata.snapshot())?.isRemote === false;
}

export function modelReasoningOptions(model) {
  if (!object(model)) return {};
  const supports = object(model.capabilities) && object(model.capabilities.supports) ? model.capabilities.supports : {};
  const source = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : supports.reasoning_effort;
  const efforts = Array.isArray(source)
    ? [...new Set(source.filter(value => typeof value === "string" && /^[a-z0-9_-]{1,64}$/i.test(value)))].slice(0, 16) : [];
  return efforts.length ? { supportedReasoningEfforts: efforts,
    ...(efforts.includes(model.defaultReasoningEffort) ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}) } : {};
}

export function promptSyntaxError(text) {
  if (text.trimStart().startsWith("/")) return "Slash commands require kind: slash; use /help for supported commands";
  if (text.trimStart().startsWith("!")) return "Shell escapes (! commands) require the local Copilot terminal. Enter an ordinary-language prompt instead.";
  if (/(?:^|\s)@(?:\S|$)/u.test(text)) return "Native @ file/attachment expansion is not supported by abr input. Write paths as ordinary text or attach files in the local Copilot terminal.";
}

export async function inputCapabilities(session, timeoutMs = 3000) {
  const slashCommands = [
    { name: "help", description: "Show commands supported by abr web input", usage: "/help" },
    { name: "status", description: "Show session activity and input delivery state", usage: "/status" },
  ];
  if (typeof session.rpc?.model?.getCurrent === "function") {
    const alternatives = [
      ...(typeof session.rpc.model.list === "function" ? ["list"] : []),
      ...(typeof session.rpc.model.switchTo === "function" ? ["model-id"] : []),
    ];
    slashCommands.push({
      name: "model", description: "Show the current model, list models, or request a model change",
      usage: alternatives.length ? `/model [${alternatives.join(" | ")}]${typeof session.rpc.model.switchTo === "function" && typeof session.rpc.model.list === "function" ? " [--reasoning level | --reasoning-default]" : ""}` : "/model",
    });
    if (typeof session.rpc.model.list === "function") {
      slashCommands.push({ name: "models", description: "List available model IDs", usage: "/models" });
    }
  }
  const commands = session.rpc?.commands;
  if (typeof commands?.list === "function" && typeof commands.invoke === "function") {
    let timer;
    try {
      const [catalog, localExecution] = await Promise.race([
        Promise.all([commands.list(commandSources), localCommandExecutionAvailable(session).catch(() => false)]),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Command discovery timed out")), timeoutMs); }),
      ]);
      // CLI-owned commands are absent from the runtime command catalog.
      if (localExecution) {
        slashCommands.push({ name: "restart", description: "Restart Copilot CLI and restore its sessions", usage: "/restart" });
        slashCommands.push({ name: "exit", description: "Close the Copilot session and keep its saved history", usage: "/exit" });
      }
      for (const command of nativeCatalog(catalog)) {
        const names = [command.name, ...[...nativeAliases].filter(([alias, name]) =>
          name === command.name && command.aliases?.includes(alias)).map(([alias]) => alias)];
        for (const name of names) {
          if (slashCommands.some(item => item.name === name)) continue;
          const hint = typeof command.input?.hint === "string" ? command.input.hint.trim() : "";
          const scheduling = ["every", "after"].includes(command.name);
          slashCommands.push({ name, description: bounded(command.description || name, 512),
            usage: bounded(`/${name}${scheduling ? " [interval/time prompt | stop <id>]" : hint ? ` ${hint}` : ""}`, 256) });
        }
      }
    } catch {
      // Older hosts may expose the SDK methods without implementing the RPC.
    } finally { clearTimeout(timer); }
  }
  return { modes: [...modes], defaultMode: "immediate", slashCommands, ...(typeof session.send === "function" ? { images: true } : {}) };
}

export function responseIdentity(command) {
  const response = object(command.response) ? command.response : {};
  const values = object(response.values) ? Object.entries(response.values).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) : response.values ?? null;
  return [command.requestId ?? null, command.requestFingerprint ?? null, response.action ?? null,
    response.answer ?? null, response.wasFreeform ?? null, values ?? null];
}

export function validateInput(command, capabilities) {
  if (command.attachments !== undefined) {
    if (command.kind !== "prompt" || !capabilities.images) throw new InputRejected("Image attachments require a supported prompt session");
    const error = imageInputError(command.attachments);
    if (error) throw new InputRejected(error);
  }
  if (command.kind === "respond") {
    if (command.text !== undefined || command.mode !== undefined || typeof command.requestId !== "string" ||
        !command.requestId || command.requestId.length > 256 || typeof command.requestFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(command.requestFingerprint) ||
        !object(command.response)) throw new InputRejected("Invalid interaction response");
    const response = command.response;
    const actions = {
      allow_once: ["action"], deny: ["action"], decline: ["action"], cancel: ["action"],
      answer: ["action", "answer", "wasFreeform"], submit: ["action", "values"],
    };
    const keys = typeof response.action === "string" && Object.hasOwn(actions, response.action) ? actions[response.action] : undefined;
    if (!keys || Object.keys(response).some(key => !keys.includes(key)) || JSON.stringify(response).length > 32768) {
      throw new InputRejected("Invalid interaction response");
    }
    if (response.action === "answer" && (typeof response.answer !== "string" || !response.answer.trim() ||
        response.answer.length > 8192 || typeof response.wasFreeform !== "boolean")) throw new InputRejected("Invalid answer");
    if (response.action === "submit" && (!object(response.values) || Object.keys(response.values).length > 32 ||
        Object.entries(response.values).some(([key, value]) => key.length > 128 ||
          !(typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) ||
            typeof value === "string" && value.length <= 8192 ||
            Array.isArray(value) && value.length <= 64 && value.every(item => typeof item === "string" && item.length <= 512))))) {
      throw new InputRejected("Invalid form values");
    }
    return;
  }
  if (command.kind === "interrupt") {
    if (command.text !== undefined || command.mode !== undefined) throw new InputRejected("Interrupt does not accept text or an input mode");
    return;
  }
  if (!["prompt", "slash"].includes(command.kind) || typeof command.text !== "string" ||
      (!command.text.trim() && !command.attachments?.length) || command.text.length > (command.kind === "slash" ? 4096 : 65536)) {
    throw new InputRejected("Invalid input; enter a non-empty prompt or a supported slash command");
  }
  if (command.kind === "prompt") {
    if (command.mode !== undefined && !modes.includes(command.mode)) throw new InputRejected("Unsupported input mode; use auto, enqueue, or immediate");
    const syntaxError = promptSyntaxError(command.text);
    if (syntaxError) throw new InputRejected(syntaxError);
    return;
  }
  if (command.mode !== undefined) throw new InputRejected("Slash commands do not accept a prompt delivery mode");
  const match = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(command.text.trim());
  if (match?.[1].toLowerCase() === "context") throw new InputRejected("Open Usage > Context window to view context composition.");
  if (!match || !capabilities.slashCommands.some((item) => item.name === match[1].toLowerCase())) {
    throw new InputRejected("Unsupported web slash command; use /help for supported commands, or run it in the local Copilot terminal");
  }
  return { name: match[1].toLowerCase(), input: (match[2] ?? "").trim() };
}

export async function promptMode(_session, requested, _activity) {
  if (requested && requested !== "auto") return requested;
  return "immediate";
}

function noArguments(input, name) {
  if (input) throw new InputRejected(`/${name} does not accept arguments`);
}

async function dispatchNative(session, { name, input }, activity, signal) {
  const commands = session.rpc?.commands;
  if (typeof commands?.list !== "function" || typeof commands.invoke !== "function") {
    throw new InputRejected("Native commands are unavailable; reload the extension in the local Copilot terminal");
  }
  const canonical = nativeAliases.get(name) ?? name;
  const catalog = nativeCatalog(await commands.list(commandSources));
  signal?.throwIfAborted();
  const command = catalog.find(entry => entry.name === canonical &&
    (name === canonical || entry.aliases?.includes(name)));
  if (!command) throw new InputRejected(`/${name} is no longer available in this Copilot session`);
  if (!command.allowDuringAgentExecution) {
    const state = typeof session.rpc?.metadata?.isProcessing === "function" ? await session.rpc.metadata.isProcessing() : undefined;
    signal?.throwIfAborted();
    if (state?.processing === true || state?.processing !== false && activity !== "idle") {
      throw new InputRejected(`/${name} requires an idle session. Wait for the current work to finish.`);
    }
  }
  if (["every", "after"].includes(canonical)) {
    const schedule = session.rpc?.schedule;
    if (!input) {
      if (typeof schedule?.list !== "function") throw new InputRejected("View schedules in the local Copilot terminal");
      const result = await schedule.list();
      if (!Array.isArray(result?.entries)) throw new Error("Copilot returned an invalid schedule list");
      const lines = result.entries.slice(0, 64).map(entry =>
        `#${entry.id} ${entry.recurring ? "Every" : "After"}${entry.selfPaced ? " (self-paced)" : ""}${entry.nextRunAt ? ` - ${bounded(entry.nextRunAt, 64)}` : ""}\n${bounded(entry.displayPrompt ?? entry.prompt ?? "", 512)}`);
      return { status: "completed", output: bounded(lines.length
        ? `${lines.join("\n\n")}\n\n/every stop <id> to stop a schedule.${result.entries.length > 64 ? "\nShowing the first 64 schedules." : ""}`
        : "No active schedules.") };
    }
    if (/^stop(?:\s+\d+)?$/i.test(input)) {
      const id = Number(input.split(/\s+/)[1]);
      if (!Number.isSafeInteger(id) || id < 1) throw new InputRejected(`Use /${name} stop <id>`);
      if (typeof schedule?.stop !== "function") throw new InputRejected("Stop schedules in the local Copilot terminal");
      signal?.throwIfAborted();
      const result = await schedule.stop({ id });
      return { status: "completed", output: result?.entry ? `Stopped schedule #${id}.` : `Schedule #${id} is not active.` };
    }
  }
  if (command.input?.required && !input) throw new InputRejected(`/${name} requires ${command.input.hint || "input"}`);
  signal?.throwIfAborted();
  const result = await commands.invoke({ name: canonical, input });
  if (result?.kind === "text" && typeof result.text === "string") {
    return { status: "completed", output: bounded(result.text) };
  }
  if (result?.kind === "completed") {
    return { status: "completed", output: bounded(result.message ?? `/${name} completed.`) };
  }
  if (result?.kind === "add-timeline-entry" && typeof result.entry?.text === "string") {
    return { status: "completed", output: bounded(result.entry.text) };
  }
  if (result?.kind === "select-subcommand" && Array.isArray(result.options)) {
    return { status: "completed", output: bounded([
      typeof result.title === "string" ? result.title : `/${name}`,
      ...result.options.slice(0, 32).filter(option => typeof option.name === "string")
        .map(option => `/${name} ${bounded(option.name, 128)} - ${bounded(option.description ?? "", 256)}`),
    ].join("\n")) };
  }
  // Never claim an unsupported host effect was applied or synthesize an LLM prompt.
  throw new Error(`/${name} returned a result that needs the local Copilot terminal`);
}

export async function dispatchSlash(session, parsed, capabilities, activity, signal) {
  const { name, input } = parsed;
  if (name === "restart" || name === "exit") {
    noArguments(input, name);
    const commands = session.rpc?.commands;
    if (!await localCommandExecutionAvailable(session)) {
      throw new InputRejected(`/${name} is unavailable in this Copilot session`);
    }
    signal?.throwIfAborted();
    const result = await commands.execute({ commandName: name, args: "" });
    if (!object(result)) throw new Error(`Copilot did not confirm /${name}`);
    if (result.error) throw new InputRejected(bounded(result.error));
    return { status: "completed", output: name === "exit" ? "Session closed." : "Restart executed in Copilot." };
  }
  if (name === "help") {
    noArguments(input, name);
    return {
      status: "completed",
      output: bounded([
        "abr web commands (not the full terminal command set):",
        ...visibleSlashCommands(capabilities.slashCommands).map((entry) => `${entry.usage} — ${entry.description}`),
        "Ordinary input starts or steers like the local CLI without cancelling work. Only Queue requests queueing; auto is a compatibility alias for immediate.",
        "Shell escapes (!), @ file expansion, and attachment payloads require the local terminal; ordinary paths may be written as text.",
        "Accepted means SDK admission, not task completion. Approvals and interactive/local-only commands remain in the local terminal.",
      ].join("\n")),
    };
  }
  if (name === "status") {
    noArguments(input, name);
    const state = typeof session.rpc?.metadata?.isProcessing === "function" ? await session.rpc.metadata.isProcessing() : undefined;
    return {
      status: "completed",
      output: bounded(`Activity: ${activity}\nProcessing: ${typeof state?.processing === "boolean" ? state.processing : "unknown"}\nQueued receipts mean bridge delivery is pending; accepted receipts do not mean task completion.\nPermission approvals remain in the local Copilot terminal.`),
    };
  }
  if (nativeCommands.has(name) || nativeAliases.has(name)) return dispatchNative(session, parsed, activity, signal);
  if (!["model", "models"].includes(name)) throw new InputRejected("Unsupported web slash command; use /help");
  if (name === "models") noArguments(input, name);
  const model = session.rpc?.model;
  if (!model?.getCurrent) throw new InputRejected("Model metadata is unavailable; update Copilot or use /model in the local terminal");
  if (name === "models" || input === "list") {
    if (!model.list) throw new InputRejected("Model listing is unavailable; use /model in the local terminal");
    const catalog = await model.list();
    if (!Array.isArray(catalog?.list)) throw new Error("Copilot returned an invalid model catalog");
    const entries = catalog.list;
    const lines = entries.filter((entry) => object(entry) && typeof entry.id === "string")
      .slice(0, 128).map((entry) => `${bounded(entry.id, 256)}${typeof entry.name === "string" ? ` — ${bounded(entry.name, 256)}` : ""}`);
    if (!lines.length) throw new InputRejected("Copilot returned no selectable model IDs; use /model in the local terminal");
    return { status: "completed", output: bounded(`Available models:\n${lines.join("\n")}\nUse /model <model-id> to request a change.`) };
  }
  if (!input) {
    const current = await model.getCurrent();
    if (typeof current?.modelId !== "string" || !current.modelId) throw new Error("Copilot did not report its current model");
    return {
      status: "completed",
      output: bounded(`Current model: ${bounded(current.modelId, 256)}${current.reasoningEffort ? `\nReasoning effort: ${bounded(current.reasoningEffort, 64)}` : ""}${current.contextTier ? `\nContext tier: ${bounded(current.contextTier, 64)}` : ""}\nUse /model list for IDs; /model <model-id> to request a change.`),
    };
  }
  const selection = /^([a-z0-9][a-z0-9._:/-]{0,255})(?:\s+--reasoning\s+([a-z0-9_-]{1,64})|\s+(--reasoning-default))?$/i.exec(input);
  if (!selection) throw new InputRejected("Use /model <model-id> [--reasoning <level> | --reasoning-default]");
  const modelId = selection[1];
  const reasoningEffort = selection[3] ? null : selection[2];
  if (!model.switchTo) throw new InputRejected("Model switching is unavailable; use /model in the local Copilot terminal");
  if (reasoningEffort !== undefined) {
    if (!model.list) throw new InputRejected("Reasoning choices are not available from this SDK");
    const catalog = await model.list();
    if (!Array.isArray(catalog?.list)) throw new Error("Copilot returned an invalid model catalog");
    const selected = catalog.list.find(item => object(item) && item.id === modelId);
    const efforts = modelReasoningOptions(selected).supportedReasoningEfforts;
    if (!efforts?.length || reasoningEffort !== null && !efforts.includes(reasoningEffort)) {
      throw new InputRejected("This model does not advertise the selected reasoning effort");
    }
  }
  const result = await model.switchTo({
    modelId, requireAvailable: true, runCompactionPreflight: true, deferIfModelChangeQueued: true,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  });
  if (result.confirmation || ["confirmation_required", "cancelled"].includes(result.status)) {
    throw new InputRejected("Model switch needs confirmation or was not applied; complete /model in the local Copilot terminal. No approval was supplied by abr.");
  }
  if (result.deferred) {
    return { status: "accepted", output: "Model change admitted to Copilot's queue; the active model is unchanged until that queue drains." };
  }
  if (result.modelId !== modelId) throw new Error("Copilot did not confirm the requested model; check /model before trying again");
  return {
    status: "completed",
    output: bounded([
      `Current model: ${result.modelId}`,
      ...(result.persistenceError ? ["The model changed, but its settings could not be persisted; check the local terminal."] : []),
      ...(typeof result.warning === "string" ? [result.warning] : []),
    ].join("\n")),
  };
}
import { imageInputError } from "./image-input.mjs";
