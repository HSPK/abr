import { batch } from "solid-js";
import { reconcile } from "solid-js/store";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { projectColorSchema, projectColorsSchema, type ProjectColor, type ProjectColorMutation } from "../../../../src/protocol/project-colors.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import { setView, view } from "../../app/state.ts";
import { isRecord } from "../../shared/guards.ts";
import { failureMessage, RequestFailure, type Request } from "../../shared/request.ts";

export function createProjectColors(context: {
  state: RuntimeState; request: Request; notify(message: string): void; disconnect(message: string): void;
}) {
  function apply(item: ProjectColor) {
    const key = projectKey(item.machineId, item.cwd);
    if (item.revision > (view.projectColors[key]?.revision ?? 0)) {
      setView("projectColors", key, { color: item.color, revision: item.revision });
    }
  }
  function receive(value: unknown) {
    const parsed = projectColorsSchema.safeParse(value ?? []);
    if (!parsed.success) throw new RequestFailure("protocol");
    batch(() => parsed.data.forEach(apply));
  }
  async function save(input: ProjectColorMutation) {
    const { state } = context, epoch = state.epoch, key = projectKey(input.machineId, input.cwd);
    if (!state.authenticated || view.projectColorBusy.includes(key) || (view.projectColors[key]?.color ?? "default") === input.color) return;
    setView("projectColorBusy", keys => [...keys, key]);
    try {
      const result = await context.request("/api/project-colors", { method: "PUT", body: input });
      if (state.epoch !== epoch) return;
      const record = projectColorSchema.safeParse(isRecord(result) ? result.projectColor : undefined);
      if (!record.success || projectKey(record.data.machineId, record.data.cwd) !== key || record.data.color !== input.color) throw new RequestFailure("protocol");
      apply(record.data);
    } catch (error) {
      if (state.epoch !== epoch || error instanceof RequestFailure && error.kind === "cancelled") return;
      if (error instanceof RequestFailure && error.kind === "auth") context.disconnect(failureMessage(error));
    } finally {
      if (state.epoch === epoch) setView("projectColorBusy", keys => keys.filter(id => id !== key));
    }
  }
  return { receive, save, reset() { setView("projectColors", reconcile({})); setView("projectColorBusy", []); } };
}
