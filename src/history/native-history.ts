import { createHash, hash, randomUUID } from "node:crypto";
import { constants, watch, watchFile, unwatchFile, type FSWatcher, type Stats } from "node:fs";
import { lstat, open, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { detailSnapshot, textSnapshot } from "../../extensions/copilot/tool-details.mjs";
import { messageContent } from "../../extensions/copilot/message-content.mjs";
import { sessionKey, type Session, type ToolDetails } from "../protocol.js";
import { HistorySourceError, HISTORY_REPLY_BUDGET, type HistoryQuery, type HistoryReply, type HistoryToolResult } from "./history-source.js";
import { isToolExecutionEvent, matchesScopeFilter, matchesSubagentFilter, NativePageEvent, preview } from "./event-public.js";
import { ToolGroupFolder } from "./tool-groups.js";
import { NativeEventMapper } from "./native-events.js";
import { NativeRecordDecoder, NativeJsonLimitError, NATIVE_JSON_BUFFER_BYTES, parseBufferedRecord, type ParsedNativeRecord } from "./native-json.js";
import type { HistoryOptions, HistoryPage, SearchOptions, StoredEvent, SyncPage, UserMessagesPage, UserMessageEntry } from "../storage/store.js";
import { UserNavigationCollector, type UserOverview, type UserWindow } from "./user-navigation.js";
import { navigationPreview } from "../protocol/navigation-protocol.js";
import { NativeNavigationReader } from "./native-navigation.js";
import { NativeImageReader } from "./native-images.js";
import type { NativeBinaryRead } from "./native-json.js";
import { RANGE_BYTES, NativeRangeChanged as JournalChanged, afterRecord, backwardRange, committedEnd, forwardRange, guards, hashPrefix, verifyGuards, type ByteGuard, type RecordRange } from "./native-ranges.js";

const uuid = /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const toolEventTypes = new Set(["tool.execution_start", "tool.execution_complete"]);

const defaultMaxCachedSessions = 32;
const readChunkBytes = 64 * 1024;
const yieldEveryBytes = 512 * 1024;
const maxEpochGuards = 256;
const maxToolPositions = 64;
const maxBootstrapPages = 8;
const maxCheckpointBytes = 512 * 1024;

type ToolEventType = "tool.execution_start" | "tool.execution_complete";
type RangeQuery = Extract<HistoryQuery, { operation: "history" | "user-messages" | "search" | "sync" }>;

export interface NativeHistoryReaderOptions {
  copilotHome?: string;
  secrets?: readonly (string | undefined)[];
  /** Buffered fast-path threshold, capped at 256KiB. Larger records are streamed, not rejected. */
  maxRecordBytes?: number;
  maxIndexRecords?: number;
  maxCachedSessions?: number;
  canReadToolDetails?: () => Promise<boolean>;
  onChange?: (nativeSessionId: string) => void;
  watchIntervalMs?: number;
  maxConcurrentReads?: number;
}

export type NativeToolDetailRecovery =
  | { status: "found"; details: ToolDetails }
  | { status: "missing" | "unavailable"; error?: string };

export interface NativeHistoryStats {
  bytesRead: number;
  rangeReads: number;
  cachedSessions: number;
  coalescedScans: number;
  completedScans: number;
  watchedSessions: number;
  streamedRecords: number;
  maxBufferedRecordBytes: number;
  maxRetainedRecordChars: number;
  projectionScans: number;
  emptySyncHits: number;
  cachedEmptySyncs: number;
  toolLookupScans: number;
  toolLookupHits: number;
  cachedToolPositions: number;
  bootstrapCacheHits: number;
  cachedBootstrapPages: number;
  navigationCacheHits: number;
  cachedNavigationPages: number;
}

interface FileIdentity {
  dev: number;
  ino: number;
  birthtimeMs: number;
}

interface JournalHandle {
  path: string;
  file: FileHandle;
  size: number;
  identity: FileIdentity;
  signature: string;
}

interface IndexedRecord {
  type: ToolEventType;
  offset: number;
  length: number;
  agentId?: string;
  parentToolCallId?: string;
  toolCallId: string;
  digest: string;
}

interface ToolEntry {
  agentId?: string;
  start?: IndexedRecord;
  complete?: IndexedRecord;
  duplicate?: boolean;
}

interface JournalIndex {
  path: string;
  identity: FileIdentity;
  indexedBytes: number;
  observedBytes: number;
  digest: string;
  signature: string;
  historyEpoch: string;
  guards: ByteGuard[];
  fullDigest?: string;
}

interface EventPosition extends RecordRange {
  id: string;
  type: string;
  nativeSessionId: string;
  historyEpoch: string;
  digest: string;
  metadata: Record<string, unknown>;
}

interface EmptySync {
  historyEpoch: string;
  indexedBytes: number;
  digest: string;
  query: string;
  data: SyncPage;
}
interface Frontier { watermark: number; matched: boolean }
interface SyncCheckpoint {
  source: JournalIndex; mapper: NativeEventMapper; events: Frontier; users: Frontier;
  excludeSubagents: boolean; excludeTools: boolean;
}
interface BootstrapPage { source: JournalIndex; query: string; data: SyncPage; nativeSessionId: string; checkpoint?: SyncCheckpoint }
interface NavigationPage extends Omit<EmptySync, "data"> { nativeSessionId: string; data: UserOverview | UserWindow }

interface ToolPositions {
  historyEpoch: string;
  indexedBytes: number;
  digest: string;
  entries: Map<string, ToolEntry>;
}

// These bounded, body-free guards outlive individual readers and their active-source LRU.
// Losing every guard requires a fresh epoch instead of trusting an old client token.
const epochGuards = new Map<string, JournalIndex>();

class MissingJournal extends Error {}
class MissingJournalFile extends MissingJournal {}
class UnavailableJournal extends Error {}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maximum ? value : undefined;
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function unavailable(message: string): NativeToolDetailRecovery {
  return { status: "unavailable", error: message.slice(0, 1024) };
}

function copilotHome(explicit: string | undefined): string {
  const home = explicit ?? process.env.COPILOT_HOME ?? join(homedir(), ".copilot");
  if (!home.trim()) throw new UnavailableJournal("COPILOT_HOME must not be empty");
  return resolve(home);
}

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function requireCurrentUser(path: string, info: Stats): void {
  if (process.getuid && info.uid !== process.getuid()) {
    throw new UnavailableJournal(`Native history is not owned by the current user: ${path}`);
  }
}

async function privateDirectory(path: string, description: string, allowLinked = false, missingAsFile = false): Promise<void> {
  let info: Stats;
  try {
    info = await lstat(path);
    if (allowLinked && info.isSymbolicLink()) {
      requireCurrentUser(path, info);
      // Keep the configured path so watchers and identity checks observe link changes.
      info = await stat(path);
    }
  }
  catch (error) {
    if (missing(error)) throw missingAsFile ? new MissingJournalFile(`${description} is missing`) : new MissingJournal(`${description} is missing`);
    throw error;
  }
  if (info.isSymbolicLink()) throw new UnavailableJournal(`Refusing linked ${description}: ${path}`);
  if (!info.isDirectory()) throw new UnavailableJournal(`Expected ${description} to be a directory: ${path}`);
  requireCurrentUser(path, info);
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeMs === right.birthtimeMs;
}

function signature(info: Stats): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
}

function fileIdentity(info: Stats): FileIdentity {
  return { dev: Number(info.dev), ino: Number(info.ino), birthtimeMs: info.birthtimeMs };
}

async function journalStat(path: string): Promise<Stats> {
  let info: Stats;
  try { info = await lstat(path); }
  catch (error) {
    if (missing(error)) throw new MissingJournalFile("Native history journal is missing");
    throw error;
  }
  if (info.isSymbolicLink()) throw new UnavailableJournal(`Refusing linked native history journal: ${path}`);
  if (!info.isFile()) throw new UnavailableJournal(`Expected native history journal to be a file: ${path}`);
  requireCurrentUser(path, info);
  return info;
}

async function openJournal(nativeSessionId: string, home: string | undefined): Promise<JournalHandle> {
  if (!uuid.test(nativeSessionId)) throw new UnavailableJournal("Native Copilot session ID is not a UUID");
  const root = copilotHome(home);
  const stateRoot = resolve(root, "session-state");
  const sessionDirectory = resolve(stateRoot, nativeSessionId);
  const path = resolve(sessionDirectory, "events.jsonl");
  if (!contained(root, stateRoot) || !contained(stateRoot, sessionDirectory) || !contained(sessionDirectory, path)) {
    throw new UnavailableJournal("Refusing unsafe native history path");
  }
  await privateDirectory(root, "Copilot home", true);
  await privateDirectory(stateRoot, "Copilot session-state directory");
  await privateDirectory(sessionDirectory, "Copilot session directory", false, true);
  const info = await journalStat(path);

  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0));
  const file = await open(path, flags);
  try {
    const opened = await file.stat();
    requireCurrentUser(path, opened);
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile()) {
      throw new UnavailableJournal("Native history journal changed while opening");
    }
    await privateDirectory(root, "Copilot home", true);
    await privateDirectory(stateRoot, "Copilot session-state directory");
    await privateDirectory(sessionDirectory, "Copilot session directory");
    const current = await lstat(path);
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino) {
      throw new UnavailableJournal("Native history path changed while opening");
    }
    if (!Number.isSafeInteger(opened.size) || opened.size >= Number.MAX_SAFE_INTEGER) {
      throw new UnavailableJournal("Native history journal exceeds safe cursor range");
    }
    return { path, file, size: Number(opened.size), identity: fileIdentity(opened), signature: signature(opened) };
  } catch (error) {
    try { await file.close(); }
    catch (closeError) { throw new AggregateError([error, closeError], "Native history file could not be closed after an opening failure"); }
    throw error;
  }
}

