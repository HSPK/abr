import type { EngineInterface, Register, Timer } from "claude-code";

type Binding = { id: string; instance: string; generation?: string };
type Delivery = { id: string; generation: string; kind: string; text?: string; mode?: string; turnId?: string };

let binding: Binding | undefined, timer: Timer | undefined;
let socketPath = "", polling = false, revision = 0;
let turnId: string | undefined, model: string | undefined;
let response: { id: string; completed: boolean } | undefined;
let preview: { id: string; text: string; tool?: string; offset: number } | undefined;
const active = new Set<string>();
let requestSerial = 0;
let ended = false;
let leaving = false;

async function post($: EngineInterface, path: string, current: Binding, fields: object, timeoutMs = 3000) {
  const info = await $.session.info();
  if (info.isWorkspaceRemote || info.isHosted ||
      await $.session.id() !== current.id || binding !== current) throw new Error("Session unavailable");
  return $.http.fetch(`http://localhost/${path}`, {
    method: "POST", socketPath, redirect: "manual", timeoutMs,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...current, ...fields }),
  });
}

async function receipt($: EngineInterface, current: Binding, commandId: string, status: string) {
  await post($, "receipt", current, { commandId, status }).catch(() => {});
}

async function deliver($: EngineInterface, current: Binding, command: Delivery) {
  if (active.has(command.id)) return;
  active.add(command.id);
  let status = "rejected";
  try {
    if (await $.session.id() !== current.id || binding !== current || leaving || command.generation !== current.generation) return;
    if (command.kind === "prompt" && command.text) {
      const result = await $.prompt.submit({ text: command.text, asUser: true, wait: command.mode === "enqueue" });
      if (result.drop === undefined) status = "accepted";
    } else if (command.kind === "interrupt" && turnId && command.turnId === turnId) {
      await $.turn.abort({ turnId });
      status = "completed";
    }
  } catch { status = "delivery_unknown"; }
  finally {
    await receipt($, current, command.id, status);
    active.delete(command.id);
  }
}

async function poll($: EngineInterface) {
  if (polling || ended || leaving || !socketPath) return;
  polling = true;
  try {
    const id = await $.session.id(), info = await $.session.info();
    if (ended || leaving || !info.transcriptPath || info.isWorkspaceRemote || info.isHosted) return;
    if (binding?.id !== id) binding = { id, instance: crypto.randomUUID() };
    const current = binding;
    const currentModel = turnId ? model : await $.session.model().catch(() => undefined);
    const usage = await $.session.usage().catch(() => undefined);
    const context = usage?.context;
    const reply = await post($, "poll", current, {
      cwd: await $.session.cwd(), transcript: info.transcriptPath, revision, turnId, model: currentModel || undefined, response,
      context: context?.tokens !== undefined && context.window > 0 ? { currentTokens: context.tokens, tokenLimit: context.window } : undefined,
      status: info.state?.status, preview, active: [...active],
    });
    if (binding !== current) return;
    if (reply.status === 410) { binding = undefined; active.clear(); return; }
    if (!reply.ok) return;
    const result = JSON.parse(reply.text);
    if (!current.generation) current.generation = result.generation;
    if (result.command && result.generation === current.generation) void deliver($, current, result.command);
  } catch { /* The terminal remains independent while the daemon is offline. */ }
  finally { polling = false; }
}

export const register: Register = on => {
  on("session.start", async ($, e, next) => {
    const result = await next(e);
    if (e.isInteractive && e.surface === "terminal") {
      let home = await $.env.get("ERGA_HOME") || await $.env.get("ABR_HOME");
      if (!home) {
        const root = `${await $.env.get("HOME")}/.config`;
        home = await $.fs.exists(`${root}/abr/config.json`) ? `${root}/abr` : `${root}/erga`;
      }
      socketPath = `${home}/claude.sock`;
      timer?.cancel();
      timer = $.clock.every(500, () => { void poll($); });
      void poll($);
    }
    return result;
  });
  on("session.end", async ($, e, next) => {
    leaving = true;
    if (binding?.generation) await post($, "detach", binding, {}, 300).catch(() => {});
    binding = undefined;
    active.clear();
    turnId = model = response = preview = undefined;
    if (e.reason !== "clear" && e.reason !== "resume") { ended = true; timer?.cancel(); }
    try { return await next(e); }
    finally { leaving = false; }
  });
  on("prompt.submit", async (_, e, next) => {
    const result = await next(e);
    if (result.drop === undefined && !e.isMeta) revision++;
    return result;
  });
  on("turn.start", (_, e, next) => {
    if (e.agentId === undefined) {
      turnId = e.turnId;
      response = { id: turnId, completed: false };
      revision++;
    }
    return next(e);
  });
  on("turn.step", async function* (_, e, next) {
    if (e.agentId !== undefined) return yield* next(e);
    turnId = e.turnId;
    model = e.model;
    const step = preview = { id: crypto.randomUUID(), text: "", offset: 0 };
    try {
      for await (const chunk of next(e)) {
        if (preview === step && chunk.kind === "text") {
          const text = preview.text + chunk.text;
          let start = Math.max(0, text.length - 9216);
          if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
          preview.offset += start;
          preview.text = text.slice(start);
          revision++;
        } else if (preview === step && chunk.kind === "tool") {
          preview.tool = chunk.name.slice(0, 128);
          revision++;
        }
        yield chunk;
      }
    } finally {
      if (preview === step) { preview = undefined; revision++; }
    }
  });
  on("turn.complete", (_, e, next) => {
    if (e.agentId === undefined && turnId === e.turnId) {
      turnId = undefined;
      preview = undefined;
      response = { id: e.turnId, completed: !e.isAborted };
      revision++;
    }
    return next(e);
  });
  on("classic.PermissionRequest", async ($, e, next) => {
    const prior = await next(e), current = binding;
    if (prior.decision || prior.block || prior.preventContinuation || !current?.generation ||
        current.id !== e.session_id || e.agent_id || next.signal.aborted) return prior;
    try {
      const input = JSON.stringify(e.tool_input);
      if (!input || input.length > 16384) return prior;
      const requestId = crypto.randomUUID(), serial = ++requestSerial;
      let reply;
      do {
        reply = await post($, "permission", current, { requestId, serial, tool: e.tool_name, input }, 65000);
        if (reply.status !== 429) break;
        if (next.signal.aborted || binding !== current || leaving) return prior;
        await $.clock.sleep(250);
      } while (!next.signal.aborted && binding === current && !leaving);
      if (!reply.ok || next.signal.aborted || await $.session.id() !== current.id || binding !== current || leaving) return prior;
      const answer = JSON.parse(reply.text);
      if (answer.requestId !== requestId || answer.generation !== current.generation ||
          !["allow_once", "deny"].includes(answer.action) || next.signal.aborted) return prior;
      void receipt($, current, answer.commandId, "accepted");
      return { ...prior, decision: { behavior: answer.action === "allow_once" ? "allow" : "deny" } };
    } catch { return prior; }
  });
};
