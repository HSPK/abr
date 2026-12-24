import { createHash, randomUUID } from "node:crypto";
import { textSnapshot } from "../../extensions/copilot/tool-details.mjs";
import type { Command } from "../protocol.js";
import type { InteractionSnapshot, PendingInteraction } from "../protocol/interaction-protocol.js";
import { CodexRejected, fields, identifier, type CodexRpc, type Fields, type RpcId } from "./rpc.js";

type Stamp = { id: RpcId; thread: string; started: number };
type Approval = Stamp & {
  aliases: Set<RpcId>; turn: string; key: string; request: PendingInteraction; bytes: number; unverified: boolean;
};
const recentDecisions = 4096;

// App Server allocates monotonically increasing integer request IDs and replays
// the original ID. Keep an eviction watermark per thread, never across servers.
type Watermark = { id: number; started: number; uncertainTurn?: string };
type ReplayState = {
  recent: Map<string, Stamp>;
  floors: Map<string, Watermark>;
  exceptions: Map<string, { thread: string; turn: string }>;
};
const retired = new WeakMap<Set<string>, ReplayState>();
const exceptionBudget = 4096;
const localReview = "Some approvals could not be verified. Review pending requests in the Codex terminal.";

function covered(id: RpcId, started: number, by: Pick<Stamp, "id" | "started">) {
  return typeof id === "number" && typeof by.id === "number" && id <= by.id ||
    started > 0 && started < by.started;
}

// A thread may disappear while the control socket is down. Only reconcile
// after the last inventory page, not during a transient disconnect.
export function approvalInventory(answered: Set<string>) {
  const replay = retired.get(answered);
  const unseen = new Set<string>();
  if (replay) {
    for (const item of replay.exceptions.values()) unseen.add(item.thread);
    for (const [id, floor] of replay.floors) if (floor.uncertainTurn) unseen.add(id);
  }
  return {
    seen(id: string) { unseen.delete(id); },
    finish() {
      if (!replay || !unseen.size) return;
      for (const [key, item] of replay.exceptions) if (unseen.has(item.thread)) replay.exceptions.delete(key);
      for (const [id, floor] of replay.floors) if (unseen.has(id)) delete floor.uncertainTurn;
    },
  };
}

