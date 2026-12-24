import { randomUUID } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { imageInputError } from "../../extensions/copilot/image-input.mjs";
import { textSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { HistorySourceError } from "../history/history-source.js";
import { sessionKey, type Command, type Session } from "../protocol.js";
import { commandResult } from "../sessions/commands.js";
import type { NativeAdapter, NativeHost } from "../sessions/native-adapter.js";
import { approvalInventory, Approvals } from "./approvals.js";
import { CodexHistory } from "./history.js";
import { codexInput, itemKey } from "./items.js";
import { CodexRejected, CodexRpc, fields, identifier, rpcId, type Fields, type RpcId } from "./rpc.js";

const historyNotifications = new Set(["turn/started", "turn/completed", "thread/compacted", "thread/reverted",
  "item/agentMessage/delta", "item/started", "item/completed"]);

function title(value: unknown, secrets: string[]) {
  return typeof value === "string" && value.trim() ? textSnapshot(value, secrets, 512).text : "Codex";
}

function activity(status: Fields): Session["activity"] {
  if (status.type === "idle") return "idle";
  if (status.type !== "active") return "unknown";
  const flags = Array.isArray(status.activeFlags) ? status.activeFlags : [];
  return flags.includes("waitingOnApproval") ? "waiting_permission" :
    flags.includes("waitingOnUserInput") ? "waiting_input" : "running";
}

function loaded(thread: Fields, id: string) {
  return thread.id === id &&
    ["active", "idle", "systemError"].includes(String(fields(thread.status).type)) &&
    typeof thread.cwd === "string" && thread.cwd.length <= 4096;
}

class Thread {
  seen = 0;
  readonly approvals: Approvals;
  private turn: string | undefined;
  private turnVersion = 0;
  private state: Session["activity"];
  private published = false;
  private timer: NodeJS.Timeout | undefined;
  session: Session;

  constructor(private readonly host: NativeHost, private readonly rpc: CodexRpc, id: string, meta: Fields,
    answered: Set<string>, private readonly secrets: string[], private readonly histories: Histories) {
    this.state = activity(fields(meta.status));
    this.approvals = new Approvals(answered, secrets);
    this.session = {
      id: sessionKey(host.machineId, "codex", id), adapter: "codex", machineId: host.machineId,
      generation: randomUUID(), nativeSessionId: id, title: title(meta.name, secrets), cwd: String(meta.cwd),
      connected: false, updatedAt: new Date().toISOString(), activity: this.state,
      capabilities: { read: true, terminal: false, prompt: true, interrupt: true, interactions: true,
        input: { modes: ["immediate"], defaultMode: "immediate", images: true, slashCommands: [] } },
    };
    this.paginated = meta.historyMode === "paginated";
    this.direct = typeof meta.canAcceptDirectInput === "boolean" ? meta.canAcceptDirectInput :
      meta.parentThreadId || fields(meta.source).subAgent ? false : undefined;
  }

  private paginated: boolean;
  private readonly direct: boolean | undefined;

  get history() {
    return this.histories.get(this.rpc, this.session, this.paginated);
  }

  async join(current: () => boolean, started?: Fields) {
    const threadId = this.session.nativeSessionId;
    const resumed = started ?? await this.rpc.call("thread/resume", {
      threadId, excludeTurns: true,
      ...(this.state !== "idle" && { initialTurnsPage: { limit: 1, sortDirection: "desc", itemsView: "notLoaded" } }),
    });
    const thread = fields(resumed.thread);
    if (!current() || !loaded(thread, threadId)) throw new CodexRejected("Codex thread changed");
    if (thread.historyMode != null) this.paginated = thread.historyMode === "paginated";
    const direct = thread.canAcceptDirectInput ?? this.direct ?? (!thread.parentThreadId && !fields(thread.source).subAgent);
    if (direct !== true) {
      this.session.capabilities.prompt = false;
      delete this.session.capabilities.input;
    }
    const turns = fields(resumed.initialTurnsPage).data;
    const last = fields(Array.isArray(turns) && turns[0]);
    if (!this.turnVersion) {
      if (last.status === "inProgress" && identifier(last.id)) this.turn = last.id;
      this.state = activity(fields(thread.status));
    }
    const model = resumed.model ?? thread.model;
    if (identifier(model)) this.session.model = model;
    const effort = resumed.reasoningEffort ?? thread.reasoningEffort;
    if (identifier(effort) && effort.length <= 64) this.session.reasoningEffort = effort;
    this.session.cwd = String(thread.cwd);
    this.session.title = title(thread.name, this.secrets);
    if (this.session.capabilities.prompt) {
      try {
        const queue = await this.rpc.call("thread/queue/list", { threadId, limit: 1 });
        if (Array.isArray(queue.data)) this.session.capabilities.input!.modes.push("enqueue");
      } catch (error) {
        if (!(error instanceof CodexRejected)) throw error;
      }
    }
    if (!current()) return;
    this.published = true;
    this.publish({ connected: true });
  }

  private publish(patch: Partial<Session> = {}) {
    this.session = { ...this.session, activity: this.approvals.size ? "waiting_permission" : this.state,
      pendingInteractions: this.approvals.size, updatedAt: new Date().toISOString(), ...patch };
    if (this.published) this.host.publish(this.session);
  }

  close() {
    clearTimeout(this.timer);
    this.histories.drop(this.session.id);
    this.publish({ connected: false, activity: "unknown", pendingInteractions: 0 });
    this.published = false;
  }

  notify(method: string, params: Fields, id?: RpcId) {
    if (id !== undefined) {
      if (this.turn && params.turnId !== this.turn) return;
      this.approvals.add(method, params, id);
    } else if (method === "serverRequest/resolved" && rpcId(params.requestId)) {
      this.approvals.resolve(params.requestId);
    } else if (method === "thread/status/changed") {
      this.state = activity(fields(params.status));
      if (this.state === "idle") this.turn = undefined;
    } else if (method === "thread/name/updated") {
      this.publish({ title: title(params.threadName, this.secrets) });
      return;
    } else if (method === "thread/settings/updated") {
      const { model, effort } = fields(params.threadSettings);
      this.publish({ ...(identifier(model) && { model }), reasoningEffort: identifier(effort) && effort.length <= 64 ? effort : undefined });
      return;
    } else {
      const turn = fields(params.turn);
      if (method === "turn/started" && identifier(turn.id)) {
        this.turnVersion++;
        this.turn = turn.id;
        this.state = "running";
        this.session = { ...this.session, lastResponse: undefined };
      } else if (method === "turn/completed" && identifier(turn.id)) {
        this.turnVersion++;
        this.approvals.finish(turn.id, this.session.nativeSessionId);
        if (this.turn === turn.id || !this.turn) {
          this.turn = undefined;
          this.state = "idle";
          const lastResponse = turn.status === "completed" ? { id: itemKey(turn.id, ""), completed: true } : undefined;
          this.session = { ...this.session, lastResponse };
        }
      } else if (identifier(params.turnId) && this.turn && params.turnId !== this.turn) return;
      if (method === "item/started" || method === "item/fileChange/patchUpdated") this.approvals.observeFiles(params);
      if (!historyNotifications.has(method) || !this.history.notify(method, params)) return;
      if (!this.timer) this.timer = setTimeout(() => {
        this.timer = undefined;
        if (this.published) this.host.changed(this.session.id, this.session.generation);
      }, 100);
      if (method.startsWith("item/")) return;
    }
    this.publish();
  }

  async dispatch(command: Command) {
    const { nativeSessionId: threadId, capabilities } = this.session;
    if (command.kind === "respond") {
      const written = this.approvals.respond(this.rpc, command);
      this.publish();
      await written;
    } else if (command.kind === "interrupt") {
      if (!this.turn) throw new CodexRejected("No active Codex turn");
      await this.rpc.call("turn/interrupt", { threadId, turnId: this.turn });
    } else if (command.kind === "prompt" && capabilities.prompt && !command.model &&
        (command.text.trim() || command.attachments?.length)) {
      if (command.attachments && imageInputError(command.attachments, "codex")) throw new CodexRejected("Invalid Codex image");
      const input = codexInput(command.text, command.attachments);
      const params = { threadId, clientUserMessageId: command.id, input };
      if (command.mode === "enqueue") {
        if (!capabilities.input?.modes.includes("enqueue")) throw new CodexRejected("Codex queue unavailable");
        const result = await this.rpc.call("thread/queue/add", params);
        if (fields(result.queuedSubmission).clientUserMessageId !== command.id) throw new Error("Unconfirmed queue entry");
      } else if (this.turn) {
        const expectedTurnId = this.turn;
        const result = await this.rpc.call("turn/steer", { ...params, expectedTurnId });
        if (result.turnId !== expectedTurnId) throw new Error("Unconfirmed turn");
      } else {
        if (this.state !== "idle") throw new CodexRejected("Codex active turn unknown");
        const version = this.turnVersion;
        const result = await this.rpc.call("turn/start", params);
        const turn = fields(result.turn);
        if (!identifier(turn.id)) throw new Error("Unconfirmed turn");
        if (!this.turn && this.turnVersion === version && turn.status === "inProgress" && this.session.connected) {
          this.turn = turn.id;
          this.state = "running";
          this.publish({ lastResponse: undefined });
        }
      }
      return { ...commandResult(command, "accepted"), messageId: command.id };
    } else throw new CodexRejected("Unsupported Codex command");
    return commandResult(command, "accepted");
  }
}

// Only active readers and recently updated threads need a bounded head / stream buffer.
class Histories {
  private readonly cache = new Map<string, { key: string; source: CodexHistory }>();

  constructor(private readonly secrets: string[], private readonly canReadTools: () => Promise<boolean>) {}

  get(rpc: CodexRpc, session: Session, paginated: boolean, revision?: unknown) {
    const key = JSON.stringify([session.generation, paginated, revision]);
    const cached = this.cache.get(session.id);
    this.cache.delete(session.id);
    const source = cached?.key === key ? cached.source :
      new CodexHistory(rpc.history, session, paginated, this.secrets, this.canReadTools);
    this.cache.set(session.id, { key, source });
    if (this.cache.size > 32) this.drop(this.cache.keys().next().value!);
    return source;
  }

  drop(id: string) { this.cache.delete(id); }
  clear() { this.cache.clear(); }
}

export function startCodex(host: NativeHost, secrets: string[] = [], canReadTools = async () => false,
  ensureServer?: () => Promise<string>): NativeAdapter {
  const path = process.env.ERGA_CODEX_SOCKET;
  const threads = new Map<string, Thread>();
  const histories = new Histories(secrets, canReadTools);
  let answered = new Set<string>();
  let serverIdentity: string | undefined;
  let scan = 0;
  let rpc: CodexRpc | undefined;
  let ready = false;
  let timer: NodeJS.Timeout | undefined;
  let retry = 500;
  let closed = false;

  function remove(id: string, ended = false) {
    const thread = threads.get(id);
    threads.delete(id);
    if (ended) thread?.approvals.release(id);
    thread?.close();
  }

  function receive(method: string, params: Fields, id?: RpcId) {
    const threadId = params.threadId;
    if (!identifier(threadId)) return;
    if (method === "thread/closed" || method === "thread/deleted" ||
        method === "thread/status/changed" && fields(params.status).type === "notLoaded") remove(threadId, true);
    else threads.get(threadId)?.notify(method, params, id);
  }

  async function attach(connection: CodexRpc, id: string, pass: number) {
    const existing = threads.get(id);
    if (existing) { existing.seen = pass; return; }
    let thread: Thread | undefined;
    try {
      const meta = fields((await connection.call("thread/read", { threadId: id, includeTurns: false })).thread);
      if (!loaded(meta, id) || rpc !== connection || threads.has(id)) return;
      thread = new Thread(host, connection, id, meta, answered, secrets, histories);
      thread.seen = pass;
      threads.set(id, thread);
      await thread.join(() => threads.get(id) === thread);
    } catch (error) {
      if (thread && threads.get(id) === thread) remove(id);
      if (!(error instanceof CodexRejected)) throw error;
    }
  }

  async function discover(connection: CodexRpc) {
    if (rpc !== connection) return;
    if (serverIdentity !== connection.serverIdentity) answered = new Set<string>();
    serverIdentity = connection.serverIdentity;
    const pass = ++scan;
    const inventory = approvalInventory(answered);
    let cursor: string | undefined;
    let checkpoint: string | undefined;
    let pages = 0;
    const pending = new Set<Promise<void>>();
    do {
      const result = await connection.call("thread/loaded/list", { limit: 32, cursor });
      if (rpc !== connection) return;
      if (!Array.isArray(result.data) || result.data.length > 32 || !result.data.every(identifier)) {
        throw new Error("Invalid Codex inventory");
      }
      // Refill slots across page boundaries: one slow resume cannot block a
      // later page or starve interactive RPCs of connection capacity.
      for (const id of new Set(result.data)) {
        inventory.seen(id);
        if (pending.size === 4) await Promise.race(pending);
        if (rpc !== connection) return;
        const job = attach(connection, id, pass).catch(() => connection.close()).finally(() => pending.delete(job));
        pending.add(job);
      }
      const next = result.nextCursor;
      if (next != null && (!identifier(next) || next === cursor || next === checkpoint)) throw new Error("Invalid Codex cursor");
      cursor = next ?? undefined;
      if (Number.isInteger(Math.log2(++pages))) checkpoint = cursor;
      await yieldTurn();
    } while (cursor && rpc === connection);
    await Promise.all(pending);
    if (rpc === connection) {
      for (const [id, thread] of threads) if (thread.seen !== pass) remove(id, true);
      inventory.finish();
      retry = 500;
      timer = setTimeout(() => void discover(connection).catch(() => connection.close()), 3000);
    }
  }

  async function connect() {
    if (closed || (!path && !ensureServer)) return;
    const connection = new CodexRpc(receive, () => {
      clearTimeout(timer);
      ready = false;
      rpc = undefined;
      for (const id of threads.keys()) remove(id);
      histories.clear();
      if (!closed) {
        timer = setTimeout(connect, retry);
        retry = Math.min(30000, retry * 2);
      }
    });
    rpc = connection;
    try {
      const socket = path || await ensureServer?.();
      if (!socket || closed || rpc !== connection) return;
      await connection.open(socket);
      ready = true;
      await discover(connection);
    } catch {
      if (!closed && retry === 500) console.error("[erga-daemon] Codex unavailable; check the CLI and private App Server socket. Retrying.");
      connection.close();
    }
  }

  function target(id: string, generation: string) {
    const thread = threads.get(id.slice(sessionKey(host.machineId, "codex", "").length));
    return thread?.session.connected && thread.session.id === id && thread.session.generation === generation ? thread : undefined;
  }

  void connect();
  return {
    canLaunch: () => ready && !closed,
    async openThread(cwd, model, custom) {
      const connection = rpc;
      if (closed || !ready || !connection) throw new CodexRejected("Codex App Server unavailable");
      const modelProvider = custom ? "erga-api" : "openai";
      const result = await connection.call("thread/start", {
        cwd, ...(model && { model }), modelProvider, allowProviderModelFallback: false,
      });
      const meta = fields(result.thread), id = meta.id;
      if (connection !== rpc || closed || !identifier(id) || !loaded(meta, id) || meta.cwd !== cwd ||
          meta.parentThreadId || fields(meta.source).subAgent || meta.canAcceptDirectInput === false ||
          model && result.model !== model || result.modelProvider !== modelProvider || threads.has(id)) {
        throw new Error("Codex did not confirm the new thread");
      }
      // thread/start already subscribed this connection. A fresh thread has
      // no saved turns to resume until the first user command is accepted.
      const thread = new Thread(host, connection, id, meta, answered, secrets, histories);
      thread.seen = scan;
      threads.set(id, thread);
      try {
        await thread.join(() => threads.get(id) === thread, result);
        if (!thread.session.connected || threads.get(id) !== thread) throw new Error("Codex disconnected");
        return id;
      } catch (error) {
        if (threads.get(id) === thread) remove(id);
        throw error;
      }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      rpc?.close();
    },
    async dispatch(command) {
      const thread = target(command.sessionId, command.generation);
      if (!thread) return commandResult(command, "rejected", "Codex session changed");
      try { return await thread.dispatch(command); }
      catch (error) {
        return error instanceof CodexRejected ? commandResult(command, "rejected", error.message) :
          commandResult(command, "delivery_unknown", "No Codex receipt; command was not retried");
      }
    },
    async interactions(session) {
      const thread = target(session.id, session.generation);
      if (!thread) throw new Error("Codex session changed");
      return thread.approvals.snapshot();
    },
    async read(session, query) {
      const thread = target(session.id, session.generation);
      if (!thread && !session.connected && rpc && session.machineId === host.machineId && session.adapter === "codex" &&
          session.id === sessionKey(host.machineId, "codex", session.nativeSessionId) && !threads.has(session.nativeSessionId)) {
        // Read only previously registered sessions. Never resume an unloaded thread to read history.
        const connection = rpc;
        const meta = fields((await connection.call("thread/read", {
          threadId: session.nativeSessionId, includeTurns: false,
        })).thread);
        if (meta.id !== session.nativeSessionId || connection !== rpc || threads.has(session.nativeSessionId)) {
          throw new HistorySourceError("Codex session changed", 409, "history_changed");
        }
        const history = histories.get(connection, session, meta.historyMode === "paginated", meta.updatedAt);
        const reply = await history.read(query);
        if (connection !== rpc || threads.has(session.nativeSessionId)) {
          throw new HistorySourceError("Codex session changed", 409, "history_changed");
        }
        return reply;
      }
      if (!thread) throw new HistorySourceError("Codex disconnected", 409);
      const reply = await thread.history.read(query);
      if (thread !== target(session.id, session.generation)) throw new HistorySourceError("Codex session changed", 409, "history_changed");
      return reply;
    },
  };
}
