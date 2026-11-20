import { sessionStatus, sourceLabels, readablePath, currentModelName, summarize, type Session } from "../domain/model.ts";
import { setView, updateRows } from "./state.ts";
import { restoreDraft, type RuntimeState } from "./runtime-state.ts";
import type { UIElements } from "../shared/dom.ts";
import { reconcile } from "solid-js/store";
import { boardSession } from "../features/boards/model.ts";

const sessionTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
export function renderRegistry(context: {
  state: RuntimeState; ui: UIElements; safe(value: unknown): string;
  hasImages(session: Session): boolean; sort(sessions: Session[]): Session[];
  machineLabel(id: string): string; shortMachineId(id: string): string;
}) {
  const { state, ui, safe, machineLabel, shortMachineId } = context;
  const { counts } = state.inventory.view();
  setView("boards", "sessions", reconcile(state.inventory.view().sessions.map(session =>
    boardSession(session, machineLabel(session.machineId), state.inventory.machineById.get(session.machineId)?.connected === true)), { key: "id" }));
  const machines = state.inventory.machines;
  const previous = state.machineFilter;
  updateRows("registry", "machines", machines.map(id => ({ id, label: machineLabel(id) })));
  const machine = machines.includes(previous) ? previous : "all";
  state.machineFilter = machine;
  const showMachineContext = machine === "all" && state.inventory.sessionMachineCount > 1;
  const tags = [...new Set(state.sessions.flatMap(session => session.tags))].sort((a, b) => a.localeCompare(b));
  const previousTag = state.tagFilter;
  setView("registry", "tags", tags);
  const tag = tags.includes(previousTag) ? previousTag : "";
  state.tagFilter = tag;
  const activeFilters = Number(state.status !== "all") + Number(machine !== "all") + Number(Boolean(tag)) + Number(state.starredOnly);
  const matches = state.inventory.filter({ query: ui["session-search"].value, status: state.status, machine, tag, starredOnly: state.starredOnly });
  const statusCounts = state.starredOnly ? summarize(state.inventory.filter({ starredOnly: true })) : counts;
  const visible = context.sort(matches).slice(0, state.visibleSessions);
  const focused = document.activeElement;
  updateRows("registry", "sessions", visible.map(session => {
    const selected = state.selection?.id === session.id;
    const text = selected ? ui.message.value : restoreDraft(state.drafts, session)?.text;
    const status = sessionStatus(session);
    return {
      id: session.id, generation: session.generation, title: safe(session.title || session.nativeSessionId),
      cwd: safe(session.cwd), projectAlias: session.projectAlias, path: readablePath(session.cwd), selected, starred: Boolean(session.starred), status: status.label, statusTone: status.tone,
      source: session.adapter === "extension" ? "SDK" : session.adapter === "process" ? "Process" : session.adapter,
      sourceLabel: sourceLabels[session.adapter], machineId: session.machineId,
      machineLabel: showMachineContext ? machineLabel(session.machineId) : "",
      machineName: safe(machineLabel(session.machineId)),
      model: safe(currentModelName(session)), tags: session.tags ?? [],
      updatedAt: session.updatedAt, updatedLabel: sessionTime.format(new Date(session.updatedAt)),
      shortMachine: shortMachineId(session.machineId), draftState: text || context.hasImages(session) ? "draft" : "",
    };
  }));
  if (focused instanceof HTMLElement && focused.isConnected && ui["session-list"].contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
  const scopedMachine = state.inventory.machineById.get(machine);
  const emptyMessage = scopedMachine?.sessions === 0
    ? scopedMachine.connected ? "No sessions recorded on this machine. Load the abr extension in a Copilot session on this machine."
      : "No sessions recorded on this machine. Reconnect its abr daemon and load the Copilot extension."
    : counts.total ? "No sessions match these filters." : "Start abr daemon and load the Copilot extension to register a session.";
  setView("registry", {
    counts: { ...statusCounts, all: statusCounts.total }, status: state.status, activeFilters, starredOnly: state.starredOnly,
    total: counts.total, matches: matches.length, emptyMessage, machineId: machine === "all" ? undefined : machine, multiMachine: showMachineContext,
    filtered: counts.total > 0 || activeFilters > 0 || Boolean(ui["session-search"].value.trim()),
    scopes: {
      status: { all: "", working: "Working", attention: "Attention", offline: "Offline" }[state.status],
      machine: machine === "all" ? "" : machineLabel(machine), tag,
      starred: state.starredOnly ? "Starred" : "",
    },
  });
  updateRows("notifications", "sessions", state.inventory.view().sessions
    .filter(session => sessionStatus(session).tone === "warn")
    .map(session => ({ id: session.id, title: session.title, status: sessionStatus(session).label,
      machine: machineLabel(session.machineId) })));
}
