import { setTimeout as delay } from "node:timers/promises";
import { itemKey } from "../codex/items.js";
import { isSubagentChildEvent, messageText, publicEvent } from "../history/event-public.js";
import { validateHistoryReply } from "../history/history-rpc.js";
import type { HistoryQuery, HistoryRead } from "../history/history-source.js";
import type { Session } from "../protocol.js";
import type { AgentNotification, NotificationTarget } from "../protocol/notifications.js";
import type { StoreAccess } from "../storage/store-protocol.js";
import type { HistoryPage } from "../storage/store.js";

async function replyPreview(read: HistoryRead, session: Session, responseId: string) {
  const query: HistoryQuery = { operation: "history", options: {
    tail: true, limit: 8, view: "conversation", visible: true, compact: true, excludeSubagents: true,
  } };
  const { data } = validateHistoryReply(session, query, await read(session, query));
  for (const row of (data as HistoryPage).events.toReversed()) {
    const event = publicEvent(row.event);
    if (isSubagentChildEvent(event)) continue;
    if (event.type === "user.message") break;
    if (event.type !== "assistant.message") continue;
    const { phase, turnId } = event.data;
    if (phase !== undefined && !["final", "final_answer", "response"].includes(String(phase))) continue;
    // Copilot reports a message ID, Codex a turn key. Claude only exposes the current turn in inventory.
    if (session.adapter === "extension" && event.id !== responseId) return;
    if (session.adapter === "codex" && (typeof turnId !== "string" || itemKey(turnId, "") !== responseId)) return;
    const text = messageText(event.data).replace(/^[ \t]*from abr[ \t]*$/gim, "").replace(/\s+/g, " ").trim();
    if (!text || text === "[Truncated message]") return;
    const chars = Array.from(text);
    return chars.length > 240 || event.data.contentTruncated ? `${chars.slice(0, 239).join("")}…` : text;
  }
}

export async function sessionPreview(store: StoreAccess, read: HistoryRead, target: NotificationTarget | AgentNotification) {
  const session = store.getSession(target.sessionId);
  if (!session || session.generation !== target.generation) return;
  if ("body" in target && target.title) return { title: target.title, body: target.body };
  const { id, machineId, cwd, lastResponse } = session;
  const project = cwd ? Promise.resolve(store.syncProject({ machineId, cwd }, {})).catch(() => undefined) : undefined;
  const current = "responseId" in target && lastResponse?.completed && lastResponse.id === target.responseId;
  // Leave time for the worker to show the title when native history is slow or unavailable.
  const reply = current && session.capabilities.read ? Promise.race([
    replyPreview(read, session, target.responseId).catch(() => undefined),
    delay(1400, undefined, { ref: false }),
  ]) : undefined;
  const [index, body] = await Promise.all([project, reply]);
  const latest = store.getSession(id);
  if (latest?.generation !== target.generation || latest.cwd !== cwd) return;
  const linked = index?.changes.issues?.filter(issue => issue.sessionIds.includes(id));
  const issue = linked?.sort((a, b) => Number(b.status === "In progress") - Number(a.status === "In progress") ||
    (b.activity.at(-1)?.at ?? "").localeCompare(a.activity.at(-1)?.at ?? "") || b.id - a.id)[0];
  const title = issue?.title || store.sessionName(id) || latest.title || "Untitled session";
  if ("body" in target) return { title, body: target.body };
  return { title, body: latest.lastResponse?.completed && latest.lastResponse.id === target.responseId ? body : undefined };
}
