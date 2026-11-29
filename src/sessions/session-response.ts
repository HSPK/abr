import type { BridgeEvent, Session } from "../protocol.js";

export function responseAfterEvent(previous: Session["lastResponse"], event: BridgeEvent): Session["lastResponse"] {
  if (event.data.agentId !== undefined || event.data.parentToolCallId !== undefined) return previous;
  if (event.type === "session.snapshot_rewind") return undefined;
  if (event.type === "user.message") return undefined;
  if (event.type === "assistant.message") {
    if (typeof event.data.phase === "string" && /(?:^|[^a-z])(analysis|thinking|reasoning)(?:[^a-z]|$)/i.test(event.data.phase)) return previous;
    const nativeId = event.data.nativeEventId;
    const id = typeof nativeId === "string" && nativeId.length > 0 && nativeId.length <= 128 ? nativeId : event.id;
    return previous?.id === id ? previous : { id, completed: false };
  }
  if (event.type === "session.idle" && previous) {
    const completed = event.data.aborted !== true;
    return previous.completed === completed ? previous : { ...previous, completed };
  }
  return previous;
}
