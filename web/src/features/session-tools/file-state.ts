export interface SessionFileState { root: string; mode: "changes" | "repository"; expanded?: string[] }
export type SavedSessionFileState =
  | [string, string, SessionFileState["mode"]]
  | [string, string, SessionFileState["mode"], string[]];

const states = new Map<string, SessionFileState>();

function normalizeExpanded(expanded?: readonly string[]) {
  if (!expanded?.length) return [];
  return [...new Set(expanded.filter(Boolean))].slice(-256);
}

function sameExpanded(left?: readonly string[], right?: readonly string[]) {
  const a = left ?? [], b = right ?? [];
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function sessionFileState(id: string) {
  return states.get(id);
}

export function updateSessionFileState(id: string, value: SessionFileState) {
  const current = states.get(id);
  const expanded = normalizeExpanded(value.expanded);
  if (current?.root === value.root && current.mode === value.mode && sameExpanded(current.expanded, expanded)) return;
  states.delete(id);
  states.set(id, { root: value.root, mode: value.mode, ...(expanded.length ? { expanded } : {}) });
  while (states.size > 100) states.delete(states.keys().next().value!);
  document.dispatchEvent(new Event("abr:page-state"));
}

export function restoreSessionFileStates(entries: SavedSessionFileState[]) {
  states.clear();
  for (const [id, root, mode, expanded] of entries) {
    const normalized = normalizeExpanded(expanded);
    states.set(id, { root, mode, ...(normalized.length ? { expanded: normalized } : {}) });
  }
}

export function savedSessionFileStates(): SavedSessionFileState[] {
  return [...states].map(([id, value]) => value.expanded?.length
    ? [id, value.root, value.mode, [...value.expanded]] : [id, value.root, value.mode]);
}
