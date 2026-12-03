import { batch, createMemo, createSignal } from "solid-js";
import type { GitLineRange, WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { commandId } from "../../shared/command-id.ts";
import { machineError, type MachineActions } from "./types.ts";
import type { Directory, FileEntry } from "./file-model.ts";

export interface OpenFile {
  path: string; content: string; size: number; binary: boolean; truncated: boolean; startLine: number;
  targetLine?: number; column?: number; revision?: string;
  gitLines?: GitLineRange[];
}
export interface TreeRow { id: string; path: string; name: string; depth: number; kind: FileEntry["kind"] | "more"; parent?: string; }
interface Branch { data?: Directory; entries: FileEntry[]; busy: boolean; error?: string }
type SearchReply = Extract<WorkspaceReply, { operation: "search" }>;

export interface FileWorkspaceOptions {
  initialExpanded?: readonly string[];
  onExpandedChange?: (expanded: string[]) => void;
}

function isWithinRoot(root: string, path: string) {
  if (!root || !path || path === root) return false;
  const separator = root.endsWith("/") || root.endsWith("\\") ? "" : root.includes("\\") ? "\\" : "/";
  return path.startsWith(`${root}${separator}`);
}

export function createFileWorkspace(
  actions: MachineActions,
  machineId: string,
  initialPath: string | undefined,
  hidden: () => boolean,
  options: FileWorkspaceOptions = {},
) {
  const [root, setRoot] = createSignal(initialPath ?? "");
  const [rootHistory, setRootHistory] = createSignal<string[]>([]);
  const [rootPosition, setRootPosition] = createSignal(-1);
  const [changingRoot, setChangingRoot] = createSignal(false);
  const [branches, setBranches] = createSignal(new Map<string, Branch>());
  const [expanded, setExpanded] = createSignal(new Set<string>());
  const [activePath, setActivePath] = createSignal("");
  const [document, setDocument] = createSignal<OpenFile>();
  const [opening, setOpening] = createSignal(false);
  const [openingPath, setOpeningPath] = createSignal("");
  const [error, setError] = createSignal("");
  const [search, setSearch] = createSignal<SearchReply>();
  const [searching, setSearching] = createSignal(false);
  const [capabilities, setCapabilities] = createSignal<Extract<WorkspaceReply, { operation: "file-capabilities" }>>({
    operation: "file-capabilities", search: false, assets: false, lineWindows: false,
  });
  const ids = new Map<string, string>();
  const requests = new Map<string, AbortController>();
  const queue: { path: string; append: boolean; refresh: boolean; version: number }[] = [];
  let version = 0, fileVersion = 0, searchVersion = 0, rootVersion = 0, disposed = false, enabled = false, initialized = false;
  let rootController: AbortController | undefined;
  let fileController: AbortController | undefined, searchController: AbortController | undefined, searchId: string | undefined;
  let refreshingFile = false;
  let fileRevision: string | undefined;
  let branchCursor = 0;
  const staleBranches = new Set<string>();
  const capabilityController = new AbortController();
  const id = (key: string) => { if (!ids.has(key)) ids.set(key, `file-node-${commandId()}`); return ids.get(key)!; };
  const patch = (path: string, value: Branch) => setBranches(previous => new Map(previous).set(path, value));
  const rows = createMemo(() => {
    const result: TreeRow[] = [], data = branches(), open = expanded();
    const stack: TreeRow[] = [];
    function appendChildren(path: string, depth: number) {
      const branch = data.get(path), parent = depth > 0 ? { parent: path } : {};
      if (branch?.data?.nextOffset != null) stack.push({ id: id(`more\0${path}`), path, name: "Load more", kind: "more", depth, ...parent });
      for (let index = (branch?.entries.length ?? 0) - 1; index >= 0; index--) {
        const entry = branch!.entries[index]!;
        stack.push({ id: id(entry.path), path: entry.path, name: entry.name, kind: entry.kind, depth, ...parent });
      }
    }
    appendChildren(root(), 0);
    while (stack.length) {
      const row = stack.pop()!; result.push(row);
      if (row.kind === "directory" && open.has(row.path) && row.depth < 63) appendChildren(row.path, row.depth + 1);
    }
    return result;
  });
  function load(path: string, append = false, refresh = false) {
    if (disposed || requests.has(path) || queue.some(item => item.path === path)) return;
    const existing = branches().get(path);
    if (existing?.data && !append && !refresh) return;
    patch(path, { ...existing, entries: existing?.entries ?? [], busy: true });
    queue.push({ path, append, refresh, version }); drain();
  }
  function drain() {
    while (enabled && !disposed && queue.length && requests.size < 2) {
      const job = queue.shift()!, controller = new AbortController();
      requests.set(job.path, controller);
      const before = branches().get(job.path);
      void actions.machineRequest(machineId, { operation: "directory", path: job.path || undefined, offset: job.append ? before?.data?.nextOffset ?? 0 : 0,
        hidden: hidden(), sort: "name", order: "asc", refresh: job.refresh, ...(capabilities().fileRevisions ? { trackRevision: true } : {}),
        ...(job.append && before?.data ? { revision: before.data.revision } : {}) }, controller.signal).then(reply => {
        if (disposed || job.version !== version || reply.operation !== "directory") return;
        const total = [...branches().values()].reduce((sum, branch) => sum + branch.entries.length, 0)
          - (job.append ? 0 : before?.entries.length ?? 0);
        if (total + reply.entries.length > 10000) throw new Error("Tree limit reached. Open a subfolder as the root.");
        batch(() => {
          if (job.path === root()) {
            if (reply.path !== job.path) {
              setBranches(previous => { const next = new Map(previous); next.delete(job.path); return next; });
              setRoot(reply.path); setExpanded(previous => new Set([...previous].filter(path => path !== job.path)).add(reply.path));
            }
            if (rootPosition() < 0) { setRootHistory([reply.path]); setRootPosition(0); }
            else setRootHistory(previous => previous.map((path, index) => index === rootPosition() ? reply.path : path));
          }
          patch(reply.path, { data: reply, entries: job.append ? [...(before?.entries ?? []), ...reply.entries] : reply.entries, busy: false });
        });
      }).catch(failure => {
        if (disposed || job.version !== version || controller.signal.aborted) return;
        patch(job.path, { ...before, entries: before?.entries ?? [], busy: false, error: failure instanceof Error && failure.message.startsWith("Tree limit") ? failure.message : machineError(failure) });
      }).finally(() => {
        if (requests.get(job.path) === controller) {
          requests.delete(job.path);
          if (enabled && expanded().has(job.path) && staleBranches.delete(job.path)) load(job.path, false, true);
        }
        drain();
      });
    }
  }
  async function cancelSearch() {
    searchVersion++; searchController?.abort(); setSearching(false);
    const current = searchId; searchId = undefined;
    if (current) await actions.machineRequest(machineId, { operation: "search-cancel", id: current }).catch(() => {});
  }
  function resetRoot(path: string, directory?: Directory, preservedExpanded?: readonly string[]) {
    version++; fileVersion++; fileController?.abort(); refreshingFile = false; void cancelSearch();
    for (const controller of requests.values()) controller.abort();
    requests.clear(); queue.length = 0; ids.clear(); staleBranches.clear(); branchCursor = 0;
    const restored = (preservedExpanded ?? []).filter(candidate => isWithinRoot(path, candidate));
    const nextExpanded = new Set([path, ...restored]);
    batch(() => {
      setBranches(new Map(directory ? [[path, { data: directory, entries: directory.entries, busy: false }]] : []));
      setRoot(path); setExpanded(nextExpanded); setActivePath(path);
      setDocument(undefined); setSearch(undefined); setError(""); setOpening(false); setOpeningPath("");
    });
    if (!directory) load(path);
    for (const item of restored) load(item);
    if (directory) options.onExpandedChange?.([]);
  }
  async function changeRoot(path: string, position?: number) {
    if (!enabled || disposed) { setError("Machine is offline. Reconnect before changing the folder."); return false; }
    const requestVersion = ++rootVersion;
    rootController?.abort(); rootController = new AbortController();
    setChangingRoot(true); setError("");
    try {
      const reply = await actions.machineRequest(machineId, { operation: "directory", path: path.trim() || undefined,
        hidden: hidden(), sort: "name", order: "asc", offset: 0, ...(capabilities().fileRevisions ? { trackRevision: true } : {}) }, rootController.signal);
      if (disposed || requestVersion !== rootVersion || rootController.signal.aborted) return false;
      if (reply.operation !== "directory") throw new Error("Unexpected directory response");
      batch(() => {
        resetRoot(reply.path, reply);
        if (position !== undefined) {
          setRootHistory(previous => previous.map((item, index) => index === position ? reply.path : item));
          setRootPosition(position);
        } else if (rootHistory()[rootPosition()] !== reply.path) {
          const next = [...rootHistory().slice(0, rootPosition() + 1), reply.path].slice(-64);
          setRootHistory(next); setRootPosition(next.length - 1);
        }
      });
      return true;
    } catch (failure) {
      if (!disposed && requestVersion === rootVersion && !rootController.signal.aborted) setError(machineError(failure));
      return false;
    } finally { if (requestVersion === rootVersion) setChangingRoot(false); }
  }
  function navigateRoot(direction: -1 | 1) {
    const position = rootPosition() + direction, path = rootHistory()[position];
    return path === undefined ? Promise.resolve(false) : changeRoot(path, position);
  }
  async function readFile(path: string, line?: number, column?: number, background = false) {
    const requestVersion = ++fileVersion;
    fileController?.abort(); fileController = new AbortController();
    refreshingFile = background;
    if (!background) batch(() => { setOpeningPath(path); setOpening(true); setError(""); setActivePath(path); });
    try {
      const tracking = capabilities().fileRevisions ? { trackRevision: true as const } : {};
      if (background && tracking.trackRevision && fileRevision) {
        const stat = await actions.machineRequest(machineId, { operation: "file-stat", path }, fileController.signal);
        if (disposed || requestVersion !== fileVersion) return;
        if (stat.operation !== "file-stat") throw new Error("Unexpected file revision response");
        if (stat.revision === fileRevision) { setError(""); return false; }
      }
      const reply = await actions.machineRequest(machineId, line && capabilities().lineWindows
        ? { operation: "file-window", path, line, ...tracking } : capabilities().assets ? { operation: "file-document", path, ...tracking }
          : { operation: "file", path }, fileController.signal);
      if (disposed || requestVersion !== fileVersion) return;
      if (reply.operation !== "file" && reply.operation !== "file-document" && reply.operation !== "file-window") throw new Error("Unexpected file response");
      fileRevision = "revision" in reply ? reply.revision : undefined;
      const next = { ...reply, startLine: reply.operation === "file-window" ? reply.startLine : 1,
        ...(line ? { targetLine: line, column: column ?? 1 } : {}) };
      const current = document();
      setError("");
      if (background && !next.binary && current?.path === next.path && current.content === next.content && current.size === next.size
        && current.binary === next.binary && current.truncated === next.truncated && current.startLine === next.startLine) return false;
      setDocument(background && current?.path === next.path && current.gitLines && !next.binary ? { ...next, gitLines: current.gitLines } : next);
      return true;
    } catch (failure) {
      if (!disposed && requestVersion === fileVersion && !fileController.signal.aborted) {
        if (document()?.path !== path) setDocument(undefined);
        setError(machineError(failure));
      }
    }
    finally {
      if (requestVersion === fileVersion) {
        refreshingFile = false;
        if (!background) batch(() => { setOpening(false); setOpeningPath(""); });
      }
    }
  }
  function open(path: string, line?: number, column?: number) { return readFile(path, line, column); }
  function toggle(row: TreeRow) {
    setActivePath(row.path);
    if (row.kind === "more") { load(row.path, true); return; }
    if (row.kind === "directory") {
      const next = new Set(expanded());
      if (next.has(row.path)) next.delete(row.path); else next.add(row.path);
      setExpanded(next);
      options.onExpandedChange?.([...next].filter(path => path !== root()));
      if (next.has(row.path)) load(row.path, false, staleBranches.delete(row.path));
    } else if (row.kind !== "other") void open(row.path);
  }
  async function runSearch(query: string, options: { regex: boolean; caseSensitive: boolean; glob: string }) {
    const intendedVersion = searchVersion + 1;
    await cancelSearch();
    if (disposed || !enabled || intendedVersion !== searchVersion || !query.trim()) return;
    const requestVersion = ++searchVersion, current = commandId();
    searchId = current; searchController = new AbortController();
    setSearching(true); setSearch(undefined); setError("");
    try {
      const reply = await actions.machineRequest(machineId, { operation: "search", id: current, path: root(), query,
        ...options, hidden: hidden() }, searchController.signal);
      if (!disposed && requestVersion === searchVersion && reply.operation === "search" && !reply.cancelled) setSearch(reply);
    } catch (failure) { if (!disposed && requestVersion === searchVersion && !searchController.signal.aborted) setError(machineError(failure)); }
    finally { if (requestVersion === searchVersion) { setSearching(false); searchId = undefined; } }
  }
  return {
    root, branches, rows, expanded, activePath, setActivePath, document, opening, openingPath, error, search, searching, capabilities, changingRoot,
    canBack: () => rootPosition() > 0, canForward: () => rootPosition() + 1 < rootHistory().length,
    toggle, open, changeRoot, navigateRoot, load, runSearch, cancelSearch,
    async download(path: string) {
      if (disposed || !enabled) return;
      const cwd = root();
      try {
        const file = await actions.machineRequest(machineId, { operation: "file-serve", cwd, path, offset: 0, length: 0 }, capabilityController.signal);
        if (disposed || !enabled || root() !== cwd) return;
        if (file.operation !== "file-serve") throw new Error("Unexpected file download response");
        const link = window.document.createElement("a");
        const query = new URLSearchParams({ path: file.path, root: file.root, revision: file.revision });
        link.href = `/api/machines/${encodeURIComponent(machineId)}/download?${query}`;
        link.download = file.name;
        link.click();
      } catch (failure) {
        if (!disposed && enabled && root() === cwd) setError(`Could not download file: ${machineError(failure)}`);
      }
    },
    invalidateDirectories(paths: Set<string>) {
      for (const path of paths) {
        if (!branches().has(path)) continue;
        if (path === root() || expanded().has(path)) {
          if (requests.has(path)) staleBranches.add(path);
          else load(path, false, true);
        } else staleBranches.add(path);
      }
    },
    async checkNextDirectory(signal: AbortSignal) {
      if (!enabled || changingRoot() || requests.size || queue.length) return;
      const paths = [root(), ...rows().filter(row => row.kind === "directory" && expanded().has(row.path)).map(row => row.path)];
      const path = paths[branchCursor++ % paths.length]!;
      const branch = branches().get(path);
      if (!branch?.data) return;
      if (capabilities().fileRevisions && branch.data.signature) {
        const reply = await actions.machineRequest(machineId, { operation: "file-stat", path, directory: true }, signal);
        if (signal.aborted || !enabled || disposed || branches().get(path) !== branch) return;
        if (reply.operation !== "file-stat") throw new Error("Unexpected directory revision response");
        if (reply.revision === branch.data.signature) return false;
      } else if (branch.data.offset) return;
      load(path, false, true);
      return true;
    },
    refreshFile() {
      const current = document();
      if (enabled && !disposed && current && !opening() && !refreshingFile && !changingRoot())
        return readFile(current.path, current.targetLine, current.column, true);
    },
    cancelFileRefresh() {
      if (refreshingFile) { fileVersion++; fileController?.abort(); refreshingFile = false; }
    },
    setGitLines(path: string, lines: NonNullable<OpenFile["gitLines"]>) {
      const current = document();
      if (current?.path === path) setDocument({ ...current, gitLines: lines });
    },
    clearFile() {
      fileVersion++; fileController?.abort(); refreshingFile = false;
      batch(() => { setDocument(undefined); setError(""); setOpening(false); setOpeningPath(""); });
    },
    refresh() {
      rootVersion++; rootController?.abort(); setChangingRoot(false);
      version++;
      for (const controller of requests.values()) controller.abort();
      requests.clear(); queue.length = 0;
      for (const path of new Set([root(), ...expanded()])) load(path, false, true);
    },
    activate(value: boolean) {
      enabled = value;
      if (value && !initialized) {
        initialized = true; resetRoot(root(), undefined, options.initialExpanded);
        void actions.machineRequest(machineId, { operation: "file-capabilities" }, capabilityController.signal).then(reply => {
          if (!disposed && reply.operation === "file-capabilities") setCapabilities(reply);
        }).catch(() => {});
      }
      if (value) drain();
      else {
        rootVersion++; rootController?.abort(); setChangingRoot(false); void cancelSearch();
        if (refreshingFile) { fileVersion++; fileController?.abort(); refreshingFile = false; }
      }
    },
    dispose() {
      disposed = true; version++; fileVersion++; rootVersion++; rootController?.abort(); fileController?.abort(); capabilityController.abort();
      batch(() => { setOpening(false); setOpeningPath(""); });
      void cancelSearch(); queue.length = 0;
      for (const controller of requests.values()) controller.abort();
      requests.clear(); ids.clear();
    },
  };
}
export type FileWorkspace = ReturnType<typeof createFileWorkspace>;
