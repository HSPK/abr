import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  commandSchema, commandMetadataSchema, eventSchema, resultSchema, sessionSchema, terminalContentSchema, machineSchema,
  sessionAnnotationsSchema, historyQuerySchema,
  type Command, type CommandResult, type InputMode, type Session, type TerminalContent,
} from "./protocol.js";
import { websocketUrl } from "./shared/transport.js";
import { inputSyntax, promptInput } from "./shared/session-input.js";
import type { StoredCommand } from "./storage/store.js";
import { teamsStatusSchema, teamsCheckSchema, teamsSendSchema, teamsAccountsSchema, teamsControlSchema, type TeamsCheck } from "./protocol/teams-protocol.js";
import { bridgeRequest, bridgeResponse, type BridgeRequest } from "./protocol/teams-bridge.js";
import { connectionDeliverySchema, type ConnectionDelivery } from "./protocol/connection-delivery.js";
import { favoritesSchema, favoriteMutationSchema, type FavoriteTarget } from "./protocol/favorites.js";
import { inventoryAliasesSchema } from "./protocol/inventory-aliases.js";
import { agentNotification, agentNotificationReceipt } from "./protocol/notifications.js";
import { projectSchema, projectTargetSchema, type Project, type ProjectTarget } from "./protocol/projects.js";
import { blankProject, mergeProject, projectPatch, projectPatchSchema, projectSyncSchema, projectVersionSchema,
  type ProjectView } from "./protocol/project-changes.js";
import { issueDetail, projectReadReplySchema, projectReadSchema, type ProjectRead } from "./protocol/project-context.js";
import { workspaceQuerySchema, workspaceReplySchema, type WorkspaceQuery, type WorkspaceReply } from "./protocol/machine-workspace-protocol.js";
import { inspectionKindSchema, inspectionSnapshotSchema, type InspectionKind } from "./protocol/session-inspection-protocol.js";
import { interactionSnapshotSchema, interactionResponseSchema, type InteractionResponse } from "./protocol/interaction-protocol.js";
import { validateHistoryReply } from "./history/history-rpc.js";
import type { HistoryQuery } from "./history/history-source.js";
import { extensionReloadRequestSchema, extensionReloadReplySchema, type ExtensionReloadRequest } from "./protocol/session-extension-protocol.js";

const historySchema = z.object({
  events: z.array(z.object({ sequence: z.number().int(), event: eventSchema })),
  cursor: z.number().int(),
  historyEpoch: z.string().min(1).max(256),
});

class ClientHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export class ErgaClient {
  readonly url: string;
  constructor(url: string, private readonly token: string) {
    websocketUrl(url, "/");
    this.url = new URL(url).origin;
  }

