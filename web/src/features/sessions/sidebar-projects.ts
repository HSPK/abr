import { view, type CreatingSessionRow, type SessionRow } from "../../app/state.ts";
import { groupSessionProjects } from "../../domain/project-groups.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";

export function sidebarProjects(projectId?: string) {
  const sort = view.registry.sort;
  let rows: (SessionRow | CreatingSessionRow)[] = projectId ? view.projectSessions : view.registry.sessions;
  if (view.creations.length) {
    const pending = new Set(view.creations.map(row => row.id));
    for (const row of rows) {
      pending.delete(row.id);
      if (!pending.size) break;
    }
    rows = [...rows, ...view.creations.filter(row => pending.has(row.id) &&
      (!projectId || projectKey(row.machineId, row.cwd) === projectId))];
    // Match the registry's default tie order before applying stars and saved positions.
    if (sort === "manual") rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  if (sort === "updated" || rows.length < 2) return groupSessionProjects(rows, [], [], sort);
  return groupSessionProjects(rows, projectId ? [] : view.projectOrder, view.sessionOrder, sort);
}
