const modes = ["auto", "enqueue", "immediate"];
const bounded = (value, maximum = 8192) => String(value).slice(0, maximum);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export class InputRejected extends Error {}

export function promptSyntaxError(text) {
  if (text.trimStart().startsWith("/")) return "Slash commands require kind: slash; use /help for supported commands";
  if (text.trimStart().startsWith("!")) return "Shell escapes (! commands) require the local Copilot terminal. Enter an ordinary-language prompt instead.";
  if (/(?:^|\s)@(?:\S|$)/u.test(text)) return "Native @ file/attachment expansion is not supported by abr input. Write paths as ordinary text or attach files in the local Copilot terminal.";
}

export async function inputCapabilities(session) {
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
      usage: alternatives.length ? `/model [${alternatives.join(" | ")}]` : "/model",
    });
    if (typeof session.rpc.model.list === "function") {
      slashCommands.push({ name: "models", description: "List available model IDs", usage: "/models" });
    }
  }
  return { modes: [...modes], defaultMode: "immediate", slashCommands };
}

export function validateInput(command, capabilities) {
  if (command.attachments !== undefined) throw new InputRejected("Attachments are not supported by abr input; attach files in the local Copilot terminal");
  if (command.kind === "interrupt") {
    if (command.text !== undefined || command.mode !== undefined) throw new InputRejected("Interrupt does not accept text or an input mode");
    return;
  }
  if (!["prompt", "slash"].includes(command.kind) || typeof command.text !== "string" ||
      !command.text.trim() || command.text.length > (command.kind === "slash" ? 4096 : 65536)) {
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

export async function dispatchSlash(session, parsed, capabilities, activity) {
  const { name, input } = parsed;
  if (name === "help") {
    noArguments(input, name);
    return {
      status: "completed",
      output: bounded([
        "abr web commands (not the full terminal command set):",
        ...capabilities.slashCommands.map((entry) => `${entry.usage} — ${entry.description}`),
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
  if (!/^[a-z0-9][a-z0-9._:/-]{0,255}$/i.test(input)) throw new InputRejected("Use /model <model-id> with one ID from /model list; interactive options remain in the local terminal");
  if (!model.switchTo) throw new InputRejected("Model switching is unavailable; use /model in the local Copilot terminal");
  const result = await model.switchTo({
    modelId: input, requireAvailable: true, runCompactionPreflight: true, deferIfModelChangeQueued: true,
  });
  if (result.confirmation || ["confirmation_required", "cancelled"].includes(result.status)) {
    throw new InputRejected("Model switch needs confirmation or was not applied; complete /model in the local Copilot terminal. No approval was supplied by abr.");
  }
  if (result.deferred) {
    return { status: "accepted", output: "Model change admitted to Copilot's queue; the active model is unchanged until that queue drains." };
  }
  if (result.modelId !== input) throw new Error("Copilot did not confirm the requested model; check /model before trying again");
  return {
    status: "completed",
    output: bounded([
      `Current model: ${result.modelId}`,
      ...(result.persistenceError ? ["The model changed, but its settings could not be persisted; check the local terminal."] : []),
      ...(typeof result.warning === "string" ? [result.warning] : []),
    ].join("\n")),
  };
}
