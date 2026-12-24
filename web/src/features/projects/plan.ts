import type { Project, ProjectPlan } from "../../../../src/protocol/projects.ts";
import type { ApplicationActions } from "../../app/contracts.ts";

export interface PlanningProps {
  request: ApplicationActions["projectRequest"];
  project: Project;
  plan: ProjectPlan;
  disabled: boolean;
  saving: boolean;
  save(plan: ProjectPlan, operation?: "edit" | "create"): Promise<boolean>;
  milestoneId?: string | undefined;
  filterMilestone(id?: string): void;
  editingMilestone?: string | undefined;
  editMilestone(id?: string): void;
  issueId?: number | undefined;
  openIssue(id?: number): void;
  agent: ApplicationActions["issueAgent"];
  startSession: ApplicationActions["conversations"]["openIssue"];
}