function eventAgent(event: Record<string, unknown>): string | undefined {
  const dataAgent = object(event.data) ? event.data.agentId : undefined;
  for (const value of [event.agentId, dataAgent]) {
    if (value !== undefined && (!text(value, 256) || !(value as string).trim())) {
      throw new UnavailableJournal("Invalid native agent identifier; refusing root attribution");
    }
  }
  if (event.agentId !== undefined && dataAgent !== undefined && event.agentId !== dataAgent) {
    throw new UnavailableJournal("Conflicting native agent identifiers");
  }
  return (event.agentId ?? dataAgent) as string | undefined;
}

function eventToolName(data: Record<string, unknown>): string | undefined {
  for (const name of [data.toolName, object(data.toolDescription) ? data.toolDescription.name : undefined]) {
    if (typeof name === "string" && name.length > 0) return name;
  }
  return undefined;
}

function indexedRecord(event: unknown, offset: number, length: number, digest: string): IndexedRecord | undefined {
  if (length === 0) return undefined;
  if (!object(event) || !toolEventTypes.has(String(event.type)) || !object(event.data)) return undefined;
  const toolCallId = text(event.data.toolCallId, 256);
  if (!toolCallId) return undefined;
  const type = event.type as ToolEventType;
  const agentId = eventAgent(event);
  const parent = event.data.parentToolCallId;
  if (parent !== undefined && (!text(parent, 256) || !(parent as string).trim())) {
    throw new UnavailableJournal("Invalid native parent tool identifier");
  }
  return {
    type, offset, length, toolCallId, digest, ...(agentId ? { agentId } : {}),
    ...(typeof parent === "string" ? { parentToolCallId: parent } : {}),
  };
}

function isoTimestamp(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
}

function recordData(event: Record<string, unknown>): Record<string, unknown> {
  return object(event.data) ? event.data : {};
}

function setMetadata(details: ToolDetails, event: Record<string, unknown>, started: boolean, secrets: readonly string[] = []): void {
  const data = recordData(event);
  const name = eventToolName(data);
  const parent = text(data.parentToolCallId, 256);
  const agentId = eventAgent(event);
  const timestamp = isoTimestamp(event.timestamp);
  if (!details.toolName && name) details.toolName = textSnapshot(name, secrets, 512).text;
  if (!details.parentToolCallId && parent) details.parentToolCallId = parent;
  if (!details.agentId && agentId) details.agentId = agentId;
  if (started && timestamp) details.startedAt = timestamp;
  if (!started && timestamp) details.endedAt = timestamp;
}

function snapshotField(details: ToolDetails, field: "arguments" | "output" | "error", value: unknown, secrets: readonly string[]): void {
  if (value === undefined) return;
  const publicValue = publicDetailValue(value, details, secrets);
  if (publicValue === undefined) return;
  if (typeof value === "string" && publicValue === value) {
    details[field] = value;
    return;
  }
  const snapshot = detailSnapshot(publicValue, secrets);
  details[field] = snapshot.text;
  details.detailsTruncated ||= snapshot.truncated;
  details.detailsRedacted ||= snapshot.redacted;
}

function publicDetailValue(value: unknown, details: ToolDetails, secrets: readonly string[], depth = 0): unknown {
  if (depth > 6) { details.detailsTruncated = true; return "[truncated]"; }
  if (typeof value === "string") {
    const snapshot = textSnapshot(value, secrets, 16384);
    details.detailsTruncated ||= snapshot.truncated;
    details.detailsRedacted ||= snapshot.redacted;
    return snapshot.text;
  }
  if (Array.isArray(value)) {
    if (value.length > 40) details.detailsTruncated = true;
    return value.slice(0, 40).map((item) => publicDetailValue(item, details, secrets, depth + 1)).filter((item) => item !== undefined);
  }
  if (!object(value)) return value;
  if ((typeof value.role === "string" && ["system", "developer"].includes(value.role)) ||
      (typeof value.type === "string" && /reasoning|thinking|analysis/i.test(value.type))) {
    details.detailsRedacted = true;
    return undefined;
  }
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const entries = Object.entries(value);
  if (entries.length > 40) details.detailsTruncated = true;
  for (const [key, item] of entries.slice(0, 40)) {
    if (/^(reasoning|reasoningText|reasoningBlocks|reasoningOpaque|encryptedContent|binaryResultsForLlm)$/i.test(key)) {
      details.detailsRedacted = true;
      continue;
    }
    const next = publicDetailValue(item, details, secrets, depth + 1);
    if (next !== undefined) result[key] = next;
  }
  return result;
}

function completionOutput(data: Record<string, unknown>): unknown {
  const result = data.result;
  if (typeof result === "string") return result;
  if (!object(result)) return undefined;
  if (typeof result.detailedContent === "string") return result.detailedContent;
  return messageContent({ content: result.detailedContent }).text || messageContent(result).text || undefined;
}

function completionError(data: Record<string, unknown>): unknown {
  const error = data.error;
  if (typeof error === "string") return error;
  return object(error) && typeof error.message === "string" ? error.message : undefined;
}

function mergeDetails(
  toolCallId: string,
  start: Record<string, unknown> | undefined,
  complete: Record<string, unknown> | undefined,
  secrets: readonly string[],
): ToolDetails {
  const details: ToolDetails = {
    toolCallId,
    detailsCaptured: true,
    detailsTruncated: false,
    detailsRedacted: false,
    recovered: true,
  };
  if (start) {
    setMetadata(details, start, true, secrets);
    snapshotField(details, "arguments", recordData(start).arguments, secrets);
  }
  if (complete) {
    const data = recordData(complete);
    setMetadata(details, complete, false, secrets);
    if (typeof data.success === "boolean") details.success = data.success;
    snapshotField(details, "output", completionOutput(data), secrets);
    snapshotField(details, "error", completionError(data), secrets);
  }
  return details;
}

/**
 * Read-only native history with process-local, bounded integrity guards.
 * Hot appends and active-index eviction preserve epochs while bounded guards remain.
 * Process restart or total guard eviction intentionally resets the epoch; clients holding
 * an older epoch receive history_changed and must reload, even if the file looks unchanged.
 */
export class NativeHistoryReader {
  private readonly images = new NativeImageReader((file, range, binary) => this.decodeRange(file, range, binary),
    (sessionId, epoch, eventId, range, digest) => {
      this.navigationReader.verify(sessionId, epoch, range, digest);
      const cached = this.eventPositions.get(JSON.stringify([sessionId, eventId]));
      if (cached?.historyEpoch === epoch && cached.digest !== digest) throw new JournalChanged("Native image message changed after paging");
    });
  private readonly home: string | undefined;
  private readonly secrets: string[];
  private readonly maxRecordBytes: number;
  private readonly maxCachedSessions: number;
  private readonly canReadToolDetails: () => Promise<boolean>;
  private readonly onChange: ((nativeSessionId: string) => void) | undefined;
  private readonly watchIntervalMs: number;
  private readonly maxConcurrentReads: number;
  private readonly indexes = new Map<string, JournalIndex>();
  private readonly scans = new Map<string, Promise<JournalIndex>>();
  private readonly emptySyncs = new Map<string, EmptySync>();
  private readonly bootstrapPages = new Map<string, BootstrapPage>();
  private readonly earlierPages = new Map<string, EarlierRootPage>();
  private readonly navigationPages = new Map<string, NavigationPage>();
  private readonly toolPositions = new Map<string, ToolPositions>();
  private readonly watchers = new Map<string, () => void>();
  private activeReads = 0;
  private closed = false;
  private coalescedScans = 0;
  private completedScans = 0;
  private streamedRecords = 0;
  private maxBufferedRecordBytes = 0;
  private maxRetainedRecordChars = 0;
  private projectionScans = 0;
  private emptySyncHits = 0;
  private toolLookupScans = 0;
  private toolLookupHits = 0;
  private bootstrapCacheHits = 0;
  private navigationCacheHits = 0;
  private bytesRead = 0;
  private rangeReads = 0;
  private readonly eventPositions = new Map<string, EventPosition>();
  private readonly tailMappers = new Map<string, { sessionId: string; epoch: string; offset: number; mapper: NativeEventMapper }>();
  private readonly navigationReader: NativeNavigationReader;
  private readonly readBytes = async (file: FileHandle, buffer: Buffer, offset: number, length: number, position: number) => {
    if (this.closed) throw new UnavailableJournal("Native history reader is closed");
    const { bytesRead } = await file.read(buffer, offset, length, position);
    this.bytesRead += bytesRead;
    return bytesRead;
  };

  constructor(options: NativeHistoryReaderOptions = {}) {
    this.home = options.copilotHome;
    this.secrets = (options.secrets ?? []).filter((value): value is string => typeof value === "string" && value.length >= 8);
    if (this.secrets.reduce((sum, value) => sum + value.length, 0) > 65536) throw new Error("Native redaction configuration exceeds its bounded size");
    this.maxRecordBytes = Math.min(options.maxRecordBytes ?? NATIVE_JSON_BUFFER_BYTES, NATIVE_JSON_BUFFER_BYTES);
    this.maxCachedSessions = options.maxCachedSessions ?? defaultMaxCachedSessions;
    this.canReadToolDetails = options.canReadToolDetails ?? (async () => false);
    this.onChange = options.onChange;
    this.watchIntervalMs = options.watchIntervalMs ?? 500;
    this.maxConcurrentReads = options.maxConcurrentReads ?? 4;
    this.navigationReader = new NativeNavigationReader({
      secrets: this.secrets, decode: (file, range) => this.decodeRange(file, range),
      range: (file, start, end) => forwardRange(file, start, end, this.readBytes, 8 * 1024 * 1024),
      scan: async (file, start, end, visit) => (await this.scan(file, end,
        (parsed, offset, length, digest) => visit(parsed, { offset, length }, digest), true,
        { start, maxBytes: 8 * 1024 * 1024, maxRecords: 4096 })).indexedBytes,
      remember: (context, range, digest, event) => this.rememberEvent(context.session, { historyEpoch: context.epoch }, range, digest, event),
    });
    // maxIndexRecords is retained as a validated compatibility option. Streaming scans no longer
    // keep one index entry per event, or reject histories merely because they exceed that count.
    for (const limit of [options.maxRecordBytes ?? this.maxRecordBytes, options.maxIndexRecords ?? 1, this.maxCachedSessions, this.watchIntervalMs, this.maxConcurrentReads]) {
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid native history reader limit");
    }
  }

