import type { UserMessageItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import { bootstrapUserBoundary } from "./bootstrap-data.ts";
import { userPage } from "./history-validation.ts";
import { NAVIGATION_PAGE_SIZE, userIndexAt, type NavigationEntry, type UserOverview, type UserWindow } from "./navigation-model.ts";
import { MAX_NAVIGATION_ENTRIES } from "./navigation-window.ts";
import type { Direction } from "./state.ts";
import type { UserPage } from "./types.ts";

// Until the ordinal index finishes, page backwards by native sequence, not by an estimated ordinal.
export class RecentQuestions {
  entries: UserMessageItem[] | null = null;
  private before: number | null | undefined;
  private after?: number;
  private read: AbortController | null = null;
  private tail?: UserMessageItem;
  private dropped = 0;
  private emptySlices = 0;
  private source?: { id: string; generation: string; epoch: string };
  private reverse?: {
    direction: Direction; rows: UserMessageItem[]; before?: number | null; after?: number; dropped: number;
  };

  scrollIntent() { this.emptySlices = 0; }

  reset() {
    this.read?.abort();
    this.read = null;
    this.entries = null;
    this.before = undefined;
    this.tail = undefined;
    this.after = undefined;
    this.dropped = 0;
    this.emptySlices = 0;
    this.source = undefined;
    this.reverse = undefined;
  }

  // Consecutive full windows share all but one page. Keep the previous one with its exact scan cursors.
  private remember(rows: UserMessageItem[], direction: Direction) {
    this.reverse = rows.length === MAX_NAVIGATION_ENTRIES
      ? { direction, rows, before: this.before, after: this.after, dropped: this.dropped } : undefined;
  }

  private prepend(earlier: UserMessageItem[], rows: UserMessageItem[], before: number | null | undefined) {
    if (earlier.length) this.remember(rows, "newer");
    this.before = before;
    this.after = undefined;
    if (!earlier.length) { this.entries = rows; this.emptySlices++; return; }
    this.emptySlices = 0;
    const merged = earlier.concat(rows);
    if (merged.length > MAX_NAVIGATION_ENTRIES) {
      this.dropped += merged.length - MAX_NAVIGATION_ENTRIES;
      merged.length = MAX_NAVIGATION_ENTRIES;
    }
    this.entries = merged;
  }

  private append(rows: UserMessageItem[], messages: UserMessageItem[], cursor: number) {
    if (messages.length) this.remember(rows, "older");
    this.after = cursor;
    if (!messages.length) { this.emptySlices++; return; }
    this.emptySlices = 0;
    this.dropped -= messages.length;
    this.entries = rows.slice(Math.max(0, rows.length + messages.length - MAX_NAVIGATION_ENTRIES)).concat(messages);
    if (this.entries[0]?.sequence !== rows[0]?.sequence) this.before = this.entries[0]?.sequence;
  }

  async load(t: TimelineController, direction: Direction): Promise<boolean> {
    const session = t.session, epoch = t.historyEpoch;
    if (!session || !epoch) return false;
    const source = this.source ??= { id: session.id, generation: session.generation, epoch };
    const stale = () => t.visible === false || t.sourcePending || t.sourceUnavailable ||
      t.historyEpoch !== source.epoch || t.session?.id !== source.id || t.session.generation !== source.generation;
    if (stale()) { this.reset(); return false; }
    const rows = this.entries ?? t.userList.items, first = rows[0]?.sequence;
    const older = direction === "older";
    const before = this.before === undefined ? first ?? (t.usersEarlier ? t.userCursor + 1 : null) : this.before;
    const edge = older ? rows[0] : rows.at(-1);
    const requested = older ? before : this.after ?? edge?.sequence;
    const limit = older ? NAVIGATION_PAGE_SIZE : Math.min(NAVIGATION_PAGE_SIZE, this.dropped);
    if (this.read || this.emptySlices >= 4 || !requested || !limit) return false;
    const reverse = this.reverse;
    if (reverse?.direction === direction) {
      this.remember(rows, older ? "newer" : "older");
      this.entries = reverse.rows;
      this.before = reverse.before;
      this.after = reverse.after;
      this.dropped = reverse.dropped;
      this.emptySlices = 0;
      return true;
    }
    const cached = t.users.entries;
    const index = userIndexAt(cached, requested);
    const aligned = edge?.sequence === requested && cached[index]?.sequence === requested && cached[index].id === edge.id;
    if (older && aligned) {
      if (!this.entries && index + rows.length === cached.length && rows.every((row, i) => row.id === cached[index + i].id)) {
        this.tail = rows.at(-1);
      }
      if (index > 0) {
        const earlier = cached.slice(Math.max(0, index - limit), index);
        this.prepend(earlier, rows, earlier[0].sequence);
        return true;
      }
      if (!t.usersEarlier) return false;
    } else if (!older && aligned && index + limit < cached.length) {
      const newer = cached.slice(index + 1, index + 1 + limit);
      this.append(rows, newer, newer.at(-1)!.sequence);
      return true;
    }
    const atStart = aligned && index === 0 || !rows.length && !cached.length && this.before === undefined;
    const cursor = older && atStart ? bootstrapUserBoundary(t) ?? requested : requested;
    if (older && cursor <= 1) return false;
    const controller = new AbortController();
    this.read = controller;
    const signal = t.signal(controller.signal);
    try {
      const response = await t.request<UserPage>(t.path(`user-messages?${older ? "before" : "after"}=${cursor}&limit=${limit}`, epoch), { signal });
      if (signal.aborted || stale()) return false;
      const page = userPage(response, session, epoch);
      const messages = page.messages;
      const next = older ? page.scanBefore ?? messages[0]?.sequence : page.cursor;
      if (typeof page.hasEarlier !== "boolean" || messages.length > limit ||
          messages.some((row, i) => row.sequence < 1 || (older ? row.sequence >= cursor : row.sequence <= cursor) ||
            i > 0 && row.sequence <= messages[i - 1].sequence) ||
          older && page.hasEarlier && (next === undefined || !Number.isSafeInteger(next) || next < 1 || next >= cursor || next > (messages[0]?.sequence ?? cursor)) ||
          !older && (page.cursor <= cursor || page.cursor < (messages.at(-1)?.sequence ?? cursor) || !page.hasMore && messages.length < this.dropped)) {
        throw new Error("Recent question pagination did not advance");
      }
      if (older) {
        if (!rows.length && messages.length) this.tail = messages.at(-1);
        this.prepend(messages, rows, page.hasEarlier ? next : null);
      } else {
        this.append(rows, messages, page.cursor);
      }
      return true;
    } catch (error) {
      if (signal.aborted || stale()) return false;
      throw error;
    } finally { if (this.read === controller) this.read = null; }
  }

  indexed(overview: UserOverview & { window?: UserWindow; historyEpoch?: string }): UserWindow | null {
    const rows = this.entries, tail = this.tail;
    if (!rows?.length || !tail || overview.complete === false || overview.window?.complete === false ||
        overview.historyEpoch !== undefined && overview.historyEpoch !== this.source?.epoch) return null;
    const matchesTail = (row: NavigationEntry) => row.id === tail.id && row.sequence === tail.sequence && row.sessionId === tail.sessionId;
    const boundary = overview.window?.entries.find(matchesTail) ?? overview.samples.find(matchesTail);
    if (!boundary || rows.length + this.dropped > boundary.ordinal) return null;
    const end = boundary.ordinal - this.dropped, offset = end - rows.length;
    if (overview.samples.some(sample => sample.ordinal > offset && sample.ordinal <= end &&
        rows[sample.ordinal - offset - 1]?.id !== sample.id)) return null;
    const entries: NavigationEntry[] = [];
    for (const row of rows) {
      if (!row.timestamp || !row.generation) return null;
      entries.push({ ...row, timestamp: row.timestamp, generation: row.generation, ordinal: offset + entries.length + 1 });
    }
    return { entries, offset, total: overview.total, matched: overview.total, highWatermark: overview.highWatermark,
      hasMore: end < overview.total };
  }
}
