import type { Session } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import type { SyncPage, TimelineRequest } from "./types.ts";
import { historyEpoch, timelinePage, userPage, validObject } from "./history-validation.ts";
import { JUMP_PAGE } from "./reading-view.ts";
import { pageCursor } from "./state.ts";

export function validateBootstrap(source: SyncPage, session: Session, expected: string | null = null, initialized = false) {
  if (!validObject(source) || !validObject(source.events) || !validObject(source.users) ||
      source.highWatermark !== undefined && (!Number.isSafeInteger(source.highWatermark) || source.highWatermark < 0)) {
    throw new Error("Invalid initial timeline response");
  }
  let epoch = historyEpoch(source, expected, initialized);
  epoch = historyEpoch(source.events, epoch, initialized);
  epoch = historyEpoch(source.users, epoch, initialized);
  return { epoch, events: timelinePage(source.events, session, epoch), users: userPage(source.users, session, epoch),
    highWatermark: source.highWatermark };
}
export type BootstrapData = ReturnType<typeof validateBootstrap>;

export const responseRevision = (session: Session) => JSON.stringify([session.lastResponse?.id, session.lastResponse?.completed]);

export async function readBootstrap(request: TimelineRequest, session: Session, signal: AbortSignal, excludeTools = false) {
  let legacy = false;
  const tools = excludeTools ? "&excludeTools=true" : "";
  const source = await request<SyncPage>(`/api/sessions/${encodeURIComponent(session.id)}/bootstrap?limit=${JUMP_PAGE}&excludeSubagents=true${tools}`,
    { signal }).catch(error => {
    if (validObject(error) && error.kind === "http" && error.status === 404) { legacy = true; return null; }
    throw error;
  });
  if (legacy) return null;
  if (!source) throw new Error("Invalid initial timeline response");
  return validateBootstrap(source, session);
}

export function seedBootstrap(t: TimelineController, source: BootstrapData) {
  const { events, users, epoch } = source;
  t.historyEpoch = epoch;
  t.sourcePending = false;
  t.sourceRecovered();
  t.rangedHistory = events.scanBefore !== undefined;
  t.live.replace(events.events);
  t.liveEarlier = events.hasEarlier;
  t.liveCursor = pageCursor(events, source.highWatermark);
  t.users.replace(users.messages);
  t.userCursor = t.session!.adapter === "extension" ? pageCursor(users, source.highWatermark) : t.liveCursor;
  t.latestUserSequence = t.users.newest;
  t.usersEarlier = users.hasEarlier;
  t.booted = t.usersBooted = true;
  t.moreSync = events.hasMore || users.hasMore;
  t.validatePage(events);
}
