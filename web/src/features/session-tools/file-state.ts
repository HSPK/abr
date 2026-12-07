import { createSignal } from "solid-js";
import type { MachineFileTarget } from "../machines/file-navigation.ts";
import { createFileReadCache } from "../machines/file-read-cache.ts";

export interface SessionFileTab { path: string; line?: number; column?: number; preview?: boolean }
export interface SessionFileWorkspace {
  files?: SessionFileTab[];
  activeFile?: string;
  sidebarHidden?: boolean;
  listWidth?: number | null;
}
export interface SessionFileState extends SessionFileWorkspace { root: string; mode: "changes" | "repository"; expanded?: string[] }
export type SavedSessionFileState =
  | [string, string, SessionFileState["mode"]]
  | [string, string, SessionFileState["mode"], string[]]
  | [string, string, SessionFileState["mode"], string[], SessionFileWorkspace];

const states = new Map<string, SessionFileState>();
export let sessionFileReads = createFileReadCache();
export const [sessionFileTarget, setSessionFileTarget] = createSignal<{ binding: string; target: MachineFileTarget }>();

function normalizeExpanded(expanded?: readonly string[]) {
  if (!expanded?.length) return [];
  return [...new Set(expanded.filter(Boolean))].slice(-256);
}

export function sessionFileState(id: string) {
  return states.get(id);
}

export function updateSessionFileState(id: string, value: SessionFileState) {
  const current = states.get(id);
  const next = { ...current, ...value, expanded: normalizeExpanded(value.expanded ?? current?.expanded) };
  if (JSON.stringify(current) === JSON.stringify(next)) return;
  states.delete(id);
  states.set(id, next);
  while (states.size > 100) states.delete(states.keys().next().value!);
  document.dispatchEvent(new Event("abr:page-state"));
}

export function restoreSessionFileStates(entries: SavedSessionFileState[]) {
  states.clear();
  sessionFileReads = createFileReadCache();
  setSessionFileTarget(undefined);
  for (const [id, root, mode, expanded, workspace] of entries) {
    const normalized = normalizeExpanded(expanded);
    states.set(id, { root, mode, ...(normalized.length ? { expanded: normalized } : {}), ...workspace });
  }
}

export function savedSessionFileStates(): SavedSessionFileState[] {
  return [...states].map(([id, { root, mode, expanded, ...workspace }]) => Object.keys(workspace).length
    ? [id, root, mode, [...(expanded ?? [])], workspace] : expanded?.length ? [id, root, mode, [...expanded]] : [id, root, mode]);
}
