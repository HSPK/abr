export function normalizeAbsolutePath(absolute: string) {
  const drive = /^[a-z]:/i.exec(absolute)?.[0] ?? "";
  if (!drive && !absolute.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of absolute.slice(drive.length).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `${drive}/${parts.join("/")}`;
}
