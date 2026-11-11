import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  commandSchema, commandMetadataSchema, eventSchema, resultSchema, sessionSchema, terminalContentSchema,
  type Command, type CommandResult, type InputMode, type Session, type TerminalContent,
} from "./protocol.js";
import { websocketUrl } from "./transport.js";
import type { StoredCommand } from "./store.js";
import { teamsStatusSchema, teamsCheckSchema, teamsSendSchema, type TeamsCheck, type TeamsSend } from "./teams-protocol.js";
import { connectionDeliverySchema, type ConnectionDelivery } from "./connection-delivery.js";

const historySchema = z.object({
  events: z.array(z.object({ sequence: z.number().int(), event: eventSchema })),
  cursor: z.number().int(),
  historyEpoch: z.string().min(1).max(256),
});

class ClientHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export class AbrClient {
  readonly url: string;
  constructor(url: string, private readonly token: string) {
    websocketUrl(url, "/");
    this.url = new URL(url).origin;
  }

  private async request<T>(path: string, schema: z.ZodType<T>, command?: Command | TeamsSend, timeoutMs = 15000): Promise<T> {
    const response = await fetch(`${this.url}${path}`, {
      method: command ? "POST" : "GET",
      headers: {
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
      throw new ClientHttpError(response.status, `abr HTTP ${response.status}: ${parsed.success ? parsed.data.error : "Unexpected server response"}`);
    }
    return schema.parse(data);
  }

  async sessions(): Promise<Session[]> {
    return (await this.request("/api/sessions", z.object({ sessions: z.array(sessionSchema) }))).sessions;
  }

  async teamsCheck(): Promise<TeamsCheck> {
    return this.request("/api/teams/check", teamsCheckSchema, undefined, 35000);
  }

  async teamsSend(text: string): Promise<ConnectionDelivery> {
    if (!text.trim() || text.length > 8192) throw new Error("Enter a Teams message between 1 and 8,192 characters");
    const connection = await this.request("/api/teams", teamsStatusSchema);
    if (connection.status !== "connected" || !connection.sessionId || !connection.generation) {
      throw new Error("Teams is not connected. Use Connect Teams in abr first; nothing was sent.");
    }
    const query = teamsSendSchema.parse({ id: randomUUID(), expectedRevision: connection.revision,
      sessionId: connection.sessionId, generation: connection.generation, text });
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
    if (text.trimStart().startsWith("/")) return this.slash(session, text);
    return this.submit({
      id: randomUUID(), sessionId: session.id, generation: session.generation, kind: "prompt", text,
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
    return (await this.request("/api/commands", z.object({ result: resultSchema }), commandSchema.parse(command))).result;
  }

  async command(id: string): Promise<StoredCommand> {
    return this.request(`/api/commands/${encodeURIComponent(id)}`, z.object({
      command: commandMetadataSchema, pendingCommand: commandSchema.optional(), fingerprint: z.string(), result: resultSchema,
    }));
  }
}
