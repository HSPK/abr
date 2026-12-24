import { randomUUID } from "node:crypto";
import { NativePageEvent } from "../history/event-public.js";
import { HISTORY_REPLY_BUDGET, HistorySourceError, type HistoryQuery, type HistoryReply } from "../history/history-source.js";
import { PageCollector, searchCollector } from "../history/native-history.js";
import { UserNavigationCollector } from "../history/user-navigation.js";
import type { Session } from "../protocol.js";
import type { HistoryPage, StoredEvent, UserMessagesPage } from "../storage/store.js";
import { readImage, segment, segmentEvent, toolDetails } from "./details.js";
import { itemKey, projectItem, type Item } from "./items.js";
import { CodexPages, type Anchor, type Page, type Row } from "./pages.js";
import { fields, identifier, type CodexReader, type Fields } from "./rpc.js";

type Detail = Extract<HistoryQuery, { operation: "event" | "tool-details" | "image" }>;
const budget = HISTORY_REPLY_BUDGET - 4096;
const streamLimit = segment + 512;

class SearchHit extends NativePageEvent {
  constructor(row: StoredEvent, private readonly snippet: string) { super(row.event); }
  override get publicText() { return this.snippet; }
  override searchText() { return this.snippet.toLocaleLowerCase(); }
}

// Match a suffix of the snapshot to whole leading deltas only. A partial word
// match is not evidence of a replay. Prefix links keep repeated text linear.
function overlapLength(snapshot: string, live: string, boundaries: Uint8Array) {
  const length = Math.min(snapshot.length, live.length);
  const links = new Uint32Array(length + 1);
  let matched = 0;
  for (let i = 1; i < length; i++) {
    while (matched && live[matched] !== live[i]) matched = links[matched]!;
    if (live[matched] === live[i]) matched++;
    links[i + 1] = matched;
  }
  matched = 0;
  for (let i = snapshot.length - length; i < snapshot.length; i++) {
    while (matched && live[matched] !== snapshot[i]) matched = links[matched]!;
    if (live[matched] === snapshot[i]) matched++;
  }
  while (matched && !boundaries[matched]) matched = links[matched]!;
  return matched;
}

function changed(): never {
  throw new HistorySourceError("Codex history changed; reset cursors", 409, "history_changed");
}

// Codex pages backwards using opaque cursors. Keep only the bounded head, live replacements
// and cursor positions; older pages are always read from the App Server.
export class CodexHistory {
  private epoch = randomUUID();
  private head: Promise<void> | undefined;
  private readonly rows = new Map<string, Row>();
  private readonly anchors: Anchor[] = [];
  private watermark = 0;
  private bytes = 0;
  private stream: { key: string; text: string; length: number; time: number; boundaries: Uint8Array } | undefined;

  constructor(private readonly rpc: CodexReader, private readonly session: Session, private readonly paginated: boolean,
    private readonly secrets: string[], private readonly canReadTools = async () => false) {}

  private reset() {
    this.epoch = randomUUID();
    this.head = undefined;
    this.rows.clear();
    this.anchors.length = 0;
    this.watermark = this.bytes = 0;
    this.stream = undefined;
  }

  private put(item: Item, sequence?: number) {
    const previous = this.rows.get(item.id);
    if (previous && item.type === previous.item.type && item.data.content === previous.item.data.content &&
        item.data.fullContentLength === previous.item.data.fullContentLength &&
        item.digest === previous.item.digest && item.data.success === previous.item.data.success) return;
    if (previous) this.bytes -= JSON.stringify(previous.item).length;
    const revision = sequence ?? ++this.watermark;
    this.rows.set(item.id, { item, sequence: previous?.sequence ?? revision, revision });
    this.bytes += JSON.stringify(item).length;
  }

