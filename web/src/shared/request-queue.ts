import type { Request, RequestOptions } from "./request.ts";
import { RequestFailure } from "./request.ts";

export class RequestQueue {
  private running = 0;
  private readonly jobs = new Set<{ start(): void; cancel(): void }>();
  private readonly request: Request;
  private readonly concurrency: number;
  private readonly capacity: number;
  constructor(request: Request, concurrency = 3, capacity = 256) {
    this.request = request; this.concurrency = concurrency; this.capacity = capacity;
  }
  read = <T = unknown>(path: string, options: RequestOptions = {}): Promise<T> => {
    if (options.signal?.aborted) return Promise.reject(new RequestFailure("cancelled"));
    if (this.jobs.size >= this.capacity) return Promise.reject(new RequestFailure("http", 429));
    return new Promise<T>((resolve, reject) => {
      const job = {
        cancel: () => { this.jobs.delete(job); options.signal?.removeEventListener("abort", job.cancel); reject(new RequestFailure("cancelled")); },
        start: () => {
          this.jobs.delete(job);
          options.signal?.removeEventListener("abort", job.cancel);
          this.running++;
          void this.request<T>(path, options).then(resolve, reject).finally(() => { this.running--; this.pump(); });
        },
      };
      options.signal?.addEventListener("abort", job.cancel, { once: true });
      this.jobs.add(job);
      this.pump();
    });
  };
  private pump() { while (this.running < this.concurrency && this.jobs.size) this.jobs.values().next().value!.start(); }
  clear() { for (const job of this.jobs) job.cancel(); }
}
