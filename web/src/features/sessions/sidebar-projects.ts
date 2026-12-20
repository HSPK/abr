import { view, type CreatingSessionRow, type SessionRow } from "../../app/state.ts";
import { groupSessionProjects } from "../../domain/project-groups.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";

export function sidebarProjects(projectId?: string) {
  let rows: (SessionRow | CreatingSessionRow)[] = projectId ? view.projectSessions : view.registry.sessions;
  if (view.creations.length) {
    const registered = new Set(rows.map(row => row.id));
    rows = [...rows, ...view.creations.filter(row => !registered.has(row.id) &&
      (!projectId || projectKey(row.machineId, row.cwd) === projectId))];
    // Match the registry's default tie order before applying stars and saved positions.
    if (view.registry.sort === "manual") rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  return groupSessionProjects(rows, view.projectOrder, view.sessionOrder, view.registry.sort);
}
