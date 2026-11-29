import { createStore, reconcile } from "solid-js/store";
import { batch } from "solid-js";
import { z } from "zod";
import type { Session } from "../../../../src/protocol.ts";
import {
  interactionSnapshotSchema, interactionResponseSchema,
  type PendingInteraction, type InteractionResponse,
} from "../../../../src/protocol/interaction-protocol.ts";
import { commandId } from "../../shared/command-id.ts";
import { failureMessage, RequestFailure, type Request } from "../../shared/request.ts";

type DeliveryStatus = "sending" | "queued" | "completed" | "rejected" | "delivery_unknown";
interface Delivery { status: DeliveryStatus; message: string }
export interface InteractionView {
  resetKey: number;
  sessionId: string | null;
  enabled: boolean;
  supported: boolean;
  waiting: boolean;
  loading: boolean;
  authoritative: boolean;
  requests: PendingInteraction[];
  incomplete: boolean;
  note: string;
  error: string;
  deliveries: Record<string, Delivery>;
}
const initial = (resetKey = 0): InteractionView => ({
  resetKey, sessionId: null, enabled: false, supported: false, waiting: false,
  loading: false, authoritative: false, requests: [], incomplete: false,
  note: "", error: "", deliveries: {},
});
export const createInteractionState = () => createStore<InteractionView>(initial());
const defaultState = createInteractionState();
const [interactionView] = defaultState;
export { interactionView };
export function interactionKey(request: PendingInteraction) {
  return JSON.stringify([request.kind, request.requestId, request.fingerprint]);
}
export function interactionLocked(request: PendingInteraction, view = interactionView) {
  const status = view.deliveries[interactionKey(request)]?.status;
  return status !== undefined && status !== "rejected";
}

const snapshotSchema = interactionSnapshotSchema.extend({
  sessionId: z.string(), generation: z.string(),
});
const resultSchema = z.object({
  commandId: z.string().uuid(), sessionId: z.string(), generation: z.string(),
  status: z.enum(["queued", "completed", "rejected", "delivery_unknown"]),
});
const receiptCommandSchema = z.object({
  id: z.string().uuid(), sessionId: z.string(), generation: z.string(),
  kind: z.literal("respond"),
});
const receiptSchema = z.object({
  command: receiptCommandSchema,
  pendingCommand: receiptCommandSchema.extend({
    requestId: z.string(), requestFingerprint: z.string(),
  }).optional(),
  result: resultSchema,
});
interface Target { sessionId: string; generation: string }
interface Receipt extends Target { id: string; key: string; requestId: string; fingerprint: string; status: DeliveryStatus }
interface Options { request: Request; onError: (error: unknown) => void; onChange?: () => void; state?: ReturnType<typeof createInteractionState> }
const MAX_RECEIPTS = 32;
const receiptScopes = new Map<string, Map<string, Receipt>>();
const MAX_RECEIPT_SCOPES = 128;
const deliveryMessages: Record<DeliveryStatus, string> = {
  sending: "Sending response…",
  queued: "Response queued. Waiting for Copilot to resolve this request.",
  completed: "Response completed by Copilot. Waiting for this request to leave the pending list; it cannot be submitted again.",
  rejected: "Copilot rejected this response. Refresh the request before trying again, or continue in the local terminal.",
  delivery_unknown: "Confirming response delivery. Your response is preserved and cannot be sent again. Check the local terminal if confirmation remains delayed.",
};

export class InteractionController {
  readonly view: ReturnType<typeof createInteractionState>[0];
  private readonly update: ReturnType<typeof createInteractionState>[1];
  private target: Target | null = null;
  private epoch = 0;
  private readVersion = 0;
  private readAbort: AbortController | null = null;
  private operation: Promise<void> | null = null;
  private rerun = false;
  private receipts = new Map<string, Receipt>();
  private options: Options;
  constructor(options: Options) { this.options = options; [this.view, this.update] = options.state ?? defaultState; }
  private scope() { return JSON.stringify([this.target?.sessionId, this.target?.generation]); }
  private bindReceipts() { this.receipts = receiptScopes.get(this.scope()) ?? this.receipts; }

