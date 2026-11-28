import { view } from "../../app/state.ts";
import { sessionToolsView } from "../session-tools/controller.ts";

function modelSnapshot() {
  const data = sessionToolsView.slots.models.data;
  return data?.kind === "models" ? data : null;
}
export const modelCatalogView = {
  get binding() { return sessionToolsView.binding; },
  get rows() { return modelSnapshot()?.rows ?? view.controls.models; },
  get loading() { return sessionToolsView.slots.models.loading; },
  get error() { return sessionToolsView.slots.models.error ? "Could not load models. Refresh to try again." : ""; },
  get supported() { return sessionToolsView.available.includes("models"); },
  get online() { return sessionToolsView.online; },
  get loaded() { return Boolean(modelSnapshot()); },
  get truncated() { return modelSnapshot()?.truncated ?? false; },
};
