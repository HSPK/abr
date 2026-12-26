import { setTimeout as delay } from "node:timers/promises";
import type { Session } from "../protocol.js";
import { HistorySourceError, type HistoryRead, type HistoryQuery } from "../history/history-source.js";
import type { HistoryPage, StoredEvent } from "../storage/store.js";
import { validateHistoryReply } from "../history/history-rpc.js";
import { publicEvent, messageText } from "../history/event-public.js";
import { isUserMessage } from "../../extensions/copilot/message-content.mjs";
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
  finalOnly?: boolean;
}
function answerText(data: Record<string, unknown>) {
  const text = messageText(data);
  return text.length > 7600 || data.contentTruncated === true
    ? `${text.slice(0, 7600)}...\n\nReply shortened. Select this session in erga to read the full recorded answer.` : text;
}
export async function teamsReply(context: ReplyContext): Promise<string> {
  const { read, signal, messageId, head } = context;
  function unavailable(message: string) {
    if (context.finalOnly) throw new TeamsError(message);
    return message;
  }
  let cursor = head?.cursor ?? 0, epoch = head?.epoch, matched = false, answer = "", notified = false;
  let readFailure: HistorySourceError | undefined;
  const deadline = Date.now() + (context.timeoutMs ?? 15 * 60 * 1000);
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const session = context.session();
    if ((session.pendingInteractions ?? 0) > 0 && !notified) { notified = true; await context.waiting(); }
    const previous: { matched: boolean; answer: string } = { matched, answer };
    try {
      const reply = await page(read, session, { operation: "history", ...(epoch === undefined ? {} : { historyEpoch: epoch }),
        options: { after: cursor, limit: 64, compact: true, view: "all" } }, signal);
      if (epoch !== undefined && reply.epoch !== epoch) throw new HistorySourceError("Native history changed", 409, "history_changed");
      epoch = reply.epoch;
      for (const stored of reply.page.events) {
        const event = publicEvent(stored.event), data = event.data;
        if (data.agentId || data.parentToolCallId) continue;
        if (isUserMessage(event)) {
          if (event.id === messageId || data.messageId === messageId) {
            matched = true;
          } else if (matched) {
            return unavailable("Another input reached this conversation. Select this session in erga to read native history; no unrelated messages were forwarded.");
          }
        }
        if (!matched) continue;
        if (event.type === "assistant.message" && (data.phase === undefined || data.phase === "final" || data.phase === "final_answer")) {
          if (data.contentTruncated === true) {
            const query: HistoryQuery = { operation: "event", eventId: event.id, sequence: stored.sequence, historyEpoch: epoch };
            const full = validateHistoryReply(session, query, await abortable(read(session, query), signal));
            if (full.historyEpoch !== epoch) throw new HistorySourceError("Native history changed", 409, "history_changed");
            answer = answerText(publicEvent((full.data as StoredEvent).event).data);
          } else answer = answerText(data);
          // Native model-loop turn IDs change across tool calls; final_answer ends the matched input's reply.
          if (data.phase === "final_answer") return answer || unavailable("Copilot finished without a text reply. Select this session in erga for recorded details.");
        }
        if (event.type === "assistant.turn_end" || event.type === "session.idle") return answer || unavailable("Copilot finished without a text reply. Select this session in erga for recorded details.");
        if (event.type === "session.error" || event.type === "session.shutdown") return unavailable("Copilot stopped before a reply was recorded. Select this session in erga for recorded details.");
      }
      const next = reply.page.hasMore ? reply.page.cursor : reply.page.highWatermark;
      if (next < cursor || reply.page.hasMore && next <= cursor) throw new TeamsError("Native history cursor did not advance.");
      cursor = next;
      readFailure = undefined;
      await delay(reply.page.hasMore ? 10 : context.intervalMs ?? 1000, undefined, { signal });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof HistorySourceError)) throw error;
      if (error.code === "history_changed") {
        // A new source must independently contain the exact delivered input before any reply is forwarded.
        epoch = undefined; cursor = 0; matched = false; answer = "";
      } else {
        if (!["history_missing", "history_unavailable", "history_busy"].includes(error.code) ||
            ![404, 409, 429, 502, 504].includes(error.httpStatus)) throw error;
        ({ matched, answer } = previous);
      }
      readFailure = error;
      await delay(context.intervalMs ?? 1000, undefined, { signal });
    }
  }
  return unavailable(readFailure
    ? `Input was accepted, but ${readFailure.code === "history_missing" ? "its native history file was not found" : "its recorded reply could not be read yet"}. Select this session in erga to retry history reads; do not resend the input.`
    : "Input was accepted, but no final reply was recorded before the wait ended. Select this session in erga to read native history; do not resend the input.");
}
