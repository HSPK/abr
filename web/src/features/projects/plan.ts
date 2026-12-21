import type { Project, ProjectIssue, ProjectPlan } from "../../../../src/protocol/projects.ts";

export interface PlanningProps {
  project: Project;
  plan: ProjectPlan;
  disabled: boolean;
  saving: boolean;
  save(plan: ProjectPlan): Promise<boolean>;
  milestoneId?: string | undefined;
  filterMilestone(id?: string): void;
  editingMilestone?: string | undefined;
  editMilestone(id?: string): void;
  issueId?: number | undefined;
  openIssue(id?: number): void;
  selectSession(id: string): void;
  startSession(issue: ProjectIssue): void;
}
