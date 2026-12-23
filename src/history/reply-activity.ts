import type { HistoryPage, StoredEvent, UserMessageEntry } from "../storage/store.js";
import { isUserMessage } from "../../extensions/copilot/message-content.mjs";

// Only replace self-contained, explicitly finished work. Keep the first native
// position so normal before/after cursors and the independent user index survive.
export function deferReplyActivity(page: HistoryPage, users?: readonly UserMessageEntry[]): HistoryPage {
  const rows: StoredEvent[] = [];
  const firstSequence = page.events[0]?.sequence;
  const preceding = page.hasEarlier && firstSequence ? users?.findLast(user => user.sequence < firstSequence) : undefined;
  let prompt: Pick<UserMessageEntry, "timestamp" | "generation"> | undefined = preceding;
  let start = 0, failed = 0, model: unknown;
  const calls = new Set<string>();
  for (const entry of page.events) {
    const { event } = entry;
    const { data, type } = event;
    if (type === "user.message") {
      prompt = isUserMessage(event) ? event : undefined;
      start = rows.length + 1;
      failed = 0;
      model = undefined;
      calls.clear();
    } else if (prompt) {
      model ??= data.model;
      const call = data.toolCallId;
      if (event.generation !== prompt.generation || data.agentId || data.parentToolCallId ||
          data.model && model !== data.model) {
        prompt = undefined;
      } else if (prompt === preceding && start === rows.length && type === "tool.execution_complete") {
        // Its start can arrive on the previous page. Preserve the original pair.
        start++;
      } else if (type === "tool.execution_start" && typeof call === "string" && call && !calls.has(call)) {
        calls.add(call);
      } else if (type === "tool.execution_complete" && typeof call === "string" && calls.delete(call)) {
        if (data.success === false || data.hasError || data.error || data.errorPreview || data.status === "failed") failed++;
      } else if (type === "assistant.message" && ["final", "final_answer", "response"].includes(String(data.phase))) {
        const first = rows[start];
        if (first && !calls.size) {
          const activity = {
            through: rows.at(-1)!.sequence, count: rows.length - start, answerId: event.id, failed,
            startedAt: prompt.timestamp, endedAt: event.timestamp,
          };
          rows.length = start;
          rows.push({ sequence: first.sequence, event: { ...first.event, type: "assistant.activity",
            data: { model, modelName: first.event.data.modelName, activity } } });
        }
        prompt = undefined;
      } else if (type !== "assistant.message" || !["commentary", "progress"].includes(String(data.phase))) {
        prompt = undefined;
      }
    }
    rows.push(entry);
  }
  return { ...page, events: rows };
}
