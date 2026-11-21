import { messageText } from "../../domain/model.ts";
import { RequestFailure, type Request } from "../../shared/request.ts";
import { historyEpoch, timelinePage } from "../timeline/history-validation.ts";
import { previewKey, type BoardSession } from "./model.ts";

export interface BoardPreview { text: string; earlier: boolean; truncated?: boolean }
interface Job { start(): void; cancel(): void }

export class BoardPreviews {
  private readonly cache = new Map<string, { at: number; value: BoardPreview }>();
  private readonly queue = new Set<Job>();
  private running = 0;
  private version = 0;
  private readonly request: Request;
  private readonly unauthorized: () => void;

  constructor(request: Request, unauthorized: () => void) {
    this.request = request;
    this.unauthorized = unauthorized;
  }

  clear() {
    this.version++;
    this.cache.clear();
    for (const job of this.queue) job.cancel();
  }

  read(session: BoardSession, signal: AbortSignal, force = false): Promise<BoardPreview> {
    if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
    const key = previewKey(session);
    const cached = this.cache.get(key);
    if (!force && cached && Date.now() - cached.at < 30_000) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached.value);
    }
    const version = this.version;
    return new Promise((resolve, reject) => {
      const job: Job = {
        cancel: () => {
          this.queue.delete(job);
          signal.removeEventListener("abort", job.cancel);
          reject(new DOMException("Aborted", "AbortError"));
        },
        start: () => {
          this.queue.delete(job);
          signal.removeEventListener("abort", job.cancel);
          this.running++;
          void this.fetch(session, signal).then(value => {
            if (signal.aborted || version !== this.version) throw new DOMException("Aborted", "AbortError");
            this.cache.delete(key);
            this.cache.set(key, { at: Date.now(), value });
            while (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!);
            resolve(value);
          }).catch(error => {
            if (error instanceof RequestFailure && error.kind === "auth") this.unauthorized();
            reject(error);
          }).finally(() => { this.running--; this.pump(); });
        },
      };
      signal.addEventListener("abort", job.cancel, { once: true });
      this.queue.add(job);
      this.pump();
    });
  }

  private pump() {
    while (this.running < 3 && this.queue.size) this.queue.values().next().value!.start();
  }

  private async fetch(session: BoardSession, signal: AbortSignal): Promise<BoardPreview> {
    let before: number | undefined;
    let epoch: string | null = null;
    for (let count = 0; count < 3; count++) {
      const query = new URLSearchParams({ compact: "true", visible: "true", view: "conversation", limit: "8" });
      if (before === undefined) query.set("tail", "true");
      else query.set("before", String(before));
      if (session.adapter !== "extension") query.set("generation", session.generation);
      if (epoch) query.set("historyEpoch", epoch);
      const result = await this.request(`/api/sessions/${encodeURIComponent(session.id)}/events?${query}`, { signal });
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const page = timelinePage(result, session, epoch);
      epoch = historyEpoch(page, epoch);
      for (const { event } of [...page.events].reverse()) {
        if (event.type !== "assistant.message" || event.data.agentId || event.data.parentToolCallId) continue;
        const text = messageText(event.data).trim();
        if (text) return { text: text.slice(0, 8192), earlier: false,
          ...(text.length > 8192 || event.data.contentTruncated === true ? { truncated: true } : {}) };
      }
      if (!page.hasEarlier) return { text: "", earlier: false };
      const next = page.scanBefore ?? page.oldestCursor;
      if (next === null || next === undefined || next <= 0 || before !== undefined && next >= before) break;
      before = next;
    }
    return { text: "", earlier: true };
  }
}
