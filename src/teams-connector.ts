import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { Command, CommandResult, Session } from "./protocol.js";
import type { StoreAccess } from "./store-protocol.js";
import { HistorySourceError, type HistoryRead } from "./history-source.js";
import { HttpError } from "./http.js";
import { validateTarget } from "./commands.js";
import { TeamsClient, TeamsError, type TeamsTransport, type TeamsMessage } from "./teams-client.js";
import { TeamsStateFile, type TeamsState } from "./teams-state.js";
import { abortable, teamsHistoryHead, teamsReply } from "./teams-replies.js";
import { teamsSendSchema, type TeamsStatus, type TeamsControl, type TeamsService, type TeamsHealth, type TeamsSend } from "./teams-protocol.js";
import type { ConnectionDelivery } from "./connection-delivery.js";
import { AccountReadError, type TeamsAccountReader, type TeamsAccountSelection } from "./teams-accounts.js";

interface Options {
  home: string;
  store: StoreAccess;
  submit: (command: Command) => Promise<CommandResult>;
  historyRead: HistoryRead;
  changed: () => void;
  transport?: (account?: TeamsAccountSelection) => TeamsTransport;
  accounts?: TeamsAccountReader;
  intervalMs?: number;
}
interface Connection {
  revision: string;
  sessionId: string;
  generation: string;
  title: string;
  controller: AbortController;
  transport: TeamsTransport;
  agent: string;
  owner: string;
  state: TeamsState;
  pending: number;
  admission: Promise<void>;
  account?: TeamsAccountSelection;
}
export function teamsCommandId(owner: string, agent: string, cursor: string) {
  const bytes = createHash("sha256").update(JSON.stringify(["abr-teams", owner, agent, cursor])).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 80; bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export class TeamsConnector implements TeamsService {
  private snapshot: TeamsStatus = { status: "disconnected", revision: randomUUID(), sequence: 0, serverHost: hostname().slice(0, 256), busy: false };
  private active: Connection | undefined;
  private readonly file: TeamsStateFile;
  private readonly jobs = new Set<Promise<void>>();
  private readonly unsubscribe: () => void;
  private previous: { id: string; fingerprint: string } | undefined;
  private bootstrap: AbortController | undefined;
  private closed = false;
  private readonly healthController = new AbortController();
  private checking: Promise<TeamsHealth> | undefined;
  private readonly sending = new Map<string, { fingerprint: string; promise: Promise<ConnectionDelivery> }>();
  constructor(private readonly options: Options) {
    this.file = new TeamsStateFile(options.home);
    this.unsubscribe = options.store.onChange(change => {
      if (change.type !== "sessions" || !this.active) return;
      try { this.target(this.active); }
      catch { this.fail(this.active, "Session disconnected or changed. Connect Teams again."); }
    });
  }
  status(): TeamsStatus { return { ...this.snapshot }; }
  health(): Promise<TeamsHealth> {
    if (this.closed) return Promise.resolve({ status: "unavailable", error: "Teams connector is shutting down." });
    if (!this.checking) this.checking = this.readHealth().finally(() => { this.checking = undefined; });
    return this.checking;
  }
  private async readHealth(): Promise<TeamsHealth> {
    const signal = this.healthController.signal;
    try {
      const account = this.active?.account ?? await this.options.accounts?.resolve(this.snapshot.accountId);
      signal.throwIfAborted();
      const transport = this.transport(account);
      const identity = await transport.identity(signal);
      await transport.health(signal);
      return { status: "reachable", ...(this.active && this.current(this.active)
        ? { accountMatches: this.active.owner === `${identity.tenant}:${identity.oid}` } : {}) };
    } catch (error) {
      return { status: "unavailable", error: error instanceof TeamsError || error instanceof AccountReadError ? error.message.slice(0, 512) : "Teams service check failed." };
    }
  }
  private transport(account?: TeamsAccountSelection): TeamsTransport {
    if (this.options.transport) return this.options.transport(account);
    return new TeamsClient(undefined, undefined, account ? { account, validate: async () => {
      if (!this.options.accounts) throw new TeamsError("Azure account selection is unavailable.");
      await this.options.accounts.validate(account);
    } } : undefined);
  }
  send(input: TeamsSend): Promise<ConnectionDelivery> {
    const query = teamsSendSchema.parse(input);
    const fingerprint = createHash("sha256").update(JSON.stringify([
      "teams", query.expectedRevision, query.sessionId, query.generation, query.text,
    ])).digest("hex");
    const pending = this.sending.get(query.id);
    if (pending) {
      if (pending.fingerprint !== fingerprint) throw new HttpError(409, "Connection message ID was reused for different content");
      return pending.promise;
    }
    if (this.sending.size >= 16) throw new HttpError(429, "Too many Teams messages are awaiting delivery");
    const promise = this.sendOnce(query, fingerprint).finally(() => this.sending.delete(query.id));
    this.sending.set(query.id, { fingerprint, promise });
    this.track(promise.then(() => {}));
    return promise;
  }
  private async sendOnce(query: TeamsSend, fingerprint: string): Promise<ConnectionDelivery> {
    const duplicate = await this.options.store.connectionDelivery(query.id);
    if (duplicate) {
      if (duplicate.fingerprint !== fingerprint) throw new HttpError(409, "Connection message ID was reused for different content");
      return duplicate.receipt;
    }
    const connection = this.active;
    if (!connection || !this.current(connection) || this.snapshot.status !== "connected" ||
        query.expectedRevision !== connection.revision || query.sessionId !== connection.sessionId || query.generation !== connection.generation) {
      throw new HttpError(409, "Teams is not connected to the expected session. Check the connection; nothing was sent.");
    }
    this.target(connection);
    const claimed: ConnectionDelivery = { id: query.id, connector: "teams", connectionRevision: connection.revision,
      target: connection.sessionId, createdAt: new Date().toISOString(), status: "delivery_unknown",
      error: "Teams delivery has not been confirmed. No automatic retry." };
    if (!await this.options.store.claimConnectionDelivery(fingerprint, claimed)) throw new HttpError(409, "Connection message was already claimed");
      let result: ConnectionDelivery;
      try {
        if (!this.current(connection)) throw new TeamsError("Teams connection changed before delivery; nothing was sent.");
        this.target(connection);
        await connection.transport.send(connection.agent, query.text, undefined, connection.controller.signal);
        result = { ...claimed, status: "sent" };
        delete result.error;
      } catch (error) {
        const rejected = error instanceof TeamsError && error.httpStatus !== undefined &&
          error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 408;
        result = { ...claimed, status: rejected ? "rejected" : "delivery_unknown",
          error: error instanceof TeamsError ? error.message.slice(0, 512) : "Teams delivery unconfirmed. No automatic retry." };
      }
      await this.options.store.settleConnectionDelivery(result);
      return result;
  }
  private update(patch: Partial<TeamsStatus>) {
    this.snapshot = { ...this.snapshot, ...patch, sequence: this.snapshot.sequence + 1 };
    this.options.changed();
  }
  private current(connection: Connection) {
    return this.active === connection && !connection.controller.signal.aborted && !this.closed;
  }
  private target(connection: Pick<Connection, "sessionId" | "generation">): Session {
    const session = this.options.store.getSession(connection.sessionId);
    if (!session?.connected || session.adapter !== "extension" || session.generation !== connection.generation ||
        !session.capabilities.read || !session.capabilities.prompt) throw new HttpError(409, "Session disconnected or changed. Reopen Connect Teams.");
    return session;
  }
  private track(job: Promise<void>) {
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
  }
  control(query: TeamsControl): TeamsStatus {
    if (this.closed) throw new HttpError(409, "Teams connector is shutting down");
    const fingerprint = JSON.stringify(query);
    if (this.previous?.id === query.id) {
      if (this.previous.fingerprint !== fingerprint) throw new HttpError(409, "Teams operation ID was reused");
      return this.status();
    }
    if (query.expectedRevision !== this.snapshot.revision) throw new HttpError(409, "Teams connection changed. Reopen the menu.");
    if (query.action === "connect" && query.accountId && !this.options.accounts) throw new HttpError(409, "Azure account selection is unavailable.");
    const session = query.action === "connect" ? this.target({ sessionId: query.sessionId, generation: query.generation }) : undefined;
    if (query.action === "disconnect" && this.snapshot.sessionId !== query.sessionId) throw new HttpError(409, "Teams target changed. Reopen the menu.");
    this.previous = { id: query.id, fingerprint };
    this.active?.controller.abort(); this.bootstrap?.abort();
    this.active = undefined;
    this.snapshot = { status: "disconnected", revision: randomUUID(), sequence: this.snapshot.sequence + 1, operationId: query.id, serverHost: this.snapshot.serverHost, busy: false };
    if (session) {
      const controller = new AbortController();
      this.bootstrap = controller;
      this.update({ status: "connecting", sessionId: session.id, generation: session.generation, title: session.title.slice(0, 256),
        ...(query.action === "connect" && query.accountId ? { accountId: query.accountId } : {}) });
      const revision = this.snapshot.revision, previous = [...this.jobs];
      const accountId = query.action === "connect" ? query.accountId : undefined;
      this.track(Promise.allSettled(previous).then(() => this.start(session, revision, controller, accountId)));
    } else this.options.changed();
    return this.status();
  }
  private fail(connection: Connection, error: string) {
    if (!this.current(connection)) return;
    this.update({ status: "error", error: error.slice(0, 512), busy: false });
    connection.controller.abort();
  }
  private async start(session: Session, revision: string, controller: AbortController, accountId?: string) {
    const signal = controller.signal;
    try {
      signal.throwIfAborted();
      const state = await this.file.read();
      signal.throwIfAborted();
      const account = await this.options.accounts?.resolve(accountId);
      signal.throwIfAborted();
      const transport = this.transport(account);
      const identity = await transport.identity(signal);
      const owner = `${identity.tenant}:${identity.oid}`, ownerHash = createHash("sha256").update(owner).digest("hex");
      if (state.owner !== ownerHash) { state.ack = []; state.cursor = ""; state.owner = ownerHash; }
      const connection: Connection = { revision, sessionId: session.id, generation: session.generation,
        title: session.title.slice(0, 128), controller, transport, state, agent: `abr-${state.mailbox}`, owner,
        pending: 0, admission: Promise.resolve(), ...(account ? { account } : {}) };
      signal.throwIfAborted();
      this.target(connection);
      this.active = connection;
      if (account) this.update({ accountId: account.id });
      await transport.register(connection.agent, signal);
      // Discard the old mailbox before announcing the new target, including after a server restart.
      state.cursor = "";
      for (let count = 0; count < 16; count++) {
        const messages = await transport.poll(connection.agent, state.cursor, state.ack, 0, signal);
        signal.throwIfAborted();
        state.ack = [];
        if (!messages.length) { await this.file.save(state); break; }
        state.cursor = messages.at(-1)!.cursor;
        state.ack = messages.map(message => message.cursor);
        await this.file.save(state);
        if (count === 15) throw new TeamsError("Too many old Teams messages. Connect again to finish clearing the previous mailbox.");
      }
      signal.throwIfAborted();
      this.target(connection);
      await transport.send(connection.agent, `Connected to ${connection.title} through abr. Send a text message. Approvals stay in abr or the local CLI.`, undefined, signal);
      signal.throwIfAborted();
      this.update({ status: "connected", error: undefined });
      await this.poll(connection);
    } catch (error) {
      if (signal.aborted || revision !== this.snapshot.revision) return;
      this.update({ status: "error", busy: false, error: error instanceof TeamsError || error instanceof HttpError || error instanceof AccountReadError
        ? error.message.slice(0, 512) : "Teams connection failed. Check Azure login, CorpNet/VPN and private abr metadata permissions." });
      controller.abort();
    }
  }
  private async poll(connection: Connection) {
    const { transport, agent, controller, state } = connection, signal = controller.signal;
    let failures = 0;
    while (this.current(connection)) {
      this.target(connection);
      let messages: TeamsMessage[];
      try {
        messages = await transport.poll(agent, state.cursor, state.ack, 30, signal);
        signal.throwIfAborted();
        if (state.ack.length) { state.ack = []; await this.file.save(state); }
        if (failures) this.update({ error: undefined });
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof TeamsError) || !error.retryable) throw error;
        this.update({ error: error.message });
        await delay(Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)), undefined, { signal });
        continue;
      }
      for (const message of messages) {
        signal.throwIfAborted();
        state.cursor = message.cursor;
        state.ack.push(message.cursor);
        await this.file.save(state);
        signal.throwIfAborted();
        this.update({ lastReceivedAt: new Date().toISOString() });
        if (connection.pending >= 16) {
          await this.reply(connection, message, "Too many Teams requests are awaiting delivery or replies. This message was not submitted; wait before sending more.");
          continue;
        }
        connection.pending++; this.update({ busy: true });
        const admission = connection.admission.then(() => this.handle(connection, message));
        connection.admission = admission.catch(() => {});
        this.track(admission);
      }
      // An immediate empty reply must not create an unbounded request loop.
      await delay(this.options.intervalMs ?? 250, undefined, { signal });
    }
  }
  private async reply(connection: Connection, message: TeamsMessage, text: string) {
    if (!this.current(connection)) return;
    try {
      await connection.transport.send(connection.agent, `${connection.title}\n\n${text}`.slice(0, 8192),
        message.replyActivityId, connection.controller.signal);
    } catch {
      if (this.current(connection)) this.update({ error: "Teams reply delivery unconfirmed. No automatic resend." });
    }
  }
  private async handle(connection: Connection, message: TeamsMessage) {
    const signal = connection.controller.signal;
    let following = false;
    const finished = () => {
      connection.pending--;
      if (this.current(connection)) this.update({ busy: connection.pending > 0 });
    };
    try {
      signal.throwIfAborted();
      const session = this.target(connection);
      const command: Command = { id: teamsCommandId(connection.owner, connection.agent, message.cursor),
        sessionId: session.id, generation: session.generation,
        ...(message.text.trimStart().startsWith("/") ? { kind: "slash" as const, text: message.text } :
          { kind: "prompt" as const, text: message.text, mode: "immediate" as const }) };
      if (await this.options.store.command(command.id)) {
        await this.reply(connection, message, "This Teams message was already handled. It was not resent."); return;
      }
      validateTarget(this.options.store, command);
      const head = command.kind === "prompt" ? await teamsHistoryHead(this.options.historyRead, session, signal) : null;
      signal.throwIfAborted();
      this.target(connection);
      let result = await abortable(this.options.submit(command), signal);
      const deadline = Date.now() + 32000;
      while (result.status === "queued" && Date.now() < deadline) {
        await delay(this.options.intervalMs ?? 500, undefined, { signal });
        result = (await this.options.store.command(command.id))?.result ?? result;
      }
      signal.throwIfAborted();
      if (result.status === "rejected") { await this.reply(connection, message, result.error ?? "Copilot rejected this request."); return; }
      if (result.status === "delivery_unknown" || result.status === "queued") {
        await this.reply(connection, message, "Delivery unconfirmed. Check abr; no automatic retry will occur."); return;
      }
      if (command.kind === "slash") { await this.reply(connection, message, result.output ?? "Command accepted by Copilot."); return; }
      if (!result.messageId) { await this.reply(connection, message, "Input was accepted, but its native input identity is unavailable. Select this session in abr to read recorded replies; do not resend the input."); return; }
      const follow = teamsReply({ read: this.options.historyRead, session: () => this.target(connection), head,
        messageId: result.messageId, signal, ...(this.options.intervalMs === undefined ? {} : { intervalMs: this.options.intervalMs }),
        waiting: () => this.reply(connection, message, "Copilot needs your input or approval. Open abr or the local CLI to respond.") })
        .then(answer => this.reply(connection, message, answer))
        .catch(async () => { if (!signal.aborted) await this.reply(connection, message, "Input was accepted, but its recorded reply could not be read. Select this session in abr to retry native history reads; the input was not resent."); })
        .finally(finished);
      following = true;
      this.track(follow);
    } catch (error) {
      if (signal.aborted) return;
      await this.reply(connection, message, error instanceof HttpError || error instanceof TeamsError
        ? error.message : error instanceof HistorySourceError
          ? "Native history could not be read before delivery. This message was not submitted to Copilot. Select this session in abr to check history availability."
          : "Delivery or reply state could not be confirmed. Select this session in abr to inspect its receipt and native history before sending again; no automatic retry occurred.");
    } finally { if (!following) finished(); }
  }
  async close() {
    this.closed = true;
    this.healthController.abort();
    this.unsubscribe();
    this.bootstrap?.abort(); this.active?.controller.abort();
    await Promise.allSettled([...this.jobs, ...(this.checking ? [this.checking] : [])]);
  }
}
