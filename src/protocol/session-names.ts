export function launchLabel(value: string, limit = 128) {
  return value.replace(/[\s\p{Cc}]+/gu, " ").trim().replace(/^-+/, "").trimStart()
    .slice(0, limit).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

export function launchProject(cwd: string, alias?: string) {
  return launchLabel(alias ?? "") || launchLabel(cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "") || "erga";
}

export function managerSessionName(project: string) {
  return project.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^[-_]+/, "").slice(0, 64).replace(/-+$/, "") || "erga";
}

export function pendingSessionTitle(id: string) {
  return `New session · ${id.slice(0, 8)}`;
}

export function forkSessionTitle(title: string) {
  return `${launchLabel(title, 121) || "Session"} · Fork`;
}
