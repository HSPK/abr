import type { UserMessageItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import { userPage } from "./history-validation.ts";
import { NAVIGATION_PAGE_SIZE, type UserOverview, type UserWindow } from "./navigation-model.ts";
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
  }

  private prepend(earlier: UserMessageItem[], rows: readonly UserMessageItem[]) {
    const merged = [...earlier, ...rows];
    this.entries = merged.slice(0, MAX_NAVIGATION_ENTRIES);
    this.dropped += merged.length - this.entries.length;
    this.after = undefined;
  }

  async load(t: TimelineController, direction: Direction): Promise<boolean> {
    const rows = this.entries ?? t.userList.items, first = rows[0]?.sequence;
    const older = direction === "older";
    const before = this.before === undefined ? first ?? (t.usersEarlier ? t.userCursor + 1 : null) : this.before;
    const cursor = older ? before : this.after ?? rows.at(-1)?.sequence;
    const limit = older ? NAVIGATION_PAGE_SIZE : Math.min(NAVIGATION_PAGE_SIZE, this.dropped);
    if (this.read || this.emptySlices >= 4 || !cursor || older && cursor <= 1 || !limit || !t.session || !t.historyEpoch) return false;
    const cached = t.users.entries;
    const start = cached.findIndex(row => row.sequence === first);
    if (!this.entries && start >= 0 && start + rows.length === cached.length && rows.every((row, i) => row.id === cached[start + i].id)) {
      this.tail = rows.at(-1);
    }
    if (older && start > 0 && cursor === first) {
      const earlier = cached.slice(Math.max(0, start - limit), start);
      this.prepend(earlier, rows);
      this.before = earlier[0].sequence;
      return true;
    }
    const session = t.session, epoch = t.historyEpoch;
    const controller = new AbortController();
    this.read = controller;
    const signal = t.signal(controller.signal);
    try {
      const response = await t.request<UserPage>(t.path(`user-messages?${older ? "before" : "after"}=${cursor}&limit=${limit}`, epoch), { signal });
      if (signal.aborted) return false;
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
        this.before = page.hasEarlier ? next : null;
        if (!rows.length && messages.length) this.tail = messages.at(-1);
        this.prepend(messages, rows);
      } else {
        this.after = page.cursor;
        this.dropped -= messages.length;
        this.entries = [...rows, ...messages].slice(-MAX_NAVIGATION_ENTRIES);
        if (this.entries[0]?.sequence !== first) this.before = this.entries[0]?.sequence;
      }
      this.emptySlices = messages.length ? 0 : this.emptySlices + 1;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    } finally { if (this.read === controller) this.read = null; }
  }

  indexed(overview: UserOverview & { window?: UserWindow }): UserWindow | null {
    const rows = this.entries, tail = this.tail;
    if (!rows?.length || !tail) return null;
    const boundary = (overview.window?.entries ?? []).concat(overview.samples).find(row => row.id === tail.id && row.sequence === tail.sequence);
    if (!boundary || rows.length + this.dropped > boundary.ordinal) return null;
    const end = boundary.ordinal - this.dropped, offset = end - rows.length;
    const entries = rows.flatMap((row, i) => row.timestamp && row.generation
      ? [{ ...row, timestamp: row.timestamp, generation: row.generation, ordinal: offset + i + 1 }] : []);
    if (entries.length !== rows.length || overview.samples.some(sample => sample.ordinal > offset && sample.ordinal <= end &&
        rows[sample.ordinal - offset - 1]?.id !== sample.id)) return null;
    return { entries, offset, total: overview.total, matched: overview.total, highWatermark: overview.highWatermark,
      hasMore: end < overview.total };
  }
}
