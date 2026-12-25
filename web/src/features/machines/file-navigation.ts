import { localFileReference } from "../../../../src/protocol/local-report-protocol.ts";
import { normalizeAbsolutePath } from "../../shared/absolute-path.ts";

export interface MachineFileTarget {
  machineId: string;
  folder: string;
  path?: string;
  download?: boolean;
  line?: number;
  column?: number;
}

export function localFileTarget(machineId: string, cwd: string, href: string): MachineFileTarget | null {
  const reference = localFileReference(href);
  if (!reference) return null;
  const source = reference.path.replace(/\\/g, "/");
  const absolute = /^(?:\/|[a-z]:\/)/i.test(source) ? source : `${cwd.replace(/\\/g, "/")}/${source}`;
  const path = normalizeAbsolutePath(absolute);
  if (!path) return null;
  const folder = source.endsWith("/") ? path : path.slice(0, Math.max(path.indexOf("/") + 1, path.lastIndexOf("/")));
  const position = /^L?([1-9]\d*)(?:C([1-9]\d*))?(?:-L?\d+)?$/i.exec(reference.fragment);
  const line = position && Number(position[1]), column = position?.[2] ? Number(position[2]) : undefined;
  return { machineId, folder, ...(!source.endsWith("/") ? { path } : {}),
    ...(/^sandbox:/i.test(href.trim()) && /\.zip$/i.test(path) ? { download: true } : {}),
    ...(line && Number.isSafeInteger(line) ? { line, ...(column && Number.isSafeInteger(column) ? { column } : {}) } : {}) };
}
