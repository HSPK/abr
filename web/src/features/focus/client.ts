import { batch } from "solid-js";
import { z } from "zod";
import type { CommandResult } from "../../../../src/protocol.ts";
import { focusDocSchema, type FocusDoc } from "../../../../src/protocol/focus-protocol.ts";
import type { Request, RequestOptions } from "../../shared/request.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { commandId, supportsSecureIds } from "../../shared/command-id.ts";
import { postCommand } from "../../app/command-response.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import { isConversationPage, setView, view } from "../../app/state.ts";
import type { TimelineController } from "../timeline/controller.ts";

type Endpoint = "" | "/operations" | "/coordinator" | "/sync";
const readSchema = focusDocSchema.extend({ live: z.strictObject({ connected: z.boolean(), activity: z.string().nullable(), title: z.string().nullable() }) });
export type FocusClient = (endpoint: Endpoint, options?: RequestOptions) => Promise<FocusDoc>;
export type FocusDispatch = (target: { sessionId: string; generation: string }, text: string, mode?: "immediate" | "enqueue") => Promise<CommandResult>;
export interface FocusNavigationHost {
  select(id: string, preserveFocusTask?: boolean): void;
  setSidebar(open: boolean): void;
  onViewChange(showConversation: boolean): void;
}
export function isFocusOverviewOpen(page: string) {
  return page === "focus" && view.focusTab === "overview";
}
export function transitionFocusForSession(page: string, preserveFocusTask: boolean, sessionId: string) {
  return batch(() => {
    const leavingOverview = isFocusOverviewOpen(page);
    const leavingTask = Boolean(view.focusTaskId) && !preserveFocusTask;
    setView("selectedId", sessionId);
    if (leavingTask) setView("focusTaskId", "");
    if (page === "focus") setView("focusTab", "session");
    return leavingTask || leavingOverview;
  });
}
export function focusActions(request: Request, disconnect: (msg: string) => void, state: RuntimeState,
  host: FocusNavigationHost, timeline: Pick<TimelineController, "jump" | "historyEpoch">) {
  function selectFocusTask(id: string) {
    setView("composerPanel", "");
    setView("focusTaskId", id);
    setView("focusTab", "overview");
    setView("sidebarPreview", false);
    host.setSidebar(false);
    host.onViewChange(false);
  }
  function setFocusTab(tab: "overview" | "session") {
    if (view.focusTab === tab) return;
    setView("composerPanel", "");
    setView("focusTab", tab);
    host.onViewChange(tab === "session");
  }
  const focusRequest: FocusClient = async (endpoint, options) => {
    try {
      const data = await request(`/api/focus${endpoint}`, options);
      return (endpoint ? focusDocSchema : readSchema).parse(data);
    } catch (e) {
      if (e instanceof RequestFailure && e.kind === "auth") disconnect(failureMessage(e));
      throw new Error(e instanceof RequestFailure ? e.sourceMessage || failureMessage(e) : "Invalid Focus response.");
    }
  };
  const dispatchFocusPrompt: FocusDispatch = async (target, text, mode = "immediate") => {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > 65536) throw new Error("Enter an instruction up to 65,536 characters.");
    if (!supportsSecureIds()) throw new Error("Secure randomness is unavailable in this browser.");
    const live = state.sessions.find(s => s.id === target.sessionId && s.generation === target.generation);
    if (!live?.connected || !live.capabilities.prompt || !state.inventory.machineById.get(live.machineId)?.connected) {
      throw new Error("Target session is offline or changed generation. Refresh before dispatching.");
    }
    try {
      return await postCommand(request, {
        id: commandId(),
        sessionId: target.sessionId,
        generation: target.generation,
        kind: "prompt",
        mode,
        text: trimmed,
      });
    } catch (e) {
      if (e instanceof RequestFailure && e.kind === "auth") disconnect(failureMessage(e));
      throw new Error(e instanceof RequestFailure ? e.sourceMessage || failureMessage(e) : "Dispatch failed; no automatic retry was sent.");
    }
  };
  async function openFocusSession(id: string, eventId?: string, keepTask = false) {
    host.select(id, keepTask);
    if (!eventId || eventId.length > 128 || state.selection?.id !== id) return;
    const revision = state.revision, epoch = state.epoch, historyEpoch = timeline.historyEpoch;
    try {
      const e = await request<{ event: { id: string; sessionId: string }; sequence: number; historyEpoch: string }>(
        `/api/sessions/${encodeURIComponent(id)}/events/${encodeURIComponent(eventId)}${historyEpoch ? `?historyEpoch=${encodeURIComponent(historyEpoch)}` : ""}`);
      if (state.authenticated && isConversationPage(state.page) && state.epoch === epoch && state.revision === revision &&
        (!timeline.historyEpoch || timeline.historyEpoch === e.historyEpoch) && state.selection?.id === id && e.event.sessionId === id &&
        e.event.id === eventId && Number.isSafeInteger(e.sequence)) await timeline.jump(e.sequence, eventId);
    } catch { /* Missing evidence does not block opening its session. */ }
  }
  return { focusRequest, openFocusSession, dispatchFocusPrompt, selectFocusTask, setFocusTab };
}
