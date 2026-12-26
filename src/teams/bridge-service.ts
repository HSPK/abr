import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { HistoryRead } from "../history/history-source.js";
import type { Command, CommandResult } from "../protocol.js";
import type { ConnectionDelivery } from "../protocol/connection-delivery.js";
import { bridgeEventSchema, type BridgeDraft, type BridgePending, type BridgeRequest, type BridgeResponse } from "../protocol/teams-bridge.js";
import { HttpError } from "../shared/service.js";
import type { StoreAccess } from "../storage/store-protocol.js";
import type { BridgeConfig, BridgeEvent, BridgeRoute } from "./bridge-config.js";
import { teamsCommandId } from "./teams-connector.js";
import { abortable, teamsHistoryHead, teamsReply } from "./teams-replies.js";

interface Options {
  store: StoreAccess;
  historyRead: HistoryRead;
  submit(command: Command): Promise<CommandResult>;
  agencyBound(sessionId: string): boolean;
}
interface Adapter {
  start(): Promise<void>;
  close(): Promise<void>;
  send(routeId: string, text: string, signal: AbortSignal): Promise<unknown>;
}
interface Bot extends Adapter {
  restore?(id: string, serviceUrl: string): void;
  ready?(id: string): boolean;
  discoveredChatId?(id: string): string | undefined;
}
interface Graph extends Adapter {
  hydrate(routeId: string, messageId: string): Promise<BridgeEvent | undefined>;
  subscribed?(id: string): boolean;
  history(routeId: string, limit: number): Promise<BridgeEvent[]>;
}

export class TeamsBridge {
  readonly revision = randomUUID();
  private readonly drafts = new Map<string, BridgeDraft>();
  private expiry: NodeJS.Timeout | undefined;
  private readonly errors = new Map<string, string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly accepting = new Map<string, Promise<void>>();
  private readonly scheduled = new Set<string>();
  private readonly jobs = new Set<Promise<unknown>>();
  private bot?: Bot;
  private graph?: Graph;
  private closed = false;

  constructor(private readonly config: BridgeConfig, private readonly options: Options) {
    for (const route of config.routes) this.controllers.set(route.id, new AbortController());
  }

  async start(adapters: { bot?: Bot; graph?: Graph }) {
    if (adapters.bot) this.bot = adapters.bot;
    if (adapters.graph) this.graph = adapters.graph;
    const pending = await this.options.store.pendingTeams();
    await this.bot?.start();
    // A missing consent or unreachable subscription endpoint must not take down
    // the erga server, existing Agency sessions or independently configured bots.
    if (this.graph) {
      try { await this.graph.start(); }
      catch {
        for (const route of this.config.routes) if (route.mode === "draft") {
          this.errors.set(route.id, "Graph subscriptions unavailable. Check login and callback settings, then restart.");
        }
      }
    }
    for (const item of pending) await this.schedule(item);
  }

  get delivering() { return this.jobs.size > 0 || this.accepting.size > 0; }
  private track<T>(job: Promise<T>) {
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }

  remove(routeId: string) {
    this.controllers.get(routeId)?.abort();
    for (const [id, draft] of this.drafts) if (draft.routeId === routeId) this.drafts.delete(id);
    this.errors.set(routeId, "Bot removed. Verify installation and restart the bridge.");
  }

  async close() {
    this.closed = true;
    clearTimeout(this.expiry);
    for (const controller of this.controllers.values()) controller.abort();
    this.drafts.clear();
    await Promise.allSettled([this.bot?.close(), this.graph?.close(), ...this.accepting.values(), ...this.jobs]);
  }

  private route(id: string) {
    const route = this.config.routes.find(item => item.id === id);
    if (!route) throw new HttpError(404, "Unknown Teams route");
    if (this.closed || this.controllers.get(id)!.signal.aborted) throw new HttpError(409, "Teams route is inactive");
    return route;
  }
  private target(route: BridgeRoute) {
    this.route(route.id);
    const session = this.options.store.getSession(route.sessionId);
    if (!session?.connected || session.adapter !== "extension" || session.generation !== route.generation ||
        !session.capabilities.prompt || !session.capabilities.read || this.options.agencyBound(session.id)) {
      throw new HttpError(409, "Dedicated Teams session disconnected, changed or in use by Agency");
    }
    return session;
  }