  async directoryState(nativeSessionId: string): Promise<"present" | "missing" | "unknown"> {
    return (await this.inventoryMetadata(nativeSessionId)).nativeDirectory;
  }

  async inventoryMetadata(nativeSessionId: string): Promise<{ nativeDirectory: NonNullable<Session["nativeDirectory"]>; historyUpdatedAt?: string }> {
    let nativeDirectory: NonNullable<Session["nativeDirectory"]> = "unknown";
    try {
      if (!uuid.test(nativeSessionId)) return { nativeDirectory };
      const root = copilotHome(this.home);
      const stateRoot = join(root, "session-state");
      await privateDirectory(root, "Copilot home", true);
      await privateDirectory(stateRoot, "Copilot session-state directory");
      const directory = join(stateRoot, nativeSessionId);
      await privateDirectory(directory, "Copilot session directory", false, true);
      nativeDirectory = "present";
      const info = await journalStat(join(directory, "events.jsonl"));
      return { nativeDirectory, historyUpdatedAt: info.mtime.toISOString() };
    } catch (error) {
      if (error instanceof MissingJournalFile && nativeDirectory !== "present") return { nativeDirectory: "missing" };
      if (error instanceof MissingJournal || error instanceof UnavailableJournal ||
          error instanceof Error && "code" in error && ["EACCES", "EPERM", "ENOTDIR"].includes(String(error.code))) return { nativeDirectory };
      throw error;
    }
  }

  stats(): NativeHistoryStats {
    return {
      bytesRead: this.bytesRead,
      rangeReads: this.rangeReads,
      cachedSessions: this.indexes.size,
      coalescedScans: this.coalescedScans,
      completedScans: this.completedScans,
      watchedSessions: this.watchers.size,
      streamedRecords: this.streamedRecords,
      maxBufferedRecordBytes: this.maxBufferedRecordBytes,
      maxRetainedRecordChars: this.maxRetainedRecordChars,
      projectionScans: this.projectionScans,
      emptySyncHits: this.emptySyncHits,
      cachedEmptySyncs: this.emptySyncs.size,
      toolLookupScans: this.toolLookupScans,
      toolLookupHits: this.toolLookupHits,
      cachedToolPositions: [...this.toolPositions.values()].reduce((count, source) => count + source.entries.size, 0),
      bootstrapCacheHits: this.bootstrapCacheHits,
      cachedBootstrapPages: this.bootstrapPages.size,
      navigationCacheHits: this.navigationCacheHits,
      cachedNavigationPages: this.navigationPages.size,
    };
  }

  close(): void {
    this.images.clear();
    this.closed = true;
    for (const dispose of this.watchers.values()) dispose();
    this.watchers.clear();
    this.indexes.clear();
    this.scans.clear();
    this.emptySyncs.clear();
    this.bootstrapPages.clear();
    this.earlierPages.clear();
    this.navigationPages.clear();
    this.toolPositions.clear();
    this.eventPositions.clear();
    this.tailMappers.clear();
    this.navigationReader.clear();
  }

  async toolDetails(nativeSessionId: string, toolCallId: string, agentId?: string): Promise<NativeToolDetailRecovery> {
    try {
      this.beginRead();
    } catch (error) { return unavailable(this.sourceError(error).message); }
    try {
      const allowed = await this.canReadToolDetails();
      const result = await this.withSource(nativeSessionId, undefined, (index, journal) =>
        this.readTool(nativeSessionId, journal, index, toolCallId, agentId, allowed));
      return result.data.status === "found" && result.data.tool
        ? { status: "found", details: result.data.tool }
        : { status: result.data.status === "missing" ? "missing" : "unavailable", ...(result.data.error ? { error: result.data.error } : {}) };
    } catch (error) {
      return unavailable(this.sourceError(error).message);
    } finally {
      this.activeReads--;
    }
  }

