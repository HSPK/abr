import { batch, createEffect, on } from "solid-js";
import { projectKey } from "../../../src/protocol/favorites.ts";
import type { Project } from "../../../src/protocol/projects.ts";
import { issueTask, type IssueLaunch } from "../features/projects/issue-launch.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import type { RuntimeState, SessionTarget } from "./runtime-state.ts";
import type { createTargetedSubmit } from "./targeted-commands.ts";
import { issueAgentOpen, isConversationPage, setView, view } from "./state.ts";

export function createIssueAgent(context: {
  state: RuntimeState;
  timeline: TimelineController;
  submit: ReturnType<typeof createTargetedSubmit>["submit"];
  select(id: string, restored?: SessionTarget): void;
  refresh(): void;
  notify(message: string): void;
}) {
  const { state, notify } = context;
  let previous: SessionTarget | null = null;

  function saveWindow(projectId: string, issueId: number, target: SessionTarget & { maximized: boolean } | null) {
    setView("openIssueWindows", windows => {
      const next = windows.filter(item => item.projectId !== projectId || item.issueId !== issueId);
      if (target) next.push({ projectId, issueId, ...target });
      return next.slice(-24);
    });
  }

  createEffect(() => {
    const agent = view.issueAgent;
    if (!agent || !issueAgentOpen() || !agent.generation || agent.status === "linking") return;
    const { projectId, issueId, id, generation, maximized } = agent;
    saveWindow(projectId, issueId, { id, generation, maximized });
  });

  function restore(project: Project, issueId: number) {
    const projectId = projectKey(project.machineId, project.cwd);
    if (view.issueAgent || view.projectId !== projectId || view.projectRoute !== `/i/${issueId}`) return;
    const saved = view.openIssueWindows.find(item => item.projectId === projectId && item.issueId === issueId);
    if (!saved) return;
    if (!project.plan?.issues.find(issue => issue.id === issueId)?.sessionIds.includes(saved.id) ||
        !view.projectSessions.some(row => row.id === saved.id && row.generation === saved.generation)) {
      saveWindow(projectId, issueId, null);
      return;
    }
    open(issueId, saved.id, saved.generation, saved.maximized);
  }

  function close() {
    const agent = view.issueAgent;
    if (!agent) return;
    const restore = previous;
    previous = null;
    batch(() => {
      if (issueAgentOpen()) saveWindow(agent.projectId, agent.issueId, null);
      setView("issueAgent", null);
      if (state.page !== "project" || !state.authenticated) return;
      state.revision++;
      setView("composerPanel", "");
      if (view.activeCreation === agent.id) setView("activeCreation", "");
      if (restore && state.selection?.id !== restore.id &&
          state.sessions.some(s => s.id === restore.id && s.generation === restore.generation)) {
        context.select(restore.id, restore);
      }
      context.refresh();
    });
  }

  createEffect(on(() => {
    const agent = view.issueAgent;
    return agent && (!issueAgentOpen() || !!agent.generation && (!isConversationPage(state.page) ||
      !view.projectSessions.some(row => row.id === agent.id && row.generation === agent.generation)));
  }, invalid => { if (invalid) close(); }));

  function open(issueId: number, id: string, generation: string, maximized = false) {
    if (view.issueAgent?.id === id && view.issueAgent.generation === generation) return;
    if (state.page !== "project" || view.projectRoute !== `/i/${issueId}` ||
        generation && !state.sessions.some(s => s.id === id && s.generation === generation &&
          projectKey(s.machineId, s.cwd) === view.projectId)) return;
    if (!view.issueAgent) previous = state.selection;
    batch(() => {
      setView("issueAgent", null);
      setView("issueAgent", { projectId: view.projectId, issueId, id, generation, maximized, commandId: "",
        status: generation ? "ready" : "starting" });
      if (generation) context.select(id);
    });
  }

  function registered(target: SessionTarget) {
    if (!issueAgentOpen() || view.issueAgent?.id !== target.id || view.issueAgent.status !== "starting") return;
    batch(() => {
      setView("issueAgent", { generation: target.generation, status: "linking" });
      context.select(target.id);
    });
  }

  async function linked(task: IssueLaunch, project: Project, dispatch: boolean) {
    const agent = view.issueAgent;
    if (agent?.status !== "linking" || !issueAgentOpen() || agent.issueId !== task.issueId ||
        agent.projectId !== projectKey(task.machineId, task.cwd)) return;
    setView("projectRefresh", n => n + 1);
    if (!dispatch) {
      setView("issueAgent", "status", "ready");
      return;
    }
    const target = { id: agent.id, generation: agent.generation };
    setView("issueAgent", "status", "sending");
    try {
      const issue = project.plan?.issues.find(item => item.id === agent.issueId);
      if (!issue || issue.sessionIds.at(-1) !== target.id ||
          issueTask(project, issue).draft !== task.draft || JSON.stringify(issue.images) !== JSON.stringify(task.images)) {
        throw new Error("The issue or assignment changed. Nothing was sent.");
      }
      await context.submit(target, task.draft, context.timeline, {
        images: issue.images, started: id => setView("issueAgent", "commandId", id),
      });
    } catch (error) {
      if (agent !== view.issueAgent) return;
      setView("issueAgent", "status", agent.commandId ? "delivery_unknown" : "ready");
      notify(error instanceof Error ? error.message : "Check the issue and session before sending.");
    }
  }

  return { open, close, restore, registered, linked };
}
