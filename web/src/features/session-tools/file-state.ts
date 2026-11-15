export interface SessionFileState { root: string; mode: "changes" | "repository" }

const states = new Map<string, SessionFileState>();

export function sessionFileState(id: string) {
  return states.get(id);
}

export function updateSessionFileState(id: string, value: SessionFileState) {
  const current = states.get(id);
  if (current?.root === value.root && current.mode === value.mode) return;
  states.delete(id);
  states.set(id, value);
  while (states.size > 100) states.delete(states.keys().next().value!);
  document.dispatchEvent(new Event("abr:page-state"));
}

export function restoreSessionFileStates(entries: [string, string, SessionFileState["mode"]][]) {
  states.clear();
  for (const [id, root, mode] of entries) states.set(id, { root, mode });
}

export function savedSessionFileStates(): [string, string, SessionFileState["mode"]][] {
  return [...states].map(([id, value]) => [id, value.root, value.mode]);
}