  setSession(session: Session | null, enabled: boolean): void {
    const interactionView = this.view, updateInteractionView = this.update;
    const changed = session?.id !== this.target?.sessionId || session?.generation !== this.target?.generation;
    if (changed) {
      this.reset();
      this.target = session ? { sessionId: session.id, generation: session.generation } : null;
      this.bindReceipts();
    }
    const supported = Boolean(session?.capabilities.interactions);
    const ready = Boolean(session && enabled && supported && session.connected);
    const activate = ready && !interactionView.enabled;
    if (!ready && interactionView.enabled) this.invalidateRead();
    updateInteractionView({
      sessionId: session?.id ?? null, supported, enabled: ready,
      waiting: session?.activity === "waiting_input" || session?.activity === "waiting_permission" ||
        (session?.pendingInteractions ?? 0) > 0,
      ...(!ready ? { authoritative: false, loading: false } : {}),
    });
    if (activate || (changed && ready)) void this.sync();
  }

  clear(): void {
    receiptScopes.clear();
    this.reset();
  }

  private reset(): void {
    this.epoch++;
    this.invalidateRead();
    this.target = null;
    this.receipts = new Map();
    this.update(reconcile(initial(this.view.resetKey + 1)));
    this.options.onChange?.();
  }

  private invalidateRead() {
    this.readVersion++;
    this.readAbort?.abort();
    this.readAbort = null;
    this.operation = null;
    this.rerun = false;
  }

  sync(signal?: AbortSignal): Promise<void> {
    const interactionView = this.view, updateInteractionView = this.update;
    if (!this.target || !interactionView.enabled || signal?.aborted) return Promise.resolve();
    if (this.operation) { this.rerun = true; return this.operation; }
    this.bindReceipts();
    const target = { ...this.target }, epoch = this.epoch, version = this.readVersion;
    const controller = new AbortController();
    this.readAbort = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const current = () => epoch === this.epoch && version === this.readVersion;
    const operation = (async () => {
      do {
        this.rerun = false;
        updateInteractionView("loading", true);
        try {
          await this.reconcileReceipts(combined, current);
          if (!current() || combined.aborted) return;
          const raw = await this.options.request(
            `/api/sessions/${encodeURIComponent(target.sessionId)}/interactions?generation=${encodeURIComponent(target.generation)}`,
            { signal: combined },
          );
          if (!current()) return;
          const parsed = snapshotSchema.safeParse(raw);
          if (!parsed.success || parsed.data.sessionId !== target.sessionId || parsed.data.generation !== target.generation) {
            throw new RequestFailure("protocol");
          }
          const snapshot = parsed.data;
          const keys = new Set(snapshot.requests.map(interactionKey));
          if (keys.size !== snapshot.requests.length) throw new RequestFailure("protocol");
          for (const [key] of this.receipts) {
            if (!keys.has(key) && !snapshot.incomplete) this.receipts.delete(key);
          }
          if (!this.receipts.size) receiptScopes.delete(this.scope());
          const deliveries = Object.fromEntries(Object.entries(interactionView.deliveries)
            .filter(([key, delivery]) => keys.has(key) && delivery.status === "rejected"));
          for (const [key, receipt] of this.receipts) deliveries[key] = { status: receipt.status, message: deliveryMessages[receipt.status] };
          batch(() => {
            updateInteractionView("deliveries", reconcile(deliveries));
            updateInteractionView("requests", reconcile(snapshot.requests, { key: "fingerprint" }));
            updateInteractionView({
              incomplete: snapshot.incomplete, note: snapshot.note ?? "", error: "", authoritative: true,
            });
          });
        } catch (error) {
          if (!current()) return;
          updateInteractionView({ authoritative: false, error: failureMessage(error) });
          this.forwardAuth(error);
        } finally {
          if (current()) {
            updateInteractionView("loading", false);
            this.options.onChange?.();
          }
        }
      } while (this.rerun && current() && !combined.aborted && interactionView.enabled);
    })();
    this.operation = operation;
    void operation.finally(() => {
      if (this.operation === operation) { this.operation = null; this.readAbort = null; }
    });
    return operation;
  }

  refresh(): Promise<void> { return this.sync(); }

  private forwardAuth(error: unknown) {
    if (error instanceof RequestFailure && error.kind === "auth") this.options.onError(error);
  }

  private delivery(key: string, status: DeliveryStatus, message: string) {
    this.update("deliveries", key, { status, message });
    this.options.onChange?.();
  }

  private applyResult(receipt: Receipt, raw: unknown) {
    const parsed = resultSchema.safeParse(raw);
    if (!parsed.success || parsed.data.commandId !== receipt.id ||
        parsed.data.sessionId !== receipt.sessionId || parsed.data.generation !== receipt.generation) {
      throw new RequestFailure("protocol");
    }
    const status = parsed.data.status;
    // Keep settled markers until authoritative removal: pending snapshots can lag SDK success.
    if (receipt.status === "completed") return;
    receipt.status = status;
    if (status === "rejected") this.receipts.delete(receipt.key);
    this.delivery(receipt.key, status, deliveryMessages[status]);
  }

