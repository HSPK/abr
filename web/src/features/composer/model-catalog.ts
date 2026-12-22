import { createEffect, onCleanup } from "solid-js";
import { createStore } from "solid-js/store";
import { view, type ModelOption } from "../../app/state.ts";
import type { Request } from "../../shared/request.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import { activeDraft } from "../sessions/conversation-drafts.ts";
import { readInspection, sessionToolsView } from "../session-tools/controller.ts";

const [local, setLocal] = createStore({ rows: [] as ModelOption[], loading: false, error: "", truncated: false });
export function machineModelSource(state: RuntimeState, machineId: string, cwd?: string) {
  let preferred, first, cached, withModels;
  for (const session of state.sessions) {
    if (session.adapter !== "extension" || session.machineId !== machineId || !session.connected || session.restarting) continue;
    if (session.models?.length) cached ??= session;
    if (session.capabilities.inspection?.includes("models")) {
      first ??= session;
      if (session.models?.length) withModels ??= session;
      if (cwd && session.cwd === cwd) preferred ??= session;
    }
    if (cwd ? preferred && (preferred.models || cached) : withModels) break;
  }
  return { source: preferred ?? withModels ?? first, cached };
}

export async function machineModels(request: Request, source: ReturnType<typeof machineModelSource>["source"], cached: ModelOption[], signal: AbortSignal) {
  if (!source) return cached;
  try {
    const snapshot = await readInspection(request, source, "models", signal);
    if (snapshot.kind === "models") return snapshot.rows;
    return cached;
  } catch (error) {
    if (signal.aborted || !cached.length) throw error;
    return cached;
  }
}

export function watchDraftModels(state: RuntimeState, request: Request) {
  createEffect(() => {
    const draft = activeDraft();
    if (!draft || view.composerPanel !== "model" || !view.signedIn) return;
    const { source, cached } = machineModelSource(state, draft.machineId, draft.cwd);
    const rows = source?.models ?? cached?.models ?? [];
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
