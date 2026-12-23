import { sessionIndicator, sessionStatus, sourceLabels, readablePath, currentModelName, summarize, type Session } from "../domain/model.ts";
import { setView, updateRows, view, type SessionRow, type UIState } from "./state.ts";
import { draftKey, restoreDraft, type RuntimeState } from "./runtime-state.ts";
import type { ImageDrafts } from "../features/composer/images.ts";
import type { UIElements } from "../shared/dom.ts";
import { reconcile, unwrap } from "solid-js/store";
import { batch } from "solid-js";
import { sortByHistory, sessionAgeLabels, weekMs } from "../domain/session-recency.ts";
import { projectKey } from "../../../src/protocol/favorites.ts";

interface RegistryContext {
  state: RuntimeState; ui: UIElements; safe(value: unknown): string;
  hasImages(session: Session): boolean; sort(sessions: Session[]): Session[];
  hidden?: (session: Session) => boolean;
  machineLabel(id: string): string; shortMachineId(id: string): string;
}

function sameStrings(left: string[], right: string[]) {
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

// These projections always include every field, including optional values that were cleared.
// Avoid a deep store walk over the whole inventory for a single status or timestamp change.
function reconcileRows<T extends { id: string }>(next: T[]) {
  return (previous: T[]) => {
    if (next.length !== previous.length || next.some((row, i) => row.id !== previous[i].id)) {
      return reconcile(next, { key: "id" })(previous);
    }
    next.forEach((row, i) => {
      const current = previous[i];
      for (const key in row) {
        const value = row[key], old = current[key];
        if (value === old || (Array.isArray(value) && Array.isArray(old) && sameStrings(value, old))) continue;
        reconcile(row)(current);
        break;
      }
    });
    return previous;
  };
}

export class RegistryRenderer {
  private inventory?: RuntimeState["inventory"];
  private starredCounts?: ReturnType<typeof summarize>;
  private machineLabels = new Map<string, string>();
  private tags: string[] = [];
  private ageTimer?: ReturnType<typeof setTimeout>;

  clear() { this.inventory = undefined; this.machineLabels.clear(); this.tags = []; clearTimeout(this.ageTimer); }

  readStatus(session: Session) {
    const { label: status, tone: statusTone } = sessionStatus(session);
    const matches = (row: { id: string; generation: string }) => row.id === session.id && row.generation === session.generation;
    batch(() => {
      const rows = unwrap(view);
      const all = rows.inventorySessions.findIndex(matches), sidebar = rows.registry.sessions.findIndex(matches);
      const project = rows.projectSessions.findIndex(matches);
      if (all >= 0) setView("inventorySessions", all, { status, statusTone });
      if (sidebar >= 0) setView("registry", "sessions", sidebar, { status, statusTone });
      if (project >= 0) setView("projectSessions", project, { status, statusTone });
      if (rows.selectedId === session.id && rows.target.generation === session.generation)
        setView("target", { status, statusState: sessionIndicator({ status, statusTone }).state });
    });
  }

  draftIndicator(id: string, state: RuntimeState, ui: UIElements, images: ImageDrafts) {
    const update = (rows: SessionRow[], project: boolean) => {
      const index = rows.findIndex(session => session.id === id);
      if (index < 0) return;
      const card = rows[index];
      const text = state.selection?.id === id ? ui.message.value : state.drafts.get(draftKey(card))?.text;
      const next = text || images.has(card) ? "draft" : "";
      if (card.draftState === next) return;
      if (project) setView("projectSessions", index, "draftState", next);
      else setView("registry", "sessions", index, "draftState", next);
    };
    update(unwrap(view.registry.sessions), false);
    if (state.page === "project") update(unwrap(view.projectSessions), true);
  }

  private publishInventory(context: RegistryContext) {
    const { state, machineLabel } = context;
    if (this.inventory === state.inventory) return;
    this.starredCounts = undefined;
    const sessions = state.inventory.view().sessions;
    this.machineLabels.clear();
    const machines = state.inventory.machines.map(id => {
      const label = machineLabel(id);
      this.machineLabels.set(id, label);
      return { id, label };
    });
    const tags = new Set<string>();
    for (const session of state.sessions) for (const tag of session.tags) tags.add(tag);
    if (!this.inventory || tags.size !== this.tags.length || this.tags.some(tag => !tags.has(tag))) {
      this.tags = [...tags].sort((a, b) => a.localeCompare(b));
      setView("registry", "tags", this.tags);
    }
    const inventorySessions: UIState["inventorySessions"] = sessions.map(session => {
      const status = sessionStatus(session);
      return {
        id: session.id, generation: session.generation, title: session.title || "Untitled session",
        cwd: session.cwd, projectAlias: session.projectAlias ?? "", machineId: session.machineId,
        machineName: this.machineLabels.get(session.machineId)!, machineConnected: state.inventory.machineById.get(session.machineId)?.connected === true,
        connected: session.connected, status: status.label, statusTone: status.tone,
        updatedAt: session.updatedAt, historyUpdatedAt: session.historyUpdatedAt,
      };
    });
    setView("inventorySessions", reconcileRows(inventorySessions));
    updateRows("registry", "machines", machines);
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
    const { state, ui, safe, shortMachineId } = context;
    const sameInventory = this.inventory === state.inventory;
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
    const query = view.issueSidebar.active ? view.sessionQuery : ui["session-search"].value;
    const matches = visibleMatches(state.inventory.filter({ query, status: state.status, machine, tag, starredOnly: state.starredOnly, age }));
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
    let statusCounts = counts;
    if (age !== "all" || (state.starredOnly && hidden)) {
      statusCounts = summarize(visibleMatches(state.inventory.filter({ starredOnly: state.starredOnly, age })));
    } else if (state.starredOnly) {
      this.starredCounts ??= summarize(state.inventory.filter({ starredOnly: true }));
      statusCounts = this.starredCounts;
    }
    const sort = (rows: Session[]) => state.sessionSort === "updated" ? sortByHistory(rows) : context.sort(rows);
    const draftState = (session: Session) => {
      const selected = state.selection?.id === session.id;
      const text = selected ? ui.message.value : restoreDraft(state.drafts, session)?.text;
      return text || context.hasImages(session) ? "draft" : "";
    };
    const toRow = (session: Session): SessionRow => {
      const status = sessionStatus(session);
      const machineName = this.machineLabels.get(session.machineId)!;
      return {
        id: session.id, generation: session.generation, historyUpdatedAt: session.historyUpdatedAt,
        title: safe(session.title || "Untitled session"),
        cwd: safe(session.cwd), projectAlias: session.projectAlias, path: readablePath(session.cwd), starred: Boolean(session.starred), status: status.label, statusTone: status.tone,
        source: session.adapter === "extension" ? "SDK" : session.adapter === "process" ? "Process" : session.adapter,
        sourceLabel: sourceLabels[session.adapter], machineId: session.machineId,
        machineName: safe(machineName),
        model: safe(currentModelName(session)), tags: session.tags ?? [],
        shortMachine: shortMachineId(session.machineId), draftState: draftState(session),
      };
    };
    const visible = sort(matches).slice(0, state.visibleSessions);
    const rows = unwrap(view.registry.sessions);
    if (sameInventory && visible.length === rows.length && visible.every((session, i) => rows[i]?.id === session.id)) {
      // Only drafts can change independently of the inventory snapshot and row order.
      visible.forEach((session, i) => {
        const next = draftState(session);
        if (rows[i]!.draftState !== next) setView("registry", "sessions", i, "draftState", next);
      });
    } else setView("registry", "sessions", reconcileRows(visible.map(toRow)));
    if (state.page === "project") {
      const rows = visibleMatches(inventory.sessions.filter(session => projectKey(session.machineId, session.cwd) === view.projectId));
      setView("projectSessions", reconcileRows(sort(rows).map(toRow)));
    }
    setView("registry", {
      status: state.status, activeFilters, starredOnly: state.starredOnly, age, sort: state.sessionSort,
      total: counts.total, matches: matches.length, machineId: machine === "all" ? undefined : machine,
      filtered: activeFilters > 0 || Boolean(query.trim()),
    });
    setView("registry", "counts", { ...statusCounts, all: statusCounts.total });
    setView("registry", "scopes", {
      status: { all: "", working: "Working", attention: "Attention", offline: "Offline" }[state.status],
      machine: machine === "all" ? "" : this.machineLabels.get(machine)!, tag,
      starred: state.starredOnly ? "Starred" : "",
      age: age === "all" ? "" : sessionAgeLabels[age],
    });
  }
}
