import type { WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { BoundedCache, estimatedBytes } from "../timeline/state.ts";
import type { Directory, FileEntry } from "./file-model.ts";
import type { OpenFile } from "./file-workspace.ts";
import { fileRefreshInterval } from "./file-refresh.ts";

type Reply<K extends WorkspaceReply["operation"]> = Extract<WorkspaceReply, { operation: K }>;
interface Snapshot<T> { value: T; at: number; bytes: number }
export const recentFileRead = (at: number) => Date.now() - at < fileRefreshInterval;

function snapshots<T>(limit: number, maxWeight: number, weigh: (value: T) => number = estimatedBytes) {
  const cache = new BoundedCache<string, Snapshot<T>>(limit, { maxWeight, weigh: item => item.bytes });
  return (machine: string) => ({
    get(key = "") { return cache.get(`${machine}\0${key}`); },
    delete(key: string) { cache.delete(`${machine}\0${key}`); },
    set(key: string, value: T) {
      const id = `${machine}\0${key}`, bytes = weigh(value) + id.length * 2;
      if (bytes > maxWeight) cache.delete(id);
      else cache.set(id, { value, at: Date.now(), bytes });
    },
  });
}

export function createFileReadCache() {
  const directory = snapshots<{ data: Directory; entries: FileEntry[] }>(128, 4 * 1024 * 1024, listing =>
    512 + 2 * (listing.data.root.length + listing.data.path.length + (listing.data.parent?.length ?? 0))
    + listing.entries.reduce((bytes, entry) => bytes + 160 + 2 * (entry.path.length + entry.name.length), 0));
  const document = snapshots<OpenFile>(24, 4 * 1024 * 1024, file =>
    512 + 2 * (file.content.length + file.path.length + (file.mediaUrl?.length ?? 0) + (file.transferRoot?.length ?? 0))
    + 96 * (file.gitLines?.length ?? 0));
  const git = snapshots<Reply<"git-status"> | null>(24, 2 * 1024 * 1024, status =>
    status ? 256 + 2 * (status.root.length + status.branch.length) + status.entries.reduce((bytes, entry) => bytes + 128 + 2 * entry.path.length, 0) : 16);
  const capabilities = snapshots<Reply<"file-capabilities">>(24, 32 * 1024);
  return (machine: string) => ({
    directory: directory(machine), document: document(machine), git: git(machine), capabilities: capabilities(machine),
  });
}
export type MachineFileReadCache = ReturnType<ReturnType<typeof createFileReadCache>>;
