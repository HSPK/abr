import type { UserMessageItem } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import { bootstrapUserBoundary } from "./bootstrap-data.ts";
import { userPage } from "./history-validation.ts";
import { NAVIGATION_PAGE_SIZE, userIndexAt, type NavigationEntry, type UserOverview, type UserWindow } from "./navigation-model.ts";
import { MAX_NAVIGATION_ENTRIES } from "./navigation-window.ts";
import type { Direction } from "./state.ts";
import type { UserPage } from "./types.ts";

type CachedRange = { users: TimelineController["users"]; version: number; start: number };

function tailEntry(entries: NavigationEntry[], tail: UserMessageItem) {
  const row = entries[userIndexAt(entries, tail.sequence)];
  return row?.sequence === tail.sequence && row.id === tail.id && row.sessionId === tail.sessionId ? row : undefined;
}

// Until the ordinal index finishes, page backwards by native sequence, not by an estimated ordinal.
export class RecentQuestions {
  entries: UserMessageItem[] | null = null;
  private range?: CachedRange;
  private before: number | null | undefined;
  private after?: number;
  private read: AbortController | null = null;
  private tail?: UserMessageItem;
  private dropped = 0;
  private emptySlices = 0;
  private source?: { id: string; generation: string; epoch: string };
  private reverse?: {
    direction: Direction; rows: UserMessageItem[]; before?: number | null; after?: number; dropped: number; range?: CachedRange;
  };

  scrollIntent() { this.emptySlices = 0; }

  reset() {
    this.read?.abort();
    this.read = null;
    this.entries = null;
    this.range = undefined;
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
      ? { direction, rows, before: this.before, after: this.after, dropped: this.dropped, range: this.range } : undefined;
    this.range = undefined;
  }

  private move(rows: UserMessageItem[], entries: UserMessageItem[], count: number, older: boolean, cursor: number | null | undefined) {
    if (count) {
      this.remember(rows, older ? "newer" : "older");
      this.emptySlices = 0;
    } else this.emptySlices++;
    this.entries = entries;
    if (older) {
      this.before = cursor;
      this.after = undefined;
      this.dropped += rows.length + count - entries.length;
    } else {
      this.after = cursor ?? undefined;
      this.dropped -= count;
      if (entries[0]?.sequence !== rows[0]?.sequence) this.before = entries[0]?.sequence;
    }
  }

  private merge(rows: UserMessageItem[], messages: UserMessageItem[], older: boolean, cursor: number | null | undefined) {
    let entries = rows;
    if (messages.length && older) {
      entries = rows.length ? messages.concat(rows) : messages;
      if (entries.length > MAX_NAVIGATION_ENTRIES) entries.length = MAX_NAVIGATION_ENTRIES;
    } else if (messages.length) {
      entries = rows.slice(Math.max(0, rows.length + messages.length - MAX_NAVIGATION_ENTRIES)).concat(messages);
    }
    this.move(rows, entries, messages.length, older, cursor);
  }

  private matchesTail(rows: UserMessageItem[], cached: readonly UserMessageItem[], start: number) {
    // Matching IDs establish the anchor; only identical objects can replace the rendered rows.
    let exact = true;
    for (let i = 0; i < rows.length; i++) {
      const entry = cached[start + i];
      if (rows[i] === entry) continue;
      if (rows[i].id !== entry.id) return false;
      exact = false;
    }
    this.tail = rows.at(-1);
    return exact;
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
      this.range = reverse.range;
      this.before = reverse.before;
      this.after = reverse.after;
      this.dropped = reverse.dropped;
      this.emptySlices = 0;
      return true;
    }
    const users = t.users, cached = users.entries;
    // Only an exact slice of this OrderedWindow revision can be extended without copying the overlap twice.
    const start = this.range?.users === users && this.range.version === users.version ? this.range.start : undefined;
    const index = edge?.sequence !== requested ? -1 : start === undefined ? userIndexAt(cached, requested)
      : older ? start : start + rows.length - 1;
    const aligned = edge?.sequence === requested && cached[index]?.sequence === requested && cached[index].id === edge.id;
    if (aligned) {
      const count = older ? Math.min(index, limit) : index + limit < cached.length ? limit : 0;
      const exact = start !== undefined || older && !this.entries && index + rows.length === cached.length &&
        this.matchesTail(rows, cached, index);
      if (count) {
        const cursor = cached[older ? index - count : index + count].sequence;
        if (exact) {
          const length = Math.min(MAX_NAVIGATION_ENTRIES, rows.length + count);
          const from = older ? index - count : index + count + 1 - length;
          this.move(rows, cached.slice(from, from + length), count, older, cursor);
          if (Number.isSafeInteger(users.version)) this.range = { users, version: users.version, start: from };
        } else {
          const from = older ? index - count : index + 1;
          this.merge(rows, cached.slice(from, from + count), older, cursor);
        }
        return true;
      }
      if (older && !t.usersEarlier) return false;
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
      if (older && !rows.length && messages.length) this.tail = messages.at(-1);
      this.merge(rows, messages, older, older && !page.hasEarlier ? null : next);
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
    const boundary = (overview.window && tailEntry(overview.window.entries, tail)) ?? tailEntry(overview.samples, tail);
    if (!boundary || rows.length + this.dropped > boundary.ordinal) return null;
    const end = boundary.ordinal - this.dropped, offset = end - rows.length;
    for (let i = overview.samples.length - 1; i >= 0; i--) {
      const sample = overview.samples[i];
      if (sample.ordinal <= offset) break;
      if (sample.ordinal <= end && rows[sample.ordinal - offset - 1]?.id !== sample.id) return null;
    }
    const entries: NavigationEntry[] = [];
    for (const { sequence, id, sessionId, generation, timestamp, preview, imageIndices } of rows) {
      if (!timestamp || !generation) return null;
      entries.push({ sequence, id, sessionId, generation, timestamp, preview, imageIndices, ordinal: offset + entries.length + 1 });
    }
    return { entries, offset, total: overview.total, matched: overview.total, highWatermark: overview.highWatermark,
      hasMore: end < overview.total };
  }
}
