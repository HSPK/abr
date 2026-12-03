import { sessionStatus, sourceLabels, readablePath, currentModelName, summarize, type Session } from "../domain/model.ts";
import { setView, updateRows, type NotificationRow } from "./state.ts";
import { restoreDraft, type RuntimeState } from "./runtime-state.ts";
import type { UIElements } from "../shared/dom.ts";
import { reconcile } from "solid-js/store";
import { batch } from "solid-js";
import { spaceSession } from "../features/spaces/session.ts";
import { newestHistoryFirst, sessionAgeLabels, weekMs } from "../domain/session-recency.ts";

interface RegistryContext {
  state: RuntimeState; ui: UIElements; safe(value: unknown): string;
  hasImages(session: Session): boolean; sort(sessions: Session[]): Session[];
  hidden?: (session: Session) => boolean;
  machineLabel(id: string): string; shortMachineId(id: string): string;
}

export class RegistryRenderer {
  private inventory?: RuntimeState["inventory"];
  private tags: string[] = [];
  private ageTimer?: ReturnType<typeof setTimeout>;

  clear() { this.inventory = undefined; this.tags = []; clearTimeout(this.ageTimer); }

  private publishInventory(context: RegistryContext) {
    const { state, machineLabel } = context;
    if (this.inventory === state.inventory) return;
    const sessions = state.inventory.view().sessions;
    this.tags = [...new Set(state.sessions.flatMap(session => session.tags))].sort((a, b) => a.localeCompare(b));
    const notifications: NotificationRow[] = [];
    const spaceSessions = sessions.map(session => {
      const row = spaceSession(session, machineLabel(session.machineId),
        state.inventory.machineById.get(session.machineId)?.connected === true);
      if (row.statusTone === "warn") notifications.push({ id: session.id, title: session.title, status: row.status, machine: row.machineName });
      return row;
    });
    setView("spaces", "sessions", reconcile(spaceSessions, { key: "id" }));
    updateRows("registry", "machines", state.inventory.machines.map(id => ({ id, label: machineLabel(id) })));
    setView("registry", "tags", this.tags);
    updateRows("notifications", "sessions", notifications);
    this.inventory = state.inventory;
    setView("inventoryRevision", revision => revision + 1);
  }

  render(context: RegistryContext) {
    const focused = document.activeElement;
    batch(() => this.publish(context));
    if (focused instanceof HTMLElement && focused.isConnected && context.ui["session-list"].contains(focused) && document.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }

  private publish(context: RegistryContext) {
    const { state, ui, safe, machineLabel, shortMachineId } = context;
    this.publishInventory(context);
    const { hidden } = context;
    const visibleMatches = (sessions: Session[]) => hidden ? sessions.filter(s => !hidden(s)) : sessions;
    const inventory = state.inventory.view();
    const counts = hidden ? summarize(visibleMatches(inventory.sessions)) : inventory.counts;
    const previous = state.machineFilter;
    const machine = state.inventory.machineById.has(previous) ? previous : "all";
    state.machineFilter = machine;
    const previousTag = state.tagFilter;
    const tag = this.tags.includes(previousTag) ? previousTag : "";
    state.tagFilter = tag;
    const age = state.sessionAge;
    const activeFilters = Number(state.status !== "all") + Number(machine !== "all") + Number(Boolean(tag)) + Number(state.starredOnly) + Number(age !== "all");
    const now = Date.now();
    const matches = visibleMatches(state.inventory.filter({ query: ui["session-search"].value, status: state.status, machine, tag, starredOnly: state.starredOnly, age }));
    clearTimeout(this.ageTimer);
    if (age !== "all" && document.visibilityState === "visible") {
      let next = Infinity;
      for (const session of state.inventory.view().sessions) {
        if (!session.historyUpdatedAt) continue;
        const boundary = Date.parse(session.historyUpdatedAt) + weekMs + 1;
        if (boundary > now) next = Math.min(next, boundary);
      }
      if (Number.isFinite(next)) this.ageTimer = setTimeout(() => {
        if (document.visibilityState === "visible" && state.authenticated) this.render(context);
      }, Math.min(next - now, 2_147_483_647));
    }
    const statusCounts = state.starredOnly || age !== "all" ? summarize(visibleMatches(state.inventory.filter({ starredOnly: state.starredOnly, age }))) : counts;
    const visible = (state.sessionSort === "updated" ? matches.sort(newestHistoryFirst) : context.sort(matches)).slice(0, state.visibleSessions);
    updateRows("registry", "sessions", visible.map(session => {
      const selected = state.selection?.id === session.id;
      const text = selected ? ui.message.value : restoreDraft(state.drafts, session)?.text;
      const status = sessionStatus(session);
      const machineName = machineLabel(session.machineId);
      return {
        id: session.id, generation: session.generation, title: safe(session.title || session.nativeSessionId),
        cwd: safe(session.cwd), projectAlias: session.projectAlias, path: readablePath(session.cwd), selected, starred: Boolean(session.starred), status: status.label, statusTone: status.tone,
        source: session.adapter === "extension" ? "SDK" : session.adapter === "process" ? "Process" : session.adapter,
        sourceLabel: sourceLabels[session.adapter], machineId: session.machineId,
        machineName: safe(machineName),
        model: safe(currentModelName(session)), tags: session.tags ?? [],
        shortMachine: shortMachineId(session.machineId), draftState: text || context.hasImages(session) ? "draft" : "",
      };
    }));
    const scopedMachine = state.inventory.machineById.get(machine);
    const emptyMessage = scopedMachine?.sessions === 0
      ? scopedMachine.connected ? "No sessions recorded on this machine. Load the abr extension in a Copilot session on this machine."
        : "No sessions recorded on this machine. Reconnect its abr daemon and load the Copilot extension."
      : counts.total ? "No sessions match these filters." : "Start abr daemon and load the Copilot extension to register a session.";
    setView("registry", {
      counts: { ...statusCounts, all: statusCounts.total }, status: state.status, activeFilters, starredOnly: state.starredOnly, age, sort: state.sessionSort,
      total: counts.total, matches: matches.length, emptyMessage, machineId: machine === "all" ? undefined : machine,
      filtered: activeFilters > 0 || Boolean(ui["session-search"].value.trim()),
      scopes: {
        status: { all: "", working: "Working", attention: "Attention", offline: "Offline" }[state.status],
        machine: machine === "all" ? "" : machineLabel(machine), tag,
        starred: state.starredOnly ? "Starred" : "",
        age: age === "all" ? "" : sessionAgeLabels[age],
      },
    });
  }
}
