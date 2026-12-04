import { readMarkersSchema, readMarkerSchema, type ReadMarker, type ReadMarkerMutation } from "../../../../src/protocol/read-markers.ts";
import type { Session } from "../../../../src/protocol.ts";
import { isRecord } from "../../shared/guards.ts";
import { failureMessage, RequestFailure, type Request } from "../../shared/request.ts";
import type { RuntimeState, SessionTarget } from "../../app/runtime-state.ts";
import { unreadResponse } from "../../domain/response-read-state.ts";

type Intent = Omit<ReadMarkerMutation, "revision">;
interface Pending { desired: Intent }
const initial: ReadMarker = { revision: 0, responseId: null, manualUnread: false };

export function createReadMarkers(context: {
  state: RuntimeState; request: Request; render(): void; sync(): void; notify(message: string): void; disconnect(message: string): void;
}) {
  const saved = new Map<string, ReadMarker>(), pending = new Map<string, Pending>();
  const failed = new Map<string, string>();
  function accept(id: string, marker: ReadMarker) {
    if (marker.revision > (saved.get(id)?.revision ?? 0)) saved.set(id, marker);
  }
  function effective(id: string) {
    const marker = saved.get(id) ?? initial, intent = pending.get(id)?.desired;
    return intent ? { manualUnread: intent.manualUnread, responseId: intent.manualUnread ? marker.responseId : intent.responseId ?? marker.responseId } : marker;
  }
  async function send(id: string, entry: Pending, revision: number) {
    try {
      for (;;) {
        const intent = entry.desired;
        const result = await context.request("/api/session-read-marker", { method: "PUT", body: { ...intent, revision } });
        if (pending.get(id) !== entry) return;
        const parsed = readMarkerSchema.safeParse(isRecord(result) && result.marker);
        if (!parsed.success) throw new RequestFailure("protocol");
        accept(id, parsed.data);
        if (entry.desired === intent) break;
        revision = parsed.data.revision;
      }
    } catch (error) {
      if (pending.get(id) !== entry) return;
      if (error instanceof RequestFailure && error.kind === "auth") { context.disconnect(failureMessage(error)); return; }
      failed.set(id, JSON.stringify([entry.desired.generation, entry.desired.responseId, revision]));
      if (error instanceof RequestFailure && error.status === 409) context.notify("Read status changed elsewhere. Showing the latest status.");
      else context.notify(`Read status could not be synced. ${failureMessage(error)}`);
      context.sync();
    } finally {
      if (pending.get(id) === entry) { pending.delete(id); context.render(); }
    }
  }
  function set(target: SessionTarget, manualUnread: boolean, automatic = false) {
    if (!context.state.authenticated || context.state.authenticating) return;
    const session = context.state.sessions.find(s => s.id === target.id && s.generation === target.generation);
    if (!session) return;
    const id = session.id, responseId = session.lastResponse?.id ?? null, marker = effective(id);
    if (automatic && marker.manualUnread || marker.manualUnread === manualUnread && (manualUnread || responseId === null || marker.responseId === responseId)) return;
    const revision = saved.get(id)?.revision ?? 0;
    if (automatic && failed.get(id) === JSON.stringify([session.generation, responseId, revision])) return;
    failed.delete(id);
    const desired = { sessionId: id, generation: session.generation, responseId, manualUnread }, entry = pending.get(id);
    if (entry) entry.desired = desired;
    else {
      const next = { desired };
      pending.set(id, next);
      void send(id, next, revision);
    }
    context.render();
  }
  return {
    set,
    status(session: Session) {
      const marker = effective(session.id);
      return { manualUnread: marker.manualUnread, unread: unreadResponse(session, marker) };
    },
    receive(value: unknown) {
      const parsed = readMarkersSchema.safeParse(value);
      if (!parsed.success) throw new RequestFailure("protocol");
      for (const [id, marker] of Object.entries(parsed.data)) accept(id, marker);
    },
    reset() { saved.clear(); pending.clear(); failed.clear(); },
  };
}
