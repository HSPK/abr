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

export function sortByHistory<T extends HistoryTime & { id: string }>(rows: T[]) {
  if (rows.length < 2) return rows;
  return rows.map(row => ({ row, time: row.historyUpdatedAt ? Date.parse(row.historyUpdatedAt) : -Infinity }))
    .sort((a, b) => b.time - a.time || a.row.id.localeCompare(b.row.id))
    .map(({ row }) => row);
}