  async read(session: Session, query: HistoryQuery): Promise<HistoryReply> {
    if (session.adapter !== "extension" || session.id !== sessionKey(session.machineId, "extension", session.nativeSessionId)) {
      throw new HistorySourceError("Native history request does not match its owning Copilot session", 403);
    }
    this.beginRead();
    try {
      const reply = await this.withSource(session.nativeSessionId, query.historyEpoch, async (index, journal) => {
        if (query.operation === "image") return this.images.read(journal.file, session.id, index.historyEpoch, index.indexedBytes, query);
        if ("options" in query && "generation" in query.options && query.options.generation !== undefined &&
            query.options.generation !== `native:${index.historyEpoch}`) {
          throw new HistorySourceError("Bridge generations cannot be mapped to native history; reload without the generation filter", 409, "history_changed");
        }
        if (query.operation === "tool-details") {
          const allowed = await this.canReadToolDetails();
          return this.readTool(session.nativeSessionId, journal, index, query.toolCallId, query.agentId, allowed, query.eventId);
        }
        if (query.operation === "event" && query.sequence !== undefined) {
          const offset = query.sequence - 1;
          if (offset >= index.indexedBytes) throw new JournalChanged("Native message cursor is outside committed history");
          if (offset) {
            const previous = Buffer.alloc(1);
            await this.readBytes(journal.file, previous, 0, 1, offset - 1);
            if (previous[0] !== 10) throw new JournalChanged("Native message cursor is not a record boundary");
          }
          const end = await afterRecord(journal.file, query.sequence, index.indexedBytes, this.readBytes);
          const range = { offset, length: end - offset - 1 };
          const { parsed, digest } = await this.decodeRange(journal.file, range);
          this.navigationReader.verify(session.id, index.historyEpoch, range, digest);
          const event = parsed ? new NativeEventMapper(session.id, `native:${index.historyEpoch}`, this.secrets).map(parsed.event, parsed.message) : undefined;
          if (!event) throw new HistorySourceError("Event was not found in public history", 404);
          if (event.id !== query.eventId) throw new JournalChanged("Native message cursor no longer matches its identity");
          this.rememberEvent(session, index, range, digest, event);
          return { sequence: query.sequence, event };
        }
        const bootstrapQuery = query.operation === "sync" && query.options.tail ? JSON.stringify(query.options) : undefined;
        if (query.operation === "history" && journal.signature === index.signature) {
          const cached = this.earlierPages.get(session.id)?.page(query.options, index);
          if (cached) return cached;
        }
        const bootstrap = query.operation === "sync" ? this.bootstrapPages.get(session.id) : undefined;
        if (bootstrap && bootstrap.query === bootstrapQuery && bootstrap.source === index && journal.signature === index.signature) {
          this.bootstrapPages.delete(session.id);
          this.bootstrapPages.set(session.id, bootstrap);
          this.bootstrapCacheHits++;
          return structuredClone(bootstrap.data);
        }
        const saveBootstrap = (result: SyncPage, checkpoint?: SyncCheckpoint) => {
          if (bootstrapQuery !== undefined && this.indexes.get(session.nativeSessionId) === index && index.signature === journal.signature) {
            this.bootstrapPages.delete(session.id);
            this.bootstrapPages.set(session.id, {
              nativeSessionId: session.nativeSessionId, source: index, query: bootstrapQuery, data: structuredClone(result),
              ...(checkpoint ? { checkpoint } : {}),
            });
            while (this.bootstrapPages.size > maxBootstrapPages) this.bootstrapPages.delete(this.bootstrapPages.keys().next().value!);
          }
          return result;
        };
        if (index.indexedBytes > RANGE_BYTES * 4) {
          const context = { session, epoch: index.historyEpoch, end: index.indexedBytes, file: journal.file };
          if (query.operation === "user-overview") return this.navigationReader.overview(context);
          if (query.operation === "user-window") return this.navigationReader.window(context, query.options);
          if (query.operation === "history") return this.readHistoryRange(session, query, index, journal);
          if (query.operation === "sync" && !query.options.q?.trim()) return saveBootstrap(await this.readRange(session, query, index, journal));
          if (query.operation === "user-messages" || query.operation === "search") return this.readRange(session, query, index, journal);
          if (query.operation === "event") {
            const cached = this.eventPositions.get(JSON.stringify([session.id, query.eventId]));
            if (cached?.historyEpoch === index.historyEpoch) {
              const { parsed, digest } = await this.decodeRange(journal.file, cached);
              if (digest !== cached.digest) throw new JournalChanged("Native message changed after paging");
              if (!parsed) throw new JournalChanged("Native message is no longer present");
              const mapped = new NativeEventMapper(session.id, `native:${index.historyEpoch}`, this.secrets).map(parsed.event, parsed.message);
              if (!mapped || mapped.id !== query.eventId) throw new JournalChanged("Native message identity changed");
              mapped.data = { ...cached.metadata, ...mapped.data };
              return { sequence: cached.offset + 1, event: mapped };
            }
          }
        }
        const navigationKey = query.operation === "user-overview" || query.operation === "user-window"
          ? JSON.stringify([session.id, query.operation, "options" in query ? query.options : null]) : undefined;
        const navigationCache = navigationKey === undefined ? undefined : this.navigationPages.get(navigationKey);
        if (navigationCache && journal.signature === index.signature && navigationCache.historyEpoch === index.historyEpoch &&
            navigationCache.indexedBytes === index.indexedBytes && navigationCache.digest === index.digest) {
          this.navigationPages.delete(navigationKey!);
          this.navigationPages.set(navigationKey!, navigationCache);
          this.navigationCacheHits++;
          return structuredClone(navigationCache.data);
        }
        const emptyQuery = query.operation === "sync" ? JSON.stringify(query) : undefined;
        const cached = emptyQuery === undefined ? undefined : this.emptySyncs.get(session.nativeSessionId);
        // A file changed between ensureIndex and this open still needs a full prefix comparison.
        if (cached && cached.query === emptyQuery && journal.signature === index.signature &&
            cached.historyEpoch === index.historyEpoch && cached.indexedBytes === index.indexedBytes && cached.digest === index.digest) {
          this.emptySyncHits++;
          return structuredClone(cached.data);
        }
        const saved = bootstrap?.checkpoint;
        const resume = saved && query.operation === "sync" && !query.options.tail && !query.options.q?.trim() &&
          saved.source.historyEpoch === index.historyEpoch && saved.source.indexedBytes <= index.indexedBytes &&
          index.signature === journal.signature && saved.excludeSubagents === Boolean(query.options.excludeSubagents) &&
          saved.excludeTools === Boolean(query.options.excludeTools) &&
          (query.options.after ?? 0) >= saved.events.watermark && (query.options.usersAfter ?? 0) >= saved.users.watermark
          ? saved : undefined;
        const mapper = resume ? resume.mapper.fork() : new NativeEventMapper(session.id, `native:${index.historyEpoch}`, this.secrets);
        const budget = query.operation === "sync" ? Math.floor((HISTORY_REPLY_BUDGET - 4096) / 3) : HISTORY_REPLY_BUDGET - 4096;
        const collectors: PageCollector[] = [];
        const navigation = query.operation === "user-overview" || query.operation === "user-window"
          ? new UserNavigationCollector(query.operation === "user-window" ? query.options : undefined) : undefined;
        if (query.operation === "history") collectors.push(new PageCollector(query.options, budget));
        else if (query.operation === "user-messages") collectors.push(new PageCollector({ ...query.options, view: "user", compact: true, visible: true }, budget, true));
        else if (query.operation === "search") collectors.push(searchCollector(query.options, budget));
        else if (query.operation === "sync") {
          const limit = query.options.limit ?? 200;
          collectors.push(new PageCollector({
            after: query.options.after, tail: query.options.tail === true, limit, compact: true, visible: true,
            ...(query.options.excludeSubagents ? { excludeSubagents: true } : {}),
            ...(query.options.excludeTools ? { excludeTools: true } : {}),
          }, budget));
          collectors.push(new PageCollector({ after: query.options.usersAfter, tail: query.options.tail === true, limit, view: "user", compact: true, visible: true }, budget, true));
          if (query.options.q?.trim()) collectors.push(searchCollector({ q: query.options.q, after: query.options.searchAfter ?? 0, limit }, budget));
        }
        let selected: StoredEvent | undefined;
        let highWatermark = resume?.events.watermark ?? 0;
        if (resume) {
          collectors[0]!.resume(resume.events);
          collectors[1]!.resume(resume.users);
        }
        if (!resume || resume.source !== index) {
          // A stat/anchor match permits append continuity, but not reuse of mapper state from a
          // possibly rewritten middle. Verify the entire prefix without decoding or projecting it.
          const hash = resume ? await hashPrefix(journal.file, resume.source.indexedBytes, this.readBytes) : undefined;
          if (hash && hash.copy().digest("hex") !== resume?.source.fullDigest) throw new JournalChanged("Native sync prefix changed");
          this.projectionScans++;
          const scanned = await this.scan(journal.file, index.indexedBytes, (record, offset, length) => {
            const event = mapper.map(record.event, record.message, query.operation === "user-messages" ? "navigation" : "all");
            if (!event) return;
            const projection = new NativePageEvent(event, record.message?.hasText);
            const stored = { sequence: offset + 1, event };
            if (navigation && projection.isUserIndex) navigation.add(stored, projection.publicText);
            if (projection.visible) highWatermark = stored.sequence;
            if (query.operation === "event" && event.id === query.eventId) {
              if (selected) throw new UnavailableJournal("Native event ID is ambiguous");
              selected = stored;
            }
            for (const collector of collectors) collector.add(stored, projection, length);
          }, false, undefined, hash && resume ? { hash, start: resume.source.indexedBytes } : undefined);
          if (index.fullDigest && scanned.digest !== index.fullDigest) throw new JournalChanged("Native history changed during projection");
          index.fullDigest = scanned.digest;
        }
        if (navigation && navigationKey !== undefined) {
          const result = query.operation === "user-overview" ? navigation.overview(highWatermark) : navigation.window(highWatermark);
          this.navigationPages.delete(navigationKey);
          this.navigationPages.set(navigationKey, {
            nativeSessionId: session.nativeSessionId, historyEpoch: index.historyEpoch, indexedBytes: index.indexedBytes,
            digest: index.digest, query: navigationKey, data: structuredClone(result),
          });
          while (this.navigationPages.size > 8) this.navigationPages.delete(this.navigationPages.keys().next().value!);
          return result;
        }
        if (query.operation === "event") {
          if (!selected) throw new HistorySourceError("Event was not found in native history", 404);
          return selected;
        }
        if (query.operation === "sync") {
          const result: SyncPage = {
            events: collectors[0]!.page(), users: collectors[1]!.userPage(),
            ...(collectors[2] ? { search: collectors[2].page() } : {}), highWatermark,
          };
          const current = this.indexes.get(session.nativeSessionId);
          if (emptyQuery !== undefined && current?.historyEpoch === index.historyEpoch && current.digest === index.digest &&
              current.indexedBytes === index.indexedBytes && !result.events.events.length && !result.users.messages.length &&
              !result.search?.events.length && !result.events.hasMore && !result.users.hasMore && !result.search?.hasMore) {
            this.emptySyncs.set(session.nativeSessionId, {
              historyEpoch: index.historyEpoch, indexedBytes: index.indexedBytes, digest: index.digest,
              query: emptyQuery, data: structuredClone(result),
            });
          }
          const checkpoint = (bootstrapQuery !== undefined || resume !== undefined) && !query.options.q?.trim() && mapper.fitsCheckpoint(maxCheckpointBytes) ? {
            source: index, mapper, events: collectors[0]!.frontier(), users: collectors[1]!.frontier(),
            excludeSubagents: Boolean(query.options.excludeSubagents), excludeTools: Boolean(query.options.excludeTools),
          } : undefined;
          if (resume && checkpoint && bootstrap && current === index && bootstrap.checkpoint === resume) bootstrap.checkpoint = checkpoint;
          return saveBootstrap(result, checkpoint);
        }
        return query.operation === "user-messages" ? collectors[0]!.userPage() : collectors[0]!.page();
      });
      if (Buffer.byteLength(JSON.stringify(reply)) > HISTORY_REPLY_BUDGET) throw new HistorySourceError("Native history response exceeds the reply budget", 502);
      return reply;
    } catch (error) {
      throw this.sourceError(error);
    } finally { this.activeReads--; }
  }

  private async decodeRange(file: FileHandle, range: RecordRange, binary?: NativeBinaryRead) {
    if (!binary && range.length <= Math.min(readChunkBytes, this.maxRecordBytes)) {
      const buffer = Buffer.allocUnsafe(range.length);
      for (let offset = 0; offset < buffer.length;) {
        const n = await this.readBytes(file, buffer, offset, buffer.length - offset, range.offset + offset);
        if (!n) throw new JournalChanged();
        offset += n;
      }
      const parsed = parseBufferedRecord(buffer);
      this.maxBufferedRecordBytes = Math.max(this.maxBufferedRecordBytes, buffer.length);
      this.maxRetainedRecordChars = Math.max(this.maxRetainedRecordChars, buffer.length);
      return { parsed, digest: hash("sha256", buffer) };
    }
    const decoder = new NativeRecordDecoder(this.maxRecordBytes, true, false, this.secrets, binary);
    const digest = createHash("sha256"), buffer = Buffer.alloc(readChunkBytes);
    try {
      for (let position = 0; position < range.length;) {
        const count = await this.readBytes(file, buffer, 0, Math.min(buffer.length, range.length - position), range.offset + position);
        if (!count) throw new JournalChanged();
        const part = buffer.subarray(0, count);
        digest.update(part); await decoder.write(part);
        position += count;
        if (position % yieldEveryBytes < count) await yieldTurn();
      }
      const parsed = await decoder.finish();
      this.observeDecoder(decoder);
      return { parsed, digest: digest.digest("hex") };
    } finally { await decoder.discard(); }
  }

  private rememberEvent(session: Session, index: Pick<JournalIndex, "historyEpoch">, range: RecordRange, digest: string, event: StoredEvent["event"]) {
    const key = JSON.stringify([session.id, event.id]), previous = this.eventPositions.get(key);
    if (previous?.historyEpoch === index.historyEpoch) {
      if (previous.offset !== range.offset || previous.length !== range.length || previous.digest !== digest) {
        throw new JournalChanged("Previously read native event changed");
      }
      event.data = { ...previous.metadata, ...event.data };
    }
    const metadata: Record<string, unknown> = {};
    for (const name of ["user", "model", "modelName", "agentId", "agentName", "agentDisplayName", "agentDescription", "parentId", "parentToolCallId", "toolCallId"]) {
      if (event.data[name] !== undefined) metadata[name] = event.data[name];
    }
    this.eventPositions.delete(key);
    this.eventPositions.set(key, { ...range, id: event.id, type: event.type, digest, metadata, nativeSessionId: session.nativeSessionId, historyEpoch: index.historyEpoch });
    while (this.eventPositions.size > 512) this.eventPositions.delete(this.eventPositions.keys().next().value!);
  }

