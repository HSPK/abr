import { createSignal } from "solid-js";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import { issueSessionReceiptSchema, type IssueSessionLink, type Project, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { blankProject, issueSummary, mergeProject, projectPatch, projectSyncSchema, projectVersionSchema,
  type ProjectView } from "../../../../src/protocol/project-changes.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { BoundedCache, estimatedBytes } from "../timeline/state.ts";
import type { PlanningProps } from "./plan.ts";

type Focus = Pick<ProjectView, "issue" | "document">;
export type ProjectRequest = (target: ProjectTarget | Project, update?: Project, signal?: AbortSignal, focus?: Focus) => Promise<Project>;
type PlanEditor = Pick<PlanningProps, "project" | "disabled" | "saving" | "save">;

function projectWeight({ plan, documents, ...header }: Project) {
  let bytes = estimatedBytes(header);
  for (const doc of documents) bytes += 512 + 2 * (doc.title.length + doc.markdown.length);
  if (plan) {
    const { issues, ...other } = plan;
    bytes += estimatedBytes(other);
    for (const { images, activity, ...row } of issues) {
      bytes += estimatedBytes(row);
      for (const image of images ?? []) bytes += 512 + 2 * image.data.length;
      for (const entry of activity) bytes += 256 + 2 * entry.text.length;
    }
  }
  return bytes;
}

export function createProjectRequest(request: Request, disconnect: (message: string) => void) {
  const cache = new BoundedCache<string, Project>(24, { maxWeight: 4 * 1024 * 1024, weigh: projectWeight });
  const [editor, setEditor] = createSignal<{ id: string; planning: PlanEditor }>();
  let prepared: { id: string; controller: AbortController; result: Promise<Project>; timer: ReturnType<typeof setTimeout> } | undefined;
  let refreshing: { id: string; revision: number; result: Promise<Project | undefined> } | undefined;
  let epoch = 0;
  const details = new WeakMap<Project, Focus>();
  function hasDetail(project: Project | undefined, focus: Focus) {
    const loaded = project && details.get(project);
    return (!focus.issue || loaded?.issue === focus.issue) && (!focus.document || loaded?.document === focus.document);
  }
  const send: ProjectRequest = async (target, update, signal, focus = {}) => {
    const { machineId, cwd } = target;
    const version = epoch;
    try {
      const id = projectKey(machineId, cwd);
      let result: Project;
      if (update) {
        if (!("revision" in target) || projectKey(update.machineId, update.cwd) !== id) throw new RequestFailure("protocol");
        const change = projectPatch(target, update);
        const data = await request("/api/project", { method: "PUT", body: change });
        const saved = projectVersionSchema.safeParse(data);
        if (!saved.success || saved.data.revision !== update.revision + 1 ||
            projectKey(saved.data.machineId, saved.data.cwd) !== id) throw new RequestFailure("protocol");
        result = { ...update, revision: saved.data.revision };
        details.set(result, change.patch.documents?.length ? { document: change.patch.documents[0]!.id } : details.get(target) ?? {});
      } else {
        // A large open document or issue can exceed the cross-project cache.
        // Its mounted editor still owns a confirmed base for incremental reads.
        const cached = "documents" in target && "revision" in target ? target : cache.peek(id);
        const base = cached ?? blankProject(target);
        const previous = details.get(base);
        const query: ProjectView = { ...focus, since: cached?.revision, includeDetail: !hasDetail(base, focus) };
        const data = await request(`/api/project?${new URLSearchParams({ machineId, cwd })}`, {
          signal, retry: 1, headers: { "X-Erga-Project-View": JSON.stringify(query) },
        });
        const sync = projectSyncSchema.safeParse(data);
        if (!sync.success || projectKey(sync.data.machineId, sync.data.cwd) !== id || sync.data.revision < base.revision)
          throw new RequestFailure("protocol");
        result = mergeProject(base, sync.data);
        if (previous?.issue && previous.issue !== focus.issue && result.plan) {
          result.plan.issues = result.plan.issues.map(row => row.id === previous.issue ? issueSummary(row) : row);
        }
        if (previous?.document && previous.document !== focus.document) {
          result.documents = result.documents.map(doc => doc.id === previous.document ? { ...doc, markdown: "" } : doc);
        }
        details.set(result, focus);
      }
      if (version !== epoch || signal?.aborted) throw new RequestFailure("cancelled");
      const latest = cache.peek(id);
      if (!latest || result.revision > latest.revision ||
          result.revision === latest.revision && (update || !hasDetail(latest, focus))) {
        cache.set(id, result);
        if (cache.weight > cache.maxWeight) cache.delete(id);
      }
      return result;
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
  function open(target: ProjectTarget, signal: AbortSignal, focus: Focus) {
    const read = prepared;
    if (!read || read.id !== projectKey(target.machineId, target.cwd) || focus.issue || focus.document)
      return send(target, undefined, signal, focus);
    prepared = undefined;
    clearTimeout(read.timer);
    const cancel = () => read.controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    return read.result.finally(() => signal.removeEventListener("abort", cancel));
  }
  return Object.assign(send, {
    prepare, open, hasDetail, cancelPreparation,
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
