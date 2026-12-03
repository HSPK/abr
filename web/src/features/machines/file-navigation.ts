import { localFileReference } from "../../../../src/protocol/local-report-protocol.ts";

export interface MachineFileTarget {
  machineId: string;
  folder: string;
  path?: string;
  line?: number;
  column?: number;
}

export function localFileTarget(machineId: string, cwd: string, href: string): MachineFileTarget | null {
  const reference = localFileReference(href);
  if (!reference) return null;
  const source = reference.path.replace(/\\/g, "/");
  const absolute = /^(?:\/|[a-z]:\/)/i.test(source) ? source : `${cwd.replace(/\\/g, "/")}/${source}`;
  const drive = /^[a-z]:/i.exec(absolute)?.[0] ?? "";
  if (!drive && !absolute.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of absolute.slice(drive.length).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  const path = `${drive}/${parts.join("/")}`;
  const folder = source.endsWith("/") ? path : path.slice(0, Math.max(drive.length + 1, path.lastIndexOf("/")));
  const position = /^L?([1-9]\d*)(?:C([1-9]\d*))?(?:-L?\d+)?$/i.exec(reference.fragment);
  const line = position && Number(position[1]), column = position?.[2] ? Number(position[2]) : undefined;
  return { machineId, folder, ...(!source.endsWith("/") ? { path } : {}),
    ...(line && Number.isSafeInteger(line) ? { line, ...(column && Number.isSafeInteger(column) ? { column } : {}) } : {}) };
}
