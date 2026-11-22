export function hostClose(host = process) {
  const pid = host.ppid;
  if (host.platform === "win32" || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
  return async () => {
    if (host.ppid !== pid) throw new Error("Copilot host changed; close was not sent");
    host.kill(pid, "SIGTERM");
  };
}
