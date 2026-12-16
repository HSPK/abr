import type { ZodType } from "zod";
import { focusConfigSchema, focusOpsSchema, focusRequestSchema } from "../protocol/focus-protocol.js";
import { HttpError } from "../shared/service.js";
import type { StoreAccess } from "../storage/store-protocol.js";
import type { FocusCoordinator } from "../sessions/focus-coordinator.js";
import type { WorkspaceCall } from "../protocol/machine-workspace-protocol.js";

function parse<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Invalid Focus request.");
  return parsed.data;
}
export async function focusRoute(method: string | undefined, url: URL, store: StoreAccess,
  body: (limit: number) => Promise<unknown>, coordinator?: FocusCoordinator, workspace?: WorkspaceCall) {
  if (url.search) throw new HttpError(400, "Focus does not accept query parameters.");
  if (url.pathname === "/api/focus" && method === "GET") {
    const doc = await store.focus.get(), c = doc.coordinator, session = c.sessionId && store.getSession(c.sessionId);
    const bound = session && c.enabled && session.generation === c.generation ? session : undefined;
    return { ...doc, live: { connected: bound?.connected === true, activity: bound?.activity ?? null, title: bound?.title ?? null } };
  }
  if (method === "POST") {
    if (url.pathname === "/api/focus/operations") {
      const input = parse(focusOpsSchema, await body(128 * 1024));
      const { doc, applied } = await store.focus.write({ kind: "owner", input });
      if (applied) {
        coordinator?.observe(doc, doc.coordinator.pendingHumanChanges.some(c => c.revision === doc.revision && c.kind === "add_comment"));
      }
      return doc;
    }
    if (url.pathname === "/api/focus/coordinator" || url.pathname === "/api/focus/sync") {
      if (!coordinator) throw new HttpError(409, "Coordinator service unavailable.");
      const input = await body(8192);
      return url.pathname.endsWith("/sync") ? coordinator.sync(parse(focusRequestSchema, input)) :
        coordinator.configure(parse(focusConfigSchema, input), workspace);
    }
  }
  throw new HttpError(404, "Focus endpoint not found.");
}