  private commandId(route: BridgeRoute, messageId: string) {
    return teamsCommandId(route.tenant, JSON.stringify(["bridge", route.chatId, route.mode]), messageId);
  }
  private binding(route: BridgeRoute) {
    const identity = route.mode === "bot" ? this.config.bot?.appId : this.config.graph?.clientId;
    return createHash("sha256").update(JSON.stringify([route, identity])).digest("hex");
  }
  private authorized(route: BridgeRoute, event: BridgeEvent) {
    return event.routeId === route.id && route.senders.includes(event.senderOid) && !event.text.trimStart().startsWith("/") &&
      (route.mode !== "draft" || event.senderOid !== route.ownerOid);
  }
  async ingest(input: BridgeEvent, serviceUrl?: string) {
    const event = bridgeEventSchema.parse(input);
    const route = this.route(event.routeId);
    if (!this.authorized(route, event)) return;
    return this.enqueue(route, event.messageId, event, serviceUrl);
  }
  async notify(routeId: string, messageId: string) {
    const route = this.route(routeId);
    if (route.mode !== "draft") throw new HttpError(403, "Expected a Graph draft route");
    return this.enqueue(route, messageId);
  }
  private async enqueue(route: BridgeRoute, messageId: string, event?: BridgeEvent, serviceUrl?: string) {
    if (this.options.agencyBound(route.sessionId)) throw new HttpError(409, "Session in use by Agency");
    const id = this.commandId(route, messageId);
    if (this.scheduled.has(id)) return;
    const existing = this.accepting.get(id);
    if (existing) return existing;
    if (this.accepting.size >= 64) throw new HttpError(429, "Teams queue full");
    const item: BridgePending = { id, routeId: route.id, messageId, event, serviceUrl,
      binding: this.binding(route), expires: Date.now() + 15 * 60_000 };
    const saved = Promise.resolve(this.options.store.enqueueTeams(item)).then(outcome => {
      if (outcome === "full") throw new HttpError(429, "Teams queue full");
      if (outcome !== "duplicate" && !this.closed) return this.schedule(outcome);
    });
    this.accepting.set(id, saved);
    try { await saved; } finally { this.accepting.delete(id); }
  }

  // Acknowledge after the worker commit, not after Graph hydration or a model turn.
  // Serialize only within one route, preserving the exact native reply window.
  private async schedule(item: BridgePending) {
    if (this.scheduled.has(item.id)) return;
    const route = this.config.routes.find(route => route.id === item.routeId);
    if (!route || this.binding(route) !== item.binding || this.commandId(route, item.messageId) !== item.id ||
        item.expires <= Date.now()) {
      await this.options.store.finishTeams(item.id);
      return;
    }
    if (item.serviceUrl && route.mode === "bot") this.bot?.restore?.(route.id, item.serviceUrl);
    this.scheduled.add(item.id);
    const work = (this.tails.get(route.id) ?? Promise.resolve()).then(() => this.process(route, item))
      .catch(async () => {
        if (!this.controllers.get(route.id)!.signal.aborted) {
          this.errors.set(route.id, "Could not confirm Teams turn. Inspect the session before taking further action.");
        }
        if (!this.closed) {
          try { await this.options.store.finishTeams(item.id); }
          catch { this.errors.set(route.id, "Teams queue storage unavailable. Check service storage."); }
        }
      });
    this.track(work);
    this.tails.set(route.id, work);
    void work.then(() => {
      this.scheduled.delete(item.id);
      if (this.tails.get(route.id) === work) this.tails.delete(route.id);
    });
  }