  private async request<T>(path: string, schema: z.ZodType<T>, command?: object, timeoutMs = 15000, method = command ? "POST" : "GET",
    headers?: Record<string, string>): Promise<T> {
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        ...headers,
        authorization: `Bearer ${this.token}`,
        ...(command ? { "content-type": "application/json" } : {}),
      },
      ...(command ? { body: JSON.stringify(command) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const data: unknown = await response.json();
    if (!response.ok) {
      const parsed = z.object({ error: z.string() }).safeParse(data);
      throw new ClientHttpError(response.status, `erga HTTP ${response.status}: ${parsed.success ? parsed.data.error : "Unexpected server response"}`);
    }
    return schema.parse(data);
  }

  async sessions(): Promise<Session[]> {
    return (await this.request("/api/sessions", z.object({ sessions: z.array(sessionSchema) }))).sessions;
  }

  async inventory() {
    return this.request("/api/sessions", z.object({
      sessions: z.array(sessionSchema), machines: z.array(machineSchema),
      annotations: z.record(z.string(), sessionAnnotationsSchema), favorites: favoritesSchema, aliases: inventoryAliasesSchema.optional(),
    }));
  }

  private async mutate<T>(path: string, schema: z.ZodType<T>, input: object, timeoutMs = 35000, method = "POST"): Promise<T> {
    try { return await this.request(path, schema, input, timeoutMs, method); }
    catch (error) {
      if (error instanceof ClientHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
      const id = "id" in input && typeof input.id === "string" && z.string().uuid().safeParse(input.id).success ? ` Request ID: ${input.id}.` : "";
      throw new Error(`Operation outcome unconfirmed; no automatic retry.${id} Query current state before taking further action.`, { cause: error });
    }
  }

  async workspace(machineId: string, input: WorkspaceQuery): Promise<WorkspaceReply> {
    const query = workspaceQuerySchema.parse(input);
    const path = `/api/machines/${encodeURIComponent(machineSchema.shape.id.parse(machineId))}/workspace`;
    const mutation = query.operation === "agent-settings" && !!query.change ||
      ["session-open", "session-fork", "session-resume", "session-launch-settings", "terminal-open", "terminal-close", "search-cancel"].includes(query.operation);
    const reply = mutation ? await this.mutate(path, workspaceReplySchema, query, 120000) :
      await this.request(path, workspaceReplySchema, query, 120000);
    if (reply.operation !== query.operation || query.operation === "agent-settings" &&
        (reply.operation !== "agent-settings" || reply.agent !== query.agent) || ("id" in query && (!("id" in reply) || reply.id !== query.id))) {
      throw new Error("Workspace response does not match the request; outcome unconfirmed. No automatic retry.");
    }
    if ("session" in query && "session" in reply && query.session !== reply.session) throw new Error("Herdr response target mismatch");
    return reply;
  }

  async annotations(sessionId: string, value: z.infer<typeof sessionAnnotationsSchema>) {
    return (await this.mutate(`/api/sessions/${encodeURIComponent(sessionId)}/annotations`,
      z.object({ annotations: sessionAnnotationsSchema }), sessionAnnotationsSchema.parse(value), 15000, "PUT")).annotations;
  }

  async notify(session: Session, body: string, title?: string) {
    const input = agentNotification.parse({ id: randomUUID(), sessionId: session.id, generation: session.generation, title, body });
    const result = await this.mutate("/api/notifications/agent", agentNotificationReceipt, input);
    if (result.id !== input.id) throw new Error("Notification receipt mismatch. No automatic retry.");
    return result;
  }

  async favorite(target: FavoriteTarget, starred: boolean) {
    return this.mutate("/api/favorites", z.object({ favorites: favoritesSchema }),
      favoriteMutationSchema.parse({ target, starred }), 15000, "PUT");
  }

  async project(target: ProjectTarget) {
    const query = projectTargetSchema.parse(target);
    const project = await this.request(`/api/project?${new URLSearchParams(query)}`, projectSchema);
    if (project.machineId !== query.machineId || project.cwd !== query.cwd) throw new Error("Project target mismatch");
    return project;
  }

  async projectIndex(target: ProjectTarget, view: Pick<ProjectView, "document" | "commentTarget"> = {}) {
    const query = projectTargetSchema.parse(target);
    const sync = await this.request(`/api/project?${new URLSearchParams(query)}`, projectSyncSchema, undefined, 15000, "GET",
      { "X-Erga-Project-View": JSON.stringify(view) });
    if (sync.machineId !== query.machineId || sync.cwd !== query.cwd) throw new Error("Project target mismatch");
    return mergeProject(blankProject(query), sync);
  }

  async patchProject(base: Project, input: Project, returnIssue?: number) {
    const patch = projectPatchSchema.parse(projectPatch(base, input));
    // Comment reads intentionally omit the rest of the graph. Validate links
    // locally only when changing issues; the worker validates the merged plan.
    const next = patch.patch.issues || patch.patch.issueOrder ? projectSchema.parse(input) : input;
    patch.patch.returnIssue = returnIssue;
    const receipt = await this.mutate("/api/project", projectVersionSchema.extend({ issue: issueDetail.optional() }), patch, 15000, "PUT");
    if (receipt.machineId !== base.machineId || receipt.cwd !== base.cwd || receipt.revision !== base.revision + 1 ||
        receipt.issue?.id !== returnIssue)
      throw new Error("Project save unconfirmed. Read the project again before retrying.");
    return { project: { ...next, revision: receipt.revision }, issue: receipt.issue };
  }

  async readProject(input: ProjectRead) {
    const target = projectReadSchema.parse(input);
    const reply = await this.request("/api/project/read", projectReadReplySchema, target);
    const { query } = target, { result } = reply;
    if (reply.machineId !== target.machineId || reply.cwd !== target.cwd || result.kind !== query.kind ||
        query.kind === "document" && result.kind === "document" && query.id !== result.document.id ||
        query.kind === "issue" && result.kind === "issue" && query.issue !== result.issue.key && query.issue !== String(result.issue.id)) {
      throw new Error("Project read target mismatch");
    }
    return reply;
  }

  async saveProject(input: Project) {
    const next = projectSchema.parse(input);
    const saved = await this.mutate("/api/project", projectSchema, next, 15000, "PUT");
    if (saved.machineId !== next.machineId || saved.cwd !== next.cwd || saved.revision !== next.revision + 1) {
      throw new Error("Project save unconfirmed. Read the project again before retrying.");
    }
    return saved;
  }

  async inspect(session: Session, input: InspectionKind) {
    const kind = inspectionKindSchema.parse(input);
    const result = await this.request(`/api/sessions/${encodeURIComponent(session.id)}/inspect?${new URLSearchParams({ generation: session.generation, kind })}`,
      z.object({ sessionId: z.string(), generation: z.string(), snapshot: inspectionSnapshotSchema }), undefined, 35000);
    if (result.sessionId !== session.id || result.generation !== session.generation || result.snapshot.kind !== kind) {
      throw new Error("Session inspection response binding mismatch");
    }
    return result;
  }

  async interactions(session: Session) {
    const result = await this.request(`/api/sessions/${encodeURIComponent(session.id)}/interactions?${new URLSearchParams({ generation: session.generation })}`,
      interactionSnapshotSchema.extend({ sessionId: z.string(), generation: z.string() }), undefined, 35000);
    if (result.sessionId !== session.id || result.generation !== session.generation) throw new Error("Interaction response binding mismatch");
    return result;
  }

  async respond(session: Session, requestId: string, fingerprint: string, response: InteractionResponse) {
    const snapshot = await this.interactions(session);
    const target = snapshot.requests.find(request => request.requestId === requestId && request.fingerprint === fingerprint);
    if (!target?.canRespond) throw new Error("Pending request changed or cannot be answered remotely; nothing was sent");
    return this.submit({ id: randomUUID(), sessionId: session.id, generation: session.generation,
      kind: "respond", requestId, requestFingerprint: fingerprint, response: interactionResponseSchema.parse(response) });
  }

  async readHistory(session: Session, input: HistoryQuery) {
    const query = historyQuerySchema.parse(input);
    const params = new URLSearchParams();
    if (query.historyEpoch !== undefined) params.set("historyEpoch", query.historyEpoch);
    let endpoint: string;
    if ("options" in query) {
      endpoint = query.operation === "history" ? "events" : query.operation;
      for (const [key, value] of Object.entries(query.options)) {
        if (query.operation === "sync" && query.options.tail && (key === "after" || key === "usersAfter")) continue;
        if (value !== undefined) params.set(key, String(value));
      }
    } else if (query.operation === "event") {
      endpoint = `events/${encodeURIComponent(query.eventId)}`;
      if (query.sequence !== undefined) params.set("sequence", String(query.sequence));
      if (query.offset !== undefined) params.set("offset", String(query.offset));
    } else if (query.operation === "tool-details") {
      endpoint = `tool-calls/${encodeURIComponent(query.toolCallId)}`;
      if (query.agentId !== undefined) params.set("agentId", query.agentId);
      if (query.eventId !== undefined) params.set("eventId", query.eventId);
    } else if (query.operation === "image") {
      endpoint = `images/${encodeURIComponent(query.eventId)}/${query.index}`;
      params.set("sequence", String(query.sequence));
      if (query.before !== undefined) params.set("before", String(query.before));
      if (query.offset !== undefined) params.set("offset", String(query.offset));
    } else endpoint = query.operation;
    const value = await this.request(`/api/sessions/${encodeURIComponent(session.id)}/${endpoint}?${params}`, z.record(z.string(), z.unknown()), undefined, 35000);
    const { historyEpoch, ...data } = value;
    const reply = validateHistoryReply(session, query, { historyEpoch, data });
    return { ...reply.data, historyEpoch: reply.historyEpoch };
  }

  async teamsBridge(input: BridgeRequest) {
    const query = bridgeRequest.parse(input);
    const result = await this.mutate("/api/teams/bridge", bridgeResponse, query);
    if (result.action !== query.action || "receipt" in result && "id" in query &&
        (result.receipt.id !== query.id || "revision" in query && result.receipt.connectionRevision !== query.revision ||
          "routeId" in query && result.receipt.target !== query.routeId)) {
      throw new Error("Teams bridge response mismatch; do not retry automatically.");
    }
    return result;
  }
  async teamsStatus(accountId?: string) {
    return this.request(`/api/teams${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ""}`, teamsStatusSchema);
  }
  async teamsAccounts() { return this.request("/api/teams/accounts", teamsAccountsSchema); }
  async teamsControl(action: "connect" | "disconnect", session?: Session, accountId?: string) {
    const current = await this.teamsStatus(accountId);
    if (action === "disconnect" && !current.sessionId) throw new Error("Teams has no connected session");
    const query = teamsControlSchema.parse({
      id: randomUUID(), expectedRevision: current.revision, action,
      sessionId: action === "connect" ? session?.id : current.sessionId,
      ...(accountId === undefined ? {} : { accountId }),
      ...(action === "connect" ? { generation: session?.generation } : {}),
    });
    const reply = await this.mutate("/api/teams", teamsStatusSchema, query);
    if (reply.operationId !== query.id || accountId !== undefined && reply.accountId !== accountId ||
        action === "connect" && reply.sessionId !== query.sessionId) {
      throw new Error("Teams control response does not match the request; outcome unconfirmed. No automatic retry.");
    }
    return reply;
  }

  async teamsCheck(accountId?: string): Promise<TeamsCheck> {
    return this.request(`/api/teams/check${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ""}`, teamsCheckSchema, undefined, 35000);
  }

  async teamsSend(text: string, accountId?: string): Promise<ConnectionDelivery> {
    if (!text.trim() || text.length > 8192) throw new Error("Enter a Teams message between 1 and 8,192 characters");
    const connection = await this.teamsStatus(accountId);
    if (connection.status !== "connected" || !connection.sessionId || !connection.generation) {
      throw new Error("Teams is not connected. Use Connect Teams in erga first; nothing was sent.");
    }
    const query = teamsSendSchema.parse({ id: randomUUID(), expectedRevision: connection.revision,
      sessionId: connection.sessionId, generation: connection.generation, text, ...(accountId ? { accountId } : {}) });
    let receipt: ConnectionDelivery;
    try { receipt = await this.request("/api/teams/send", connectionDeliverySchema, query, 35000); }
    catch (error) {
      if (error instanceof ClientHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
      throw new Error("Teams delivery unconfirmed; no automatic retry.", { cause: error });
    }
    if (receipt.id !== query.id || receipt.connector !== "teams" || receipt.target !== query.sessionId || receipt.connectionRevision !== query.expectedRevision) {
      throw new Error("Teams delivery response does not match the request. Delivery unconfirmed; no retry.");
    }
    return receipt;
  }

  async history(sessionId: string, after = 0, historyEpoch?: string): Promise<z.infer<typeof historySchema>> {
    const epoch = historyEpoch === undefined ? "" : `&historyEpoch=${encodeURIComponent(historyEpoch)}`;
    return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/events?after=${after}&limit=100${epoch}`, historySchema, undefined, 35000);
  }

  async terminal(session: Session): Promise<TerminalContent> {
    const content = await this.request(
      `/api/sessions/${encodeURIComponent(session.id)}/terminal?generation=${encodeURIComponent(session.generation)}`,
      terminalContentSchema,
    );
    if (content.sessionId !== session.id || content.generation !== session.generation) {
      throw new Error("Terminal response binding does not match the requested session");
    }
    return content;
  }

  async send(session: Session, text: string, mode?: InputMode): Promise<CommandResult> {
    if (inputSyntax(session.adapter, text) === "slash") return this.slash(session, text);
    return this.submit({
      id: randomUUID(), sessionId: session.id, generation: session.generation, kind: "prompt", ...promptInput(session.adapter, text),
      ...(mode === undefined ? {} : { mode }),
    });
  }

  async slash(session: Session, text: string): Promise<CommandResult> {
    return this.submit({ id: randomUUID(), sessionId: session.id, generation: session.generation, kind: "slash", text });
  }

  async interrupt(session: Session): Promise<CommandResult> {
    return this.submit({ id: randomUUID(), sessionId: session.id, generation: session.generation, kind: "interrupt" });
  }

  async submit(command: Command): Promise<CommandResult> {
    const input = commandSchema.parse(command);
    const result = (await this.mutate("/api/commands", z.object({ result: resultSchema }), input)).result;
    if (result.commandId !== input.id || result.sessionId !== input.sessionId || result.generation !== input.generation) {
      throw new Error("Command response binding mismatch; delivery unconfirmed. No automatic retry.");
    }
    return result;
  }

  async command(id: string): Promise<StoredCommand> {
    return this.request(`/api/commands/${encodeURIComponent(id)}`, z.object({
      command: commandMetadataSchema, pendingCommand: commandSchema.optional(), fingerprint: z.string(), result: resultSchema,
    }));
  }

  async reloadExtensions(input: ExtensionReloadRequest) {
    const query = extensionReloadRequestSchema.parse(input);
    let reply;
    try { reply = await this.mutate("/api/sessions/extensions/reload", extensionReloadReplySchema, query); }
    catch (error) {
      if (error instanceof ClientHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
      throw new Error(`Batch outcome unconfirmed; no automatic retry. Query command IDs: ${query.targets.map(target => target.commandId).join(", ")}.`, { cause: error });
    }
    if (reply.results.length !== query.targets.length || reply.results.some((result, index) => {
      const target = query.targets[index]!;
      return result.commandId !== target.commandId || result.sessionId !== target.sessionId || result.generation !== target.generation ||
        result.status === "submitted" && (result.receipt.commandId !== target.commandId ||
          result.receipt.sessionId !== target.sessionId || result.receipt.generation !== target.generation);
    })) {
      throw new Error(`Batch response binding mismatch; outcome unconfirmed. No automatic retry. Query command IDs: ${query.targets.map(target => target.commandId).join(", ")}.`);
    }

    return reply;
  }
}

export { ErgaClient as AbrClient };
