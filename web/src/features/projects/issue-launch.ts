import { issueKey, type Project, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { imageToken } from "../../../../extensions/copilot/message-images.mjs";
import { RequestFailure } from "../../shared/request.ts";
import type { ProjectRequest } from "./client.ts";
import { recordActivity, updateIssue } from "./issues-model.ts";

export interface IssueLaunch extends ProjectTarget {
  issueId: number;
  title: string;
  draft: string;
  images: ProjectIssue["images"];
}

export function issueTask(project: Project, issue: ProjectIssue): IssueLaunch {
  const { machineId, cwd } = project;
  const key = issueKey(project, issue.id);
  const title = `${key} ${issue.title}`;
  const names = new Set<string>();
  const images = issue.images?.map((image, index) => {
    let name = image.name?.replace(/[\uD800-\uDFFF]/gu, "");
    if (!name || names.has(name)) {
      name = `Image ${index + 1}`;
      while (names.has(name)) name += "_";
    }
    names.add(name);
    return { ...image, name };
  });
  const attachments = images?.length ? `\n\n${images.map(image => imageToken(image.name)).join("")}` : "";
  const draft = `Work on abr issue ${key}: ${issue.title}${issue.description ? `\n\n${issue.description}` : ""}${attachments}`;
  return { machineId, cwd, issueId: issue.id, title, draft, images };
}

/** Only rebase the new link, never a snapshot of the issue that opened the dialog. */
export async function linkIssueSession(target: ProjectTarget & { issueId: number }, sessionId: string, request: ProjectRequest, current: () => boolean) {
  const { machineId, cwd, issueId } = target;
  for (let attempt = 0; attempt < 3 && current(); attempt++) {
    const project = await request({ machineId, cwd });
    const plan = project.plan, issue = plan?.issues.find(item => item.id === issueId);
    if (!plan || !issue || !current()) throw new RequestFailure("cancelled");
    if (issue.sessionIds.includes(sessionId)) return project;
    if (issue.sessionIds.length >= 64) throw new RequestFailure("cancelled");
    const next = updateIssue(plan, recordActivity({ ...issue, sessionIds: [...issue.sessionIds, sessionId] }, "Started linked session"));
    try {
      return await request({ machineId, cwd }, { ...project, plan: next });
    } catch (error) {
      if (!(error instanceof RequestFailure && error.status === 409) || attempt === 2) throw error;
    }
  }
}
