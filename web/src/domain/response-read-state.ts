import type { Session } from "../../../src/protocol.ts";

export const MAX_READ_RESPONSES = 512;

export function unreadResponse(session: Session, read: ReadonlyMap<string, string>, manual?: ReadonlySet<string>) {
  return Boolean(manual?.has(session.id) || session.lastResponse?.completed && read.get(session.id) !== session.lastResponse.id);
}

export function markResponseRead(session: Session, read: Map<string, string>, manual?: ReadonlySet<string>) {
  if (manual?.has(session.id)) return false;
  const response = session.lastResponse;
  if (!response || read.get(session.id) === response.id) return false;
  read.delete(session.id);
  read.set(session.id, response.id);
  while (read.size > MAX_READ_RESPONSES) read.delete(read.keys().next().value!);
  return true;
}
