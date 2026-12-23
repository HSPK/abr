import { textSnapshot } from "./tool-details.mjs";

const modes = ["auto", "enqueue", "immediate"];
const agentModes = new Set(["interactive", "plan", "autopilot"]);
const bounded = (value, maximum = 8192) => String(value).slice(0, maximum);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nativeCommands = new Set(["compact", "every", "after", "usage", "env", "session", "list-dirs"]);
const nativeAliases = new Map([["loop", "every"], ["sessions", "session"]]);
const commandSources = { includeBuiltins: true, includeSkills: false, includeClientCommands: false };

export class InputRejected extends Error {}

export function normalizeAgentMode(value) {
  const raw = typeof value === "string" ? value : object(value) && typeof value.mode === "string" ? value.mode : undefined;
  return raw && agentModes.has(raw) ? raw : undefined;
}

export function visibleSlashCommands(commands) {
  return commands.filter(command => !["model", "models", "mode", "context"].includes(command.name));
}

function nativeCatalog(result) {
  if (!Array.isArray(result?.commands)) return [];
  return result.commands.filter(command => object(command) && command.kind === "builtin" &&
    nativeCommands.has(command.name) && typeof command.description === "string" &&
    typeof command.allowDuringAgentExecution === "boolean");
}

async function localCommandQueueAvailable(session) {
  return typeof session.rpc?.commands?.enqueue === "function" && await localSessionAvailable(session);
}

