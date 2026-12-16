import type { Session } from "../protocol.js";
import type { FocusAgentRequest } from "../protocol/focus-agent-protocol.js";
import { focusEvidenceSchema, focusProposeSchema } from "../protocol/focus-protocol.js";
import type { RuntimeStore } from "../storage/runtime-store.js";
import type { HistoryRead } from "../history/history-source.js";
import { focusDelta, type FocusCoordinator } from "./focus-coordinator.js";
import { focusAgentReply } from "./focus-agent-relay.js";
import { isListedSession } from "./session-visibility.js";

const PRIVATE_PHASE = /analysis|thinking|reasoning/i;

function sessionSummary(s: Session) {
  return {
    sessionId: s.id,
    title: s.title,
    cwd: s.cwd,
    machineId: s.machineId,
    activity: s.activity,
    connected: s.connected,
    model: s.model,
    updatedAt: s.updatedAt,
    historyUpdatedAt: s.historyUpdatedAt,
  };
}

export async function executeFocusTool(store: RuntimeStore, request: FocusAgentRequest, read: HistoryRead, coordinator: FocusCoordinator) {
  const binding = { sessionId: request.sessionId, generation: request.generation };
  try {
    const data: unknown = JSON.parse(request.payload);
    if (request.tool === "propose") {
      const input = focusProposeSchema.parse(data);
      const result = await store.focus.write({ kind: "agent", binding, input });
      if (result.applied) coordinator.observe(result.doc);
      return focusAgentReply(request, true, JSON.stringify({ revision: result.doc.revision, requestId: input.requestId, autoApplied: result.doc.preferences.autoApply }));
    }
    const doc = await store.focusAgentRead(binding);
    if (request.tool === "read") {
      if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length) throw new Error("Invalid read.");
      const batch = doc.coordinator.batch;
      const sessions = batch ? Object.keys(batch.cursors).flatMap(id => store.getSession(id) ?? []) : focusDelta(store.sessions(), doc.coordinator);
      const linkedIds = new Set(doc.links.map(l => l.sessionId));
      const allExtension = store.sessions()
        .filter(s => s.id !== doc.coordinator.sessionId && s.adapter === "extension" && isListedSession(s))
        .sort((a, b) => (b.historyUpdatedAt ?? b.updatedAt).localeCompare(a.historyUpdatedAt ?? a.updatedAt) || a.id.localeCompare(b.id));
      const recentSessions = allExtension.slice(0, 32).map(sessionSummary);
      const unlinkedSessions = allExtension.filter(s => s.connected && !linkedIds.has(s.id)).slice(0, 32).map(sessionSummary);
      return focusAgentReply(request, true, JSON.stringify({
        ...doc,
        sessionDelta: sessions.map(sessionSummary),
        recentSessions,
        unlinkedSessions,
      }));
    }
    const q = focusEvidenceSchema.parse(data), s = store.getSession(q.sessionId);
    if (!s || s.id === binding.sessionId || s.adapter !== "extension") return focusAgentReply(request, false, "Choose another known native session.");
    const limit = q.limit ?? 10;
    const [historyReply, userReply] = await Promise.all([
      read(s, { operation: "history", options: { limit: Math.min(limit * 4, 80), tail: true, compact: true, excludeTools: true, excludeSubagents: true } }),
      read(s, { operation: "user-messages", options: { limit: 30, tail: true } }).catch(() => null),
    ]);
    const { data: page, historyEpoch } = historyReply;
    // Recheck the grant after asynchronous cross-machine IO, before disclosing evidence.
    await store.focusAgentRead(binding);
    if (store.getSession(s.id)?.generation !== s.generation) throw new Error("Evidence target changed.");
    const userTimeline = userReply && "messages" in userReply.data && Array.isArray(userReply.data.messages)
      ? userReply.data.messages
          .filter(m => typeof m.preview === "string" && m.preview.trim().length > 0)
          .slice(-30)
          .map(m => ({
            eventId: m.id,
            timestamp: m.timestamp,
            excerpt: m.preview.trim().slice(0, 300),
          }))
      : undefined;
    if ("events" in page && Array.isArray(page.events)) {
      const messages = page.events
        .map(row => row.event)
        .filter(e => {
          if (e.type !== "user.message" && e.type !== "assistant.message") return false;
          const d = e.data;
          if (!d || d.agentId !== undefined || d.parentToolCallId !== undefined) return false;
          if (typeof d.phase === "string" && PRIVATE_PHASE.test(d.phase)) return false;
          return typeof d.content === "string" && d.content.trim().length > 0;
        })
        .slice(-limit)
        .map(e => ({
          role: e.type === "user.message" ? "user" as const : "assistant" as const,
          eventId: e.id,
          timestamp: e.timestamp,
          excerpt: String(e.data.content).trim().slice(0, 600),
        }));
      return focusAgentReply(request, true, JSON.stringify({
        sessionId: s.id, title: s.title, cwd: s.cwd, activity: s.activity, historyEpoch,
        hasEarlier: "hasEarlier" in page ? page.hasEarlier : false,
        hasMore: "hasMore" in page ? page.hasMore : false,
        messages,
        ...(userTimeline?.length ? { userTimeline } : {}),
      }));
    }
    if ("messages" in page && Array.isArray(page.messages)) {
      return focusAgentReply(request, true, JSON.stringify({
        sessionId: s.id, title: s.title, cwd: s.cwd, activity: s.activity, historyEpoch,
        hasEarlier: page.hasEarlier, hasMore: page.hasMore,
        messages: page.messages.slice(-limit).map(m => ({
          role: "user" as const, eventId: m.id, timestamp: m.timestamp, excerpt: m.preview.slice(0, 600),
        })),
      }));
    }
    throw new Error("History unavailable.");
  } catch (e) {
    const message = e instanceof Error && "status" in e ? e.message : "Invalid Focus arguments or evidence unavailable.";
    return focusAgentReply(request, false, `${message} Read current state before retrying; do not repeat an uncertain write with a new request ID.`);
  }
}