  private async readHistoryRange(session: Session, query: Extract<HistoryQuery, { operation: "history" }>, index: JournalIndex, journal: JournalHandle) {
    const started = performance.now();
    let page = await this.readRange(session, query, index, journal);
    const options = query.options;
    if (!options.compact || !options.visible || options.view && options.view !== "all" ||
        !options.tail && options.before === undefined) return page;
    const limit = options.limit ?? 100;
    const end = options.before === undefined ? page.highWatermark : Math.min(page.highWatermark, options.before - 1);
    const weight = (item: StoredEvent) => Buffer.byteLength(JSON.stringify(item)) + 1;
    let bytes = page.events.reduce((sum, item) => sum + weight(item), 0);
    const subagentScoped = Boolean(options.excludeSubagents || options.excludeTools || options.agentId || options.parentToolCallId);
    let scanRecords = subagentScoped ? 4096 : Math.min(500, limit);
    // Sparse tool/internal records should not cost one network round trip per byte-limited slice.
    for (let batch = 1; batch < 8 && page.hasEarlier && page.events.length < limit; batch++) {
      const before = page.scanBefore;
      if (before === undefined || before <= 1 || performance.now() - started >= 100) break;
      const remainingBytes = RANGE_BYTES * 2 - (end - (before - 1));
      if (remainingBytes <= 0) break;
      scanRecords = subagentScoped ? 4096 : Math.min(500, scanRecords * 2);
      const next = await this.readRange(session, { ...query, options: {
        ...options, tail: false, before, limit: limit - page.events.length,
      } }, index, journal, scanRecords, Math.min(RANGE_BYTES, remainingBytes));
      if (next.scanBefore === undefined || next.scanBefore >= before) throw new JournalChanged("Native history cursor did not advance");
      let first = next.events.length;
      while (first > 0) {
        const cost = weight(next.events[first - 1]!);
        if (bytes + cost > HISTORY_REPLY_BUDGET - 4096) break;
        bytes += cost;
        first--;
      }
      if (first === next.events.length && first > 0) break;
      const events = [...next.events.slice(first), ...page.events];
      page = {
        ...page, events, oldestCursor: events[0]?.sequence ?? null,
        cursor: page.events.length ? page.cursor : (next.events.length ? next.cursor : 0),
        hasEarlier: first > 0 || next.hasEarlier,
        scanBefore: first > 0 ? next.events[first]!.sequence : next.scanBefore,
      };
      if (first > 0) break;
    }
    return page;
  }

  private readRange(session: Session, query: Extract<HistoryQuery, { operation: "history" }>, index: JournalIndex, journal: JournalHandle,
    scanRecords?: number, byteBudget?: number): Promise<HistoryPage>;
  private readRange(session: Session, query: Extract<HistoryQuery, { operation: "sync" }>, index: JournalIndex, journal: JournalHandle,
    scanRecords?: number, byteBudget?: number): Promise<SyncPage>;
  private readRange(session: Session, query: RangeQuery, index: JournalIndex, journal: JournalHandle,
    scanRecords?: number, byteBudget?: number): Promise<HistoryPage | UserMessagesPage | SyncPage>;
  private async readRange(session: Session, query: RangeQuery, index: JournalIndex, journal: JournalHandle,
    scanRecords?: number, byteBudget = RANGE_BYTES) {
    const options: HistoryOptions = query.operation === "sync"
      ? { after: Math.min(query.options.after ?? 0, query.options.usersAfter ?? 0), ...(query.options.tail ? { tail: true } : {}) }
      : query.options;
    const reversed = options.tail === true || options.before !== undefined ||
      query.operation === "search" && options.tail === undefined && options.after === undefined;
    const highWatermark = Math.min(index.indexedBytes, options.snapshot ?? index.indexedBytes);
    const end = options.snapshot === undefined ? index.indexedBytes : await afterRecord(journal.file, options.snapshot, index.indexedBytes, this.readBytes);
    const subagentScoped = query.operation === "history"
      ? Boolean(options.excludeSubagents || options.excludeTools || options.agentId || options.parentToolCallId)
      : query.operation === "sync" && (query.options.excludeSubagents === true || query.options.excludeTools === true);
    const rangeBudget = query.operation === "search" || query.operation === "user-messages" || subagentScoped ? byteBudget
      : Math.min(byteBudget, Math.max(readChunkBytes, (scanRecords ?? query.options.limit ?? 200) * 4096));
    // Leave room for filtered events and the first prepend, not thousands of offscreen rows.
    const rootTail = query.operation === "sync" && query.options.tail && query.options.excludeSubagents && !query.options.excludeTools;
    const recordLimit = rootTail ? scanRecords ?? Math.min(4096, Math.max(320, (query.options.limit ?? 200) * 8))
      : query.operation === "history" && (!options.view || options.view === "all") && !subagentScoped
        ? scanRecords ?? Math.min(500, options.limit ?? 100) : 4096;
    const range = reversed
      ? await backwardRange(journal.file, options.before === undefined ? end :
        await afterRecord(journal.file, Math.max(0, options.before - 1), end, this.readBytes), this.readBytes, rangeBudget, true, recordLimit)
      : await forwardRange(journal.file, await afterRecord(journal.file, options.after ?? 0, end, this.readBytes), end, this.readBytes, rangeBudget);
    this.rangeReads++;
    const scanRange = async (from: number, to: number,
      visit: (record: ParsedNativeRecord, offset: number, length: number, digest: string) => void, digests = false) => {
      const scanned = await this.scan(journal.file, to, visit, digests, { start: from, maxBytes: to - from, maxRecords: Infinity });
      if (scanned.indexedBytes !== to) throw new JournalChanged("Native history range no longer ends at a committed record");
    };
    let cachedMapper: { offset: number; mapper: NativeEventMapper } | undefined;
    for (const candidate of this.tailMappers.values()) {
      if (candidate.sessionId === session.id && candidate.epoch === index.historyEpoch && candidate.offset <= range.from &&
          range.from - candidate.offset <= RANGE_BYTES && (!cachedMapper || candidate.offset > cachedMapper.offset)) cachedMapper = candidate;
    }
    const mapper = cachedMapper ? cachedMapper.mapper.fork() : new NativeEventMapper(session.id, `native:${index.historyEpoch}`, this.secrets);
    const observeContext = (record: ParsedNativeRecord) => {
      mapper.observeUserBoundary(record.event);
      if (object(record.event) && typeof record.event.type === "string" &&
          ["user.message", "assistant.message", "session.task_complete"].includes(record.event.type)) return;
      mapper.map(record.event, record.message);
    };
    if (cachedMapper) {
      await scanRange(cachedMapper.offset, range.from, observeContext);
    } else if (range.from > 0) {
      const context = await backwardRange(journal.file, range.from, this.readBytes, 256 * 1024, false);
      await scanRange(context.from, context.to, observeContext);
    }
    const rememberMapper = (offset: number, value: NativeEventMapper) => {
      const key = JSON.stringify([session.id, offset]);
      this.tailMappers.delete(key);
      this.tailMappers.set(key, { sessionId: session.id, epoch: index.historyEpoch, offset, mapper: value });
      while (this.tailMappers.size > 4) this.tailMappers.delete(this.tailMappers.keys().next().value!);
    };
    rememberMapper(range.from, mapper.fork());
    const budget = query.operation === "sync" ? Math.floor((HISTORY_REPLY_BUDGET - 4096) / 3) : HISTORY_REPLY_BUDGET - 4096;
    const collectors: PageCollector[] = [];
    const earlier = reversed && (query.operation === "sync" && query.options.excludeSubagents && !query.options.excludeTools ||
      query.operation === "history" && EarlierRootPage.matches(options)) ? new EarlierRootPage(session.nativeSessionId, index) : undefined;
    if (query.operation === "sync") {
      collectors.push(new PageCollector({
        after: query.options.after, tail: query.options.tail === true, limit: query.options.limit ?? 200, compact: true, visible: true,
        ...(query.options.excludeSubagents ? { excludeSubagents: true } : {}),
        ...(query.options.excludeTools ? { excludeTools: true } : {}),
      }, budget, false, undefined, earlier));
      collectors.push(new PageCollector({ after: query.options.usersAfter, tail: query.options.tail === true, limit: query.options.limit ?? 200, view: "user", compact: true, visible: true }, budget, true));
    } else if (query.operation === "user-messages") collectors.push(new PageCollector({ ...options, view: "user", compact: true, visible: true }, budget, true));
    else if (query.operation === "search") collectors.push(searchCollector(query.options, budget));
    else collectors.push(new PageCollector(options, budget, false, undefined, earlier));
    const rootOnly = (query.operation === "sync" || query.operation === "history") && query.options.excludeSubagents;
    await scanRange(range.from, range.to, (parsed, offset, length, digest) => {
      const position = { offset, length };
      this.navigationReader.verify(session.id, index.historyEpoch, position, digest);
      const event = mapper.map(parsed.event, parsed.message, rootOnly ? "root-range" : "all");
      if (!event) return;
      this.rememberEvent(session, index, position, digest, event);
      if (rootOnly && event.data.agentId !== undefined && !event.type.startsWith("subagent.")) return;
      const projection = new NativePageEvent(event, parsed.message?.hasText);
      for (const collector of collectors) collector.add({ sequence: position.offset + 1, event }, projection);
    }, true);
    rememberMapper(range.to, mapper);
    const finish = <T extends HistoryPage | UserMessagesPage>(page: T, after = options.after ?? 0): T => ({
      ...page, highWatermark,
      cursor: reversed ? page.cursor : page.hasMore ? page.cursor : Math.max(after, Math.min(range.to, highWatermark)),
      hasEarlier: page.hasEarlier || range.from > 0,
      hasMore: !reversed && (page.hasMore || range.to < end && after < highWatermark),
      scanBefore: reversed && !page.hasEarlier ? range.from + 1 : page.oldestCursor ?? range.from + 1,
    });
    if (query.operation === "user-messages") return finish(collectors[0]!.userPage());
    const events = finish(collectors[0]!.page(), query.operation === "sync" ? query.options.after ?? 0 : options.after ?? 0);
    // Let normal paging fill short pages, but look past a burst that hides the latest question or most rows.
    if (query.operation === "sync" && rootTail && recordLimit < 4096 && range.records.length === recordLimit &&
        range.from > 0 && (!collectors[1]!.frontier().matched || events.events.length < Math.min(20, query.options.limit ?? 200))) {
      return this.readRange(session, query, index, journal, 4096, byteBudget);
    }
    if (earlier?.boundary && this.indexes.get(session.nativeSessionId) === index && journal.signature === index.signature) {
      this.earlierPages.delete(session.id);
      this.earlierPages.set(session.id, earlier);
      while (this.earlierPages.size > maxBootstrapPages) this.earlierPages.delete(this.earlierPages.keys().next().value!);
    }
    if (query.operation === "sync") return {
      events,
      users: finish(collectors[1]!.userPage(), query.options.usersAfter ?? 0), highWatermark,
    };
    return events;
  }

