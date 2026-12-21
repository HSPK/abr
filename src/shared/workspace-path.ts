export function isWorkspacePath(path: string) {
  return /^\/(?:settings|[mc]|[spmc]\/[A-Za-z0-9_-]{8})?$/.test(path);
}
