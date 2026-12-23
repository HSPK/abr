import { batch, createEffect, onCleanup } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { connectionsSchema, teamsStatusSchema, teamsCheckSchema, type TeamsAccounts, type TeamsStatus } from "../../../../src/protocol/teams-protocol.ts";
import type { RuntimeState, NamedSession, SessionTarget } from "../../app/runtime-state.ts";
import { view } from "../../app/state.ts";
import { sessionStatus } from "../../domain/model.ts";
import type { SessionIndicatorInput } from "../../domain/types.ts";
import { commandId } from "../../shared/command-id.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";

export interface ConnectionContext { state: RuntimeState; request: Request; disconnect(message?: string): void; notify(message: string): void }
interface ConnectionSession extends SessionTarget, SessionIndicatorInput { title: string; machine: string }
interface ConnectionRow {
  selected: SessionTarget | null;
  revision: string;
  awaitingOperation?: string;
  busy: boolean;
  error: string;
}
export class ConnectionsController {
  private readonly store = createStore<{ accounts: TeamsAccounts | null; statuses: TeamsStatus[]; sessions: ConnectionSession[];
    rows: Record<string, ConnectionRow>; loading: boolean; error: string }>({
    accounts: null, statuses: [], sessions: [], rows: {}, loading: false, error: "",
  });
  private refreshController: AbortController | undefined;
  private readonly pending = new Map<string, AbortController>();
  get view() { return this.store[0]; }
  constructor(private readonly context: ConnectionContext, private readonly dialogAccount: () => string) {
    createEffect(() => { if (!view.signedIn) {
      this.cancel();
      this.store[1]({ accounts: null, statuses: [], sessions: [], rows: {}, error: "" });
    } });
    onCleanup(() => this.cancel());
  }
  status(id: string) { return this.view.statuses.find(status => status.accountId === id); }
  row(id: string) { return this.view.rows[id]!; }
  accountLabel(id: string) {
    return this.view.accounts?.accounts.find(account => account.id === id)?.name ?? `Account ${id.slice(0, 8)}`;
  }
  accountIds(query = "") {
    const ids = this.view.accounts?.accounts.filter(account => account.type === "user" && account.id).map(account => account.id!) ?? [];
    const known = new Set([...ids, ...this.view.statuses.map(status => status.accountId).filter((id): id is string => Boolean(id))]);
    const term = query.trim().toLowerCase();
    return [...known].filter(id => !term || `${this.accountLabel(id)} ${id}`.toLowerCase().includes(term));
  }
  receiveStatus(status: TeamsStatus, submitted = false) {
    const id = status.accountId;
    if (!id) return;
    const current = this.status(id);
    if (current?.revision === status.revision && current.sequence > status.sequence) {
      if (!submitted) return;
      status = current;
    }
    if (!this.view.rows[id]) {
      this.store[1]("rows", id, {
        selected: status.sessionId && status.generation ? { id: status.sessionId, generation: status.generation } : null,
        revision: status.revision, busy: false, error: "",
      });
    }
    // The POST can return "connecting" before the connector reports its outcome.
    const operation = submitted ? status.operationId : this.row(id).awaitingOperation;
    if (operation) {
      const matches = operation === status.operationId;
      this.store[1]("rows", id, "awaitingOperation", matches && status.status === "connecting" ? operation : undefined);
      if (matches && status.status === "error") this.report(id, status.error || "Teams connection failed.");
    }
    this.store[1]("statuses", reconcile([...this.view.statuses.filter(item => item.accountId !== status.accountId), status], { key: "accountId" }));
  }
  receive(statuses: TeamsStatus[], sessions: NamedSession[]) {
    batch(() => {
      for (const status of statuses) this.receiveStatus(status);
      const known = new Set([...statuses.map(status => status.accountId), ...(this.view.accounts?.accounts.map(account => account.id) ?? [])]);
      this.retain(status => known.has(status.accountId) || Boolean(status.accountId && this.row(status.accountId).busy));
      this.store[1]("sessions", reconcile(sessions.filter(session => session.connected && session.capabilities.prompt && session.capabilities.read)
        .map(session => {
          const status = sessionStatus(session);
          return { id: session.id, generation: session.generation, title: session.title,
            status: status.label, statusTone: status.tone,
            machine: session.machineName || this.context.state.inventory.machineById.get(session.machineId)?.hostname || "" };
        })));
    });
  }
  private retain(keep: (status: TeamsStatus) => boolean) {
    const statuses = this.view.statuses.filter(keep), ids = new Set(statuses.map(status => status.accountId));
    this.store[1]("statuses", reconcile(statuses, { key: "accountId" }));
    this.store[1]("rows", reconcile(Object.fromEntries(Object.entries(this.view.rows).filter(([id]) => ids.has(id)))));
  }
  select(id: string, key: string) {
    if (this.row(id).busy) return;
    const session = this.view.sessions.find(session => this.sessionKey(session) === key);
    this.store[1]("rows", id, { selected: session ? { id: session.id, generation: session.generation } : null, error: "" });
  }
  sessionKey(target: SessionTarget | null) { return target ? JSON.stringify([target.id, target.generation]) : ""; }
  private failure(error: unknown): string {
    if (error instanceof RequestFailure && error.kind === "auth") this.context.disconnect(failureMessage(error));
    return failureMessage(error);
  }
  private report(id: string, message: string) {
    if (view.page === "connections" && view.selectedAccount === id || this.dialogAccount() === id) return;
    this.context.notify(`${this.accountLabel(id)}: ${message}`);
  }
  async refresh() {
    const { state, request } = this.context;
    if (!state.authenticated) return;
    this.refreshController?.abort();
    const controller = new AbortController(), epoch = state.epoch;
    const previous = new Map(this.view.statuses.map(status => [status.accountId, status.revision]));
    this.refreshController = controller;
    this.store[1]({ loading: true, error: "" });
    try {
      const result = connectionsSchema.parse(await request("/api/connections", { signal: controller.signal, timeoutMs: 12000 }));
      if (epoch !== state.epoch || controller.signal.aborted) return;
      batch(() => {
        for (const status of result.teams.connections) {
          const current = status.accountId ? this.status(status.accountId) : undefined;
          if (!current || current.revision === previous.get(status.accountId) || current.revision === status.revision) this.receiveStatus(status);
        }
        const known = new Set(result.teams.connections.map(status => status.accountId));
        this.retain(status => known.has(status.accountId) || status.revision !== previous.get(status.accountId) ||
          Boolean(status.accountId && this.row(status.accountId).busy));
        for (const status of this.view.statuses) if (status.accountId && !this.row(status.accountId).busy) {
          this.store[1]("rows", status.accountId, { revision: status.revision, error: "" });
        }
        this.store[1]("accounts", reconcile(result.teams.accounts));
      });
    } catch (error) {
      if (epoch === state.epoch && !controller.signal.aborted) this.store[1]("error", this.failure(error));
    } finally {
      if (epoch === state.epoch && !controller.signal.aborted) this.store[1]("loading", false);
    }
  }
  async change(id: string, action: "connect" | "disconnect") {
    const { state, request } = this.context, row = this.row(id), status = this.status(id);
    if (!state.authenticated || !state.online || row.busy || !status || row.revision !== status.revision) return;
    const target = action === "connect" ? row.selected
      : status.sessionId && status.generation ? { id: status.sessionId, generation: status.generation } : null;
    if (!target) { this.store[1]("rows", id, "error", "Select an available session."); return; }
    const session = state.sessions.find(session => session.id === target.id && session.generation === target.generation);
    if (action === "connect" && (!session?.connected || !session.capabilities.read || !session.capabilities.prompt ||
        !this.view.accounts?.accounts.some(account => account.id === id && account.type === "user"))) {
      this.store[1]("rows", id, "error", "The session or account changed. Reload connections."); return;
    }
    const controller = new AbortController(), epoch = state.epoch, operationId = commandId(), revision = row.revision;
    this.pending.set(id, controller);
    this.store[1]("rows", id, { busy: true, error: "" });
    try {
      const result = teamsStatusSchema.parse(await request("/api/teams", { method: "POST", signal: controller.signal,
        body: { action, id: operationId, accountId: id, expectedRevision: revision, sessionId: target.id,
          ...(action === "connect" ? { generation: target.generation } : {}) } }));
      if (epoch !== state.epoch || controller.signal.aborted) return;
      if (result.accountId !== id || result.operationId !== operationId) throw new RequestFailure("protocol");
      const current = this.status(id);
      if (current?.revision !== revision && current?.operationId !== operationId) return;
      this.receiveStatus(result, true);
      this.store[1]("rows", id, "revision", this.status(id)!.revision);
    } catch (error) {
      if (epoch === state.epoch && !controller.signal.aborted) {
        const message = this.failure(error);
        if (epoch !== state.epoch) return;
        this.store[1]("rows", id, { error: message, revision: "" });
        this.report(id, message);
      }
    } finally {
      if (this.pending.get(id) === controller) this.pending.delete(id);
      if (epoch === state.epoch && !controller.signal.aborted) this.store[1]("rows", id, "busy", false);
    }
  }
  async check(id: string) {
    if (this.row(id).busy) return;
    const controller = new AbortController(), epoch = this.context.state.epoch, revision = this.status(id)?.revision;
    this.pending.set(id, controller);
    this.store[1]("rows", id, { busy: true, error: "" });
    try {
      const result = teamsCheckSchema.parse(await this.context.request(`/api/teams/check?accountId=${encodeURIComponent(id)}`,
        { signal: controller.signal, timeoutMs: 35000 }));
      if (epoch !== this.context.state.epoch || controller.signal.aborted || this.status(id)?.revision !== revision) return;
      if (result.connection.accountId !== id) throw new RequestFailure("protocol");
      if (result.service.status !== "reachable") this.checkError(id, result.service.error || "Teams service unavailable.");
      else if (result.service.accountMatches === false) this.checkError(id, "Account differs from the active connection.");
    } catch (error) {
      if (epoch === this.context.state.epoch && !controller.signal.aborted && this.status(id)?.revision === revision) {
        const message = this.failure(error);
        if (epoch === this.context.state.epoch) this.checkError(id, message);
      }
    } finally {
      if (this.pending.get(id) === controller) this.pending.delete(id);
      if (epoch === this.context.state.epoch && !controller.signal.aborted) this.store[1]("rows", id, "busy", false);
    }
  }
  private checkError(id: string, message: string) {
    this.store[1]("rows", id, "error", message);
    this.report(id, message);
  }
  cancel() {
    this.refreshController?.abort();
    for (const [id, controller] of this.pending) {
      controller.abort();
      this.store[1]("rows", id, { busy: false, revision: "" });
    }
    this.pending.clear();
    this.store[1]("loading", false);
  }
}