  notify(method: string, params: Fields): boolean {
    if (method === "thread/reverted" || method === "thread/compacted") {
      this.reset();
      return true;
    }
    if (method === "turn/completed" || method === "turn/started") {
      this.stream = undefined;
      return true;
    }
    const turn = params.turnId;
    if (!identifier(turn)) return false;
    let item: Item | undefined;
    if (method === "item/agentMessage/delta" && identifier(params.itemId) && typeof params.delta === "string") {
      const key = itemKey(turn, params.itemId);
      if (this.stream?.key !== key) {
        const data = this.rows.get(key)?.item.data;
        const text = String(data?.content ?? "");
        this.stream = { key, text, length: Number(data?.fullContentLength ?? text.length), time: Date.now(),
          boundaries: new Uint8Array(streamLimit + 1) };
      }
      this.stream.length += params.delta.length;
      if (this.stream.length <= streamLimit) this.stream.boundaries[this.stream.length] = 1;
      this.stream.text = (this.stream.text + params.delta).slice(0, streamLimit);
      item = projectItem(turn, { type: "agentMessage", id: params.itemId, text: this.stream.text }, this.stream.time, this.secrets);
      if (item && this.stream.length > this.stream.text.length) {
        item.data.contentTruncated = true;
        item.data.fullContentLength = this.stream.length;
      }
    } else if (method === "item/started" || method === "item/completed") {
      const raw = fields(params.item);
      if (raw.type === "agentMessage") this.stream = undefined;
      item = projectItem(turn, raw, params.completedAtMs ?? params.startedAtMs ?? Date.now(), this.secrets, method === "item/started");
    }
    if (!item) return false;
    if (this.rows.size >= 512 || this.bytes > 512 * 1024) this.reset();
    this.put(item);
    return true;
  }

  private async fetch(position?: string, capture?: (item: Item, raw: Fields) => void, requested?: number): Promise<Page> {
    const threadId = this.session.nativeSessionId;
    const limit = Math.min(this.paginated ? 32 : 4, requested ?? Infinity);
    // A single legacy turn can contain many tools. Resume within the bounded
    // native frame rather than rejecting it or caching an entire turn.
    const [cursor, resumeTurn, resumeIndex, resumeId]: [string?, string?, number?, string?] =
      position ? JSON.parse(position) : [];
    const page = this.paginated
      ? await this.rpc.call("thread/items/list", { threadId, cursor, limit, sortDirection: "desc", deferImages: true })
      : await this.rpc.call("thread/turns/list", { threadId, cursor, limit, sortDirection: "desc", itemsView: "full" });
    const { data, nextCursor } = page;
    if (!Array.isArray(data) || data.length > limit ||
        nextCursor != null && (typeof nextCursor !== "string" || nextCursor.length > 4096 ||
          !nextCursor || nextCursor === cursor)) throw new HistorySourceError("Invalid Codex page", 502);
    const items: Item[] = [];
    let bytes = 0;
    let seeking = resumeTurn !== undefined;
    for (const entry of data.map(fields)) {
      const turn = this.paginated ? entry.turnId : entry.id;
      const raw = this.paginated ? [entry.item] : entry.items;
      if (!identifier(turn) || !Array.isArray(raw)) throw new HistorySourceError("Invalid Codex turn", 502);
      const time = entry.startedAtMs ?? (typeof entry.startedAt === "number" ? entry.startedAt * 1000 : undefined);
      if (seeking && (turn !== resumeTurn || this.paginated && fields(entry.item).id !== resumeId)) continue;
      const first = seeking ? resumeIndex! : raw.length - 1;
      if (seeking && fields(raw[first]).id !== resumeId) changed();
      seeking = false;
      for (let i = first; i >= 0; i--) {
        const value = raw[i];
        const item = projectItem(turn, fields(value), time, this.secrets);
        if (!item) continue;
        const size = JSON.stringify(item).length;
        if (items.length && (items.length >= 512 || bytes + size > 512 * 1024)) {
          return { items, cursor: JSON.stringify([cursor, turn, i, item.sourceId]), bytes };
        }
        bytes += size;
        capture?.(item, fields(value));
        items.push(item);
      }
    }
    if (seeking) changed();
    return { items, cursor: nextCursor ? JSON.stringify([nextCursor]) : null, bytes };
  }

