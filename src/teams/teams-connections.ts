import { TeamsConnector } from "./teams-connector.js";
import { HttpError } from "../shared/service.js";
import { AccountReadError, type TeamsAccountReader } from "./teams-accounts.js";
import { TeamsStateFile } from "./teams-state.js";
import type { TeamsControl, TeamsSend, TeamsService, TeamsStatus } from "../protocol/teams-protocol.js";

type Options = ConstructorParameters<typeof TeamsConnector>[0] & { accounts: TeamsAccountReader; reservedSessions?: Set<string> };

export class TeamsConnections implements TeamsService {
  private readonly accounts = new Map<string, TeamsConnector>();
  private readonly previous = new Map<string, { id: string; fingerprint: string; query: TeamsControl }>();
  private readonly legacy: TeamsConnector;
  private readonly retiring = new Set<Promise<void>>();
  private restoring: Promise<void> | undefined;
  private closed = false;
  constructor(private readonly options: Options) {
    this.legacy = new TeamsConnector(options);
  }
  restore(): Promise<void> { return this.restoring ??= this.restoreBindings(); }
  private async restoreBindings() {
    for (const accountId of await TeamsStateFile.accounts(this.options.home)) {
      if (this.closed) return;
      let state;
      try { state = await new TeamsStateFile(this.options.home, accountId).load(); }
      catch {
        if (!this.closed) await this.connector(accountId).restore();
        continue;
      }
      if (!this.closed && state?.binding) await this.connector(accountId).restore(state);
    }
  }
  private connector(accountId: string): TeamsConnector {
    if (this.closed) throw new HttpError(409, "Teams connections are shutting down");
    let connector = this.accounts.get(accountId);
    if (!connector) {
      if (this.accounts.size >= 64) throw new HttpError(429, "Too many Teams account bindings. Disconnect unused accounts.");
      connector = new TeamsConnector({ ...this.options, accountId });
      this.accounts.set(accountId, connector);
    }
    return connector;
  }
  statuses(): TeamsStatus[] { return [...this.accounts.values()].map(connector => connector.status()); }
  get delivering() { return this.legacy.delivering || [...this.accounts.values()].some(connector => connector.delivering); }
  async syncAccounts(accountIds: string[]) {
    const known = new Set(accountIds);
    for (const [id, connector] of this.accounts) {
      if (known.has(id) || connector.status().sessionId) continue;
      this.accounts.delete(id);
      this.previous.delete(id);
      const retiring = connector.close();
      this.retiring.add(retiring);
      try { await retiring; } finally { this.retiring.delete(retiring); }
    }
  }
  private bound(): TeamsStatus[] { return this.statuses().filter(status => status.sessionId); }
  status(accountId?: string): TeamsStatus {
    if (accountId) return this.connector(accountId).status();
    const bound = this.bound();
    return bound.length === 1 ? bound[0]! : this.legacy.status();
  }
  async control(input: TeamsControl): Promise<TeamsStatus> {
    if (this.closed) throw new HttpError(409, "Teams connections are shutting down");
    if (input.action === "connect" && this.options.reservedSessions?.has(input.sessionId)) {
      throw new HttpError(409, "This session is dedicated to a Teams bridge route.");
    }
    const fingerprint = JSON.stringify(input);
    for (const [accountId, previous] of this.previous) {
      if (previous.id !== input.id) continue;
      if (previous.fingerprint !== fingerprint) throw new HttpError(409, "Teams operation ID was reused");
      return this.connector(accountId).control(previous.query);
    }
    let accountId = input.accountId, query = input;
    if (!accountId) {
      if (input.action === "disconnect") {
        accountId = this.statuses().find(status => status.revision === input.expectedRevision)?.accountId;
        if (!accountId) throw new HttpError(409, "Teams connection changed. Select an account and reload status.");
      } else {
        if (this.bound().length > 1) throw new HttpError(409, "Select a Teams account before connecting");
        if (input.expectedRevision !== this.status().revision) throw new HttpError(409, "Teams connection changed. Reload status.");
        let selected;
        try { selected = await this.options.accounts.resolve(this.status().accountId); }
        catch (error) {
          if (error instanceof AccountReadError) throw new HttpError(409, error.message);
          throw error;
        }
        if (this.bound().length > 1 || input.expectedRevision !== this.status().revision) {
          throw new HttpError(409, "Teams connection changed. Reload status.");
        }
        accountId = selected.id;
        query = { ...input, accountId, expectedRevision: this.connector(accountId).status().revision };
      }
    }
    const connector = this.connector(accountId);
    const result = connector.control(query);
    this.previous.set(accountId, { id: input.id, fingerprint, query });
    return result;
  }
  async health(accountId?: string) {
    if (!accountId) {
      if (this.bound().length > 1) throw new HttpError(409, "Select a Teams account to check");
      try { accountId = this.status().accountId ?? (await this.options.accounts.resolve()).id; }
      catch (error) {
        if (error instanceof AccountReadError) return { status: "unavailable" as const, error: error.message };
        throw error;
      }
    }
    return this.connector(accountId).health();
  }
  send(query: TeamsSend) {
    const accountId = query.accountId ?? this.statuses().find(status => status.revision === query.expectedRevision)?.accountId;
    return (accountId ? this.connector(accountId) : this.legacy).send(query);
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([this.restoring]);
    await Promise.all([...this.retiring, ...[this.legacy, ...this.accounts.values()].map(connector => connector.close())]);
  }
}