  private async reconcileReceipts(signal: AbortSignal, current: () => boolean) {
    for (const receipt of [...this.receipts.values()]) {
      if (receipt.status !== "queued" && receipt.status !== "sending" && receipt.status !== "delivery_unknown") continue;
      const raw = await this.options.request(`/api/commands/${encodeURIComponent(receipt.id)}`, { signal });
      if (!current()) return;
      const parsed = receiptSchema.safeParse(raw);
      if (!parsed.success || parsed.data.command.id !== receipt.id ||
          parsed.data.command.sessionId !== receipt.sessionId || parsed.data.command.generation !== receipt.generation) {
        throw new RequestFailure("protocol");
      }
      // Public command metadata excludes request identity even while queued. Only the optional
      // pending payload carries it; settled receipts bind to the UUID and exact session instead.
      const pending = parsed.data.pendingCommand;
      if (pending && (pending.id !== receipt.id || pending.sessionId !== receipt.sessionId ||
          pending.generation !== receipt.generation || pending.requestId !== receipt.requestId ||
          pending.requestFingerprint !== receipt.fingerprint)) throw new RequestFailure("protocol");
      this.applyResult(receipt, parsed.data.result);
    }
  }

  async respond(request: PendingInteraction, response: InteractionResponse): Promise<void> {
    const interactionView = this.view;
    this.bindReceipts();
    const key = interactionKey(request);
    const known = interactionView.requests.find(item => interactionKey(item) === key);
    if (!this.target || !interactionView.enabled || !interactionView.authoritative || !known ||
        !known.canRespond || this.receipts.has(key) || interactionLocked(known, interactionView)) return;
    const valid = interactionResponseSchema.safeParse(response);
    const matching = known.kind === "permission" ? ["allow_once", "deny"] :
      known.kind === "question" ? ["answer", "decline"] : ["submit", "cancel"];
    if (!valid.success || !matching.includes(response.action) ||
        (known.truncated && response.action !== "deny") ||
        (response.action === "answer" && (response.wasFreeform
          ? !known.allowFreeform : !known.choices?.includes(response.answer))) ||
        JSON.stringify(response).length > 32768) {
      this.delivery(key, "rejected", "This response is not supported by the current request. Check the fields or use the local terminal.");
      return;
    }
    if (this.receipts.size >= MAX_RECEIPTS || !receiptScopes.has(this.scope()) && receiptScopes.size >= MAX_RECEIPT_SCOPES) {
      this.delivery(key, "rejected", "Too many responses are awaiting confirmation. Refresh or continue in the local terminal.");
      return;
    }
    let id: string;
    try { id = commandId(); }
    catch {
      this.delivery(key, "rejected", "Secure response IDs are unavailable. Use a secure browser connection or the local terminal.");
      return;
    }
    const epoch = this.epoch;
    const receipt: Receipt = { ...this.target, id, key, requestId: known.requestId, fingerprint: known.fingerprint, status: "sending" };
    this.receipts.set(key, receipt);
    receiptScopes.set(this.scope(), this.receipts);
    this.delivery(key, "sending", "Sending response…");
    try {
      const raw = await this.options.request<{ result?: unknown }>("/api/commands", {
        method: "POST",
        body: { id, ...this.target, kind: "respond", requestId: known.requestId, requestFingerprint: known.fingerprint, response: valid.data },
      });
      if (epoch !== this.epoch || this.receipts.get(key) !== receipt) return;
      this.applyResult(receipt, raw?.result);
    } catch (error) {
      if (epoch !== this.epoch || this.receipts.get(key) !== receipt) return;
      const rejected = error instanceof RequestFailure &&
        (error.kind === "auth" || (error.kind === "http" && error.status >= 400 && error.status < 500));
      receipt.status = rejected ? "rejected" : "delivery_unknown";
      if (rejected) this.receipts.delete(key);
      this.update("authoritative", false);
      this.delivery(key, receipt.status, rejected ? failureMessage(error) :
        "Delivery is uncertain. This request is locked to prevent duplicate responses. Refresh or check the local terminal.");
      this.forwardAuth(error);
    }
    if (epoch === this.epoch) await this.refresh();
  }
}