  private async bootstrap(epoch: string, limit?: number) {
    const page = await this.fetch(undefined, undefined, limit);
    if (epoch !== this.epoch) changed();
    const live = [...this.rows.values()];
    this.rows.clear();
    this.bytes = 0;
    // Reserve numeric space below a partial head without pretending to know the native total.
    this.watermark = page.cursor ? 2 ** 40 : page.items.length;
    let before = this.watermark + 1;
    for (const item of page.items) this.put(item, --before);
    if (page.cursor) this.anchors.push({ cursor: page.cursor, before });
    // Notifications may have arrived before the first read, including older, already
    // persisted pages. Only the suffix after the last overlap can extend this head.
    const overlap = live.findLastIndex(row => this.rows.has(row.item.id));
    for (const [index, row] of live.entries()) {
      const native = this.rows.get(row.item.id)?.item;
      if (native && this.stream?.key === row.item.id && typeof native.data.content === "string") {
        // A mid-turn join can see only the suffix before the first snapshot arrives.
        // Codex may already have persisted that suffix, or still be one delta behind.
        const prefix = native.data.content;
        const { text } = this.stream;
        if (prefix.endsWith(text) || native.data.contentTruncated) {
          this.stream.text = prefix;
          this.stream.length = Number(native.data.fullContentLength ?? prefix.length);
          continue;
        }
        if (!text.startsWith(prefix)) {
          const overlap = overlapLength(prefix, text, this.stream.boundaries);
          this.stream.length += prefix.length - overlap;
          this.stream.text = (prefix + text.slice(overlap)).slice(0, streamLimit);
          const merged = projectItem(String(row.item.data.turnId), { type: "agentMessage", id: row.item.data.messageId,
            text: this.stream.text }, this.stream.time, this.secrets);
          if (merged) {
            if (merged.data.contentTruncated) merged.data.fullContentLength = this.stream.length;
            this.put(merged);
          }
          continue;
        }
      }
      if (index > overlap || this.rows.has(row.item.id)) this.put(row.item);
    }
  }

  private stored({ item, sequence, revision }: Row, epoch: string): StoredEvent {
    const { type, timestamp, data } = item;
    const id = item.digest ? `${item.id}-${item.digest.slice(0, 32)}` : item.id;
    return { sequence, event: { sessionId: this.session.id, generation: `native:${epoch}`, type, timestamp, data,
      id: revision === sequence ? id : `${id}-${revision}` } };
  }

  private anchor(before?: number) {
    let start = this.anchors[0];
    if (before !== undefined && start) {
      for (const next of this.anchors) if (next.before >= before && next.before < start.before) start = next;
    }
    return start;
  }

  private remember(next: Anchor | undefined) {
    if (!next || this.anchors.some(a => a.cursor === next.cursor)) return;
    if (this.anchors.length === 512) this.anchors.splice(1, 1);
    this.anchors.push(next);
  }

  private async rawItem(found: Row, epoch: string, position?: string) {
    const { item } = found;
    let raw: Fields | undefined;
    if (this.paginated) {
      const result = await this.rpc.call("thread/items/read", { threadId: this.session.nativeSessionId,
        turnId: item.data.turnId, itemIds: [item.sourceId], deferImages: true });
      const entry = fields(Array.isArray(result.data) && result.data.length === 1 && result.data[0]);
      if (entry.turnId === item.data.turnId && fields(entry.item).id === item.sourceId) raw = fields(entry.item);
    } else {
      const capture = (candidate: Item, value: Fields) => { if (candidate.id === item.id) raw = value; };
      const scan = new CodexPages(cursor => this.fetch(cursor, capture));
      const page = await this.fetch(position, capture);
      let next = page.cursor;
      while (!raw && next) {
        if (epoch !== this.epoch) changed();
        const batch = await scan.descend({ cursor: next, before: 0 });
        next = batch.page.cursor;
      }
    }
    if (epoch !== this.epoch) changed();
    if (!raw) throw new HistorySourceError("Codex has not persisted this item", 409);
    const current = this.rows.get(item.id);
    if (raw.type !== item.sourceType || current && current !== found) changed();
    return raw;
  }

  private async searchProjection(entry: Row, stored: StoredEvent, projection: NativePageEvent, q: string, epoch: string) {
    if (!q || !entry.item.data.contentTruncated || projection.searchText().includes(q)) return projection;
    const raw = await this.rawItem(entry, epoch, entry.position);
    // Search sanitized segments and keep only enough overlap to find a hit
    // spanning a boundary. The result still carries the original compact event.
    let suffix = "";
    for (let offset = 0; offset < Number(entry.item.data.fullContentLength); offset += segment) {
      const data = segmentEvent(stored, entry.item, raw, offset, this.secrets).event.data;
      const text = suffix + data.content;
      const match = text.toLocaleLowerCase().indexOf(q);
      if (match >= 0) return new SearchHit(stored, text.slice(Math.max(0, match - 80), match + q.length + 240));
      suffix = text.slice(-q.length - 80);
    }
    return projection;
  }