function digest(...values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export class Approvals {
  private readonly pending = new Map<string, Approval>();
  private readonly files = new Map<string, { turn: string; paths: string }>();
  private incomplete = false;
  private pendingBytes = 0;

  private readonly retired;

  constructor(private readonly answered: Set<string>, private readonly secrets: string[] = []) {
    if (!retired.has(answered)) retired.set(answered, { recent: new Map(), floors: new Map(), exceptions: new Map() });
    this.retired = retired.get(answered)!;
  }

  snapshot(): InteractionSnapshot {
    const requests: PendingInteraction[] = [];
    let bytes = 0;
    for (const item of this.pending.values()) {
      if (requests.length === 16 || bytes + item.bytes > 120 * 1024) break;
      bytes += item.bytes;
      requests.push(item.request);
    }
    return { requests, incomplete: this.incomplete || requests.length < this.pending.size,
      ...(this.incomplete && { note: localReview }) };
  }

  get size() { return this.pending.size; }

  observeFiles(params: Fields) {
    const item = fields(params.item);
    const id = item.id ?? params.itemId;
    const changes = item.changes ?? params.changes;
    if (!identifier(params.turnId) || !identifier(id) || !Array.isArray(changes)) return;
    const key = digest(params.turnId, id);
    this.files.delete(key);
    if (!changes.length || changes.length > 8192) return;
    const paths = changes.map(change => fields(change).path);
    if (paths.some(path => typeof path !== "string" || !path || /[\r\n]/.test(path))) return;
    const text = paths.join("\n");
    if (text.length <= 8192) {
      this.files.set(key, { turn: params.turnId, paths: text });
      if (this.files.size > 64) this.files.delete(this.files.keys().next().value!);
    }
  }

  add(method: string, params: Fields, id: RpcId) {
    const { threadId, turnId, itemId, approvalId, kind, command, cwd, availableDecisions } = params;
    if (!identifier(threadId) || !identifier(turnId) || !identifier(itemId)) return;
    const execution = method === "item/commandExecution/requestApproval";
    if (!execution && method !== "item/fileChange/requestApproval") return;
    const requestId = digest(typeof id, id);
    // 0.180.0 replays the original RPC id. Also guard against aliases, without
    // collapsing distinct approvalId callbacks for the same command item.
    const key = digest(threadId, turnId, itemId, method, approvalId, kind ?? "command");
    const floor = this.retired.floors.get(threadId);
    const started = typeof params.startedAtMs === "number" ? params.startedAtMs : 0;
    if (this.answered.has(key)) return;
    const belowFloor = floor && covered(id, started, floor) && !this.retired.exceptions.has(key);
    if (belowFloor && floor.uncertainTurn !== turnId) return;
    if (belowFloor) this.incomplete = true;
    for (const pending of this.pending.values()) {
      if (pending.key !== key) continue;
      if (pending.aliases.size < 16) pending.aliases.add(id);
      else this.retire(pending);
      return;
    }
    if (this.pending.has(requestId)) return;
    const paths = this.files.get(digest(turnId, itemId))?.paths;
    const message = textSnapshot([
      execution ? command : paths, cwd, params.reason,
    ].filter(value => typeof value === "string").join("\n"), this.secrets, 8192);
    const simple = execution
      ? (!kind || kind === "command") && typeof command === "string" && command.trim() &&
        !params.additionalPermissions && !params.networkApprovalContext &&
        (availableDecisions == null || (Array.isArray(availableDecisions) &&
          availableDecisions.includes("accept") && availableDecisions.includes("decline")))
      : paths && !params.grantRoot;
    const canRespond = Boolean(!belowFloor && simple && !message.truncated && !message.redacted);
    const request: PendingInteraction = {
      requestId, fingerprint: digest(method, id, params, paths, randomUUID()), kind: "permission",
      title: execution ? "Codex command" : "Codex file change",
      message: message.text, truncated: message.truncated, redacted: message.redacted, canRespond,
      ...(!canRespond && { localReason: belowFloor ? localReview : "Review this request in the Codex terminal" }),
    };
    const bytes = Buffer.byteLength(JSON.stringify(request)) + 256;
    if (this.pendingBytes + bytes > 1024 * 1024) {
      this.incomplete = true;
      return;
    }
    this.pendingBytes += bytes;
    this.pending.set(requestId, { id, thread: threadId, started, aliases: new Set([id]), turn: turnId,
      key, request, bytes, unverified: Boolean(belowFloor) });
  }

  private watermark(thread: string) {
    const { floors } = this.retired;
    const floor: Watermark = floors.get(thread) ?? { id: -Infinity, started: 0 };
    floors.delete(thread);
    floors.set(thread, floor);
    if (floors.size > recentDecisions) floors.delete(floors.keys().next().value!);
    return floor;
  }

  private retire(item: Approval) {
    const { recent, exceptions } = this.retired;
    this.pending.delete(item.request.requestId);
    this.pendingBytes -= item.bytes;
    exceptions.delete(item.key);
    // Only a newer decision on this thread can bury an unanswered request.
    // Pin those holes before the decision can roll out, never FIFO-evict them.
    for (const pending of this.pending.values()) {
      if (pending.unverified || pending.thread !== item.thread || !covered(pending.id, pending.started, item) ||
          exceptions.has(pending.key)) continue;
      if (exceptions.size < exceptionBudget) {
        exceptions.set(pending.key, { thread: pending.thread, turn: pending.turn });
      } else {
        this.watermark(pending.thread).uncertainTurn = pending.turn;
        this.incomplete = true;
      }
    }
    recent.set(item.key, { id: item.id, thread: item.thread, started: item.started });
    this.answered.add(item.key);
    while (this.answered.size > recentDecisions) {
      const oldest = this.answered.values().next().value!;
      const stamp = recent.get(oldest);
      if (stamp) {
        const floor = this.watermark(stamp.thread);
        if (typeof stamp.id === "number") floor.id = Math.max(floor.id, stamp.id);
        floor.started = Math.max(floor.started, stamp.started);
        recent.delete(oldest);
      }
      this.answered.delete(oldest);
    }
  }

  resolve(id: RpcId) {
    for (const item of this.pending.values()) if (item.aliases.has(id)) this.retire(item);
  }

  release(thread: string, turn?: string) {
    const { exceptions, floors } = this.retired;
    for (const [key, item] of exceptions) {
      if (item.thread === thread && (turn === undefined || item.turn === turn)) exceptions.delete(key);
    }
    const floor = floors.get(thread);
    if (floor && (turn === undefined || floor.uncertainTurn === turn)) delete floor.uncertainTurn;
  }

  finish(turn: string, thread?: string) {
    for (const item of this.pending.values()) if (item.turn === turn) this.retire(item);
    for (const [id, files] of this.files) if (files.turn === turn) this.files.delete(id);
    if (thread) this.release(thread, turn);
    if (!this.pending.size) this.incomplete = false;
  }

  respond(rpc: CodexRpc, command: Extract<Command, { kind: "respond" }>) {
    const item = this.pending.get(command.requestId);
    const action = command.response.action;
    if (!item?.request.canRespond || item.request.fingerprint !== command.requestFingerprint ||
        (action !== "allow_once" && action !== "deny") || this.answered.has(item.key)) {
      throw new CodexRejected("Codex approval no longer available; check the terminal");
    }
    this.retire(item);
    return rpc.reply(item.id, action === "allow_once" ? "accept" : "decline");
  }
}
