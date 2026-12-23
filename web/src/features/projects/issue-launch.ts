import { marked } from "marked";
import { effectiveMilestone, issueKey, type Project, type ProjectIssue, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { imageToken } from "../../../../extensions/copilot/message-images.mjs";
import { RequestFailure } from "../../shared/request.ts";
import type { ProjectRequest } from "./client.ts";
import { issueIndex, recordActivity, updateIssue } from "./issues-model.ts";

export interface IssueLaunch extends ProjectTarget {
  issueId: number;
  title: string;
  draft: string;
  images: ProjectIssue["images"];
}

function issueMessage(description: string, tokens: string[]) {
  if (!tokens.length) return description;
  const unused = new Set(tokens.keys());
  let cursor = 0, start = 0, body = "";
  // Keep the original Markdown between images, including literal examples in code.
  marked.walkTokens(marked.lexer(description), token => {
    if (token.type === "image") token.tokens = []; // Don't visit the alt text a second time.
    else if (token.type !== "code" && token.type !== "codespan" && token.type !== "html" && token.raw !== "\\!") return;
    const at = description.indexOf(token.raw, cursor);
    if (at < 0) return;
    cursor = at + token.raw.length;
    if (token.type !== "image") return;
    const ref = /^abr-image:([1-9]\d*)$/.exec(token.href);
    if (!ref) return;
    const index = Number(ref[1]) - 1;
    if (!tokens[index]) return;
    body += description.slice(start, at) + tokens[index];
    start = cursor;
    unused.delete(index);
  });
  body += description.slice(start);
  const legacy = [...unused].map(index => tokens[index]).join("");
  return [body, legacy].filter(Boolean).join("\n\n");
}

export function issueTask(project: Project, issue: ProjectIssue): IssueLaunch {
  const { machineId, cwd, plan } = project;
  const key = issueKey(project, issue.id);
  const title = `${key} ${issue.title}`;
  const parent = issue.parentId && plan ? issueIndex(plan.issues).byId.get(issue.parentId) : undefined;
  const milestoneId = effectiveMilestone(issue, parent);
  const milestone = plan?.milestones.find(item => item.id === milestoneId);
  const context = [`Machine: ${machineId}`, `Project: ${cwd}`, `Issue: ${key}`];
  if (parent) context.push(`Parent: ${issueKey(project, parent.id)} — ${parent.title}`);
  if (milestone) context.push(`Milestone: ${milestone.title}`);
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
  const body = issueMessage(issue.description, images?.map(image => imageToken(image.name)) ?? []);
  const draft = [`Work on abr issue ${key}: ${issue.title}`, context.join("\n"), body].filter(Boolean).join("\n\n");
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