  private async detail(query: Detail, epoch: string) {
    const sequence = "sequence" in query ? query.sequence : undefined;
    const matches = (row: Row) => (sequence === undefined || sequence === row.sequence) &&
      (query.eventId === undefined || query.eventId === this.stored(row, epoch).event.id) &&
      (query.operation !== "tool-details" || row.item.data.toolCallId === query.toolCallId && !query.agentId);
    let found = Array.from(this.rows.values()).find(matches);
    let position: string | undefined;
    let anchor = this.anchor(sequence === undefined ? undefined : sequence + 1);
    const scan = new CodexPages(cursor => this.fetch(cursor));
    while (!found && anchor) {
      position = anchor.cursor;
      const { page, next } = await scan.descend(anchor);
      if (epoch !== this.epoch) changed();
      let pos = anchor.before;
      for (const item of page.items) {
        const row = { item, sequence: --pos, revision: pos };
        if (matches(row)) { found = row; break; }
      }
      if (sequence !== undefined && pos <= sequence) break;
      this.remember(next);
      anchor = next;
    }
    if (!found) {
      if (query.operation === "tool-details") return { status: "missing", tool: null } as const;
      throw new HistorySourceError("Codex event not found", 404);
    }
    const { item } = found;
    const stored = this.stored(found, epoch);
    if (query.operation === "event" && !item.data.contentTruncated && query.offset === undefined) return stored;
    const raw = await this.rawItem(found, epoch, position);
    if (query.operation === "event") return segmentEvent(stored, item, raw, query.offset ?? 0, this.secrets);
    if (query.operation === "image") return readImage(this.rpc, this.session.nativeSessionId, item, raw, query.index, query.offset ?? 0);
    return toolDetails(item, raw, this.secrets);
  }

