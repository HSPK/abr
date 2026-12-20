import { projectKey } from "../../../../src/protocol/favorites.ts";
import { projectSchema, type Project, type ProjectTarget } from "../../../../src/protocol/projects.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";

export type ProjectRequest = (target: ProjectTarget, update?: Project, signal?: AbortSignal) => Promise<Project>;

export function createProjectRequest(request: Request, disconnect: (message: string) => void): ProjectRequest {
  return async ({ machineId, cwd }, update, signal) => {
    try {
      const id = projectKey(machineId, cwd);
      if (update && projectKey(update.machineId, update.cwd) !== id) throw new RequestFailure("protocol");
      const data = update
        ? await request("/api/project", { method: "PUT", body: update })
        : await request(`/api/project?${new URLSearchParams({ machineId, cwd })}`, { signal, retry: 1 });
      const parsed = projectSchema.safeParse(data);
      if (!parsed.success || projectKey(parsed.data.machineId, parsed.data.cwd) !== id ||
          update && parsed.data.revision !== update.revision + 1) throw new RequestFailure("protocol");
      return parsed.data;
    } catch (error) {
      if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
      throw error;
    }
  };
}
