import { isNativeAdapter } from "../../../../src/sessions/session-visibility.ts";
import type { Session } from "../../domain/model.ts";
import type { HistorySource, MessageDetail, TimelinePage, UserPage } from "./types.ts";

export const validObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export const cancelled = (error: unknown) => validObject(error) && (error.kind === "cancelled" || error.name === "AbortError");

export function historyEpoch(response: HistorySource, expected: string | null, initialized = false): string | null {
  if (response.historyEpoch === undefined) return expected;
  if (typeof response.historyEpoch !== "string" || !response.historyEpoch || response.historyEpoch.length > 256) {
    throw new Error("Invalid history source identity");
  }
  if (expected && expected !== response.historyEpoch || !expected && initialized) {
    throw Object.assign(new Error("Copilot history changed"), { code: "history_changed" });
  }
  return response.historyEpoch;
}

export function timelinePage(
  page: unknown, session: Pick<Session, "id" | "adapter" | "generation">, epoch: string | null,
  onEntry?: (entry: TimelinePage["events"][number]) => void,
): TimelinePage {
  if (!validObject(page) || !Array.isArray(page.events) || typeof page.hasMore !== "boolean" ||
      typeof page.hasEarlier !== "boolean" || !Number.isSafeInteger(page.cursor)) throw new Error("Invalid timeline response");
  historyEpoch(page, epoch);
  const validated = page as TimelinePage;
  let previous = 0;
  for (const entry of validated.events) {
    if (!validObject(entry) || typeof entry.sequence !== "number" || !Number.isSafeInteger(entry.sequence) ||
        entry.sequence <= previous || !validObject(entry.event) || entry.event.sessionId !== session.id ||
        !validObject(entry.event.data) || typeof entry.event.id !== "string" || typeof entry.event.type !== "string" ||
        (!isNativeAdapter(session.adapter) && entry.event.generation !== session.generation)) throw new Error("Invalid timeline event");
    previous = entry.sequence;
    onEntry?.(entry);
  }
  if (validated.scanBefore !== undefined && (!Number.isSafeInteger(validated.scanBefore) || validated.scanBefore < 0 ||
      validated.oldestCursor !== null && validated.scanBefore > validated.oldestCursor)) throw new Error("Invalid scanned history boundary");
  return validated;
}

export function userPage(page: unknown, session: Session, epoch: string | null): UserPage {
  if (!validObject(page) || !Array.isArray(page.messages) || typeof page.hasMore !== "boolean" || !Number.isSafeInteger(page.cursor)) {
    throw new Error("Invalid user-message index");
  }
  historyEpoch(page, epoch);
  const validated = page as UserPage;
  if (validated.messages.length === 0) return validated;
  const messages: UserPage["messages"][number][] = [];
  for (const item of validated.messages) {
    if (!validObject(item) || !Number.isSafeInteger(item.sequence) || item.sessionId !== session.id || typeof item.preview !== "string") {
      throw new Error("Invalid user-message entry");
    }
    messages.push({ ...item, key: `user:${item.id}`, revision: item.id });
  }
  return { ...validated, messages };
}

export function messageDetail(result: MessageDetail | null, id: string, session: Session, epoch: string | null): MessageDetail & { sequence: number } {
  if (!result?.event || !validObject(result.event.data) || result.event.id !== id || result.event.sessionId !== session.id ||
      !Number.isSafeInteger(result.sequence) || result.sequence! <= 0 ||
      !isNativeAdapter(session.adapter) && result.event.generation !== session.generation) throw new Error("Invalid message detail response");
  historyEpoch(result, epoch);
  return { ...result, sequence: result.sequence! };
}
