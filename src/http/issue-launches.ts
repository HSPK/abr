import { sessionKey } from "../protocol.js";
import { projectKey } from "../protocol/favorites.js";
import { projectTargetSchema } from "../protocol/projects.js";
import type { WorkspaceCall, WorkspaceQuery } from "../protocol/machine-workspace-protocol.js";
import { HttpError } from "../shared/service.js";
import type { StoreAccess } from "../storage/store-protocol.js";

// Hold only launch identities. A page change must not cancel the registration listener.
export class IssueLaunches {
  private readonly pending = new Map<string, () => void>();
  private closed = false;

  constructor(private readonly store: StoreAccess) {}

  async open(machineId: string, issue: string | string[], query: WorkspaceQuery, launch: WorkspaceCall) {
    if (query.operation !== "session-open" || query.native || typeof issue !== "string" || !/^[1-9]\d*$/.test(issue) || !Number.isSafeInteger(Number(issue)))
      throw new HttpError(400, "Invalid issue launch");
    const target = projectTargetSchema.safeParse({ machineId, cwd: query.cwd });
    if (!target.success) throw new HttpError(400, "An issue launch requires a project directory");
    const { cwd } = target.data, issueId = Number(issue);
    const sessionId = sessionKey(machineId, "extension", query.id);
    if (this.closed || this.pending.size >= 100) throw new HttpError(429, "Too many pending issue launches");
    if (this.pending.has(sessionId) || this.store.getSession(sessionId)) throw new HttpError(409, "Session already exists");

    let timer: NodeJS.Timeout | undefined, unsubscribe: (() => void) | undefined;
    const release = () => {
      clearTimeout(timer);
      unsubscribe?.();
      this.pending.delete(sessionId);
    };
    this.pending.set(sessionId, release);
    try {
      const source = await this.store.readProject({ ...target.data, query: { kind: "issue", issue } });
      if (this.closed || source?.result.kind !== "issue" || source.result.issue.sessionIds.length >= 64)
        throw new HttpError(409, "Issue unavailable for a new session");
      const reply = await launch(machineId, query);
      const key = projectKey(machineId, cwd);
      if (this.closed || reply.operation !== "session-open" || reply.id !== query.id || reply.nativeSessionId !== query.id ||
          reply.launcher !== query.launcher || projectKey(machineId, reply.cwd) !== key)
        throw new HttpError(502, "Issue launch receipt did not match the requested session");

      const register = () => {
        const session = this.store.getSession(sessionId);
        if (!session?.connected) return;
        release();
        if (session.adapter !== "extension" || session.nativeSessionId !== query.id || projectKey(session.machineId, session.cwd) !== key) return;
        // The worker rechecks the binding and appends once, including when the browser confirms concurrently.
        void Promise.resolve(this.store.linkIssueSession({ machineId, cwd, issueId, sessionId, generation: session.generation }))
          .catch(() => console.error("[erga-server] Could not persist the issue launch link"));
      };
      timer = setTimeout(release, 60000);
      timer.unref();
      unsubscribe = this.store.onChange(change => { if (change.type === "sessions") register(); });
      register();
      return reply;
    } catch (error) {
      release();
      throw error;
    }
  }

  close() {
    this.closed = true;
    for (const release of this.pending.values()) release();
  }
}
