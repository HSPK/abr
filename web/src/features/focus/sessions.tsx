import { createContext, createMemo, Show, useContext, type JSX } from "solid-js";
import { view } from "../../app/state.ts";
import { sessionIndicator } from "../../domain/model.ts";

type LiveSession = (typeof view.spaces.sessions)[number];
const Sessions = createContext<() => ReadonlyMap<string, LiveSession>>();
const Drafts = createContext<() => ReadonlyMap<string, string>>();
export function FocusSessions(props: { children: JSX.Element }) {
  const index = createMemo(() => new Map(view.spaces.sessions.map(s => [s.id, s])));
  const drafts = createMemo(() => {
    const map = new Map<string, string>();
    for (const s of view.registry.sessions) if (s.draftState) map.set(s.id, s.draftState);
    return map;
  });
  return <Sessions.Provider value={index}>
    <Drafts.Provider value={drafts}>{props.children}</Drafts.Provider>
  </Sessions.Provider>;
}
export function useFocusSession(sessionId: () => string) {
  const index = useContext(Sessions)!;
  return () => index().get(sessionId());
}
export function formatSessionName(index: ReadonlyMap<string, LiveSession>, sessionId: string) {
  const s = index.get(sessionId);
  if (!s) return sessionId.split(":").at(-1)?.slice(0, 8) || sessionId;
  const dir = s.projectAlias || s.cwd.replace(/\/+$/, "").split("/").filter(Boolean).pop() || s.machineName;
  return dir ? `${s.title} (${dir})` : s.title;
}
function truncateVisual(text: string, maxUnits: number) {
  let units = 0, out = "";
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
    if (units + w > maxUnits) return `${out.trimEnd()}…`;
    units += w;
    out += ch;
  }
  return out;
}
export function shortSessionLabel(index: ReadonlyMap<string, LiveSession>, sessionId: string, maxUnits = 12) {
  const s = index.get(sessionId);
  const raw = (s?.title || s?.projectAlias || s?.cwd.replace(/\/+$/, "").split("/").filter(Boolean).pop()
    || sessionId.split(":").at(-1)?.slice(0, 8) || sessionId).replace(/\s+/g, " ").trim();
  return truncateVisual(raw, maxUnits);
}
export function SessionMention(props: { sessionId: string; onClick(): void; showDot?: boolean }) {
  const index = useContext(Sessions)!;
  const session = () => index().get(props.sessionId);
  const full = () => session()?.title || props.sessionId.split(":").at(-1)?.slice(0, 8) || props.sessionId;
  const tip = () => [full(), session()?.cwd || session()?.projectAlias || session()?.machineName].filter(Boolean).join(" · ");
  const label = () => shortSessionLabel(index(), props.sessionId);
  return <button type="button" class="focus-session-mention" title={tip()} onClick={e => { e.stopPropagation(); props.onClick(); }}>
    <Show when={props.showDot}><FocusSessionDot sessionId={props.sessionId} /></Show>
    <span>@{label()}</span>
  </button>;
}
export function useSessionIndex() {
  return useContext(Sessions)!;
}
function sessionRecencyMs(s?: LiveSession) {
  if (!s) return -Infinity;
  const iso = s.historyUpdatedAt || s.updatedAt;
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : -Infinity;
}
export function compareFocusSessions(a: LiveSession | undefined, b: LiveSession | undefined, aId: string, bId: string) {
  const left = sessionRecencyMs(a), right = sessionRecencyMs(b);
  return (left === right ? 0 : right - left) || aId.localeCompare(bId);
}
export function useSessionIndicator(sessionId: () => string) {
  const index = useContext(Sessions)!;
  const drafts = useContext(Drafts);
  return createMemo(() => {
    const s = index().get(sessionId());
    if (!s) return { state: "offline", label: "Offline" };
    return sessionIndicator({ status: s.status, statusTone: s.statusTone, draftState: drafts?.().get(s.id) });
  });
}
export function FocusSessionDot(props: { sessionId: string }) {
  const indicator = useSessionIndicator(() => props.sessionId);
  return <span class="session-indicator" role="img" aria-label={indicator().label} title={indicator().label} data-state={indicator().state} />;
}
export function SessionChip(props: { sessionId: string; compact?: boolean; selected?: boolean; open(): void }) {
  const index = useContext(Sessions)!;
  const session = () => index().get(props.sessionId);
  const title = () => session()?.title || props.sessionId.split(":").at(-1)?.slice(0, 8) || props.sessionId;
  const meta = () => session()?.projectAlias || session()?.machineName || "";
  const tip = () => [title(), session()?.cwd || meta()].filter(Boolean).join(" · ");
  const state = () => session()?.statusTone ?? "offline";
  if (props.compact) {
    return <button type="button" class="focus-session focus-session-tree"
      data-session-id={props.sessionId}
      data-state={state()}
      data-selected={props.selected || undefined}
      aria-pressed={props.selected}
      title={tip()} onClick={props.open}>
      <FocusSessionDot sessionId={props.sessionId} />
      <span class="focus-session-name">{title()}</span>
    </button>;
  }
  return <button type="button" class="focus-session" data-state={state()} title={tip()} onClick={props.open}>
    <FocusSessionDot sessionId={props.sessionId} />
    <span class="focus-session-name">{title()}</span>
    <Show when={meta()}><small>{meta()}</small></Show>
  </button>;
}
