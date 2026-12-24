import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { z } from "zod";
import { eventSchema, historyQuerySchema, toolDetailsSchema, type HistoryReadResult, type Session } from "../protocol.js";
import { HISTORY_REPLY_BUDGET, HistorySourceError, historyBinding, historyFailure, historySession,
  type HistoryQuery, type HistoryRead, type HistoryReply } from "./history-source.js";
import { matchesSubagentFilter, type SubagentEventFilter } from "./event-public.js";
import { sendWire } from "../shared/transport.js";
import { livePreviewSchema, userMessageEntrySchema, userOverviewSchema as overview, userWindowSchema as userWindow } from "../protocol/navigation-protocol.js";
import { MAX_HISTORY_IMAGE_BASE64, MAX_HISTORY_IMAGE_BYTES, MAX_HISTORY_IMAGE_TOTAL_BYTES } from "../../extensions/copilot/message-images.mjs";
import { imageInfo } from "../../extensions/copilot/image-input.mjs";

const HISTORY_TIMEOUT_MS = 30000;
const sequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const entry = z.object({ sequence: sequence.min(1), event: eventSchema }).strict();
const page = z.object({
  cursor: sequence, oldestCursor: sequence.min(1).nullable(),
  highWatermark: sequence, hasEarlier: z.boolean(), hasMore: z.boolean(),
  scanBefore: sequence.optional(),
});
const events = page.extend({ events: z.array(entry).max(500) }).strict();
const users = page.extend({
  messages: z.array(userMessageEntrySchema).max(1000),
}).strict();
const tools = z.object({
  status: z.enum(["found", "missing", "unavailable"]), tool: toolDetailsSchema.nullable(),
  error: z.string().max(4096).optional(),
}).strict();
const sync = z.object({ events, users, search: events.optional(), highWatermark: sequence, preview: livePreviewSchema.optional() }).strict();
const imageData = z.object({ mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
    data: z.string().max(MAX_HISTORY_IMAGE_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    width: z.number().int().min(1).max(16384), height: z.number().int().min(1).max(16384) }).strict();
const image = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), before: sequence }).strict(),
  imageData.extend({ status: z.literal("ready") }),
  imageData.extend({ status: z.literal("chunk"), offset: sequence.max(MAX_HISTORY_IMAGE_TOTAL_BYTES - 1),
    byteLength: sequence.min(MAX_HISTORY_IMAGE_BYTES + 1).max(MAX_HISTORY_IMAGE_TOTAL_BYTES) }),
]);

