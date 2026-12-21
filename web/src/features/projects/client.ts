import { projectKey } from "../../../../src/protocol/favorites.ts";
import { projectSchema, type Project, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";
import { BoundedCache, estimatedBytes } from "../timeline/state.ts";

export type ProjectRequest = (target: ProjectTarget, update?: Project, signal?: AbortSignal) => Promise<Project>;

export function createProjectRequest(request: Request, disconnect: (message: string) => void) {
  const cache = new BoundedCache<string, Project>(24, { maxWeight: 4 * 1024 * 1024, weigh: estimatedBytes });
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
  return Object.assign(send, {
    cached: (key: string) => cache.get(key),
    clear() { epoch++; cache.clear(); },
  });
}
