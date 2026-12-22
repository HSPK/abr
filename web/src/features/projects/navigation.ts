import { BoundedCache } from "../timeline/state.ts";
import type { IssueFilters } from "./issue-view.ts";

export interface ProjectNavigation {
  route: string;
  issueList: string;
  filters: IssueFilters;
  scroll: { Overview: number; Activity: number; Issues: number; issueRows: number };
}

export const projectNavigation = new BoundedCache<string, ProjectNavigation>(24);