export function validateHistoryReply(session: Session, query: HistoryQuery, value: unknown): HistoryReply {
  try {
    if (Buffer.byteLength(JSON.stringify(value)) > HISTORY_REPLY_BUDGET) throw new Error("Oversize reply");
    const outer = z.object({ historyEpoch: z.string().min(1).max(256), data: z.unknown() }).strict().parse(value);
    if (query.historyEpoch !== undefined && query.historyEpoch !== outer.historyEpoch) {
      throw new HistorySourceError("Native history changed; reset history cursors", 409, "history_changed");
    }
    if ("options" in query && "generation" in query.options && query.options.generation !== undefined &&
        query.options.generation !== `native:${outer.historyEpoch}`) {
      throw new HistorySourceError("Requested generation does not map to this native history epoch", 409, "history_changed");
    }
    const schema = query.operation === "user-overview" ? overview : query.operation === "user-window" ? userWindow :
      query.operation === "event" ? entry : query.operation === "image" ? image : query.operation === "tool-details" ? tools :
      query.operation === "user-messages" ? users : query.operation === "sync" ? sync : events;
    const data = schema.parse(outer.data);
    if (query.operation === "image" && "status" in data) {
      if (data.status === "ready" || data.status === "chunk") {
        const bytes = Buffer.from(data.data, "base64");
        if (bytes.toString("base64") !== data.data || bytes.length > MAX_HISTORY_IMAGE_BYTES ||
            data.width * data.height > 24_000_000) throw new Error("Invalid image");
        if (data.status === "ready" && (query.offset ?? 0) !== 0 ||
            data.status === "chunk" && (data.offset !== (query.offset ?? 0) || data.offset >= data.byteLength ||
              bytes.length !== Math.min(MAX_HISTORY_IMAGE_BYTES, data.byteLength - data.offset))) throw new Error("Invalid image slice");
        if (data.status === "ready" || data.offset === 0) {
          const info = imageInfo(bytes);
          if (!info || info.mimeType !== data.mimeType || info.width !== data.width || info.height !== data.height) throw new Error("Invalid image header");
        }
      } else if (data.status === "pending" && data.before >= (query.before ?? query.sequence - 1)) throw new Error("Image scan did not advance");
    }
    const checkEvents = (list: z.infer<typeof events>, subagentFilter?: SubagentEventFilter): void => {
      if (list.events.length > (("options" in query && query.options.limit) || 500)) throw new Error("Reply exceeds requested page");
      let previous = 0;
      for (const item of list.events) {
        if (item.event.sessionId !== session.id || item.sequence <= previous || item.sequence > list.highWatermark) throw new Error("History target or ordering mismatch");
        if ("options" in query && "generation" in query.options && query.options.generation !== undefined && item.event.generation !== query.options.generation) {
          throw new Error("History generation filter mismatch");
        }
        if (subagentFilter && !matchesSubagentFilter(item.event, subagentFilter)) {
          throw new Error("History subagent filter mismatch");
        }
        previous = item.sequence;
      }
      if (list.cursor < previous || list.cursor > list.highWatermark && list.events.length > 0) throw new Error("Invalid history cursor");
      if (list.oldestCursor !== (list.events[0]?.sequence ?? null)) throw new Error("Invalid oldest history cursor");
    };
    const checkUsers = (list: z.infer<typeof users>): void => {
      if (list.messages.length > (("options" in query && query.options.limit) || 1000)) throw new Error("Reply exceeds requested page");
      let previous = 0;
      for (const item of list.messages) {
        if (item.sessionId !== session.id || item.sequence <= previous || item.sequence > list.highWatermark) throw new Error("User history target or ordering mismatch");
        if ("options" in query && "generation" in query.options && query.options.generation !== undefined && item.generation !== query.options.generation) {
          throw new Error("User history generation filter mismatch");
        }
        previous = item.sequence;
      }
      if (list.cursor < previous || list.cursor > list.highWatermark && list.messages.length > 0 ||
          list.oldestCursor !== (list.messages[0]?.sequence ?? null)) throw new Error("Invalid user history cursor");
    };
    if ("event" in data && (data.event.sessionId !== session.id || query.operation !== "event" || data.event.id !== query.eventId ||
        query.sequence !== undefined && data.sequence !== query.sequence)) throw new Error("Event target mismatch");
    if ("event" in data && query.operation === "event" && (query.offset !== undefined || data.event.data.contentOffset !== undefined)) {
      const { content, contentOffset, nextContentOffset, previousContentOffset, fullContentLength } = data.event.data;
      const offset = query.offset ?? 0;
      if (data.event.generation !== `native:${outer.historyEpoch}` || typeof content !== "string" ||
          contentOffset !== offset || !sequence.safeParse(fullContentLength).success || Number(fullContentLength) <= offset ||
          nextContentOffset !== undefined && (!sequence.safeParse(nextContentOffset).success ||
            Number(nextContentOffset) <= offset || Number(nextContentOffset) >= Number(fullContentLength)) ||
          previousContentOffset !== undefined && (!sequence.safeParse(previousContentOffset).success || Number(previousContentOffset) >= offset)) {
        throw new Error("Invalid message segment");
      }
    }
    if ("events" in data) {
      if (Array.isArray(data.events)) {
        const filter = query.operation === "history" ? query.options : undefined;
        checkEvents(data as z.infer<typeof events>, filter);
      } else {
        const result = data as z.infer<typeof sync>;
        if (result.preview && (session.adapter !== "claude" || result.preview.generation !== session.generation)) throw new Error("Invalid live preview");
        const filter = query.operation === "sync" && (query.options.excludeSubagents || query.options.excludeTools)
          ? {
            ...(query.options.excludeSubagents ? { excludeSubagents: true } : {}),
            ...(query.options.excludeTools ? { excludeTools: true } : {}),
          } : undefined;
        checkEvents(result.events, filter); checkUsers(result.users);
        if (result.search) checkEvents(result.search);
        if (result.events.highWatermark > result.highWatermark || result.users.highWatermark > result.highWatermark ||
            result.search && result.search.highWatermark > result.highWatermark) throw new Error("Invalid sync watermark");
      }
    }
    if ("messages" in data) checkUsers(data);
    if ("samples" in data || "entries" in data) {
      const entries = "samples" in data ? data.samples : data.entries;
      let ordinal = 0, cursor = 0;
      for (const item of entries) {
        if (item.sessionId !== session.id || item.ordinal <= ordinal || item.ordinal > data.total ||
            item.sequence <= cursor || item.sequence > data.highWatermark) throw new Error("Invalid navigation scope or ordering");
        ordinal = item.ordinal; cursor = item.sequence;
      }
      if ("samples" in data && (data.total === 0 ? entries.length !== 0 :
        entries[0]?.ordinal !== 1 || entries.at(-1)?.ordinal !== data.total)) throw new Error("Incomplete navigation overview");
      if ("entries" in data && (data.matched > data.total ||
          data.hasMore !== (data.offset + entries.length < data.matched))) throw new Error("Invalid navigation window");
      if ("entries" in data && query.operation === "user-window" &&
          (data.offset !== query.options.offset || entries.length > (query.options.limit ?? 48))) throw new Error("Navigation window target mismatch");
    }
    if ("tool" in data) {
      if (data.status === "found" && !data.tool || data.status === "missing" && data.tool) throw new Error("Invalid tool status");
      if (data.tool && (query.operation !== "tool-details" || data.tool.toolCallId !== query.toolCallId ||
          query.agentId !== undefined && data.tool.agentId !== query.agentId)) throw new Error("Tool target mismatch");
    }
    return { historyEpoch: outer.historyEpoch, data: data as HistoryReply["data"] };
  } catch (error) {
    if (error instanceof HistorySourceError) throw error;
    throw new HistorySourceError("Invalid native history response", 502);
  }
}

