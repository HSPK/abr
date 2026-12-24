import { createSignal } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { issueSessionReceiptSchema, projectSchema, type IssueSessionLink, type Project, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { BoundedCache, estimatedBytes } from "../timeline/state.ts";
import type { PlanningProps } from "./plan.ts";

export type ProjectRequest = (target: ProjectTarget, update?: Project, signal?: AbortSignal) => Promise<Project>;
type PlanEditor = Pick<PlanningProps, "project" | "disabled" | "saving" | "save">;

export function createProjectRequest(request: Request, disconnect: (message: string) => void) {
  const cache = new BoundedCache<string, Project>(24, { maxWeight: 4 * 1024 * 1024, weigh: estimatedBytes });
  const [editor, setEditor] = createSignal<{ id: string; planning: PlanEditor }>();
  let prepared: { id: string; controller: AbortController; result: Promise<Project>; timer: ReturnType<typeof setTimeout> } | undefined;
  let refreshing: { id: string; revision: number; result: Promise<Project | undefined> } | undefined;
  let epoch = 0;
  const send: ProjectRequest = async ({ machineId, cwd }, update, signal) => {
    const version = epoch;
    try {
      const id = projectKey(machineId, cwd);
      if (update && projectKey(update.machineId, update.cwd) !== id) throw new RequestFailure("protocol");
      const data = update
        ? await request("/api/project", { method: "PUT", body: update })
        : await request(`/api/project?${new URLSearchParams({ machineId, cwd })}`, { signal, retry: 1 });
      if (version !== epoch || signal?.aborted) throw new RequestFailure("cancelled");
      const parsed = projectSchema.safeParse(data);
      if (!parsed.success || projectKey(parsed.data.machineId, parsed.data.cwd) !== id ||
          update && parsed.data.revision !== update.revision + 1) throw new RequestFailure("protocol");
      if (parsed.data.revision > (cache.peek(id)?.revision ?? -1)) cache.set(id, parsed.data);
      return parsed.data;
    } catch (error) {
      if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
      throw error;
    }
  };
  function cancelPreparation() {
    if (!prepared) return;
    clearTimeout(prepared.timer);
    prepared.controller.abort();
    prepared = undefined;
  }
  function prepare(target: ProjectTarget) {
    cancelPreparation();
    const id = projectKey(target.machineId, target.cwd);
    if (cache.peek(id)) return;
    const controller = new AbortController();
    const result = send(target, undefined, controller.signal);
    prepared = { id, controller, result, timer: setTimeout(cancelPreparation, 1000) };
    void result.catch(() => { if (prepared?.controller === controller) cancelPreparation(); });
  }
  function open(target: ProjectTarget, signal: AbortSignal) {
    const read = prepared;
    if (!read || read.id !== projectKey(target.machineId, target.cwd)) return send(target, undefined, signal);
    prepared = undefined;
    clearTimeout(read.timer);
    const cancel = () => read.controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    return read.result.finally(() => signal.removeEventListener("abort", cancel));
  }
  return Object.assign(send, {
    prepare, open, cancelPreparation,
    async linkIssueSession(link: IssueSessionLink) {
      const version = epoch;
      try {
        const result = await request("/api/project/issue-session", { method: "POST", body: link });
        if (version !== epoch) throw new RequestFailure("cancelled");
        const receipt = issueSessionReceiptSchema.safeParse(result);
        if (!receipt.success || receipt.data.issueId !== link.issueId || receipt.data.sessionId !== link.sessionId ||
            receipt.data.generation !== link.generation ||
            projectKey(receipt.data.machineId, receipt.data.cwd) !== projectKey(link.machineId, link.cwd))
          throw new RequestFailure("protocol");
      } catch (error) {
        if (version === epoch && error instanceof RequestFailure && (error.kind === "network" || error.status >= 500)) {
          const project = await send({ machineId: link.machineId, cwd: link.cwd });
          if (project.plan?.issues.find(issue => issue.id === link.issueId)?.sessionIds.includes(link.sessionId)) return;
        }
        if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
        throw error;
      }
    },
    // Sidebar edits to the open project must join its optimistic write queue.
    bindPlan(id: string, planning: PlanEditor) {
      setEditor({ id, planning });
      return () => setEditor(current => current?.planning === planning ? undefined : current);
    },
    planFor(id: string) {
      const current = editor();
      return current?.id === id ? current.planning : undefined;
    },
    shareRefresh(target: ProjectTarget, revision: number, result: Promise<Project | undefined>) {
      const read = { id: projectKey(target.machineId, target.cwd), revision, result };
      refreshing = read;
      const clear = () => { if (refreshing === read) refreshing = undefined; };
      void result.then(clear, clear);
    },
    refreshing(id: string, revision: number) {
      return refreshing?.id === id && refreshing.revision === revision ? refreshing.result : undefined;
    },
    cached: (key: string) => cache.get(key),
    clear() { epoch++; refreshing = undefined; cancelPreparation(); cache.clear(); },
  });
}
