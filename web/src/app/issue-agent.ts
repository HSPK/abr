import { batch, createEffect, on } from "solid-js";
import { projectKey } from "../../../src/protocol/favorites.ts";
import { issueLead, type Project } from "../../../src/protocol/projects.ts";
import type { TimelineController } from "../features/timeline/controller.ts";
import { isNetworkConstrained } from "../shared/network-profile.ts";
import type { RuntimeState, SessionTarget } from "./runtime-state.ts";
import { issueAgentOpen, isConversationPage, pendingIssueWindow, setView, view, type IssueWindow } from "./state.ts";

export function createIssueAgent(context: {
  state: RuntimeState;
  timeline: TimelineController;
  select(id: string, restored?: SessionTarget): void;
  refresh(): void;
}) {
  const { state } = context;
  let previous: SessionTarget | null = null;
  let cancelPreviewRead: (() => void) | undefined;
  let loadedProject: (() => Project | undefined) | undefined;

  function bindProject(read: () => Project | undefined) {
    loadedProject = read;
    return () => { if (loadedProject === read) loadedProject = undefined; };
  }

  function savedWindow(projectId: string, issueId: number) {
    return view.openIssueWindows.find(item => item.projectId === projectId && item.issueId === issueId);
  }

  function saveWindow(projectId: string, issueId: number, target: Omit<IssueWindow, "projectId" | "issueId"> | null) {
    setView("openIssueWindows", windows => {
      const last = windows.at(-1);
      if (target && last?.projectId === projectId && last.issueId === issueId && last.id === target.id &&
          last.generation === target.generation && last.maximized === target.maximized && last.panel === target.panel) return windows;
      const next = windows.filter(item => item.projectId !== projectId || item.issueId !== issueId);
      if (target) next.push({ projectId, issueId, ...target });
      else if (next.length === windows.length) return windows;
      return next.slice(-24);
    });
  }

  createEffect(() => {
    const agent = view.issueAgent;
    if (!agent || !issueAgentOpen() || !agent.generation || agent.status === "linking") return;
    const { projectId, issueId, id, generation, maximized } = agent;
    saveWindow(projectId, issueId, { id, generation, maximized, panel: maximized || view.sessionPanel === "browser" ? view.sessionPanel : "" });
  });

  // A pending window is chrome only. Never select a session from a cached link.
  function preview(target: IssueWindow) {
    cancelPreviewRead?.();
    const session = state.sessions.find(row => row.id === target.id && row.generation === target.generation &&
      projectKey(row.machineId, row.cwd) === target.projectId);
    cancelPreviewRead = session && state.authenticated && state.viewVisible && !state.signingOut && !isNetworkConstrained()
      ? context.timeline.prepareSelection(session) : undefined;
    if (view.pendingIssueWindow) setView("pendingIssueWindow", null);
    setView("pendingIssueWindow", { ...target });
    const pending = view.pendingIssueWindow;
    return () => {
      if (view.pendingIssueWindow !== pending) return false;
      setView("pendingIssueWindow", null);
      // Allow the confirming render or save callback to select the session first.
      if (cancelPreviewRead) queueMicrotask(cancelPreviewRead);
      cancelPreviewRead = undefined;
      return true;
    };
  }

  function dismissPreview() {
    const pending = pendingIssueWindow()?.target;
    if (!pending) return;
    cancelPreviewRead?.();
    cancelPreviewRead = undefined;
    saveWindow(pending.projectId, pending.issueId, null);
    setView("pendingIssueWindow", null);
  }

  function restore(projectId: string, issueId: number, project?: Project) {
    if (issueAgentOpen() || view.projectId !== projectId || view.projectRoute !== `/i/${issueId}`) return;
    const saved = savedWindow(projectId, issueId);
    if (!saved) return;
    if (!project) return preview(saved);
    if (!view.projectSessions.some(row => row.id === saved.id && row.generation === saved.generation) ||
        !project.plan?.issues.find(issue => issue.id === issueId)?.sessionIds.includes(saved.id)) {
      saveWindow(projectId, issueId, null);
      return;
    }
    open(issueId, saved.id, saved.generation, saved);
  }

  function switchMaximized(projectId: string, issueId: number, sessionId: string) {
    if (view.projectId !== projectId || view.projectRoute !== `/i/${issueId}`) return;
    const session = state.sessions.find(row => row.id === sessionId && projectKey(row.machineId, row.cwd) === projectId);
    if (!session) return;
    const saved = savedWindow(projectId, issueId);
    const panel = saved?.id === session.id && saved.generation === session.generation ? saved.panel ?? "" : "";
    const target = { id: session.id, generation: session.generation, maximized: true, panel };
    // Hand off directly only within the confirmed project. Otherwise wait for normal restore.
    const project = loadedProject?.();
    if (view.issueAgent?.projectId === projectId && view.issueAgent.issueId !== issueId &&
        project && projectKey(project.machineId, project.cwd) === projectId &&
        issueLead(project.plan?.issues.find(issue => issue.id === issueId)) === sessionId &&
        view.projectSessions.some(row => row.id === sessionId && row.generation === session.generation)) {
      open(issueId, sessionId, session.generation, target);
      return;
    }
    saveWindow(projectId, issueId, target);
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

  function open(issueId: number, id: string, generation: string, layout?: Pick<IssueWindow, "maximized" | "panel">) {
    if (issueAgentOpen() && view.issueAgent?.id === id && view.issueAgent.generation === generation) return;
    if (state.page !== "project" || view.projectRoute !== `/i/${issueId}` ||
        generation && !state.sessions.some(s => s.id === id && s.generation === generation &&
          projectKey(s.machineId, s.cwd) === view.projectId)) return;
    if (!view.issueAgent) previous = state.selection;
    batch(() => {
      setView("pendingIssueWindow", null);
      setView("issueAgent", null);
      setView("issueAgent", { projectId: view.projectId, issueId, id, generation, maximized: layout?.maximized ?? false,
        status: generation ? "ready" : "draft" });
      if (generation) {
        context.select(id);
        setView("sessionPanel", layout?.panel ?? "");
      }
    });
  }

  function registered(draftId: string, target: SessionTarget) {
    if (!issueAgentOpen() || view.issueAgent?.id !== draftId || view.issueAgent.generation) return;
    batch(() => {
      setView("issueAgent", { id: target.id, generation: target.generation, status: "ready" });
      context.select(target.id);
      setView("sessionPanel", "");
    });
  }

  return { open, close, preview, dismissPreview, restore, switchMaximized, bindProject, registered };
}
