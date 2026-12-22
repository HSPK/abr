import { sessionStatus, sourceLabels, readablePath, currentModelName, summarize, type Session } from "../domain/model.ts";
import { setView, updateRows, view } from "./state.ts";
import { draftKey, restoreDraft, type RuntimeState } from "./runtime-state.ts";
import type { ImageDrafts } from "../features/composer/images.ts";
import type { UIElements } from "../shared/dom.ts";
import { reconcile } from "solid-js/store";
import { batch } from "solid-js";
import { newestHistoryFirst, sessionAgeLabels, weekMs } from "../domain/session-recency.ts";
import { projectKey } from "../../../src/protocol/favorites.ts";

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

  draftIndicator(id: string, state: RuntimeState, ui: UIElements, images: ImageDrafts) {
    const index = view.registry.sessions.findIndex(session => session.id === id);
    if (index < 0) return;
    const card = view.registry.sessions[index];
    const text = state.selection?.id === id ? ui.message.value : state.drafts.get(draftKey(card))?.text;
    setView("registry", "sessions", index, { draftState: text || images.has(card) ? "draft" : "" });
  }

  private publishInventory(context: RegistryContext) {
    const { state, machineLabel } = context;
    if (this.inventory === state.inventory) return;
    const sessions = state.inventory.view().sessions;
    this.tags = [...new Set(state.sessions.flatMap(session => session.tags))].sort((a, b) => a.localeCompare(b));
    const inventorySessions = sessions.map(session => {
      const status = sessionStatus(session);
      return {
        id: session.id, generation: session.generation, title: session.title || "Untitled session",
        cwd: session.cwd, projectAlias: session.projectAlias ?? "", machineId: session.machineId,
        machineName: machineLabel(session.machineId), machineConnected: state.inventory.machineById.get(session.machineId)?.connected === true,
        connected: session.connected, status: status.label, statusTone: status.tone,
        updatedAt: session.updatedAt, historyUpdatedAt: session.historyUpdatedAt,
      };
    });
    setView("inventorySessions", reconcile(inventorySessions, { key: "id" }));
    updateRows("registry", "machines", state.inventory.machines.map(id => ({ id, label: machineLabel(id) })));
    setView("registry", "tags", this.tags);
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
    const sort = (rows: Session[]) => state.sessionSort === "updated" ? rows.sort(newestHistoryFirst) : context.sort(rows);
    const toRow = (session: Session) => {
      const selected = state.selection?.id === session.id;
      const text = selected ? ui.message.value : restoreDraft(state.drafts, session)?.text;
      const status = sessionStatus(session);
      const machineName = machineLabel(session.machineId);
      return {
        id: session.id, generation: session.generation, title: safe(session.title || "Untitled session"),
        cwd: safe(session.cwd), projectAlias: session.projectAlias, path: readablePath(session.cwd), selected, starred: Boolean(session.starred), status: status.label, statusTone: status.tone,
        source: session.adapter === "extension" ? "SDK" : session.adapter === "process" ? "Process" : session.adapter,
        sourceLabel: sourceLabels[session.adapter], machineId: session.machineId,
        machineName: safe(machineName),
        model: safe(currentModelName(session)), tags: session.tags ?? [],
        shortMachine: shortMachineId(session.machineId), draftState: text || context.hasImages(session) ? "draft" : "",
      };
    };
    updateRows("registry", "sessions", sort(matches).slice(0, state.visibleSessions).map(toRow));
    if (state.page === "project") {
      const rows = visibleMatches(inventory.sessions.filter(session => projectKey(session.machineId, session.cwd) === view.projectId));
      setView("projectSessions", reconcile(sort(rows).map(toRow), { key: "id" }));
    }
    setView("registry", {
      counts: { ...statusCounts, all: statusCounts.total }, status: state.status, activeFilters, starredOnly: state.starredOnly, age, sort: state.sessionSort,
      total: counts.total, matches: matches.length, machineId: machine === "all" ? undefined : machine,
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