async function localSessionAvailable(session) {
  if (typeof session.rpc?.metadata?.snapshot !== "function") return false;
  const metadata = await session.rpc.metadata.snapshot();
  return metadata?.sessionId === session.sessionId && metadata.isRemote === false;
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

export function modelContextOptions(model) {
  if (!object(model)) return {};
  const positive = value => Number.isSafeInteger(value) && value > 0;
  const limits = model.capabilities?.limits;
  const prices = model.billing?.tokenPrices ?? model.billing?.token_prices;
  const longContext = prices?.longContext ?? prices?.long_context;
  const advertised = Array.isArray(model.supportedContextTiers) ? model.supportedContextTiers
    : object(longContext) ? ["default", "long_context"] : [];
  const tiers = ["default", "long_context"].filter(id => advertised.includes(id));
  const maximum = limits?.max_context_window_tokens;
  return {
    ...(positive(maximum) ? { contextWindowTokens: maximum } : {}),
    ...(tiers.length ? { contextTiers: tiers.map(id => {
      const price = id === "long_context" ? longContext : prices?.default ?? prices;
      const limit = price?.maxPromptTokens ?? price?.max_prompt_tokens ?? price?.contextMax ?? price?.context_max;
      const output = limits?.max_output_tokens;
      const window = positive(limit) && positive(output) && positive(limit + output)
        ? Math.min(limit + output, positive(maximum) ? maximum : limit + output) : undefined;
      return { id, ...(positive(limit) ? { maxPromptTokens: limit } : {}),
        ...(window ? { contextWindowTokens: window } : {}) };
    }) } : {}),
  };
}

export function promptSyntaxError(text) {
  if (text.trimStart().startsWith("/")) return "Slash commands require kind: slash; use /help for supported commands";
  if (text.trimStart().startsWith("!")) return "Shell escapes (! commands) require the local Copilot terminal. Enter an ordinary-language prompt instead.";
  if (/(?:^|\s)@(?:\S|$)/u.test(text)) return "Native @ file/attachment expansion is not supported by erga input. Write paths as ordinary text or attach files in the local Copilot terminal.";
}

export const promptModelWaitMs = 120_000;

export function messageControlError(command, capabilities) {
  if (!["edit", "withdraw", "rewind"].includes(command.action) ||
      typeof command.targetId !== "string" || !command.targetId || command.targetId.length > 256 ||
      typeof command.expected !== "string" || !/^[a-f0-9]{64}$/.test(command.expected) ||
      command.mode !== undefined || command.attachments !== undefined) return "Invalid message control";
  if (!capabilities?.[command.action === "rewind" ? "rewind" : "queue"]) return "Reload this session's extension to enable native message controls";
  if (command.action === "edit" ? typeof command.text !== "string" || !command.text.trim() || command.text.length > 65536
    : command.text !== undefined) return "Invalid message edit";
}

async function discoverMessageControls(session, timeoutMs, snapshot) {
  const rpc = session.rpc;
  if (typeof rpc?.queue?.pendingItems !== "function" || typeof rpc?.metadata?.snapshot !== "function") return undefined;
  return discoverCapability(async () => {
    const [metadata, pending] = await Promise.all([snapshot, rpc.queue.pendingItems()]);
    if (metadata?.isRemote !== false || !Array.isArray(pending?.items)) return undefined;
    return {
      queue: typeof rpc.queue.updateText === "function" && typeof rpc.queue.removeAt === "function",
      rewind: typeof rpc.history?.rewind === "function" && typeof rpc.eventLog?.tail === "function" && typeof rpc.metadata.isProcessing === "function",
    };
  }, timeoutMs);
}

/** A read timeout does not cancel the underlying SDK work. */
export async function readWithTimeout(read, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("SDK read timed out")), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function discoverCapability(read, timeoutMs) {
  try {
    return await readWithTimeout(read, timeoutMs);
  } catch {
    // Older hosts expose SDK stubs without implementing the native control RPCs.
    return undefined;
  }
}

export async function inputCapabilities(session, timeoutMs = 3000, closeHost, metadataSnapshot) {
  const snapshot = discoverCapability(() => metadataSnapshot ?? session.rpc?.metadata?.snapshot?.(), timeoutMs);
  const local = snapshot.then(metadata => metadata?.sessionId === session.sessionId && metadata?.isRemote === false);
  const extensionRead = typeof session.rpc?.extensions?.reload === "function" && typeof session.rpc.extensions.list === "function" &&
    typeof session.rpc?.metadata?.isProcessing === "function"
    ? discoverCapability(() => session.rpc.extensions.list(), timeoutMs) : undefined;
  const commands = session.rpc?.commands;
  const commandRead = typeof commands?.list === "function" && typeof commands.invoke === "function"
    ? discoverCapability(() => Promise.all([commands.list(commandSources),
      typeof commands.enqueue === "function" ? local : false]), timeoutMs) : undefined;
  const [isLocal, extensions, native, messageControls] = await Promise.all([
    local, extensionRead, commandRead, discoverMessageControls(session, timeoutMs, snapshot),
  ]);
  const slashCommands = [
    { name: "help", description: "Show commands supported by erga web input", usage: "/help" },
    { name: "status", description: "Show session activity and input delivery state", usage: "/status" },
  ];
  if (typeof closeHost === "function" && isLocal) {
    slashCommands.push({ name: "exit", description: "Exit this Copilot CLI process and all its sessions, preserving saved history", usage: "/exit --all-sessions" });
  }
  if (typeof session.rpc?.accounts?.list === "function") {
    slashCommands.push({ name: "user", description: "Show or switch the active signed-in account for this session",
      usage: typeof session.rpc.accounts.switchActive === "function" ? "/user [list | switch <account-id>]" : "/user [list]" });
  }
  if (Array.isArray(extensions?.extensions) && extensions.extensions.length) {
    slashCommands.push({ name: "extensions", description: "Reload all session extensions while idle", usage: "/extensions reload" });
  }
  if (typeof session.rpc?.model?.getCurrent === "function") {
    const alternatives = [
      ...(typeof session.rpc.model.list === "function" ? ["list"] : []),
      ...(typeof session.rpc.model.switchTo === "function" ? ["model-id"] : []),
    ];
    slashCommands.push({
      name: "model", description: "Show the current model, list models, or request a model change",
      usage: alternatives.length ? `/model [${alternatives.join(" | ")}]${typeof session.rpc.model.switchTo === "function" && typeof session.rpc.model.list === "function" ? " [--reasoning level | --reasoning-default] [--context default|long_context]" : ""}` : "/model",
    });
    if (typeof session.rpc.model.list === "function") {
      slashCommands.push({ name: "models", description: "List available model IDs", usage: "/models" });
    }
  }
  if (typeof session.rpc?.mode?.get === "function") {
    slashCommands.push({
      name: "mode",
      description: "Show or switch the session agent mode (interactive, plan, autopilot)",
      usage: typeof session.rpc.mode.set === "function" ? "/mode [interactive | plan | autopilot]" : "/mode",
    });
  }
  if (native) {
    const [catalog, localQueue] = native;
    // CLI-owned commands are absent from the runtime command catalog.
    if (localQueue) {
      slashCommands.push({ name: "restart", description: "Restart Copilot CLI and restore its sessions", usage: "/restart" });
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
  }
  return { modes: [...modes], defaultMode: "immediate", slashCommands, ...(messageControls ? { messageControls } : {}),
    ...(typeof session.rpc?.model?.getCurrent === "function" && typeof session.rpc.model.switchTo === "function" &&
      typeof session.rpc.metadata?.isProcessing === "function" && typeof session.rpc.queue?.pendingItems === "function" ? { promptModel: true } : {}),
    ...(typeof session.send === "function" ? { images: true } : {}) };
}

export function responseIdentity(command) {
  const response = object(command.response) ? command.response : {};
  const values = object(response.values) ? Object.entries(response.values).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) : response.values ?? null;
  return [command.requestId ?? null, command.requestFingerprint ?? null, response.action ?? null,
    response.answer ?? null, response.wasFreeform ?? null, values ?? null];
}

export function validateInput(command, capabilities) {
  if (command.model !== undefined) {
    const model = command.model;
    if (command.kind !== "prompt" || !capabilities.promptModel || !object(model) ||
        typeof model.id !== "string" || !/^[a-z0-9][a-z0-9._:/-]{0,255}$/i.test(model.id) ||
        model.effort != null && (typeof model.effort !== "string" || !/^[a-z0-9_-]{1,64}$/i.test(model.effort)) ||
        model.tier !== undefined && !["default", "long_context"].includes(model.tier)) {
      throw new InputRejected("Invalid or unsupported model selection for this message");
    }
  }
  if (command.kind === "message") {
    const error = messageControlError(command, capabilities.messageControls) || (command.action === "edit" && promptSyntaxError(command.text));
    if (error) throw new InputRejected(error);
    return;
  }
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

export function projectAccountOption(item, clean) {
  if (!object(item) || typeof item.accountId !== "string" || !item.accountId || item.accountId.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(item.accountId) || item.accountId !== item.accountId.trim() ||
      item.accountId !== clean(item.accountId, 256) || typeof item.active !== "boolean" || typeof item.supportsInference !== "boolean") return;
  const login = clean(item.login, 256)?.trim();
  if (!login) return;
  const row = { accountId: item.accountId, login, host: clean(item.host, 256) ?? "", kind: clean(item.kind, 64) || "unknown",
    supportsInference: item.supportsInference, active: item.active };
  for (const [key, limit] of [["label", 256], ["authSource", 128], ["health", 32], ["statusMessage", 512]]) {
    if (typeof item[key] === "string") row[key] = clean(item[key], limit);
  }
  if (typeof item.switchable === "boolean") row.switchable = item.switchable;
  return row;
}

async function dispatchUser(accounts, input, signal, secrets) {
  if (typeof accounts?.list !== "function") throw new InputRejected("Account listing is unavailable in this session");
  const project = item => projectAccountOption(item, (value, limit) =>
    typeof value === "string" ? textSnapshot(value, secrets, limit).text : undefined);
  const label = row => [row.login, row.host, row.label].filter(Boolean).join(" · ");
  const completed = output => ({ status: "completed", output: bounded(output) });
  const switchId = /^switch\s+([^\u0000-\u001f\u007f]{1,256})$/i.exec(input.trim())?.[1];
  if (input && input !== "list" && !switchId) throw new InputRejected("Use /user [list | switch <account-id>]");
  if (switchId && typeof accounts.switchActive !== "function") throw new InputRejected("Account switching is unavailable in this session");
  if (!input && typeof accounts.getActive === "function") {
    const active = project((await accounts.getActive().catch(() => undefined))?.account);
    if (active) return completed(`Signed in as ${label(active)}`);
  }
  const list = await accounts.list();
  if (!Array.isArray(list)) throw new Error("Missing accounts list");
  if (switchId) {
    const target = project(list.find(item => item?.accountId === switchId));
    if (!target) throw new InputRejected("Account not found; refresh the account list and select an available account");
    if (!target.supportsInference || target.switchable === false) {
      throw new InputRejected(target.statusMessage || "This account cannot be selected for this session");
    }
    if (target.active) return completed(`Already signed in as ${label(target)}`);
    signal?.throwIfAborted();
    await accounts.switchActive({ accountId: target.accountId });
    return completed(`Switched active account to ${label(target)}`);
  }
  if (!input) {
    const active = project(list.find(row => row?.active === true));
    return completed(active ? `Signed in as ${label(active)}` : "No active account reported.");
  }
  const lines = [];
  for (const item of list) {
    const row = project(item);
    if (!row) continue;
    lines.push(`${label(row)} — ${row.active ? "active" : "inactive"}, ${row.supportsInference && row.switchable !== false && typeof accounts.switchActive === "function" ? "switchable" : "not switchable"} — ${row.accountId}`);
    if (lines.length === 64) break;
  }
  return completed(lines.join("\n") || "No signed-in accounts.");
}

export async function dispatchSlash(session, parsed, capabilities, activity, signal, reloadReady, closeHost, secrets = []) {
  const { name, input } = parsed;
  if (name === "user") return dispatchUser(session.rpc?.accounts, input, signal, secrets);
  if (name === "extensions") {
    if (input !== "reload") throw new InputRejected("Use /extensions reload");
    if (typeof session.rpc?.extensions?.reload !== "function" || typeof session.rpc?.metadata?.isProcessing !== "function") {
      throw new InputRejected("Extension reload is unavailable in this Copilot runtime");
    }
    const requireIdle = () => {
      if (activity !== "idle" || reloadReady && !reloadReady()) {
        throw new InputRejected("Extension reload requires an idle session without pending input or interactions");
      }
      signal?.throwIfAborted();
    };
    requireIdle();
    const state = await session.rpc.metadata.isProcessing();
    requireIdle();
    if (state?.processing !== false) throw new InputRejected("Copilot is busy or its idle state is unconfirmed; extensions were not reloaded");
    await session.rpc.extensions.reload();
    return { status: "completed", output: "Native extension reload returned. Check the session's loaded version after reconnect; no prompt was sent." };
  }
  if (name === "exit") {
    if (input !== "--all-sessions") throw new InputRejected("Close ends all sessions in this CLI process. Refresh erga to confirm, or use /exit --all-sessions. Nothing was closed.");
    if (typeof closeHost !== "function" || !await localSessionAvailable(session)) {
      throw new InputRejected("Direct session close is unavailable; nothing was queued");
    }
    signal?.throwIfAborted();
    await closeHost();
    return { status: "accepted", output: "Close requested for the Copilot CLI process and all its sessions; exit is not yet confirmed. No automatic retry was sent." };
  }
  if (name === "restart") {
    noArguments(input, name);
    const commands = session.rpc?.commands;
    if (!await localCommandQueueAvailable(session)) {
      throw new InputRejected(`/${name} is unavailable in this Copilot session`);
    }
    signal?.throwIfAborted();
    // CLI-owned commands use command.queued, not client-registered command.execute.
    const result = await commands.enqueue({ command: `/${name}` });
    if (result?.queued === false) throw new InputRejected(`Copilot did not queue /${name}; no automatic retry was sent`);
    if (result?.queued !== true) throw new Error(`Copilot did not confirm /${name} admission`);
    return { status: "accepted", output: "Restart queued in Copilot; execution is not yet confirmed. Pending native work may delay it. No automatic retry was sent." };
  }
  if (name === "help") {
    noArguments(input, name);
    return {
      status: "completed",
      output: bounded([
        "erga web commands (not the full terminal command set):",
        ...visibleSlashCommands(capabilities.slashCommands).map((entry) => `${entry.usage} — ${entry.description}`),
        "Ordinary input starts or steers like the local CLI without cancelling work. Only Queue requests queueing; auto is a compatibility alias for immediate.",
        "Shell escapes (!), @ file expansion, and attachment payloads require the local terminal; ordinary paths may be written as text.",
        "Accepted means SDK admission, not task completion.",
      ].join("\n")),
    };
  }
  if (name === "status") {
    noArguments(input, name);
    const state = typeof session.rpc?.metadata?.isProcessing === "function" ? await session.rpc.metadata.isProcessing() : undefined;
    return {
      status: "completed",
      output: bounded(`Activity: ${activity}\nProcessing: ${typeof state?.processing === "boolean" ? state.processing : "unknown"}\nQueued receipts mean bridge delivery is pending; accepted receipts do not mean task completion.`),
    };
  }
  if (nativeCommands.has(name) || nativeAliases.has(name)) return dispatchNative(session, parsed, activity, signal);
  if (name === "mode") {
    const modeRpc = session.rpc?.mode;
    if (typeof modeRpc?.get !== "function") throw new InputRejected("Agent mode is unavailable; update Copilot or use /mode in the local terminal");
    if (!input) {
      const current = normalizeAgentMode(await modeRpc.get());
      if (!current) throw new Error("Copilot did not report its current agent mode");
      return { status: "completed", output: bounded(`Current mode: ${current}\nUse /mode [interactive | plan | autopilot] to switch.`), mode: current };
    }
    const target = normalizeAgentMode(input.trim().toLowerCase());
    if (!target) throw new InputRejected("Use /mode [interactive | plan | autopilot]");
    if (typeof modeRpc.set !== "function") throw new InputRejected("Mode switching is unavailable; use /mode in the local Copilot terminal");
    signal?.throwIfAborted();
    const result = await modeRpc.set({ mode: target });
    if (result?.confirmation || ["confirmation_required", "cancelled"].includes(result?.status)) {
      throw new InputRejected("Mode switch needs confirmation or was not applied; complete /mode in the local Copilot terminal. No approval was supplied by erga.");
    }
    if (result?.modeApplied === false) {
      throw new InputRejected(typeof result.message === "string" && result.message.trim()
        ? bounded(result.message.trim(), 512) : "Copilot did not apply the requested mode");
    }
    return {
      status: "completed",
      output: bounded([
        `Current mode: ${target}`,
        ...(result?.modelChanged ? ["Model updated for this mode."] : []),
        ...(typeof result?.warning === "string" && result.warning.trim() ? [result.warning.trim()] : []),
      ].join("\n")),
      mode: target,
      modelChanged: Boolean(result?.modelChanged),
    };
  }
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
  const selection = /^([a-z0-9][a-z0-9._:/-]{0,255})(?:\s+--reasoning\s+([a-z0-9_-]{1,64})|\s+(--reasoning-default))?(?:\s+--context\s+(default|long_context))?$/i.exec(input);
  if (!selection) throw new InputRejected("Use /model <model-id> [--reasoning <level> | --reasoning-default] [--context default|long_context]");
  const modelId = selection[1];
  const reasoningEffort = selection[3] ? null : selection[2];
  const contextTier = selection[4];
  if (!model.switchTo) throw new InputRejected("Model switching is unavailable; use /model in the local Copilot terminal");
  if (reasoningEffort !== undefined || contextTier !== undefined) {
    if (!model.list) throw new InputRejected("Model options are not available from this SDK");
    const catalog = await model.list();
    if (!Array.isArray(catalog?.list)) throw new Error("Copilot returned an invalid model catalog");
    const selected = catalog.list.find(item => object(item) && item.id === modelId);
    const efforts = modelReasoningOptions(selected).supportedReasoningEfforts;
    if (reasoningEffort !== undefined && (!efforts?.length || reasoningEffort !== null && !efforts.includes(reasoningEffort))) {
      throw new InputRejected("This model does not advertise the selected reasoning effort");
    }
    if (contextTier !== undefined && !modelContextOptions(selected).contextTiers?.some(tier => tier.id === contextTier)) {
      throw new InputRejected("This model does not advertise the selected context tier");
    }
  }
  signal?.throwIfAborted();
  const result = await model.switchTo({
    modelId, requireAvailable: true, runCompactionPreflight: true, deferIfModelChangeQueued: false,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(contextTier === undefined ? {} : { contextTier }),
  });
  if (result.confirmation || ["confirmation_required", "cancelled"].includes(result.status)) {
    throw new InputRejected("Model switch needs confirmation or was not applied; complete /model in the local Copilot terminal. No approval was supplied by erga.");
  }
  if (result.deferred) {
    return { status: "accepted", output: "Model change admitted to Copilot's queue; the active model is unchanged until that queue drains." };
  }
  if (result.modelId !== modelId) throw new Error("Copilot did not confirm the requested model; check /model before trying again");
  if (contextTier !== undefined) {
    const current = await model.getCurrent();
    if (current?.modelId !== modelId || current.contextTier !== contextTier) {
      throw new Error("Copilot did not confirm the requested context tier; check /model before trying again");
    }
  }
  return {
    status: "completed",
    switchedModel: result.modelId,
    output: bounded([
      `Current model: ${result.modelId}`,
      ...(contextTier === undefined ? [] : [`Context tier: ${contextTier}`]),
      ...(result.persistenceError ? ["The model changed, but its settings could not be persisted; check the local terminal."] : []),
      ...(typeof result.warning === "string" ? [result.warning] : []),
    ].join("\n")),
  };
}
import { imageInputError } from "./image-input.mjs";