  async read(query: HistoryQuery): Promise<HistoryReply> {
    const epoch = this.epoch;
    if (query.historyEpoch !== undefined && query.historyEpoch !== epoch) changed();
    if (query.operation === "event" && query.offset !== undefined && (!query.sequence || !query.historyEpoch)) changed();
    if (query.operation === "tool-details" && !await this.canReadTools()) return { historyEpoch: epoch,
      data: { status: "unavailable", tool: null, error: "Tool detail access is disabled" } };
    const initial = query.operation === "history" && query.options.tail && !query.options.before ? query.options.limit : undefined;
    this.head ??= this.bootstrap(epoch, initial).catch(error => {
      if (epoch === this.epoch) this.head = undefined;
      throw error;
    });
    await this.head;
    if (epoch !== this.epoch) changed();
    if (query.operation === "event" || query.operation === "image" || query.operation === "tool-details") {
      const data = await this.detail(query, epoch);
      if (epoch !== this.epoch) changed();
      return { historyEpoch: epoch, data };
    }
    const options = "options" in query ? query.options : {};
    const q = "q" in options ? options.q?.trim().toLocaleLowerCase() ?? "" : "";
    const before = "before" in options ? options.before : undefined;
    const after = query.operation === "sync" ? Math.min(query.options.after, query.options.usersAfter,
      query.options.q ? query.options.searchAfter ?? 0 : Infinity) : "after" in options ? options.after : undefined;
    const tail = "tail" in options && options.tail || query.operation === "search" && after === undefined;
    const navigation = query.operation === "user-overview" || query.operation === "user-window";
    const rows = [...this.rows.values()].sort((a, b) => a.sequence - b.sequence);
    const watermark = this.watermark;
    const target = before ?? (after ? after + 1 : undefined);
    let anchor = this.anchor(before);
    const limit = "limit" in options ? options.limit ?? 100 : 100;
    const pages = new CodexPages(cursor => this.fetch(cursor));
    const eligible = (row: Row) => {
      if (before !== undefined && row.sequence >= before) return false;
      if ("snapshot" in options && options.snapshot !== undefined && row.sequence > options.snapshot) return false;
      const type = row.item.type;
      if (query.operation === "user-messages" || "view" in options && options.view === "user") return type === "user.message";
      if (query.operation === "search") return String(row.item.data.content ?? row.item.data.toolName ?? "")
        .toLocaleLowerCase().includes(query.options.q.toLocaleLowerCase());
      if ("view" in options && options.view === "conversation") return !type.startsWith("tool.");
      if ("view" in options && options.view === "activity") return type.startsWith("tool.");
      return true;
    };
    let count = rows.filter(eligible).length;
    while (anchor) {
      if (!navigation && (target === undefined ? tail && count >= limit :
        target >= anchor.before && (before === undefined || count >= limit))) break;
      const { page, next } = await pages.descend(anchor);
      if (epoch !== this.epoch) changed();
      let pos = anchor.before;
      for (const item of page.items) if (eligible({ item, sequence: --pos, revision: pos })) count++;
      this.remember(next);
      anchor = next;
    }
    const earlier = anchor !== undefined;
    async function* ordered() { yield* pages.ascending(); yield* rows; }
    if (query.operation === "user-overview" || query.operation === "user-window") {
      const nav = new UserNavigationCollector(query.operation === "user-window" ? query.options : undefined);
      for await (const row of ordered()) if (row.item.type === "user.message") {
        const stored = this.stored(row, epoch);
        const projection = await this.searchProjection(row, stored, new NativePageEvent(stored.event), q, epoch);
        nav.add(stored, projection.publicText);
      }
      if (epoch !== this.epoch) changed();
      const data = query.operation === "user-window" ? nav.window(watermark) : nav.overview(watermark);
      return { historyEpoch: epoch, data: { ...data, complete: !earlier } };
    }
    const sync = query.operation === "sync" ? query.options : undefined;
    const size = sync ? Math.floor(budget / 3) : budget;
    const collector = query.operation === "search" ? searchCollector(query.options, size) :
      query.operation === "user-messages" ? new PageCollector({ ...query.options, view: "user" }, size, true) :
      new PageCollector(sync ? { ...sync, visible: true, compact: true } : query.options, size);
    const users = sync && new PageCollector({ ...sync, after: sync.usersAfter, view: "user" }, size, true);
    const search = sync?.q && searchCollector({ ...sync, after: sync.searchAfter ?? 0, q: sync.q }, size);
    // A delta advances the live cursor, but replaces the existing timeline slot. Select
    // by revision first so even a one-entry page cannot skip a concurrent completion.
    const replacements = new Map<number, number>();
    const updates: StoredEvent[] = [];
    for await (const entry of ordered()) {
      const row = this.stored(entry, epoch);
      const projection = new NativePageEvent(row.event);
      const searchable = q ? await this.searchProjection(entry, row, projection, q, epoch) : projection;
      const revision = entry.revision;
      if (sync && !sync.tail && entry.sequence >= (rows[0]?.sequence ?? Infinity)) {
        if (revision !== row.sequence) replacements.set(revision, row.sequence);
        updates.push({ ...row, sequence: revision });
      } else collector.add(row, query.operation === "search" ? searchable : projection);
      users?.add(row, projection);
      if (search) search.add(row, searchable);
    }
    if (epoch !== this.epoch) changed();
    const finish = <T extends HistoryPage | UserMessagesPage>(page: T): T => ({
      ...page, highWatermark: Math.min(watermark, "snapshot" in options ? options.snapshot ?? watermark : watermark),
      hasEarlier: earlier || page.hasEarlier,
      ...(earlier && { scanBefore: page.oldestCursor ?? anchor?.before ?? 0 }),
    });
    if (query.operation === "user-messages") return { historyEpoch: epoch, data: finish(collector.userPage()) };
    for (const row of updates.sort((a, b) => a.sequence - b.sequence)) collector.add(row, new NativePageEvent(row.event));
    const events = collector.page();
    if (replacements.size) {
      for (const row of events.events) row.sequence = replacements.get(row.sequence) ?? row.sequence;
      events.events.sort((a, b) => a.sequence - b.sequence);
      events.oldestCursor = events.events[0]?.sequence ?? null;
    }
    return { historyEpoch: epoch, data: users ? { events: finish(events), users: finish(users.userPage()), highWatermark: watermark,
      ...(search && { search: finish(search.page()) }) } : finish(events) };
  }
}
