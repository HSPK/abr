import { batch, createMemo, createSignal } from "solid-js";
import type { GitLineRange, WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { previewFormat } from "./preview-format.ts";
import { commandId } from "../../shared/command-id.ts";
import { RequestFailure } from "../../shared/request.ts";
import { machineError, type MachineActions } from "./types.ts";
import { fileTransferUrl, relativeFilePath, type Directory, type FileEntry } from "./file-model.ts";
import { recentFileRead, type MachineFileReadCache } from "./file-read-cache.ts";
import { fileRefreshInterval, watchFileResource } from "./file-refresh.ts";

export interface OpenFile {
  path: string; content: string; size: number; binary: boolean; truncated: boolean; startLine: number;
  targetLine?: number; column?: number; revision?: string; mediaUrl?: string; transferRoot?: string;
  gitLines?: GitLineRange[];
}
export interface TreeRow { id: string; path: string; name: string; depth: number; kind: FileEntry["kind"] | "more"; parent?: string; }
interface Branch { data?: Directory; entries: FileEntry[]; busy: boolean; error?: string }
type SearchReply = Extract<WorkspaceReply, { operation: "search" }>;
const missingPath = (failure: unknown) => failure instanceof RequestFailure && failure.code === "machine_workspace" && failure.status === 404;

export interface FileWorkspaceOptions {
  cache?: MachineFileReadCache;
  initialExpanded?: readonly string[];
  onExpandedChange?: (expanded: string[]) => void;
}

export function createFileWorkspace(
  actions: MachineActions,
  machineId: string,
  initialPath: string | undefined,
  hidden: () => boolean,
  options: FileWorkspaceOptions = {},
) {
  const cache = options.cache;
  const [root, setRoot] = createSignal(initialPath ?? "");
  const [rootHistory, setRootHistory] = createSignal<string[]>([]);
  const [rootPosition, setRootPosition] = createSignal(-1);
  const [changingRoot, setChangingRoot] = createSignal(false);
  const [branches, setBranches] = createSignal(new Map<string, Branch>());
  const [expanded, setExpanded] = createSignal(new Set<string>());
  const [activePath, setActivePath] = createSignal("");
  const [document, setDocument] = createSignal<OpenFile>();
  const [fileProblem, setFileProblem] = createSignal<{ path: string; targetLine?: number; column?: number; message: string }>();
  const [opening, setOpening] = createSignal(false);
  const [openingPath, setOpeningPath] = createSignal("");
  const [problem, setProblem] = createSignal<{ message: string; missingFolder: boolean }>();
  const error = () => problem()?.message ?? "";
  const missingFolder = () => problem()?.missingFolder;
  const setError = (message: string, missingFolder = false) => setProblem(message ? { message, missingFolder } : undefined);
  const [search, setSearch] = createSignal<SearchReply>();
  const [searching, setSearching] = createSignal(false);
  const [capabilities, setCapabilities] = createSignal<Extract<WorkspaceReply, { operation: "file-capabilities" }>>({
    operation: "file-capabilities", search: false, assets: false, lineWindows: false,
  });
  const ids = new Map<string, string>();
  const requests = new Map<string, AbortController>();
  const queue: { path: string; append: boolean; refresh: boolean | "validate"; version: number }[] = [];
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
  function load(path: string, append = false, refresh: boolean | "validate" = false) {
    if (disposed || requests.has(path) || queue.some(item => item.path === path)) return;
    const existing = branches().get(path);
    if (existing?.data && !append && !refresh) return;
    patch(path, { ...existing, entries: existing?.entries ?? [], busy: true });
    queue.push({ path, append, refresh, version }); drain();
  }
  async function directoryUnchanged(path: string, signature: string, signal: AbortSignal) {
    const stat = await actions.machineRequest(machineId, { operation: "file-stat", path, directory: true }, signal);
    if (stat.operation !== "file-stat") throw new Error("Unexpected directory revision response");
    return stat.revision === signature;
  }
  function directoryError(path: string, branch: Branch | undefined, failure: unknown) {
    const error = failure instanceof Error && failure.message.startsWith("Tree limit") ? failure.message : machineError(failure);
    if (missingPath(failure)) {
      cache?.directory.delete(path);
      patch(path, { entries: [], busy: false, error });
    } else patch(path, { ...branch, entries: branch?.entries ?? [], busy: false, error });
  }
  function drain() {
    while (enabled && !disposed && queue.length && requests.size < 2) {
      const job = queue.shift()!, controller = new AbortController();
      requests.set(job.path, controller);
      const before = branches().get(job.path);
      void (async () => {
        if (job.refresh === "validate" && capabilities().fileRevisions && before?.data?.signature) {
          const unchanged = await directoryUnchanged(job.path, before.data.signature, controller.signal);
          if (disposed || job.version !== version) return;
          if (unchanged && !before.error) {
            cache?.directory.set(job.path, { data: before.data, entries: before.entries });
            patch(job.path, { ...before, busy: false });
            return;
          }
        }
        const reply = await actions.machineRequest(machineId, { operation: "directory", path: job.path || undefined, offset: job.append ? before?.data?.nextOffset ?? 0 : 0,
          hidden: hidden(), sort: "name", order: "asc", refresh: Boolean(job.refresh), ...(capabilities().fileRevisions ? { trackRevision: true } : {}),
          ...(job.append && before?.data ? { revision: before.data.revision } : {}) }, controller.signal);
        if (disposed || job.version !== version || reply.operation !== "directory") return;
        const total = [...branches().values()].reduce((sum, branch) => sum + branch.entries.length, 0)
          - (job.append ? 0 : before?.entries.length ?? 0);
        if (total + reply.entries.length > 10000) throw new Error("Tree limit reached. Open a subfolder as the root.");
        batch(() => {
          if (job.path === root()) {
            if (reply.path !== job.path) {
              setBranches(previous => { const next = new Map(previous); next.delete(job.path); return next; });
              if (activePath() === job.path) setActivePath(reply.path);
              setRoot(reply.path); setExpanded(previous => new Set([...previous].filter(path => path !== job.path)).add(reply.path));
            }
            if (rootPosition() < 0) { setRootHistory([reply.path]); setRootPosition(0); }
            else setRootHistory(previous => previous.map((path, index) => index === rootPosition() ? reply.path : path));
          }
          const listing = { data: reply, entries: job.append ? [...(before?.entries ?? []), ...reply.entries] : reply.entries };
          cache?.directory.set(reply.path, listing);
          patch(reply.path, { ...listing, busy: false });
        });
      })().catch(failure => {
        if (disposed || job.version !== version || controller.signal.aborted) return;
        directoryError(job.path, before, failure);
      }).finally(() => {
        if (requests.get(job.path) === controller) {
          requests.delete(job.path);
          if (enabled && expanded().has(job.path) && staleBranches.delete(job.path)) load(job.path, false, "validate");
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
  function resetRoot(path: string, directory?: Directory, preservedExpanded?: readonly string[], keepFile?: OpenFile) {
    version++; fileVersion++; fileController?.abort(); refreshingFile = false; void cancelSearch();
    for (const controller of requests.values()) controller.abort();
    requests.clear(); queue.length = 0; ids.clear(); staleBranches.clear(); branchCursor = 0;
    const restored = (preservedExpanded ?? []).filter(candidate => relativeFilePath(path, candidate) !== undefined);
    const nextExpanded = new Set([path, ...restored]);
    const initial = new Map<string, Branch>(), refresh = new Set<string>();
    if (directory) {
      const listing = { data: directory, entries: directory.entries };
      cache?.directory.set(path, listing);
      initial.set(path, { ...listing, busy: false });
    } else if (cache) {
      let total = 0;
      for (const folder of nextExpanded) {
        const hit = cache.directory.get(folder);
        if (!hit || total + hit.value.entries.length > 10000) continue;
        total += hit.value.entries.length;
        initial.set(folder, { ...hit.value, busy: false });
        if (!recentFileRead(hit.at)) refresh.add(folder);
      }
    }
    batch(() => {
      setBranches(initial);
      if (!directory && initial.has(path)) { setRootHistory([path]); setRootPosition(0); }
      setRoot(path); setExpanded(nextExpanded); setActivePath(keepFile?.path ?? path);
      setDocument(keepFile); setFileProblem(undefined); setSearch(undefined); setError(""); setOpening(false); setOpeningPath("");
    });
    if (!directory) for (const folder of nextExpanded) load(folder, false, refresh.has(folder) ? "validate" : false);
    if (directory) options.onExpandedChange?.([]);
  }
  async function changeRoot(path: string, position?: number, keepFile?: OpenFile) {
    if (!enabled || disposed) { setError("Machine is offline. Reconnect before changing the folder."); return false; }
    const requestVersion = ++rootVersion;
    const selectedVersion = fileVersion;
    rootController?.abort(); rootController = new AbortController();
    setChangingRoot(true); setError("");
    try {
      const reply = await actions.machineRequest(machineId, { operation: "directory", path: path.trim() || undefined,
        hidden: hidden(), sort: "name", order: "asc", offset: 0, ...(capabilities().fileRevisions ? { trackRevision: true } : {}) }, rootController.signal);
      if (disposed || requestVersion !== rootVersion || rootController.signal.aborted || keepFile && selectedVersion !== fileVersion) return false;
      if (reply.operation !== "directory") throw new Error("Unexpected directory response");
      batch(() => {
        resetRoot(reply.path, reply, undefined, keepFile);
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
      if (!disposed && requestVersion === rootVersion && !rootController.signal.aborted && (!keepFile || selectedVersion === fileVersion)) setError(machineError(failure), missingPath(failure));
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
    if (!background) batch(() => { setOpeningPath(path); setOpening(true); setFileProblem(undefined); setError(""); setActivePath(path); });
    try {
      const tracking = capabilities().fileRevisions ? { trackRevision: true as const } : {};
      if (background && tracking.trackRevision && fileRevision) {
        const stat = await actions.machineRequest(machineId, { operation: "file-stat", path }, fileController.signal);
        if (disposed || requestVersion !== fileVersion) return;
        if (stat.operation !== "file-stat") throw new Error("Unexpected file revision response");
        if (stat.revision === fileRevision) {
          const current = document();
          if (current) cache?.document.set(path, current.revision === fileRevision ? current : { ...current, revision: fileRevision });
          setFileProblem(undefined); return false;
        }
      }
      const format = previewFormat(path);
      const reply = await actions.machineRequest(machineId, format?.stream
        ? { operation: "file-serve", cwd: root() || path, path, offset: 0, length: 0 }
        : line && capabilities().lineWindows
        ? { operation: "file-window", path, line, ...tracking } : capabilities().assets ? { operation: "file-document", path, ...tracking }
          : { operation: "file", path }, fileController.signal);
      if (disposed || requestVersion !== fileVersion) return;
      if (reply.operation !== "file" && reply.operation !== "file-document" && reply.operation !== "file-window" && reply.operation !== "file-serve") throw new Error("Unexpected file response");
      fileRevision = "revision" in reply ? reply.revision : undefined;
      const next: OpenFile = reply.operation === "file-serve" ? { path: reply.path, size: reply.size, binary: true, content: "",
        truncated: false, startLine: 1, revision: reply.revision, transferRoot: reply.root,
        ...(format?.key === "video" || format?.key === "audio" ? { mediaUrl: fileTransferUrl(machineId, format.key, reply) } : {}) }
        : { ...reply, startLine: reply.operation === "file-window" ? reply.startLine : 1,
        ...(line ? { targetLine: line, column: column ?? 1 } : {}) };
      const current = document();
      if (background && !next.binary && (!next.truncated || next.revision === current?.revision)
        && current?.path === next.path && current.content === next.content && current.size === next.size
        && current.binary === next.binary && current.truncated === next.truncated && current.startLine === next.startLine) {
        cache?.document.set(path, { ...current, revision: fileRevision });
        setFileProblem(undefined);
        return false;
      }
      const result = background && current?.path === next.path && current.gitLines && !next.binary ? { ...next, gitLines: current.gitLines } : next;
      cache?.document.set(path, result);
      batch(() => { setDocument(result); setFileProblem(undefined); });
      return true;
    } catch (failure) {
      if (!disposed && requestVersion === fileVersion && !fileController.signal.aborted) {
        const missing = missingPath(failure);
        if (missing) cache?.document.delete(path);
        batch(() => {
          if (missing || document()?.path !== path) { fileRevision = undefined; setDocument(undefined); }
          setFileProblem({ path, targetLine: line, column, message: machineError(failure) });
        });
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
  function restoreFile(path: string, line?: number, column?: number) {
    const hit = cache?.document.get(path);
    if (!hit || hit.value.targetLine !== line || hit.value.column !== (line ? column ?? 1 : undefined)) return;
    fileVersion++;
    fileController?.abort();
    refreshingFile = false;
    fileRevision = hit.value.revision;
    batch(() => {
      setActivePath(path); setDocument(hit.value); setFileProblem(undefined);
      setOpening(false); setOpeningPath(""); setError("");
    });
    return recentFileRead(hit.at) ? "fresh" : "stale";
  }
  function toggle(row: TreeRow) {
    setActivePath(row.path);
    if (row.kind === "more") { load(row.path, true); return; }
    if (row.kind === "directory") {
      const next = new Set(expanded());
      if (next.has(row.path)) next.delete(row.path); else next.add(row.path);
      setExpanded(next);
      options.onExpandedChange?.([...next].filter(path => path !== root()));
      if (next.has(row.path)) {
        staleBranches.delete(row.path);
        load(row.path, false, branches().get(row.path)?.data ? "validate" : false);
      }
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
    root, branches, rows, expanded, activePath, setActivePath, document, fileProblem, opening, openingPath, error, missingFolder, search, searching, capabilities, changingRoot,
    canBack: () => rootPosition() > 0, canForward: () => rootPosition() + 1 < rootHistory().length,
    toggle, open, restoreFile, changeRoot, navigateRoot, load, runSearch, cancelSearch, copy: actions.copy,
    async download(path: string) {
      if (disposed || !enabled) return;
      const cwd = root();
      try {
        const file = await actions.machineRequest(machineId, { operation: "file-serve", cwd, path, offset: 0, length: 0 }, capabilityController.signal);
        if (disposed || !enabled || root() !== cwd) return;
        if (file.operation !== "file-serve") throw new Error("Unexpected file download response");
        const link = window.document.createElement("a");
        link.href = fileTransferUrl(machineId, "download", file);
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
    revealDirectories(paths: Iterable<string>, expandTarget?: string) {
      const nextExpanded = new Set(expanded());
      let changed = false;
      if (expandTarget && expandTarget !== root() && relativeFilePath(root(), expandTarget) !== undefined && !nextExpanded.has(expandTarget)) {
        nextExpanded.add(expandTarget);
        changed = true;
      }
      if (changed) {
        setExpanded(nextExpanded);
        options.onExpandedChange?.([...nextExpanded].filter(path => path !== root()));
      }
      for (const path of new Set(paths)) {
        if (path === root() || nextExpanded.has(path)) {
          if (requests.has(path)) staleBranches.add(path);
          else load(path, false, true);
        } else if (branches().has(path)) staleBranches.add(path);
      }
    },
    watchDirectories() {
      const controller = new AbortController();
      const stop = watchFileResource(async () => {
        if (!enabled || disposed || changingRoot() || requests.size || queue.length) return;
        const paths = [root(), ...rows().filter(row => row.kind === "directory" && expanded().has(row.path)).map(row => row.path)];
        const next = Array.from({ length: Math.min(2, paths.length) }, () => paths[branchCursor++ % paths.length]!);
        const changed = await Promise.all(next.map(async path => {
          const branch = branches().get(path);
          if (!branch) return false;
          if (capabilities().fileRevisions && branch.data?.signature) {
            try {
              const unchanged = await directoryUnchanged(path, branch.data.signature, controller.signal);
              if (controller.signal.aborted || !enabled || disposed || branches().get(path) !== branch || !expanded().has(path)) return false;
              if (unchanged && !branch.error) return false;
            } catch (failure) {
              if (!controller.signal.aborted && enabled && !disposed && branches().get(path) === branch)
                directoryError(path, branch, failure);
              return false;
            }
          } else if (branch.data?.offset && !capabilities().fileRevisions) return false;
          load(path, false, true);
          return !branch.error;
        }));
        return changed.some(Boolean);
      }, false, () => capabilities().fileRevisions ? 2_000 : fileRefreshInterval);
      return () => { stop(); controller.abort(); };
    },
    refreshFile() {
      const current = document() ?? fileProblem();
      if (enabled && !disposed && current && !opening() && !refreshingFile && !changingRoot())
        return readFile(current.path, current.targetLine, current.column, true);
    },
    cancelFileRefresh() {
      if (refreshingFile) { fileVersion++; fileController?.abort(); refreshingFile = false; }
    },
    setGitLines(path: string, lines: NonNullable<OpenFile["gitLines"]>) {
      const current = document();
      if (current?.path === path) {
        const next = { ...current, revision: fileRevision, gitLines: lines };
        cache?.document.set(path, next);
        setDocument(next);
      }
    },
    clearFile() {
      fileVersion++; fileController?.abort(); refreshingFile = false;
      batch(() => {
        setActivePath(root()); setDocument(undefined); setFileProblem(undefined);
        setError(""); setOpening(false); setOpeningPath("");
      });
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
        initialized = true;
        const hit = cache?.capabilities.get();
        if (hit) setCapabilities(hit.value);
        resetRoot(root(), undefined, options.initialExpanded);
        if (!hit || !recentFileRead(hit.at)) void actions.machineRequest(machineId, { operation: "file-capabilities" }, capabilityController.signal).then(reply => {
          if (!disposed && reply.operation === "file-capabilities") {
            cache?.capabilities.set("", reply); setCapabilities(reply);
          }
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