function parseQuery(input: HistoryQuery): HistoryQuery {
  const query = historyQuerySchema.parse(input);
  if ("options" in query && "generation" in query.options && query.options.generation !== undefined && !query.options.generation.startsWith("native:")) {
    throw new HistorySourceError("Bridge generations cannot be mapped onto native history", 409, "history_changed");
  }
  return query;
}

interface PendingRead {
  key: string;
  socket: WebSocket;
  session: Session;
  binding: string;
  query: HistoryQuery;
  finish(error?: HistorySourceError, reply?: HistoryReply): void;
}

export class HistoryProxy {
  private readonly pending = new Map<string, PendingRead>();
  private readonly coalesced = new Map<string, Promise<HistoryReply>>();
  private callers = 0;
  private closed = false;

  constructor(
    private readonly session: (id: string) => Session | undefined,
    private readonly owner: (machineId: string) => WebSocket | undefined,
    private readonly timeoutMs = HISTORY_TIMEOUT_MS,
  ) {}

  readonly read: HistoryRead = async (target, input) => {
    if (this.closed) throw new HistorySourceError("Server is shutting down", 409);
    if (this.callers >= 128) throw new HistorySourceError("Too many history readers", 429, "history_busy");
    const query = parseQuery(input);
    const session = historySession(this.session(target.id));
    if (historyBinding(session) !== historyBinding(target)) throw new HistorySourceError("History binding changed", 409, "history_changed");
    const socket = this.owner(session.machineId);
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new HistorySourceError("Machine is offline; native history is unavailable", 409);
    const binding = historyBinding(session);
    const key = JSON.stringify([binding, query]);
    this.callers++;
    try {
      let promise = this.coalesced.get(key);
      if (!promise) {
        if (this.pending.size >= 32) throw new HistorySourceError("Too many concurrent history reads", 429, "history_busy");
        const requestId = randomUUID();
        promise = new Promise<HistoryReply>((resolve, reject) => {
          const timer = setTimeout(() => finish(new HistorySourceError("Timed out reading native history", 504)), this.timeoutMs);
          const finish = (error?: HistorySourceError, reply?: HistoryReply): void => {
            clearTimeout(timer);
            this.pending.delete(requestId);
            if (error) reject(error);
            else if (reply) resolve(reply);
          };
          this.pending.set(requestId, { key, socket, session, binding, query, finish });
          if (!sendWire(socket, { type: "history-read-request", requestId, sessionId: session.id, generation: session.generation, query })) {
            finish(new HistorySourceError("Machine disconnected during history read", 409));
          }
        }).finally(() => { if (this.coalesced.get(key) === promise) this.coalesced.delete(key); });
        this.coalesced.set(key, promise);
      }
      const reply = await promise;
      const current = historySession(this.session(session.id));
      if (this.owner(current.machineId) !== socket || socket.readyState !== WebSocket.OPEN) throw new HistorySourceError("Machine disconnected during history read", 409);
      if (historyBinding(current) !== binding) throw new HistorySourceError("History binding changed", 409, "history_changed");
      return reply;
    } finally { this.callers--; }
  };

