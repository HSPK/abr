import { batch } from "solid-js";
import { reconcile } from "solid-js/store";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { projectColorSchema, projectColorsSchema, type ProjectColor, type ProjectColorMutation } from "../../../../src/protocol/project-colors.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import { setView, view } from "../../app/state.ts";
import { isRecord } from "../../shared/guards.ts";
import { failureMessage, RequestFailure, type Request } from "../../shared/request.ts";

export function projectAppearance(key: string) {
  const edits = view.projectAppearanceEdits[key], saved = view.projectColors[key];
  return { color: edits?.color ?? saved?.color ?? "default", icon: edits?.icon ?? saved?.icon ?? "cube" };
}

export function createProjectColors(context: {
  state: RuntimeState; request: Request; notify(message: string): void; disconnect(message: string): void;
}) {
  function apply(item: ProjectColor) {
    const key = projectKey(item.machineId, item.cwd);
    if (item.revision > (view.projectColors[key]?.revision ?? 0)) {
      setView("projectColors", key, { color: item.color, icon: item.icon, revision: item.revision });
    }
  }
  function receive(value: unknown) {
    const parsed = projectColorsSchema.safeParse(value ?? []);
    if (!parsed.success) throw new RequestFailure("protocol");
    batch(() => parsed.data.forEach(apply));
  }
  const queued = new Map<string, ProjectColorMutation>();
  async function save(input: ProjectColorMutation) {
    const { state } = context, epoch = state.epoch, key = projectKey(input.machineId, input.cwd);
    const current = projectAppearance(key);
    if (!state.authenticated || (!input.color || current.color === input.color) && (!input.icon || current.icon === input.icon)) return;
    const writing = !!view.projectAppearanceEdits[key];
    setView("projectAppearanceEdits", key, { ...view.projectAppearanceEdits[key],
      ...(input.color && { color: input.color }), ...(input.icon && { icon: input.icon }) });
    if (writing) { queued.set(key, { ...queued.get(key), ...input }); return; }
    let next: ProjectColorMutation | undefined = input;
    while (next) {
      try {
        const result = await context.request("/api/project-colors", { method: "PUT", body: next, headers: { "X-Abr-Project-Icons": "1" } });
        if (state.epoch !== epoch) return;
        const record = projectColorSchema.safeParse(isRecord(result) ? result.projectColor : undefined);
        if (!record.success || projectKey(record.data.machineId, record.data.cwd) !== key ||
            next.color && record.data.color !== next.color || next.icon && record.data.icon !== next.icon) throw new RequestFailure("protocol");
        apply(record.data);
      } catch (error) {
        if (state.epoch !== epoch) return;
        if (error instanceof RequestFailure && error.kind === "auth") { context.disconnect(failureMessage(error)); return; }
        if (!(error instanceof RequestFailure && error.kind === "cancelled")) context.notify(`Project appearance not saved. ${failureMessage(error)}`);
      }
      next = queued.get(key);
      queued.delete(key);
      setView("projectAppearanceEdits", key, next ? { color: next.color, icon: next.icon } : undefined);
    }
  }
  return { receive, save, reset() { queued.clear(); setView("projectColors", reconcile({})); setView("projectAppearanceEdits", reconcile({})); } };
}