  private beginRead(): void {
    if (this.closed) throw new HistorySourceError("Native history reader is closed", 502);
    if (this.activeReads >= this.maxConcurrentReads) throw new HistorySourceError("Native history is busy; retry shortly", 429, "history_busy");
    this.activeReads++;
  }

  private sourceError(error: unknown): HistorySourceError {
    if (error instanceof HistorySourceError) return error;
    if (error instanceof JournalChanged) return new HistorySourceError("Native history changed while reading; reload history", 409, "history_changed");
    if (error instanceof MissingJournalFile) return new HistorySourceError(error.message, 502, "history_missing");
    if (error instanceof MissingJournal || error instanceof UnavailableJournal) return new HistorySourceError(error.message.slice(0, 1024), 502);
    if (error instanceof NativeJsonLimitError) return new HistorySourceError(error.message, 502);
    if (error instanceof SyntaxError) return new HistorySourceError("Native history contains invalid JSON", 502);
    return new HistorySourceError("Native history could not be read safely", 502);
  }

  private async withSource<T>(
    nativeSessionId: string, expectedEpoch: string | undefined,
    read: (index: JournalIndex, journal: JournalHandle) => Promise<T>,
  ): Promise<{ historyEpoch: string; data: T }> {
    const assertEpoch = (index: JournalIndex | undefined) => {
      if (expectedEpoch !== undefined && expectedEpoch !== index?.historyEpoch) {
        throw new HistorySourceError("Native history changed or its integrity guard expired; reload history", 409, "history_changed");
      }
    };
    if (expectedEpoch !== undefined) {
      const path = join(copilotHome(this.home), "session-state", nativeSessionId, "events.jsonl");
      assertEpoch(epochGuards.get(path));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      let index: JournalIndex;
      try { index = await this.ensureIndex(nativeSessionId); }
      catch (error) {
        if (error instanceof JournalChanged && attempt === 0) continue;
        throw error;
      }
      assertEpoch(index);
      const journal = await openJournal(nativeSessionId, this.home);
      try {
        if (!sameIdentity(index.identity, journal.identity) || journal.size < index.observedBytes) throw new JournalChanged();
        const data = await read(index, journal);
        await this.verifySnapshot(journal, index);
        return { historyEpoch: index.historyEpoch, data };
      } catch (error) {
        if ((error instanceof SyntaxError || error instanceof NativeJsonLimitError) &&
            signature(await journal.file.stat()) !== journal.signature) {
          epochGuards.delete(journal.path);
          this.forget(nativeSessionId);
          throw new JournalChanged("Native history changed during decoding");
        }
        if (!(error instanceof JournalChanged)) throw error;
        epochGuards.delete(journal.path);
        this.forget(nativeSessionId);
        if (expectedEpoch !== undefined || attempt === 1) throw error;
      } finally { await journal.file.close(); }
    }
    throw new JournalChanged();
  }

  private async ensureIndex(nativeSessionId: string): Promise<JournalIndex> {
    if (this.closed) throw new UnavailableJournal("Native history reader is closed");
    const scan = this.scans.get(nativeSessionId);
    if (scan) {
      this.coalescedScans++;
      return scan;
    }
    const next = this.refreshIndex(nativeSessionId).finally(() => this.scans.delete(nativeSessionId));
    this.scans.set(nativeSessionId, next);
    return next;
  }

  private async refreshIndex(nativeSessionId: string): Promise<JournalIndex> {
    let journal: JournalHandle;
    try { journal = await openJournal(nativeSessionId, this.home); }
    catch (error) {
      if (error instanceof MissingJournal) {
        this.watch(nativeSessionId, join(copilotHome(this.home), "session-state", nativeSessionId, "events.jsonl"));
      }
      throw error;
    }
    try {
      const previous = epochGuards.get(journal.path);
      if (previous && sameIdentity(previous.identity, journal.identity) && previous.signature === journal.signature) {
        this.remember(nativeSessionId, previous);
        return previous;
      }
      const compatible = previous && sameIdentity(previous.identity, journal.identity) && journal.size >= previous.observedBytes &&
        (journal.size > previous.observedBytes || previous.indexedBytes <= 8192) &&
        await verifyGuards(journal.file, previous.guards, this.readBytes);
      const indexedBytes = await committedEnd(journal.file, journal.size, this.readBytes);
      const anchors = await guards(journal.file, indexedBytes, this.readBytes);
      if (epochGuards.get(journal.path)?.historyEpoch !== previous?.historyEpoch) {
        throw new JournalChanged("Native integrity guard changed during scan");
      }
      const unchangedPrefix = compatible && indexedBytes >= previous.indexedBytes;
      const index: JournalIndex = {
        path: journal.path, identity: journal.identity, signature: journal.signature,
        indexedBytes, observedBytes: journal.size, guards: anchors,
        digest: createHash("sha256").update(JSON.stringify([indexedBytes, anchors])).digest("hex"),
        historyEpoch: unchangedPrefix ? previous.historyEpoch : randomUUID(),
      };
      await this.verifySnapshot(journal, index);
      if (this.closed) throw new UnavailableJournal("Native history reader is closed");
      this.remember(nativeSessionId, index);
      this.completedScans++;
      return index;
    } catch (error) {
      if ((error instanceof SyntaxError || error instanceof NativeJsonLimitError) &&
          signature(await journal.file.stat()) !== journal.signature) {
        throw new JournalChanged("Native history changed during decoding");
      }
      throw error;
    } finally {
      await journal.file.close();
    }
  }

  private async verifySnapshot(journal: JournalHandle, index: JournalIndex): Promise<void> {
    const unchangedFile = (info: Stats, minimumSize: number) => {
      if (!info.isFile() || info.isSymbolicLink() || !sameIdentity(journal.identity, fileIdentity(info)) || info.size < minimumSize) {
        throw new JournalChanged();
      }
      requireCurrentUser(journal.path, info);
    };
    const current = await lstat(journal.path);
    unchangedFile(current, journal.size);
    if (signature(current) === journal.signature) return;
    if (current.size === journal.size && index.indexedBytes > 8192 ||
        !await verifyGuards(journal.file, index.guards, this.readBytes)) throw new JournalChanged("Native history snapshot changed");
    unchangedFile(await lstat(journal.path), current.size);
  }

  private async scan(
    file: FileHandle, to: number,
    visit: (record: ParsedNativeRecord, offset: number, length: number, digest: string) => void,
    recordDigests = false,
    bounds?: { start: number; maxBytes: number; maxRecords: number },
    prefix?: { hash: ReturnType<typeof createHash>; start: number },
  ): Promise<{ indexedBytes: number; digest: string }> {
    const start = bounds?.start ?? prefix?.start ?? 0;
    let position = start;
    let indexedBytes = start;
    let recordStart = start;
    let recordLength = 0;
    let records = 0;
    let processedSinceYield = 0;
    const chunk = Buffer.alloc(readChunkBytes);
    const digest = bounds ? undefined : prefix?.hash ?? createHash("sha256");
    let recordDigest: ReturnType<typeof createHash> | undefined;
    let decoder: NativeRecordDecoder | undefined;
    try {
      while (position < to) {
        if (this.closed) throw new UnavailableJournal("Native history reader is closed");
        const bytesRead = await this.readBytes(file, chunk, 0, Math.min(chunk.length, to - position), position);
        if (bytesRead === 0) throw new JournalChanged();
        const block = chunk.subarray(0, bytesRead);
        digest?.update(block);
        let from = 0;
        while (from < bytesRead) {
          const newline = block.indexOf(0x0a, from);
          const end = newline < 0 ? bytesRead : newline;
          const part = chunk.subarray(from, end);
          recordLength += part.length;
          let parsed: ParsedNativeRecord | undefined, lineDigest = "";
          if (!decoder && newline >= 0 && part.length <= this.maxRecordBytes) {
            parsed = parseBufferedRecord(part);
            if (parsed && recordDigests) lineDigest = hash("sha256", part);
            this.maxBufferedRecordBytes = Math.max(this.maxBufferedRecordBytes, part.length);
            this.maxRetainedRecordChars = Math.max(this.maxRetainedRecordChars, part.length);
          } else {
            decoder ??= new NativeRecordDecoder(this.maxRecordBytes, true, false, this.secrets);
            if (recordDigests) (recordDigest ??= createHash("sha256")).update(part);
            await decoder.write(part);
            if (newline >= 0) {
              parsed = await decoder.finish();
              this.observeDecoder(decoder);
              decoder = undefined;
              lineDigest = recordDigest?.digest("hex") ?? "";
              recordDigest = undefined;
            }
          }
          if (newline >= 0) {
            indexedBytes = position + newline + 1;
            records++;
            if (parsed) visit(parsed, recordStart, recordLength, lineDigest);
            if (bounds && (indexedBytes - start >= bounds.maxBytes || records >= bounds.maxRecords)) return { indexedBytes, digest: "" };
            recordStart = indexedBytes;
            recordLength = 0;
          }
          from = end + (newline < 0 ? 0 : 1);
        }
        position += bytesRead;
        processedSinceYield += bytesRead;
        if (processedSinceYield >= yieldEveryBytes) {
          processedSinceYield = 0;
          await yieldTurn();
        }
      }
      if (indexedBytes !== to) throw new JournalChanged("Native history no longer ends at a committed record");
      return { indexedBytes, digest: digest?.digest("hex") ?? "" };
    } finally {
      await decoder?.discard();
    }
  }

