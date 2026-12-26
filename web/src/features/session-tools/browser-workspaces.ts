import { createEffect, createMemo, createSignal, on } from "solid-js";
import { isConversationPage, view } from "../../app/state.ts";
import { browserState, rememberBrowser } from "../browser/session-state.ts";
import { sessionToolsView, setTools } from "./controller.ts";

interface Workspace {
  key: string;
  binding: string;
  machineId: string;
  used: number;
  tabs: number;
}

export function createBrowserWorkspaces() {
  const [mounted, setMounted] = createSignal<Workspace[]>([]);
  let clock = 0;
  const active = createMemo(() => {
    const { binding, machineId } = sessionToolsView;
    if (!view.signedIn || !binding || !machineId || view.activeCreation || view.sessionPanel !== "browser" ||
      !isConversationPage(view.page) || binding !== `${view.selectedId}\0${view.target.generation}`) return "";
    const issue = view.page === "project" ? view.issueAgent : null;
    return JSON.stringify([machineId, binding, issue?.projectId, issue?.issueId]);
  });

  // Moving a live iframe in the DOM reloads it. Track recency without reordering the mounted list.
  function limit(items: Workspace[]) {
    while (items.length > 8 || items.reduce((sum, item) => sum + item.tabs, 0) > 16) {
      const oldest = items.reduce((a, b) => a.used < b.used ? a : b);
      items = items.filter(item => item !== oldest);
    }
    return items;
  }
  createEffect(on([active, () => view.signedIn, () => sessionToolsView.binding], ([key, signedIn, binding]) => {
    if (!signedIn) { setMounted([]); return; }
    const id = binding.split("\0")[0];
    let items = mounted().filter(item => !id || item.binding === binding || !item.binding.startsWith(`${id}\0`));
    if (key) {
      const current = items.find(item => item.key === key);
      const saved = browserState(key);
      if (current) current.used = ++clock;
      else items.push({ key, binding, machineId: sessionToolsView.machineId, used: ++clock, tabs: saved?.tabs.length ?? 1 });
      setTools("browserExpanded", saved?.expanded ?? false);
    }
    setMounted(limit(items));
  }));
  function update(owner: Workspace, tabs: string[], index: number, expanded: boolean) {
    owner.tabs = tabs.length;
    if (owner.tabs > 1) setMounted(limit);
    rememberBrowser(owner.key, { tabs, active: index, expanded });
  }
  return { active, mounted, update };
}
