import { createSignal } from "solid-js";
import { BoundedCache } from "../timeline/state.ts";
import type { IssueFilters } from "./issue-view.ts";

function folds<T>() {
  const [collapsed, setCollapsed] = createSignal(new Set<T>());
  function setExpanded(key: T, expanded: boolean) {
    if (collapsed().has(key) === !expanded) return;
    const next = new Set(collapsed());
    if (expanded) next.delete(key);
    else next.add(key);
    setCollapsed(next);
  }
  return { collapsed, setExpanded };
}

export function createIssueFolds() {
  return { groups: folds<string>(), rows: folds<number>(), details: folds<number>() };
}

export interface ProjectNavigation {
  route: string;
  issueList: string;
  filters: IssueFilters;
  folds: ReturnType<typeof createIssueFolds>;
  scroll: { Overview: number; Activity: number; Issues: number; issueRows: number };
}

export const projectNavigation = new BoundedCache<string, ProjectNavigation>(24);

export function navigationForProject(key: string): ProjectNavigation {
  const previous = projectNavigation.get(key);
  if (previous) return previous;
  const navigation = {
    route: "", issueList: "/i", filters: {}, folds: createIssueFolds(),
    scroll: { Overview: 0, Activity: 0, Issues: 0, issueRows: 0 },
  };
  projectNavigation.set(key, navigation);
  return navigation;
}