  receive(socket: WebSocket, result: HistoryReadResult): void {
    const waiter = this.pending.get(result.requestId);
    if (!waiter) return;
    if (waiter.socket !== socket || this.owner(waiter.session.machineId) !== socket ||
        result.sessionId !== waiter.session.id || result.generation !== waiter.session.generation ||
        result.operation !== waiter.query.operation) {
      throw new Error("History result ownership or operation mismatch");
    }
    const current = this.session(waiter.session.id);
    if (!current || historyBinding(current) !== waiter.binding) {
      waiter.finish(new HistorySourceError("History binding changed", 409, "history_changed"));
    } else if (result.status === "error") {
      const status = result.code === "history_changed" ? 409 : result.httpStatus;
      waiter.finish(new HistorySourceError(result.error, status, result.code));
    } else {
      try { waiter.finish(undefined, validateHistoryReply(current, waiter.query, result.reply)); }
      catch (error) { waiter.finish(historyFailure(error)); }
    }
  }

  invalidate(socket: WebSocket, sessionId?: string, changed = false): void {
    for (const waiter of this.pending.values()) {
      if (waiter.socket === socket && (sessionId === undefined || sessionId === waiter.session.id)) {
        this.coalesced.delete(waiter.key);
        waiter.finish(new HistorySourceError(changed ? "History binding changed" : "Machine disconnected or was replaced", 409,
          changed ? "history_changed" : "history_unavailable"));
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.pending.values()) waiter.finish(new HistorySourceError("Server is shutting down", 409));
    this.coalesced.clear();
  }
}

/** Only in-flight reads are retained. Timed-out work still occupies its slot until it actually settles. */
export class BoundedHistoryReader {
  private readonly pending = new Map<string, { promise: Promise<HistoryReply>; cancel(): void }>();
  private callers = 0;
  private closed = false;

  constructor(private readonly provider: HistoryRead, private readonly timeoutMs = HISTORY_TIMEOUT_MS) {}

  readonly read: HistoryRead = async (session, query) => {
    if (this.closed) throw new HistorySourceError("History reader is shutting down", 409);
    if (this.callers >= 128) throw new HistorySourceError("Too many history readers", 429, "history_busy");
    historySession(session);
    const validated = parseQuery(query);
    const key = JSON.stringify([historyBinding(session), validated]);
    this.callers++;
    try {
      let pending = this.pending.get(key);
      if (!pending) {
        if (this.pending.size >= 8) throw new HistorySourceError("Too many concurrent history reads", 429, "history_busy");
        let cancel!: () => void;
        let timer: NodeJS.Timeout;
        const unavailable = new Promise<never>((_resolve, reject) => {
          cancel = () => { clearTimeout(timer); reject(new HistorySourceError("History reader is shutting down", 409)); };
          timer = setTimeout(() => reject(new HistorySourceError("Timed out reading native history", 504)), this.timeoutMs);
        });
        const work = Promise.resolve().then(() => this.provider(session, validated))
          .then((reply) => validateHistoryReply(session, validated, reply));
        const promise = Promise.race([work, unavailable]);
        pending = { promise, cancel };
        this.pending.set(key, pending);
        void work.catch(() => {}).finally(() => { clearTimeout(timer); this.pending.delete(key); });
      }
      return await pending.promise;
    } finally { this.callers--; }
  };

  close(): void {
    this.closed = true;
    for (const pending of this.pending.values()) pending.cancel();
  }
}
