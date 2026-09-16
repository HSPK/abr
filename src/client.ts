import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  commandSchema, commandMetadataSchema, eventSchema, resultSchema, sessionSchema, terminalContentSchema,
  type Command, type CommandResult, type InputMode, type Session, type TerminalContent,
} from "./protocol.js";
import { websocketUrl } from "./transport.js";
import type { StoredCommand } from "./store.js";

const historySchema = z.object({
  events: z.array(z.object({ sequence: z.number().int(), event: eventSchema })),
  cursor: z.number().int(),
  historyEpoch: z.string().min(1).max(256),
});

export class AbrClient {
  readonly url: string;
  constructor(url: string, private readonly token: string) {
    websocketUrl(url, "/");
    this.url = new URL(url).origin;
  }

  private async request<T>(path: string, schema: z.ZodType<T>, command?: Command, timeoutMs = 15000): Promise<T> {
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
      throw new Error(`abr HTTP ${response.status}: ${parsed.success ? parsed.data.error : "Unexpected server response"}`);
    }
    return schema.parse(data);
  }

  async sessions(): Promise<Session[]> {
    return (await this.request("/api/sessions", z.object({ sessions: z.array(sessionSchema) }))).sessions;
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
