import { issueKey, type Project, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { RequestFailure } from "../../shared/request.ts";
import { openIssueSessionDialog } from "../sessions/create.tsx";
import type { ProjectRequest } from "./client.ts";
import { recordActivity, updateIssue } from "./issues-model.ts";

export interface IssueLaunch extends ProjectTarget {
  issueId: number;
  title: string;
  draft: string;
}

export function startIssueSession(project: Project, issue: ProjectIssue) {
  const { machineId, cwd, plan } = project;
  const parent = plan?.issues.find(item => item.id === issue.parentId);
  const milestone = plan?.milestones.find(item => item.id === (issue.milestoneId ?? parent?.milestoneId));
  const draft = [
    `Work on abr issue ${issueKey(project, issue.id)}: ${issue.title}`,
    `Machine: ${machineId}`,
    `Project: ${cwd}`,
    `Status: ${issue.status} · Priority: ${issue.priority}`,
    issue.labels.length && `Labels: ${issue.labels.join(", ")}`,
    milestone && `Milestone: ${milestone.title}`,
    issue.dueDate && `Due: ${issue.dueDate}`,
    parent && `Parent: ${issueKey(project, parent.id)}: ${parent.title}`,
    ...issue.relations.map(link => `${link.type}: ${issueKey(project, link.issueId)}`),
    issue.description && `\n${issue.description}`,
  ].filter(Boolean).join("\n");
  openIssueSessionDialog({ machineId, cwd, issueId: issue.id, title: issue.title, draft });
}

/** Only rebase the new link, never a snapshot of the issue that opened the dialog. */
export async function linkIssueSession(target: IssueLaunch, sessionId: string, request: ProjectRequest, current: () => boolean) {
  const { machineId, cwd, issueId } = target;
  for (let attempt = 0; attempt < 3 && current(); attempt++) {
    const project = await request({ machineId, cwd });
    const plan = project.plan, issue = plan?.issues.find(item => item.id === issueId);
    if (!plan || !issue || !current()) throw new RequestFailure("cancelled");
    if (issue.sessionIds.includes(sessionId)) return;
    const next = updateIssue(plan, recordActivity({ ...issue, sessionIds: [...issue.sessionIds, sessionId] }, "Started linked session"));
    try {
      await request({ machineId, cwd }, { ...project, plan: next });
      return;
    } catch (error) {
      if (!(error instanceof RequestFailure && error.status === 409) || attempt === 2) throw error;
    }
  }
}
