import { stripVTControlCharacters } from "node:util";
import { HttpError } from "./http.js";
import { sessionKey, type Session, type TerminalAdapter, type TerminalContent } from "./protocol.js";

export function plainTerminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

export function terminalBinding(session: Session): string {
  return JSON.stringify([
    session.id, session.machineId, session.adapter, session.nativeSessionId, session.generation,
    session.connected, session.capabilities.read, session.capabilities.terminal, session.pid,
  ]);
}

export function validateTerminalSession(session: Session | undefined, sessionId: string, generation: string, machineId?: string): Session {
  if (!session) throw new HttpError(404, "Session not found");
  if ((session.adapter !== "tmux" && session.adapter !== "herdr") ||
      !session.capabilities.read || !session.capabilities.terminal) {
    throw new HttpError(403, "Session is not a readable tmux or herdr terminal");
  }
  if (session.id !== sessionId || session.id !== sessionKey(session.machineId, session.adapter, session.nativeSessionId) ||
      (machineId !== undefined && session.machineId !== machineId)) {
    throw new HttpError(403, "Terminal session is not owned by this machine");
  }
  if (!session.connected || session.generation !== generation) {
    throw new HttpError(409, "Terminal session is offline or its generation changed");
  }
  return session;
}

interface ReadTarget { session: Session; adapter: TerminalAdapter }
interface PendingRead {
  sessionId: string;
  promise: Promise<TerminalContent>;
  reject(error: HttpError): void;
}

// Read results never enter the store. Even cache hits resolve and check the live binding.
export class TerminalReader {
  private readonly cache = new Map<string, { value: TerminalContent; binding: string; expires: number; bytes: number }>();
  private readonly pending = new Map<string, PendingRead>();
  private bytes = 0;
  private active = 0;
  private callers = 0;
  private closed = false;

  constructor(
    private readonly resolve: (sessionId: string, generation: string) => ReadTarget,
    private readonly options: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {},
  ) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }

  async read(sessionId: string, generation: string): Promise<TerminalContent> {
    if (this.closed) throw new HttpError(409, "Terminal reader is closed");
    if (this.callers >= 128) throw new HttpError(429, "Too many terminal read requests");
    this.callers++;
    try {
      const target = this.resolve(sessionId, generation);
      const binding = terminalBinding(target.session);
      const key = JSON.stringify([sessionId, generation]);
      for (const [cachedKey, entry] of this.cache) {
        if (entry.expires <= this.now()) this.evict(cachedKey);
      }
      const cached = this.cache.get(key);
      if (cached?.binding === binding) {
        if (terminalBinding(this.resolve(sessionId, generation).session) !== binding) {
          throw new HttpError(409, "Terminal binding changed while reading cached content");
        }
        this.cache.delete(key);
        this.cache.set(key, cached);
        return { ...cached.value };
      }
      if (cached) this.evict(key);
      let pending = this.pending.get(key);
      if (!pending) {
        if (this.active >= 8) throw new HttpError(429, "Too many concurrent terminal reads");
        this.active++;
        let rejectRead!: (error: HttpError) => void;
        const promise = new Promise<TerminalContent>((resolve, reject) => {
          let finished = false;
          const fail = (error: HttpError) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            reject(error);
          };
          rejectRead = fail;
          const timer = setTimeout(() => fail(new HttpError(504, "Terminal read timed out")), this.options.timeoutMs ?? 10000);
          void Promise.resolve().then(() => {
            if (finished || this.closed) throw new HttpError(409, "Terminal read was invalidated");
            if (terminalBinding(this.resolve(sessionId, generation).session) !== binding) {
              throw new HttpError(409, "Terminal binding changed before reading");
            }
            return target.adapter.read(target.session);
          }).then((raw) => {
            if (finished || this.closed) return;
            if (terminalBinding(this.resolve(sessionId, generation).session) !== binding) {
              throw new HttpError(409, "Terminal binding changed while reading");
            }
            const text = plainTerminalText(raw);
            let content = text.slice(-65536);
            if (/^[\uDC00-\uDFFF]/.test(content)) content = content.slice(1);
            // Copy the bounded suffix so a sliced string cannot retain the full adapter buffer.
            content = Buffer.from(content).toString("utf8");
            const value: TerminalContent = {
              sessionId, generation, content, capturedAt: new Date(this.now()).toISOString(),
              truncated: text.length > content.length,
            };
            const bytes = content.length * 2;
            while (this.cache.size >= 32 || this.bytes + bytes > 4 * 1024 * 1024) {
              this.evict(this.cache.keys().next().value!);
            }
            this.cache.set(key, { value, binding, expires: this.now() + (this.options.ttlMs ?? 1000), bytes });
            this.bytes += bytes;
            finished = true;
            clearTimeout(timer);
            resolve(value);
          }).catch((error: unknown) => {
            const stale = error instanceof Error && /^(stale |unknown (tmux|herdr) target)/i.test(error.message);
            fail(error instanceof HttpError ? error : stale
              ? new HttpError(409, "Terminal adapter binding changed; wait for discovery or reconnect")
              : new HttpError(502, "Terminal adapter read failed"));
          }).finally(() => { this.active--; });
        }).finally(() => {
          if (this.pending.get(key)?.promise === promise) this.pending.delete(key);
        });
        pending = { sessionId, promise, reject: rejectRead };
        this.pending.set(key, pending);
      }
      const value = await pending.promise;
      if (this.closed || terminalBinding(this.resolve(sessionId, generation).session) !== binding) {
        throw new HttpError(409, "Terminal binding changed while reading");
      }
      return { ...value };
    } finally { this.callers--; }
  }

  private evict(key: string): void {
    const entry = this.cache.get(key);
    if (entry) this.bytes -= entry.bytes;
    this.cache.delete(key);
  }

  invalidate(sessionId?: string): void {
    for (const [key, entry] of this.cache) {
      if (sessionId === undefined || entry.value.sessionId === sessionId) this.evict(key);
    }
    for (const [key, pending] of this.pending) {
      if (sessionId === undefined || pending.sessionId === sessionId) {
        pending.reject(new HttpError(409, "Terminal binding was disconnected or changed"));
        this.pending.delete(key);
      }
    }
  }

  close(): void {
    this.closed = true;
    this.invalidate();
  }
}
