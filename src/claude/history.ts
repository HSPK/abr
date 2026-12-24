import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { parser, type Token } from "stream-json/parser.js";
import { textRangeSnapshot, textSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { historyImageTypes, imageToken, MAX_HISTORY_IMAGE_TOTAL_BYTES, splitImageText, type MessageImage } from "../../extensions/copilot/message-images.mjs";
import { NativeImageBytes } from "../history/native-image-bytes.js";
import { NativePageEvent } from "../history/event-public.js";
import { HISTORY_REPLY_BUDGET, HistorySourceError, type HistoryQuery, type HistoryReply } from "../history/history-source.js";
import { PageCollector, searchCollector } from "../history/native-history.js";
import { committedEnd, hashPrefix, readBytes } from "../history/native-ranges.js";
import { UserNavigationCollector } from "../history/user-navigation.js";
import type { BridgeEvent, Session } from "../protocol.js";
import type { StoredEvent } from "../storage/store.js";
import { ClaudeToolDetail, ToolPayload } from "./tool-detail.js";
import { ClaudeSearchHit, TextSearch } from "./search.js";
import { CommandProbe, commandWindow, type CommandText } from "./command-text.js";

type Fields = Record<string, string>;
type Block = {
  fields: Fields; length: number; start: number; visible: boolean;
  command?: CommandText;
  input?: ToolPayload; content?: ToolPayload; image?: NativeImageBytes; imageBytes?: number; snippet?: string;
};
const fields = (): Fields => Object.create(null) as Fields;
const segmentSize = 32768;
const overlap = 1024;
type Segment = { eventId: string; index: number; offset: number };

// Keep only direct public fields. Role, block type and session ID can arrive after
// an arbitrarily large image, tool payload or thinking block.
class Records {
  private stack: string[] = [];
  private row = fields();
  private blocks: Block[] = [];
  private key = "";
  private value = "";
  private length = 0;
  private limit = 0;
  private retained = 0;
  private start = 0;
  private visible = false;
  private capture: ToolPayload | undefined;
  private binary: NativeImageBytes | undefined;
  private padding = "";
  private images = 0;
  private search: TextSearch | undefined;
  private command: CommandProbe | undefined;

  constructor(private readonly emit: (row: Fields, blocks: Block[]) => void, private readonly segment?: Segment,
    private readonly toolId?: string, private readonly image?: Extract<HistoryQuery, { operation: "image" }>,
    private readonly newSearch?: () => TextSearch) {}

  consume(token: Token) {
    const scope = this.stack.at(-1);
    if (scope === "source" && token.name === "startString" && this.key === "data") {
      const block = this.blocks.at(-1)!;
      this.padding = "";
      if (this.image?.index === this.images) {
        this.binary = block.image = new NativeImageBytes(this.image.offset ?? 0);
        this.binary.consume("", true);
      }
    }
    if (this.toolId && scope === "block") {
      if (token.name === "startKey" || token.name === "endObject") this.capture = undefined;
      const block = this.blocks.at(-1)!;
      if (token.name === "endObject") {
        if (block.fields.id !== this.toolId || block.fields.type !== "tool_use") delete block.input;
        if (block.fields.tool_use_id !== this.toolId || block.fields.type !== "tool_result") delete block.content;
      }
      if (["startObject", "startArray", "startString"].includes(token.name) &&
          (this.key === "input" || this.key === "content")) {
        this.capture = block[this.key] = new ToolPayload();
      }
    }
    this.capture?.consume(token);
    switch (token.name) {
      case "startArray":
      case "startObject": {
        if (this.stack.length >= 128) throw new HistorySourceError("Claude record exceeds the nesting budget", 502);
        const object = token.name === "startObject";
        const child = !scope && object ? "row" : scope === "row" && this.key === "message" && object ? "message" :
          scope === "message" && this.key === "content" && !object ? "content" :
          scope === "block" && this.key === "source" && object ? "source" :
          scope === "content" && object ? "block" : "discard";
        if (child === "block") this.addBlock();
        this.stack.push(child);
        this.key = "";
        break;
      }
      case "endObject":
      case "endArray":
        if (scope === "block") {
          const block = this.blocks.at(-1)!;
          if (block.fields.type === "image") this.images++;
          if (!imageType(block)) delete block.image;
        }
        if (this.stack.pop() === "row") {
          this.emit(this.row, this.blocks);
          this.row = fields(); this.blocks = []; this.retained = this.images = 0;
        }
        this.key = "";
        break;
      case "startKey":
      case "startString":
        this.length = 0; this.value = "";
        this.start = 0; this.visible = false;
        this.limit = token.name === "startKey" ? 32 :
          scope === "row" && ["type", "timestamp", "uuid", "sessionId", "agentId", "agent_id"].includes(this.key) ||
          scope === "message" && ["role", "model"].includes(this.key) ||
          scope === "source" && ["type", "media_type"].includes(this.key) ||
          scope === "block" && ["type", "name", "tool_use_id", "id"].includes(this.key) ? 256 :
          scope === "message" && this.key === "content" || scope === "block" && this.key === "text" ? segmentSize + overlap : 0;
        this.search = this.limit > 256 ? this.newSearch?.() : undefined;
        this.command = this.limit > 256 && (scope === "message" || this.blocks.length === 1)
          ? new CommandProbe(overlap / 2) : undefined;
        if (this.limit > 256 && this.segment) {
          if (this.segment.index === (scope === "block" ? this.blocks.length - 1 : 0)) {
            this.start = Math.max(0, this.segment.offset - overlap);
            this.limit += overlap;
          } else this.limit = 1;
        } else if (this.limit > 256 && this.retained >= 128 * 1024) {
          // Preserve later headers and block positions. Read each remaining body
          // from the journal by event ID rather than holding a page per block.
          this.limit = 128;
        }
        break;
      case "stringChunk":
        if (this.command && !this.command.add(token.value)) this.command = undefined;
        if (scope === "source" && this.key === "data") this.padding = (this.padding + token.value.slice(-2)).slice(-2);
        // The ordinary projection already searches the opening segment. Do not
        // let a match in a possible wrapper hide a later hit in the arguments.
        this.search?.add(this.command && this.length < overlap ? token.value.slice(overlap - this.length) : token.value);
        this.binary?.consume(token.value, false);
        if (this.limit && !this.visible && /\S/.test(token.value)) this.visible = true;
        if (this.value.length < this.limit && this.length + token.value.length > this.start) {
          const from = Math.max(0, this.start - this.length);
          this.value += token.value.slice(from, from + this.limit - this.value.length);
        }
        this.length += token.value.length;
        break;
      case "endKey":
        this.key = this.length > 32 ? "" : this.value;
        break;
      case "endString":
        this.binary = undefined;
        if (scope === "source" && this.key === "data") {
          this.blocks.at(-1)!.imageBytes = Math.floor(this.length * 3 / 4) - (this.padding.endsWith("==") ? 2 : this.padding.endsWith("=") ? 1 : 0);
        }
        if (!this.limit) break;
        this.reserve(this.value.length);
        if (scope === "message" && this.key === "content") {
          this.addBlock({ type: "text", text: this.value }, this.length, this.start, this.visible);
        } else if (scope === "source") {
          this.blocks.at(-1)!.fields[`source_${this.key}`] = this.value;
        } else if (scope === "block") {
          const block = this.blocks.at(-1)!;
          block.fields[this.key] = this.value;
          if (this.key === "text") {
            block.length = this.length; block.start = this.start; block.visible = this.visible;
          }
        } else this.row[this.key] = this.value;
        const command = this.command?.finish(this.length);
        if (command) this.blocks.at(-1)!.command = command;
        if (this.search && this.length > Math.min(this.limit, segmentSize)) {
          const snippet = this.search.finish();
          if (snippet) this.blocks.at(-1)!.snippet = snippet;
        }
        break;
      case "trueValue":
        if (scope === "row" && ["isMeta", "isSidechain", "isCompactSummary"].includes(this.key)) this.row.hidden = "yes";
        if (scope === "block" && this.key === "is_error") this.blocks.at(-1)!.fields.failed = "yes";
        break;
    }
  }

  private addBlock(values = fields(), length = 0, start = 0, visible = false) {
    this.reserve(256);
    this.blocks.push({ fields: values, length, start, visible });
  }

  private reserve(weight: number) {
    this.retained += weight;
    if (this.retained > 256 * 1024) throw new HistorySourceError("Claude record exceeds the metadata read budget", 502);
  }
}

function imageType({ fields, imageBytes }: Block) {
  return fields.type === "image" && imageBytes && imageBytes > 0 && imageBytes <= MAX_HISTORY_IMAGE_TOTAL_BYTES && fields.source_type === "base64" &&
    fields.source_media_type && historyImageTypes.includes(fields.source_media_type) ? fields.source_media_type : undefined;
}

function project(row: Fields, blocks: Block[], session: Session, generation: string, secrets: string[],
  emit: (event: BridgeEvent, image?: Block, snippet?: string) => void,
  segment?: Segment, tools?: ClaudeToolDetail) {
  if (row.hidden || row.agentId || row.agent_id || row.sessionId !== session.nativeSessionId || row.role !== row.type ||
      !["user", "assistant"].includes(row.role ?? "") || !row.uuid || row.uuid.length > 100 ||
      !row.timestamp || !Number.isFinite(Date.parse(row.timestamp))) return;
  const base = { generation, sessionId: session.id, timestamp: new Date(row.timestamp).toISOString() };
  const images: MessageImage[] = [];
  let ordinal = 0, unsupported = 0, oversized = 0;
  let selectedImage: Block | undefined;
  if (row.role === "user") for (const block of blocks) {
    if (block.fields.type !== "image") continue;
    const index = ordinal++;
    const mimeType = imageType(block);
    if (!mimeType) {
      if (block.imageBytes && block.imageBytes > MAX_HISTORY_IMAGE_TOTAL_BYTES) oversized++;
      else unsupported++;
      continue;
    }
    if (block.image) selectedImage = block;
    images.push({ index, mimeType, name: `Image ${index + 1}` });
  }
  const imageNotice = [
    unsupported ? `${unsupported} unsupported or missing inline image${unsupported === 1 ? "" : "s"}` : "",
    oversized ? `${oversized} image${oversized === 1 ? "" : "s"} over the ${MAX_HISTORY_IMAGE_TOTAL_BYTES / 1024 / 1024} MiB read budget` : "",
  ].filter(Boolean).join("; ");
  const media = { ...(images.length ? { images } : {}), ...(imageNotice ? { imageNotice } : {}) };
  const imageOwner = ordinal ? blocks.findIndex(block => block.fields.type === "text" && block.visible) : -1;
  if (imageOwner >= 0) {
    const literal = blocks[imageOwner]!.fields.text ?? "";
    const reserved = new Set(splitImageText(literal, images.map(image => image.name))
      .flatMap(part => part.type === "image" ? [part.name] : []));
    for (const image of images) {
      // Native text is literal, not an erga image placeholder.
      if (reserved.has(image.name)) image.name = `${image.name} (${row.uuid})`;
    }
  }
  for (const [i, source] of blocks.entries()) {
    const { fields: block, length, visible, snippet } = source;
    const id = i ? `${row.uuid}:${i}` : row.uuid;
    if (block.type === "text" && visible && block.text !== undefined) {
      if (segment && segment.eventId !== id || !segment && block.text.length === 128 && length > 128) {
        emit({ ...base, id, type: `${row.role}.message`, data: { contentTruncated: true, fullContentLength: length,
          content: "[Truncated message]", ...(i === imageOwner ? media : {}) } },
          i === imageOwner ? selectedImage : undefined, snippet);
        continue;
      }
      const command = row.role === "user" && blocks.length === 1 ? source.command : undefined;
      const { text, start, total } = command ? commandWindow(command, block.text, source.start)
        : { text: block.text, start: source.start, total: length };
      const offset = segment?.eventId === id ? segment.offset : 0;
      if (offset >= total) throw new HistorySourceError("Message offset is outside the recorded text", 404);
      // Fixed source offsets stay reversible even when redaction changes display length.
      const boundary = (pos: number) => pos - (/[\uDC00-\uDFFF]/.test(text.charAt(pos - start)) &&
        /[\uD800-\uDBFF]/.test(text.charAt(pos - start - 1)) ? 1 : 0);
      const end = Math.min(total, offset + segmentSize);
      const clean = total <= segmentSize && !offset ? textSnapshot(text, secrets, segmentSize) :
        textRangeSnapshot(text, boundary(offset) - start, boundary(end) - start, secrets);
      emit({ ...base, id, type: `${row.role}.message`, data: {
        content: clean.text, ...(total > segmentSize || segment?.eventId === id ? {
          contentTruncated: total > segmentSize, fullContentLength: total, contentOffset: offset,
          ...(end < total ? { nextContentOffset: end } : {}),
          ...(offset ? { previousContentOffset: Math.max(0, offset - segmentSize) } : {}),
        } : {}),
        ...(clean.redacted ? { contentRedacted: true } : {}),
        ...(i === imageOwner && offset === 0 ? media : {}),
        ...(row.role === "assistant" && row.model ? { model: textSnapshot(row.model, secrets, 128).text } : {}),
      } }, i === imageOwner ? selectedImage : undefined, command ? snippet?.split("<", 1)[0] : snippet);
    } else if (row.role === "assistant" && block.type === "tool_use" && block.id && block.name) {
      const name = textSnapshot(block.name, secrets, 128).text;
      tools?.add(id, block.id, name, base.timestamp, blocks[i]!.input);
      emit({ ...base, id, type: "tool.execution_start", data: { toolCallId: block.id, toolName: name } });
    } else if (row.role === "user" && block.type === "tool_result" && block.tool_use_id) {
      tools?.add(id, block.tool_use_id, undefined, base.timestamp, blocks[i]!.content, Boolean(block.failed));
      emit({ ...base, id, type: "tool.execution_complete", data: { toolCallId: block.tool_use_id, success: !block.failed } });
    }
  }
  if (ordinal && imageOwner < 0) {
    emit({ ...base, id: `${row.uuid}:images`, type: "user.message",
      data: images.length ? { ...media, content: images.map(image => imageToken(image.name)).join("\n") }
        : { content: imageNotice } }, selectedImage);
  }
}

class Page {
  private readonly collectors: PageCollector[] = [];
  private readonly navigation: UserNavigationCollector | undefined;
  private selected?: StoredEvent;
  private image?: Block;
  watermark: number;

  constructor(private readonly query: HistoryQuery, start: number, private readonly tools?: ClaudeToolDetail) {
    this.watermark = start;
    const budget = HISTORY_REPLY_BUDGET - (query.operation === "sync" ? 56 * 1024 : 4096);
    switch (query.operation) {
      case "user-overview": case "user-window":
        this.navigation = new UserNavigationCollector(query.operation === "user-window" ? query.options : undefined);
        break;
      case "history": this.collectors.push(new PageCollector(query.options, budget)); break;
      case "user-messages": this.collectors.push(new PageCollector({ ...query.options, view: "user" }, budget, true)); break;
      case "search": this.collectors.push(searchCollector(query.options, budget)); break;
      case "sync": {
        const { after, usersAfter, tail = false, limit = 200, q, searchAfter = 0, excludeTools = false } = query.options;
        this.collectors.push(new PageCollector({ after, tail, limit, compact: true, visible: true, excludeTools }, budget / 3));
        this.collectors.push(new PageCollector({ after: usersAfter, tail, limit, view: "user" }, budget / 3, true));
        if (q) this.collectors.push(searchCollector({ q, after: searchAfter, limit }, budget / 3));
        break;
      }
    }
  }

  add(event: BridgeEvent, image?: Block, snippet?: string) {
    const stored = { event, sequence: ++this.watermark };
    const projection = new NativePageEvent(event, event.data.contentTruncated === true);
    const match = snippet ? new ClaudeSearchHit(event, snippet) : projection;
    if (this.query.operation === "image" && this.query.eventId === event.id && this.query.sequence === stored.sequence && image) {
      this.image = image;
    }
    if (projection.isUserIndex) this.navigation?.add(stored, match.publicText);
    if (this.query.operation === "event" && event.id === this.query.eventId &&
        (this.query.sequence === undefined || this.query.sequence === stored.sequence)) {
      if (this.selected) throw new HistorySourceError("Ambiguous Claude event", 409);
      this.selected = stored;
    }
    for (const [i, collector] of this.collectors.entries()) {
      collector.add(stored, this.query.operation === "search" || i === 2 ? match : projection);
    }
  }

  result(): HistoryReply["data"] {
    const [events, users, search] = this.collectors;
    switch (this.query.operation) {
      case "user-overview": return this.navigation!.overview(this.watermark);
      case "user-window": return this.navigation!.window(this.watermark);
      case "user-messages": return events!.userPage();
      case "sync": return { events: events!.page(), users: users!.userPage(), highWatermark: this.watermark,
        ...(search ? { search: search.page() } : {}) };
      case "event":
        if (!this.selected) throw new HistorySourceError("Claude message not found", 404);
        return this.selected;
      case "image":
        if (!this.image?.image) throw new HistorySourceError("Claude image not found", 404);
        try { return this.image.image.finish(imageType(this.image)!, this.image.imageBytes); }
        catch (error) {
          if (error instanceof HistorySourceError && error.httpStatus === 404) {
            throw new HistorySourceError("Claude image unavailable: invalid data or dimensions exceed the preview budget", 404);
          }
          throw error;
        }
      case "tool-details": return this.tools?.result() ?? { status: "unavailable", tool: null, error: "Tool detail access is disabled" };
      default: return events!.page();
    }
  }
}

export class ClaudeHistory {
  private source?: { identity: string; end: number; digest: string; epoch: string; watermark: number; stamp: string };
  private nextEpoch = randomUUID();
  constructor(private readonly path: string, private readonly secrets: string[], private readonly canReadTools = async () => false) {}

  static stamp(file: Stats) { return `${file.dev}:${file.ino}:${file.size}:${file.ctimeMs}`; }

  async read(session: Session, query: HistoryQuery, offlineStamp?: string): Promise<HistoryReply> {
    if (query.operation === "event" && query.offset !== undefined && (!query.sequence || !query.historyEpoch ||
        !Number.isSafeInteger(query.offset) || query.offset < 0)) {
      throw new HistorySourceError("Invalid Claude segment binding", 409, "history_changed");
    }
    // Parallel tail and navigation reads must project the same generation before either commits.
    const previous = this.source, candidate = this.nextEpoch;
    try {
      if (await realpath(this.path) !== this.path) throw new HistorySourceError("Invalid Claude transcript location", 403);
      const file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || process.getuid && info.uid !== process.getuid()) throw new HistorySourceError("Invalid Claude transcript", 403);
        if (offlineStamp && offlineStamp !== ClaudeHistory.stamp(info)) throw new HistorySourceError("Offline transcript changed; reconnect Claude", 409);
        const identity = `${info.dev}:${info.ino}:${info.birthtimeMs}`, stamp = `${info.size}:${info.ctimeMs}`;
        const end = await committedEnd(file, info.size);
        const prefix = previous && previous.identity === identity && previous.end <= end && previous.stamp !== stamp
          ? await hashPrefix(file, previous.end, readBytes) : undefined;
        const same = previous && previous.identity === identity && previous.end <= end &&
          (previous.stamp === stamp || prefix?.copy().digest("hex") === previous.digest);
        const epoch = same ? previous.epoch : candidate;
        if (query.historyEpoch && query.historyEpoch !== epoch) throw new HistorySourceError("Claude transcript changed", 409, "history_changed");
        const resume = same && query.operation === "sync" && !query.options.tail && !query.options.q &&
          query.options.after === previous.watermark && query.options.usersAfter === previous.watermark;
        const tools = query.operation === "tool-details" && await this.canReadTools() ? new ClaudeToolDetail(query, this.secrets) : undefined;
        const page = new Page(query, resume ? previous.watermark : 0, tools);
        const start = resume ? previous.end : 0;
        if (start === end && resume) return { historyEpoch: epoch, data: page.result() };
        const digest = start && prefix ? prefix : createHash("sha256");
        if (end > start) {
          const segment = query.operation === "event" ? {
            eventId: query.eventId, index: Number(/:(\d+)$/.exec(query.eventId)?.[1] ?? 0), offset: query.offset ?? 0,
          } : undefined;
          const term = "options" in query && "q" in query.options ? query.options.q?.trim().toLocaleLowerCase() : undefined;
          const records = new Records((row, blocks) => project(row, blocks, session, `native:${epoch}`, this.secrets,
            (event, image, snippet) => page.add(event, image, snippet), segment, tools),
            segment, tools && query.operation === "tool-details" ? query.toolCallId : undefined,
            query.operation === "image" ? query : undefined, term ? () => new TextSearch(term, this.secrets) : undefined);
          await pipeline(file.createReadStream({ start, end: end - 1, autoClose: false, highWaterMark: 8192 }),
            async function* (chunks) {
              for await (const chunk of chunks) { digest.update(chunk); yield chunk; }
            },
            parser.asStream({ jsonStreaming: true, packValues: false, streamValues: true }),
            async tokens => { for await (const token of tokens) records.consume(token); });
        }
        const latest = await stat(this.path), current = this.source, fullDigest = digest.digest("hex");
        const conflict = current !== previous && (current?.epoch !== epoch || current.identity !== identity ||
          !same && (current.end !== end || current.digest !== fullDigest));
        if (offlineStamp && offlineStamp !== ClaudeHistory.stamp(latest) || latest.ino !== info.ino || latest.dev !== info.dev || latest.size < end ||
            latest.size === info.size && latest.ctimeMs !== info.ctimeMs || conflict) {
          throw new HistorySourceError("Claude transcript changed during read", 409, "history_changed");
        }
        if (current === previous) {
          this.source = { identity, end, epoch, stamp, digest: fullDigest, watermark: page.watermark };
          if (!same) this.nextEpoch = randomUUID();
        }
        return { historyEpoch: epoch, data: page.result() };
      } finally { await file.close(); }
    } catch (error) {
      if (error instanceof HistorySourceError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HistorySourceError("Claude transcript not found", 404, "history_missing");
      throw new HistorySourceError("Could not read Claude transcript", 502);
    }
  }
}