  private async process(route: BridgeRoute, item: BridgePending) {
    const signal = this.controllers.get(route.id)!.signal;
    const { id } = item;
    const { store } = this.options;
    let event = item.event, head: Awaited<ReturnType<typeof teamsHistoryHead>>, hydrationFailures = 0;
    let result: CommandResult;
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) {
        this.errors.set(route.id, "Waiting for the original session, Graph or native history before dispatch.");
        await delay(Math.min(10000, 500 * 2 ** Math.min(attempt - 1, 5)), undefined, { signal });
      }
      signal.throwIfAborted();
      if (item.expires <= Date.now()) throw new Error("Expired inbound message");
      const current = store.getSession(route.sessionId);
      if (current?.connected && current.generation !== route.generation) throw new Error("Session changed");
      try {
        const target = this.target(route);
        if (!event && route.mode === "draft" && this.graph) {
          try { event = await this.graph.hydrate(route.id, item.messageId); }
          catch (error) {
            hydrationFailures++;
            if ((error instanceof HttpError && [400, 403, 404].includes(error.status)) || hydrationFailures >= 3) {
              this.errors.set(route.id, "Graph message unavailable. Check group access and message history.");
              return store.finishTeams(id);
            }
            throw error;
          }
        }
        if (!event || event.messageId !== item.messageId || !this.authorized(route, event)) return store.finishTeams(id);
        head = await teamsHistoryHead(this.options.historyRead, target, signal);
        this.target(route);
      } catch { continue; }
      if (item.expires <= Date.now()) throw new Error("Expired inbound message");
      const text = route.mode === "draft"
        ? `Draft a reply for private owner review. Do not send or act on this message. Return only the draft.\n\n${event.text}`
        : event.text;
      const command: Command = { kind: "prompt", id, text, mode: "immediate", sessionId: route.sessionId, generation: route.generation };
      try {
        result = await abortable(this.options.submit(command), signal);
        break;
      } catch (error) {
        // submit revalidates after an async receipt lookup. Only that pre-claim
        // conflict is safe to repeat, never a timeout or a claimed command.
        if (!(error instanceof HttpError && error.status === 409) || await store.commandReceipt(id)) throw error;
      }
    }
    await store.finishTeams(id);
    const deadline = Date.now() + 32000;
    while (result.status === "queued" && Date.now() < deadline) {
      await delay(250, undefined, { signal });
      result = (await store.commandReceipt(id))?.result ?? result;
    }
    if (result.status !== "accepted" || !result.messageId) throw new Error("Unconfirmed Teams prompt");
    const answer = await teamsReply({ head, messageId: result.messageId, read: this.options.historyRead,
      session: () => this.target(route), signal, waiting: async () => {}, finalOnly: true });
    this.target(route);
    if (route.mode === "draft") this.draft(route, answer);
    else {
      const receipt = await this.deliver(route, teamsCommandId(id, "bridge", "reply"), answer);
      if (receipt.status !== "sent") throw new Error("Unconfirmed Teams reply");
    }
    this.errors.delete(route.id);
  }

  private prune() {
    for (const [id, draft] of this.drafts) if (Date.parse(draft.expiresAt) <= Date.now()) this.drafts.delete(id);
    clearTimeout(this.expiry);
    const first = this.drafts.values().next().value;
    if (first) this.expiry = setTimeout(() => this.prune(), Math.max(1, Date.parse(first.expiresAt) - Date.now())).unref();
  }
  private draft(route: BridgeRoute, text: string) {
    this.prune();
    if (route.mode !== "draft") throw new HttpError(409, "This is a Bot route, not an owner draft route");
    if (this.drafts.size >= 64) throw new HttpError(429, "Too many pending Teams drafts");
    const draft: BridgeDraft = { id: randomUUID(), revision: this.revision, routeId: route.id, tenant: route.tenant,
      ownerOid: route.ownerOid, chatId: route.chatId, text, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() };
    this.drafts.set(draft.id, draft);
    this.prune();
    return draft;
  }

  private async deliver(route: BridgeRoute, id: string, text: string, expiresAt?: string) {
    const adapter = route.mode === "bot" ? this.bot : this.graph;
    if (!adapter || route.mode === "draft" && !this.config.graph?.allowSend) throw new HttpError(403, "Sending disabled for this identity");
    if (route.mode === "bot" && this.bot?.ready?.(route.id) === false) {
      throw new HttpError(409, "Send the Bot an authorized message in the configured chat first.");
    }
    this.target(route);
    const fingerprint = createHash("sha256").update(JSON.stringify([this.revision, route, text, expiresAt])).digest("hex");
    const store = this.options.store;
    const receipt: ConnectionDelivery = { id, connector: `teams-${route.mode}`, target: route.id, connectionRevision: this.revision,
      createdAt: new Date().toISOString(), status: "delivery_unknown" };
    if (!await store.claimConnectionDelivery(fingerprint, receipt)) {
      const prior = await store.connectionDelivery(id);
      if (prior?.fingerprint !== fingerprint) throw new HttpError(409, "Teams delivery ID already used");
      return prior.receipt;
    }
    try {
      this.target(route);
      if (expiresAt && Date.parse(expiresAt) <= Date.now()) throw new Error("Expired");
    } catch {
      receipt.status = "rejected";
      receipt.error = "Teams target or approval changed before sending";
    }
    if (receipt.status !== "rejected") {
      const signal = AbortSignal.any([this.controllers.get(route.id)!.signal, AbortSignal.timeout(25000)]);
      try {
        await abortable(adapter.send(route.id, text, signal), signal);
        receipt.status = "sent";
      } catch {
        receipt.error = "Delivery unconfirmed. Check Teams; no automatic retry.";
      }
    }
    await store.settleConnectionDelivery(receipt);
    return receipt;
  }

  async request(query: BridgeRequest): Promise<BridgeResponse> {
    this.prune();
    const { action } = query;
    if ("revision" in query && query.revision !== this.revision) throw new HttpError(409, "Teams bridge changed. Review the target again.");
    if (action === "status") return { action, revision: this.revision, pending: this.drafts.size,
      allowSend: Boolean(this.config.graph?.allowSend), routes: this.config.routes.map(binding => {
        const { senders, ...route } = binding;
        let connected = false;
        try { this.target(binding); connected = true; } catch { /* Offline routes remain visible. */ }
        return { ...route, connected, busy: this.tails.has(route.id), error: this.errors.get(route.id),
          ...(route.mode === "bot" ? { botReady: this.bot?.ready?.(route.id), discoveredChatId: this.bot?.discoveredChatId?.(route.id) }
            : { subscribed: this.graph?.subscribed?.(route.id) }) };
      }) };
    if (action === "receipt") {
      const saved = await this.options.store.connectionDelivery(query.id);
      if (!saved || !["teams-bot", "teams-draft"].includes(saved.receipt.connector)) throw new HttpError(404, "No such Teams receipt");
      return { action, receipt: saved.receipt };
    }
    if (action === "drafts") return { action, drafts: [...this.drafts.values()] };
    if (this.closed || this.jobs.size >= 64) throw new HttpError(503, "Teams bridge is busy");
    if (action === "reject" || action === "approve") {
      const draft = this.drafts.get(query.id);
      if (!draft) throw new HttpError(409, "Unknown, expired or consumed Teams draft");
      if (action === "reject") {
        this.drafts.delete(query.id);
        return { action, id: query.id };
      }
      if (!this.config.graph?.allowSend) throw new HttpError(403, "Owner sending disabled");
      const route = this.route(draft.routeId);
      this.target(route);
      this.drafts.delete(query.id);
      return { action, receipt: await this.track(this.deliver(route, draft.id, draft.text, draft.expiresAt)) };
    }
    const route = this.route(query.routeId);
    if (action === "history") {
      const graph = this.config.graph;
      if (!graph || !this.graph || route.ownerOid !== graph.ownerOid || route.tenant !== graph.tenant || route.kind !== "groupChat") {
        throw new HttpError(403, "No matching Graph authorization for this group");
      }
      const messages = await this.track(this.graph.history(route.id, query.limit));
      return { action, messages };
    }
    this.target(route);
    if (action === "draft") return { action, draft: this.draft(route, query.text) };
    if (route.mode !== "bot") throw new HttpError(403, "Owner sends require draft approval");
    return { action, receipt: await this.track(this.deliver(route, query.id, query.text)) };
  }
}