  private observeDecoder(decoder: NativeRecordDecoder): void {
    const footprint = decoder.footprint();
    if (footprint.streamed) this.streamedRecords++;
    this.maxBufferedRecordBytes = Math.max(this.maxBufferedRecordBytes, footprint.bufferedBytes);
    this.maxRetainedRecordChars = Math.max(this.maxRetainedRecordChars, footprint.retainedChars);
  }

  private async readJsonRecord(file: FileHandle, record: IndexedRecord, details: boolean): Promise<ParsedNativeRecord & { event: Record<string, unknown> }> {
    const decoder = new NativeRecordDecoder(this.maxRecordBytes, true, details, this.secrets);
    const chunk = Buffer.alloc(readChunkBytes);
    const digest = createHash("sha256");
    try {
      for (let position = 0; position < record.length;) {
        if (this.closed) throw new UnavailableJournal("Native history reader is closed");
        const bytesRead = await this.readBytes(file, chunk, 0, Math.min(chunk.length, record.length - position), record.offset + position);
        if (!bytesRead) throw new JournalChanged("Native history journal changed while reading");
        digest.update(chunk.subarray(0, bytesRead));
        await decoder.write(chunk.subarray(0, bytesRead));
        position += bytesRead;
        if (position % yieldEveryBytes < bytesRead) await yieldTurn();
      }
      if (digest.digest("hex") !== record.digest) throw new JournalChanged("Native tool record changed after scanning");
      const parsed = await decoder.finish();
      this.observeDecoder(decoder);
      const event = parsed?.event;
      if (!parsed || !object(event)) throw new UnavailableJournal("Native history record is not a JSON object");
      if (event.type !== record.type || !object(event.data) || event.data.toolCallId !== record.toolCallId || eventAgent(event) !== record.agentId) {
        throw new JournalChanged("Native history record changed after indexing");
      }
      return { ...parsed, event };
    } finally { await decoder.discard(); }
  }

  private async readTool(nativeSessionId: string, journal: JournalHandle, index: JournalIndex, toolCallId: string, agentId: string | undefined, allowed: boolean, eventId?: string): Promise<HistoryToolResult> {
    if (!text(toolCallId, 256) || (agentId !== undefined && !text(agentId, 256))) throw new UnavailableJournal("Tool call identifier is invalid");
    const key = JSON.stringify([toolCallId, agentId ?? null]);
    let positions = this.toolPositions.get(nativeSessionId);
    let cached = positions?.historyEpoch === index.historyEpoch && positions.digest === index.digest &&
      positions.indexedBytes === index.indexedBytes && journal.signature === index.signature ? positions.entries.get(key) : undefined;
    if (eventId) {
      const candidates = [...this.eventPositions.values()].filter(position => position.nativeSessionId === nativeSessionId &&
        position.historyEpoch === index.historyEpoch && position.metadata.toolCallId === toolCallId &&
        toolEventTypes.has(position.type) && (agentId === undefined || position.metadata.agentId === agentId));
      const anchor = candidates.find(position => position.id === eventId);
      if (anchor) {
        const sameScope = candidates.filter(position => position.metadata.agentId === anchor.metadata.agentId &&
          position.metadata.parentToolCallId === anchor.metadata.parentToolCallId);
        const start = sameScope.filter(position => position.type === "tool.execution_start");
        const complete = sameScope.filter(position => position.type === "tool.execution_complete");
        if (start.length === 1 && complete.length === 1 && start[0]!.offset < complete[0]!.offset) {
          const record = (value: EventPosition): IndexedRecord => ({
            type: value.type as ToolEventType, offset: value.offset, length: value.length, digest: value.digest, toolCallId,
            ...(typeof value.metadata.agentId === "string" ? { agentId: value.metadata.agentId } : {}),
            ...(typeof value.metadata.parentToolCallId === "string" ? { parentToolCallId: value.metadata.parentToolCallId } : {}),
          });
          cached = { start: record(start[0]!), complete: record(complete[0]!) };
        }
      }
    }
    let entry: ToolEntry;
    if (cached) {
      entry = cached;
      positions?.entries.delete(key);
      positions?.entries.set(key, cached);
      this.toolLookupHits++;
    } else {
      entry = {};
      let scope: string | undefined;
      let ambiguous = false;
      this.toolLookupScans++;
      const scanned = await this.scan(journal.file, index.indexedBytes, (parsed, offset, length, digest) => {
        const record = indexedRecord(parsed.event, offset, length, digest);
        if (!record || record.toolCallId !== toolCallId || (agentId !== undefined && record.agentId !== agentId)) return;
        const parent = record.parentToolCallId ??
          (record.type === "tool.execution_complete" && entry.start?.agentId === undefined ? entry.start?.parentToolCallId : undefined);
        const currentScope = JSON.stringify([record.agentId ?? "", record.agentId === undefined ? parent ?? "" : ""]);
        if (scope !== undefined && scope !== currentScope) { ambiguous = true; return; }
        scope = currentScope;
        const field = record.type === "tool.execution_start" ? "start" : "complete";
        if (entry[field]) entry.duplicate = true;
        else entry[field] = record;
      }, true);
      if (index.fullDigest && scanned.digest !== index.fullDigest) throw new JournalChanged();
      index.fullDigest = scanned.digest;
      if (ambiguous) return { status: "unavailable", tool: null, error: "Tool call ID is ambiguous across agents; specify agentId" };
      if (entry.duplicate) return { status: "unavailable", tool: null, error: "Tool call ID appears multiple times in native history" };
      if (!entry.start && !entry.complete) return { status: "missing", tool: null, error: "Tool call was not found in native history" };
      const current = this.indexes.get(nativeSessionId);
      if (current?.historyEpoch === index.historyEpoch && current.digest === index.digest && current.indexedBytes === index.indexedBytes) {
        if (!positions || positions.historyEpoch !== index.historyEpoch || positions.digest !== index.digest || positions.indexedBytes !== index.indexedBytes) {
          positions = { historyEpoch: index.historyEpoch, digest: index.digest, indexedBytes: index.indexedBytes, entries: new Map() };
          this.toolPositions.set(nativeSessionId, positions);
        }
        positions.entries.set(key, entry);
        while (positions.entries.size > maxToolPositions) positions.entries.delete(positions.entries.keys().next().value!);
      }
    }
    const start = entry.start ? await this.readJsonRecord(journal.file, entry.start, allowed) : undefined;
    const complete = entry.complete ? await this.readJsonRecord(journal.file, entry.complete, allowed) : undefined;
    if (eventId && start?.event.id !== eventId && complete?.event.id !== eventId) {
      throw new HistorySourceError("Tool event does not match the selected record", 404);
    }
    const details = allowed ? mergeDetails(toolCallId, start?.event, complete?.event, this.secrets) : { toolCallId, detailsCaptured: false };
    if (allowed) {
      details.detailsTruncated ||= start?.detailsTruncated === true || complete?.detailsTruncated === true;
      details.detailsRedacted ||= start?.detailsRedacted === true || complete?.detailsRedacted === true;
    }
    if (!allowed && start) setMetadata(details, start.event, true, this.secrets);
    if (!allowed && complete) {
      setMetadata(details, complete.event, false, this.secrets);
      if (typeof recordData(complete.event).success === "boolean") details.success = recordData(complete.event).success as boolean;
    }
    return { status: "found", tool: details };
  }

  private evict(): void {
    for (const [key] of this.indexes) {
      if (this.indexes.size <= this.maxCachedSessions) return;
      this.forget(key);
    }
  }

  private remember(nativeSessionId: string, index: JournalIndex): void {
    const current = epochGuards.get(index.path);
    if (current?.historyEpoch === index.historyEpoch &&
        (current.indexedBytes > index.indexedBytes || current.observedBytes > index.observedBytes)) index = current;
    const positions = this.toolPositions.get(nativeSessionId);
    if (positions && (positions.historyEpoch !== index.historyEpoch || positions.digest !== index.digest || positions.indexedBytes !== index.indexedBytes)) {
      this.toolPositions.delete(nativeSessionId);
    }
    const watched = this.indexes.get(nativeSessionId);
    if (!watched || !sameIdentity(watched.identity, index.identity)) {
      this.watchers.get(nativeSessionId)?.();
      this.watchers.delete(nativeSessionId);
    }
    this.indexes.delete(nativeSessionId);
    this.indexes.set(nativeSessionId, index);
    epochGuards.delete(index.path);
    epochGuards.set(index.path, index);
    while (epochGuards.size > maxEpochGuards) epochGuards.delete(epochGuards.keys().next().value!);
    this.evict();
    this.watch(nativeSessionId, index.path);
  }

