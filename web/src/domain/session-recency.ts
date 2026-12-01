export type SessionSort = "manual" | "updated";
export type SessionAge = "all" | "recent" | "older";

export const sessionAgeLabels = { all: "Any time", recent: "Last 7 days", older: "Older than 7 days" };
export const weekMs = 7 * 24 * 60 * 60 * 1000;

interface HistoryTime { historyUpdatedAt?: string | undefined }

export function matchesHistoryAge(session: HistoryTime, age: SessionAge, cutoff: number) {
  if (age === "all") return true;
  if (!session.historyUpdatedAt) return false;
  const updated = Date.parse(session.historyUpdatedAt);
  return age === "recent" ? updated >= cutoff : updated < cutoff;
}

export function newestHistoryFirst(a: HistoryTime & { id: string }, b: HistoryTime & { id: string }) {
  const left = a.historyUpdatedAt ? Date.parse(a.historyUpdatedAt) : -Infinity;
  const right = b.historyUpdatedAt ? Date.parse(b.historyUpdatedAt) : -Infinity;
  return (left === right ? 0 : right - left) || a.id.localeCompare(b.id);
}
