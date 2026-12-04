import type { Session } from "../../../src/protocol.ts";
import type { ReadMarker } from "../../../src/protocol/read-markers.ts";

export function unreadResponse(session: Session, marker: Pick<ReadMarker, "manualUnread" | "responseId">) {
  return Boolean(marker.manualUnread || session.lastResponse?.completed && marker.responseId !== session.lastResponse.id);
}