  private forget(key: string): void {
    this.indexes.delete(key);
    this.emptySyncs.delete(key);
    this.toolPositions.delete(key);
    for (const [id, page] of this.bootstrapPages) if (page.nativeSessionId === key) this.bootstrapPages.delete(id);
    for (const [id, page] of this.earlierPages) if (page.nativeSessionId === key) this.earlierPages.delete(id);
    for (const [id, page] of this.navigationPages) if (page.nativeSessionId === key) this.navigationPages.delete(id);
    this.watchers.get(key)?.();
    this.watchers.delete(key);
  }

  private watch(nativeSessionId: string, path: string): void {
    if (this.closed || !this.onChange || this.watchers.has(nativeSessionId)) return;
    while (this.watchers.size >= this.maxCachedSessions) this.forget(this.watchers.keys().next().value!);
    const notify = () => {
      if (this.closed || this.watchers.get(nativeSessionId) !== dispose) return;
      try { this.onChange?.(nativeSessionId); } catch { /* Observers cannot disrupt native reads. */ }
    };
    const listener = (current: Stats, previous: Stats) => {
      if (signature(current) !== signature(previous) && signature(current) !== this.indexes.get(nativeSessionId)?.signature) notify();
    };
    let events: FSWatcher | undefined;
    const dispose = () => {
      events?.close();
      unwatchFile(path, listener);
    };
    this.watchers.set(nativeSessionId, dispose);
    // Native notifications are hints only. Keep polling for replacement, missing files and unsupported filesystems.
    watchFile(path, { persistent: false, interval: this.watchIntervalMs }, listener);
    if (this.indexes.has(nativeSessionId)) {
      try {
        events = watch(path, { persistent: false }, notify);
        events.on("error", () => events?.close());
      } catch { /* Polling remains active. */ }
    }
  }
}

// A backward scan often projects an earlier screenful before reaching its tail. Retain only
// already-compacted root rows, never raw records or tool bodies. A miss does the normal read.
class EarlierRootPage {
  private readonly rows: { stored: StoredEvent; bytes: number }[] = [];
  private bytes = 0;
  boundary: number | undefined;
  constructor(readonly nativeSessionId: string, readonly source: JournalIndex) {}
  static matches(options: HistoryOptions) {
    return !options.after && options.visible && options.compact && options.excludeSubagents && !options.excludeTools &&
      !options.agentId && !options.parentToolCallId && (!options.view || options.view === "all") && options.snapshot === undefined;
  }
  add(stored: StoredEvent, bytes: number, boundary: number) {
    this.boundary = boundary;
    this.rows.push({ stored, bytes });
    this.bytes += bytes;
    while (this.rows.length > 256 || this.bytes > Math.min(256 * 1024, HISTORY_REPLY_BUDGET - 4096)) this.bytes -= this.rows.shift()!.bytes;
  }
  page(options: HistoryOptions, index: JournalIndex): HistoryPage | undefined {
    if (index !== this.source || !options.before || options.tail || !EarlierRootPage.matches(options)) return;
    const end = options.before === this.boundary ? this.rows.length : this.rows.findIndex(row => row.stored.sequence === options.before);
    const start = end - (options.limit ?? 100);
    // Require a known predecessor too: hasEarlier and the exclusive cursor must be exact.
    if (start < 1 || start >= end) return;
    const events = structuredClone(this.rows.slice(start, end).map(row => row.stored));
    const oldestCursor = events[0]!.sequence;
    return { events, oldestCursor, cursor: events.at(-1)!.sequence, scanBefore: oldestCursor, highWatermark: index.indexedBytes, hasEarlier: true, hasMore: false };
  }
}

export class PageCollector {
  private readonly rows: { sequence: number; endSequence: number; bytes: number; stored?: StoredEvent; user?: UserMessageEntry }[] = [];
  private readonly reversed: boolean;
  private readonly limit: number;
  private readonly folder: ToolGroupFolder | null;
  private bytes = 0;
  private matches = 0;
  private preceding = false;
  private highWatermark = 0;
  private readonly tail: { sequence: number; projection: NativePageEvent; length: number }[] = [];
  private tailBytes = 0;

  constructor(
    private readonly options: HistoryOptions,
    private readonly budget: number,
    private readonly users = false,
    private readonly search?: string,
    private readonly earlier?: EarlierRootPage,
  ) {
    this.reversed = options.tail === true || options.before !== undefined;
    this.limit = Math.min(users ? 1000 : 500, Math.max(1, options.limit ?? 100));
    this.folder = options.excludeTools && !users && search === undefined && (!options.view || options.view === "all")
      ? new ToolGroupFolder() : null;
  }

  frontier(): Frontier { return { watermark: this.highWatermark, matched: this.preceding || this.matches > 0 }; }
  resume(from: Frontier): void { this.highWatermark = from.watermark; this.preceding = from.matched; }

  private pushStored(selected: StoredEvent, endSequence: number): void {
    this.matches++;
    if (!this.reversed && this.rows.length && (this.rows.length >= this.limit || this.bytes >= this.budget)) return;
    const bytes = Buffer.byteLength(JSON.stringify(selected)) + 1;
    if (bytes > this.budget) throw new HistorySourceError("Native history event exceeds the reply budget", 502);
    if (!this.reversed && this.bytes + bytes > this.budget) { this.bytes = this.budget; return; }
    this.rows.push({ sequence: selected.sequence, endSequence, bytes, stored: selected });
    this.bytes += bytes;
    while (this.rows.length > this.limit || this.bytes > this.budget) {
      const removed = this.rows.shift()!;
      this.bytes -= removed.bytes;
      this.earlier?.add(removed.stored!, removed.bytes, this.rows[0]!.sequence);
    }
  }

  private flushFolder(): void {
    const flushed = this.folder?.flush();
    if (flushed) this.pushStored(flushed.stored, flushed.endSequence);
  }

  add(stored: StoredEvent, projection: NativePageEvent, length?: number): void {
    const { sequence } = stored;
    const view = this.options.view;
    if (this.options.snapshot !== undefined && sequence > this.options.snapshot) return;
    if (this.options.visible && !projection.visible) return;
    if (view === "user" ? !projection.isUserIndex : view && view !== "all" && projection.category !== view) return;
    this.highWatermark = sequence;
    if (this.folder) {
      if (!matchesScopeFilter(projection.event, this.options)) return;
      if (this.options.before !== undefined && sequence >= this.options.before) return;
      if (!this.reversed && sequence <= (this.options.after ?? 0)) { this.preceding = true; return; }
      if (isToolExecutionEvent(projection.event)) {
        for (const folded of this.folder.observeTool(stored)) this.pushStored(folded.stored, folded.endSequence);
        return;
      }
      this.flushFolder();
    } else {
      if (!matchesSubagentFilter(projection.event, this.options)) return;
      if (this.search !== undefined && !projection.searchText().includes(this.search)) return;
      if (this.options.before !== undefined && sequence >= this.options.before) return;
      if (!this.reversed && sequence <= (this.options.after ?? 0)) { this.preceding = true; return; }
    }
    if (this.users) {
      this.matches++;
      if (!this.reversed && this.rows.length && (this.rows.length >= this.limit || this.bytes >= this.budget)) return;
      const event = projection.event;
      const user: UserMessageEntry = {
        sequence, id: event.id, sessionId: event.sessionId, generation: event.generation,
        timestamp: event.timestamp, ...navigationPreview(event.data, projection.publicText),
      };
      const bytes = Buffer.byteLength(JSON.stringify(user)) + 1;
      if (bytes > this.budget) throw new HistorySourceError("Native history event exceeds the reply budget", 502);
      if (!this.reversed && this.bytes + bytes > this.budget) { this.bytes = this.budget; return; }
      this.rows.push({ sequence, endSequence: sequence, bytes, user });
      this.bytes += bytes;
      while (this.rows.length > this.limit || this.bytes > this.budget) this.bytes -= this.rows.shift()!.bytes;
      return;
    }
    // Full scans still verify every record and advance mapper state. Only compact surviving tail rows.
    if (length !== undefined && this.options.tail && this.options.compact && !this.folder && this.search === undefined) {
      this.tail.push({ sequence, projection, length });
      this.tailBytes += length;
      if (this.tail.length > this.limit) {
        this.tailBytes -= this.tail.shift()!.length;
        this.matches++;
      }
      if (this.tailBytes > this.budget) this.flushTail();
      return;
    }
    let event = this.options.compact ? projection.compact() : projection.event;
    if (this.search !== undefined) {
      const found = projection.publicText.toLocaleLowerCase().indexOf(this.search);
      const start = Math.max(0, found - 80);
      event = { ...event, data: { ...event.data, searchPreview: preview(projection.publicText.slice(start, start + 320), 320) } };
    }
    this.pushStored({ sequence, event }, sequence);
  }

  private flushTail() {
    for (const { sequence, projection } of this.tail) this.pushStored({ sequence, event: projection.compact() }, sequence);
    this.tail.length = this.tailBytes = 0;
  }

  private boundaries() {
    return {
      cursor: this.rows.at(-1)?.endSequence ?? this.options.after ?? 0,
      oldestCursor: this.rows[0]?.sequence ?? null,
      hasEarlier: this.reversed ? this.matches > this.rows.length : this.rows.length > 0 && this.preceding,
      hasMore: !this.reversed && this.matches > this.rows.length,
      highWatermark: this.highWatermark,
    };
  }

  page(): HistoryPage {
    this.flushFolder();
    this.flushTail();
    return { ...this.boundaries(), events: this.rows.map(row => row.stored!) };
  }

  userPage(): UserMessagesPage {
    return { ...this.boundaries(), messages: this.rows.map((row) => row.user!) };
  }
}

export function searchCollector(options: SearchOptions, budget: number): PageCollector {
  const tail = options.tail === true || (options.tail === undefined && options.after === undefined && options.before === undefined);
  return new PageCollector({ ...options, tail, compact: true, visible: true }, budget, false, options.q.trim().toLocaleLowerCase());
}
