import { isRecord as object } from "./guards.ts";
import { isNetworkConstrained, reportRequestSuccess, reportRequestTimeout } from "./network-profile.ts";

export interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  authorized?: boolean;
  loginToken?: string;
  allowMissing?: boolean;
  json?: boolean;
  timeoutMs?: number;
  /** Additional attempts for transient GET failures only; mutations are never replayed. */
  retry?: number;
  headers?: Record<string, string>;
}
export interface Request {
  <T = unknown>(path: string, options?: RequestOptions): Promise<T>;
}
interface RequestContext { epoch: number; authenticated: boolean; controllers: Set<AbortController> }
type FailureKind = "auth" | "protocol" | "network" | "http" | "cancelled";

export class RequestFailure extends Error {
    declare kind: FailureKind;
    declare status: number;
    declare code?: string;
    declare sourceMessage?: string;
    constructor(kind: FailureKind, status = 0) { super(kind); this.kind = kind; this.status = status; }
  }

export function failureMessage(error: unknown) {
    if (error instanceof RequestFailure) {
      if (error.kind === "auth") return "Your sign-in was rejected or expired. Sign in with a valid server token.";
      if (error.code === "storage_unavailable") return "Server storage is busy or unavailable.";
      if (error.code === "request_timeout") return "The request timed out before its response was received.";
      if (error.kind === "protocol") return "The server returned an incompatible response. Restart the updated abr server and reload this page.";
      if (error.kind === "network") return "Server unreachable";
      if (error.status === 403) return "This session does not permit that operation.";
      if (error.status === 409) return "The target changed or is no longer available. Confirm the current session before sending.";
      if (error.status === 404) return "The session or requested endpoint is unavailable.";
      if (error.status === 429) return "The server is busy. Wait before trying again.";
      if (error.status === 400 || error.status === 413) return "The instruction was rejected. Check its length and target.";
      if (error.status >= 500) return "The server could not complete the request. Inspect its local logs.";
    }
    return "The request could not be completed. Check the connection and try again.";
  }

export function createRequest(state: RequestContext): Request {
  function request<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  async function request(path: string, options: RequestOptions = {}): Promise<unknown> {
    const epoch = state.epoch;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const current = () => {
      if (controller.signal.aborted || epoch !== state.epoch) throw new RequestFailure("cancelled");
    };
    if (options.signal?.aborted) throw new RequestFailure("cancelled");
    options.signal?.addEventListener("abort", cancel, { once: true });
    state.controllers.add(controller);
    const retries = (options.method ?? "GET").toUpperCase() === "GET"
      ? Math.min(3, Math.max(0, Math.floor(options.retry ?? 0))) : 0;
    try {
      for (let attempt = 0; ; attempt++) {
        current();
        try {
          return await once(path, { ...options, signal: controller.signal }, epoch);
        } catch (error) {
          current();
          const transient = error instanceof RequestFailure && (error.kind === "network" ||
            (error.kind === "http" && [502, 503, 504].includes(error.status) && error.code !== "storage_unavailable"));
          if (!transient || !(attempt < retries)) throw error;
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              clearTimeout(timer);
              controller.signal.removeEventListener("abort", abort);
              reject(new RequestFailure("cancelled"));
            };
            const timer = setTimeout(() => {
              controller.signal.removeEventListener("abort", abort);
              resolve();
            }, Math.round(250 * 2 ** attempt * (0.75 + Math.random() * 0.5)));
            controller.signal.addEventListener("abort", abort, { once: true });
            if (controller.signal.aborted) abort();
          });
        }
      }
    } finally {
      options.signal?.removeEventListener("abort", cancel);
      state.controllers.delete(controller);
    }
  }
  async function once(path: string, { method = "GET", body, signal, authorized = true, loginToken, allowMissing = false, json = true, timeoutMs = isNetworkConstrained() ? 25000 : 15000, headers: extraHeaders }: RequestOptions, epoch: number): Promise<unknown> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) throw new RequestFailure("cancelled");
    signal?.addEventListener("abort", cancel, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const aborted = () => {
      const failure = new RequestFailure(timedOut ? "network" : "cancelled");
      if (timedOut) failure.code = "request_timeout";
      return failure;
    };
    try {
      const headers: Record<string, string> = { ...extraHeaders, Accept: "application/json" };
      if (authorized && !state.authenticated) throw new RequestFailure("cancelled");
      if (loginToken) headers.Authorization = "Bearer " + loginToken;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      let response;
      try {
        // WebKit sends Origin: null for same-origin POSTs under no-referrer.
        response = await fetch(path, {
          method, headers, body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal, cache: "no-store", credentials: "same-origin",
          mode: "same-origin", redirect: "error", referrerPolicy: "same-origin",
        });
      } catch (error) {
        if (controller.signal.aborted) throw aborted();
        if (error instanceof TypeError) throw new RequestFailure("network");
        throw error;
      }
      if (epoch !== state.epoch || signal?.aborted) throw new RequestFailure("cancelled");
      if (controller.signal.aborted) throw aborted();
      if (response.status === 401) throw new RequestFailure("auth", response.status);
      if (allowMissing && response.status === 404) return null;
      if (!response.ok) {
        const failure = new RequestFailure("http", response.status);
        if (response.headers.get("content-type")?.includes("application/json")) {
          try {
            const detail: unknown = await response.json();
            if (object(detail) && typeof detail.code === "string" && ["history_changed", "history_unavailable", "history_busy", "history_missing", "machine_workspace", "storage_unavailable"].includes(detail.code)) {
              failure.code = detail.code;
              if (typeof detail.error === "string") failure.sourceMessage = detail.error.slice(0, 1024);
            } else if ((path === "/api/spaces" || path.startsWith("/api/spaces/")) && response.status < 500 && object(detail) && typeof detail.error === "string") {
              failure.sourceMessage = detail.error.slice(0, 1024);
            }
          } catch (error) {
            if (controller.signal.aborted) throw aborted();
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        throw failure;
      }
      reportRequestSuccess();
      if (!json) return null;
      try {
        const result: unknown = await response.json();
        if (epoch !== state.epoch || signal?.aborted) throw new RequestFailure("cancelled");
        if (controller.signal.aborted) throw aborted();
        return result;
      } catch (error) {
        if (controller.signal.aborted) throw aborted();
        if (error instanceof SyntaxError) throw new RequestFailure("protocol");
        throw error;
      }
    } catch (error) {
      if (error instanceof RequestFailure && error.code === "request_timeout") reportRequestTimeout();
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
    }
  }
  return request;
}
