import type { SavedPageState } from "../../app/page-state-storage.ts";
import { previewAddress } from "../../../../src/protocol/browser-preview.ts";

type Entries = NonNullable<SavedPageState["sessionBrowserStates"]>;
export type BrowserState = Entries[number][1];
const saved = new Map<string, BrowserState>();

export function restoreBrowsers(entries: Entries = []) {
  saved.clear();
  for (const [key, state] of entries) {
    if (state.active < state.tabs.length && state.tabs.every(url => !url || previewAddress(url)?.href === url)) {
      saved.set(key, state);
    }
  }
}

export function browserState(key: string) {
  return saved.get(key);
}

export function rememberBrowser(key: string, state: BrowserState) {
  saved.delete(key);
  if (state.tabs.some(Boolean)) saved.set(key, state);
  while (saved.size > 24) saved.delete(saved.keys().next().value!);
  document.dispatchEvent(new Event("abr:page-state"));
}

// Only local addresses go into the signed-in tab's snapshot, never preview hosts or grants.
export function savedBrowsers(): Entries {
  const result: Entries = [];
  let remaining = 96 * 1024;
  for (const [key, state] of [...saved].reverse()) {
    const size = key.length + state.tabs.reduce((n, href) => n + href.length, 0);
    if (size > remaining || key.length > 32768 || state.tabs.some(url => url.length > 8192)) continue;
    result.push([key, state]);
    remaining -= size;
  }
  return result.reverse();
}
