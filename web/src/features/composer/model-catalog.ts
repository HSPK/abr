import { createEffect, onCleanup } from "solid-js";
import { createStore } from "solid-js/store";
import { view, type ModelOption } from "../../app/state.ts";
import type { Request } from "../../shared/request.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import { activeDraft } from "../sessions/conversation-drafts.ts";
import { readInspection, sessionToolsView } from "../session-tools/controller.ts";

const [local, setLocal] = createStore({ rows: [] as ModelOption[], loading: false, error: "", truncated: false });
export function watchDraftModels(state: RuntimeState, request: Request) {
  createEffect(() => {
    const draft = activeDraft();
    if (!draft || view.composerPanel !== "model" || !view.signedIn) return;
    const sources = state.sessions.filter(s => s.adapter === "extension" && s.machineId === draft.machineId && s.connected && !s.restarting);
    const source = sources.find(s => s.cwd === draft.cwd && s.capabilities.inspection?.includes("models"))
      ?? sources.find(s => s.capabilities.inspection?.includes("models"));
    const rows = source?.models ?? sources.find(s => s.models?.length)?.models ?? [];
    setLocal({ rows, loading: !!source, truncated: false, error: "" });
    onCleanup(() => setLocal({ rows: [], loading: false, error: "", truncated: false }));
    if (!source) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    void readInspection(request, source, "models", controller.signal).then(snapshot => {
      if (!controller.signal.aborted && snapshot.kind === "models")
        setLocal({ rows: snapshot.rows, truncated: snapshot.truncated, loading: false });
    }).catch(() => {
      if (!controller.signal.aborted) setLocal({ loading: false, error: "Could not load models. Reopen the picker to try again." });
    });
  });
}

function modelSnapshot() {
  const data = sessionToolsView.slots.models.data;
  return data?.kind === "models" ? data : null;
}
export const modelCatalogView = {
  get binding() { return activeDraft()?.id ?? sessionToolsView.binding; },
  get rows(): ModelOption[] {
    if (!activeDraft()) return modelSnapshot()?.rows ?? view.controls.models;
    return local.rows.some(row => row.id === "auto") ? local.rows : [{ id: "auto", name: "auto" }, ...local.rows];
  },
  get loading() { return activeDraft() ? local.loading : sessionToolsView.slots.models.loading; },
  get error() { return activeDraft() ? local.error : sessionToolsView.slots.models.error; },
  get supported() { return !!activeDraft() || sessionToolsView.available.includes("models"); },
  get online() { return sessionToolsView.online; },
  get loaded() { return activeDraft() ? !local.loading && local.rows.length > 0 : Boolean(modelSnapshot()); },
  get truncated() { return activeDraft() ? local.truncated : modelSnapshot()?.truncated ?? false; },
};
