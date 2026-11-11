import { setTimeout as delay } from "node:timers/promises";
import type { Session } from "./protocol.js";
import { HistorySourceError, type HistoryRead, type HistoryQuery } from "./history-source.js";
import type { HistoryPage, StoredEvent } from "./store.js";
import { validateHistoryReply } from "./history-rpc.js";
import { publicEvent, messageText } from "./event-public.js";
import { isUserMessage } from "../extensions/copilot/message-content.mjs";
import { TeamsError } from "./teams-client.js";

export async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally { signal.removeEventListener("abort", abort); }
}
async function page(read: HistoryRead, session: Session, query: HistoryQuery, signal: AbortSignal) {
  const reply = validateHistoryReply(session, query, await abortable(read(session, query), signal));
  return { epoch: reply.historyEpoch, page: reply.data as HistoryPage };
}
export async function teamsHistoryHead(read: HistoryRead, session: Session, signal: AbortSignal) {
  try {
    const reply = await page(read, session, { operation: "history", options: { tail: true, limit: 1, compact: true, view: "all" } }, signal);
    return { epoch: reply.epoch, cursor: reply.page.highWatermark };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof HistorySourceError && error.code === "history_missing") return null;
    throw error;
  }
}
interface ReplyContext {
  read: HistoryRead;
  session: () => Session;
  messageId: string;
  head: { epoch: string; cursor: number } | null;
  signal: AbortSignal;
  waiting: () => Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
}
function answerText(data: Record<string, unknown>) {
  const text = messageText(data);
  return text.length > 7600 || data.contentTruncated === true
    ? `${text.slice(0, 7600)}...\n\nReply shortened. Open abr for the full answer.` : text;
}
export async function teamsReply(context: ReplyContext): Promise<string> {
  const { read, signal, messageId, head } = context;
  let cursor = head?.cursor ?? 0, epoch = head?.epoch, matched = false, answer = "", notified = false;
  const deadline = Date.now() + (context.timeoutMs ?? 15 * 60 * 1000);
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const session = context.session();
    if ((session.pendingInteractions ?? 0) > 0 && !notified) { notified = true; await context.waiting(); }
    let reply: Awaited<ReturnType<typeof page>>;
    try {
      reply = await page(read, session, { operation: "history", ...(epoch === undefined ? {} : { historyEpoch: epoch }),
        options: { after: cursor, limit: 64, compact: true, view: "all" } }, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (epoch !== undefined || !(error instanceof HistorySourceError) || error.code !== "history_missing") throw error;
      await delay(context.intervalMs ?? 1000, undefined, { signal });
      continue;
    }
    if (epoch !== undefined && reply.epoch !== epoch) throw new TeamsError("Native history changed. Open abr to view the result; nothing was resent.");
    epoch = reply.epoch;
    for (const stored of reply.page.events) {
      const event = publicEvent(stored.event), data = event.data;
      if (data.agentId || data.parentToolCallId) continue;
      if (isUserMessage(event)) {
        if (event.id === messageId || data.messageId === messageId) {
          matched = true;
        } else if (matched) {
          return "Another input reached this conversation. Open abr to view the result; no unrelated messages were forwarded.";
        }
      }
      if (!matched) continue;
      if (event.type === "assistant.message" && (data.phase === undefined || data.phase === "final" || data.phase === "final_answer")) {
        if (data.contentTruncated === true) {
          const query: HistoryQuery = { operation: "event", eventId: event.id, sequence: stored.sequence, historyEpoch: epoch };
          const full = validateHistoryReply(session, query, await abortable(read(session, query), signal));
          if (full.historyEpoch !== epoch) throw new TeamsError("Native history changed. Open abr to view the result.");
          answer = answerText(publicEvent((full.data as StoredEvent).event).data);
        } else answer = answerText(data);
        // Native model-loop turn IDs change across tool calls; final_answer ends the matched input's reply.
        if (data.phase === "final_answer") return answer || "Copilot finished without a text reply. Open abr for details.";
      }
      if (event.type === "assistant.turn_end" || event.type === "session.idle") return answer || "Copilot finished without a text reply. Open abr for details.";
      if (event.type === "session.error" || event.type === "session.shutdown") return "Copilot stopped before a reply was recorded. Open abr for details.";
    }
    const next = reply.page.hasMore ? reply.page.cursor : reply.page.highWatermark;
    if (next < cursor || reply.page.hasMore && next <= cursor) throw new TeamsError("Native history cursor did not advance.");
    cursor = next;
    await delay(reply.page.hasMore ? 10 : context.intervalMs ?? 1000, undefined, { signal });
  }
  return "Copilot is still running or its reply is unavailable. Continue in abr; the request was not resent.";
}
