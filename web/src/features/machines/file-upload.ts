import { batch, createEffect, createSignal, on } from "solid-js";
import { FILE_SERVE_CHUNK_BYTES, FILE_UPLOAD_MAX_BYTES } from "../../../../src/protocol/local-report-protocol.ts";
import { commandId } from "../../shared/command-id.ts";
import { RequestFailure } from "../../shared/request.ts";
import { fileName } from "./file-model.ts";
import type { FileWorkspace } from "./file-workspace.ts";
import { machineError, type MachineActions } from "./types.ts";

export interface UploadItem { file: File; relativePath: string }
export interface UploadProgress {
  current: string; index: number; total: number; bytes: number; totalBytes: number; targetDir: string;
}
export type ConflictChoice = "replace" | "replace-all" | "skip" | "cancel";
export interface UploadConflict {
  name: string; remaining: number; choose(choice: ConflictChoice): void;
}
interface UploadBatch { targetDir: string; items: UploadItem[] }

interface FileEntryLike {
  isFile: boolean; isDirectory: boolean; name: string;
  file?(success: (file: File) => void, error?: (err: unknown) => void): void;
  createReader?(): { readEntries(success: (entries: FileEntryLike[]) => void, error?: (err: unknown) => void): void };
}

const MAX_DROP_FILES = 500;

export function isFileDrag(event: DragEvent): boolean {
  return Boolean(event.dataTransfer && [...event.dataTransfer.types].includes("Files"));
}

function parentFolder(path: string, fallback: string): string {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (index < 0) return fallback;
  return path.slice(0, Math.max(/^[a-z]:[\\/]/i.test(path) ? 3 : 1, index));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function snapshotDroppedData(dataTransfer: DataTransfer): { entries: FileEntryLike[]; files: File[] } {
  const entries: FileEntryLike[] = [];
  if (dataTransfer.items) {
    for (const item of [...dataTransfer.items]) {
      if (item.kind !== "file") continue;
      const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => FileEntryLike | null }).webkitGetAsEntry?.();
      if (entry) entries.push(entry);
    }
  }
  return { entries, files: [...dataTransfer.files] };
}

async function readDirectoryEntries(entry: FileEntryLike): Promise<FileEntryLike[]> {
  const reader = entry.createReader?.();
  if (!reader) return [];
  const all: FileEntryLike[] = [];
  while (true) {
    const batchEntries = await new Promise<FileEntryLike[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batchEntries.length) break;
    all.push(...batchEntries);
  }
  return all;
}

async function collectDroppedItems(snapshot: { entries: FileEntryLike[]; files: File[] }): Promise<{ items: UploadItem[]; truncated: boolean }> {
  const items: UploadItem[] = [];
  let truncated = false;
  async function walk(entry: FileEntryLike, prefix: string, depth: number) {
    if (items.length >= MAX_DROP_FILES) { truncated = true; return; }
    if (depth > 32) return;
    if (entry.isFile && entry.file) {
      const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject));
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      items.push({ file, relativePath });
    } else if (entry.isDirectory) {
      const children = await readDirectoryEntries(entry);
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      for (const child of children) {
        await walk(child, nextPrefix, depth + 1);
        if (truncated) return;
      }
    }
  }
  if (snapshot.entries.length) {
    for (const entry of snapshot.entries) {
      await walk(entry, "", 0);
      if (truncated) break;
    }
  }
  if (!items.length && snapshot.files.length) {
    for (const file of snapshot.files) {
      if (items.length >= MAX_DROP_FILES) { truncated = true; break; }
      const relativePath = (file.webkitRelativePath || file.name).replace(/\\/g, "/").replace(/^\/+/, "");
      if (relativePath) items.push({ file, relativePath });
    }
  }
  return { items, truncated };
}

function isExistsConflict(failure: unknown): boolean {
  return failure instanceof RequestFailure && failure.code === "machine_workspace" && failure.status === 409
    && /^File already exists:/i.test(failure.sourceMessage ?? "");
}

export function createFileUploader(options: {
  machineId: string;
  model: FileWorkspace;
  actions: MachineActions;
  enabled: () => boolean;
  onUploaded?: (directories: Set<string>) => void;
}) {
  const [dragging, setDragging] = createSignal(false);
  const [dropTarget, setDropTarget] = createSignal<string>();
  const [progress, setProgress] = createSignal<UploadProgress>();
  const [conflict, setConflict] = createSignal<UploadConflict>();
  const [error, setError] = createSignal("");
  const queue: UploadBatch[] = [];
  let running = false, disposed = false, activeController: AbortController | undefined, activeUploadId: string | undefined;
  let resolveConflict: ((choice: ConflictChoice) => void) | undefined;

  function resolveDropDirectory(event: DragEvent): string {
    const root = options.model.root();
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-file-action]") : null;
    const path = row?.dataset.path;
    if (!path) return root;
    if (row.dataset.fileAction === "directory") return path;
    return parentFolder(path, root);
  }

  function clearDrag() {
    batch(() => { setDragging(false); setDropTarget(undefined); });
  }

  function onDragOver(event: DragEvent) {
    if (!isFileDrag(event) || !options.enabled() || !options.model.root()) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    const target = resolveDropDirectory(event);
    batch(() => { setDragging(true); setDropTarget(target); });
  }

  function onDragLeave(event: DragEvent) {
    if (!dragging()) return;
    const current = event.currentTarget as HTMLElement | null;
    const related = event.relatedTarget as Node | null;
    if (current && related && current.contains(related)) return;
    clearDrag();
  }

  function onDrop(event: DragEvent) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    const targetDir = dropTarget() ?? resolveDropDirectory(event);
    clearDrag();
    if (!options.enabled() || !targetDir) return;
    const snapshot = snapshotDroppedData(event.dataTransfer!);
    void collectDroppedItems(snapshot).then(({ items, truncated }) => {
      if (disposed) return;
      if (truncated) { setError(`Upload limit is ${MAX_DROP_FILES} files per drop.`); return; }
      if (!items.length) return;
      enqueue(targetDir, items);
    }).catch(() => {
      if (!disposed) setError("Could not read dropped files.");
    });
  }

  function uploadFiles(targetDir: string, list: FileList | File[]) {
    if (!options.enabled() || !targetDir) return;
    const items: UploadItem[] = [];
    for (const file of [...list]) {
      const relativePath = (file.webkitRelativePath || file.name).replace(/\\/g, "/").replace(/^\/+/, "");
      if (relativePath) items.push({ file, relativePath });
    }
    if (items.length) enqueue(targetDir, items);
  }

  function enqueue(targetDir: string, items: UploadItem[]) {
    setError("");
    if (!options.model.capabilities().fileUploads) {
      setError("Update the owning daemon to upload files.");
      return;
    }
    queue.push({ targetDir, items });
    if (!running) void drain();
  }

  async function askConflict(name: string, remaining: number): Promise<ConflictChoice> {
    return new Promise(resolve => {
      resolveConflict = resolve;
      setConflict({
        name,
        remaining,
        choose(choice) {
          resolveConflict = undefined;
          setConflict(undefined);
          resolve(choice);
        },
      });
    });
  }

  async function sendFile(
    targetDir: string,
    item: UploadItem,
    overwrite: boolean,
    signal: AbortSignal,
    onBytes: (written: number) => void,
  ): Promise<string> {
    const id = commandId();
    activeUploadId = id;
    const size = item.file.size;
    let offset = 0;
    try {
      do {
        const end = Math.min(size, offset + FILE_SERVE_CHUNK_BYTES);
        const slice = size ? new Uint8Array(await item.file.slice(offset, end).arrayBuffer()) : new Uint8Array(0);
        if (signal.aborted) throw new RequestFailure("cancelled");
        const final = end >= size;
        const reply = await options.actions.machineRequest(options.machineId, {
          operation: "file-upload-chunk",
          id,
          directory: targetDir,
          relativePath: item.relativePath,
          offset,
          size,
          data: slice.length ? bytesToBase64(slice) : "",
          final,
          ...(overwrite ? { overwrite: true } : {}),
        }, signal);
        if (reply.operation !== "file-upload-chunk") throw new Error("Unexpected upload response");
        offset = end;
        onBytes(offset);
        if (final) {
          activeUploadId = undefined;
          return reply.path;
        }
      } while (offset < size);
      throw new Error("Upload ended unexpectedly");
    } catch (failure) {
      if (activeUploadId === id) {
        activeUploadId = undefined;
        if (offset > 0 || signal.aborted) {
          void options.actions.machineRequest(options.machineId, { operation: "file-upload-abort", id }).catch(() => {});
        }
      }
      throw failure;
    }
  }

  async function drain() {
    running = true;
    try {
      while (!disposed && queue.length) {
        const job = queue.shift()!;
        const totalBytes = job.items.reduce((sum, item) => sum + item.file.size, 0);
        let completedBytes = 0, uploadedCount = 0, lastUploadedName = "", replaceAll = false, cancelled = false;
        const touchedDirs = new Set<string>();
        const controller = new AbortController();
        activeController = controller;
        for (let index = 0; index < job.items.length; index++) {
          if (disposed || controller.signal.aborted) { cancelled = true; break; }
          const item = job.items[index]!;
          if (item.file.size > FILE_UPLOAD_MAX_BYTES) {
            setError(`"${item.relativePath}" exceeds the 100 MiB upload limit.`);
            completedBytes += item.file.size;
            continue;
          }
          setProgress({ current: item.relativePath, index: index + 1, total: job.items.length, bytes: completedBytes, totalBytes, targetDir: job.targetDir });
          let overwrite = replaceAll;
          while (true) {
            try {
              const writtenPath = await sendFile(job.targetDir, item, overwrite, controller.signal, written => {
                setProgress({ current: item.relativePath, index: index + 1, total: job.items.length, bytes: completedBytes + written, totalBytes, targetDir: job.targetDir });
              });
              uploadedCount++;
              lastUploadedName = fileName(writtenPath);
              touchedDirs.add(job.targetDir);
              let walk = parentFolder(writtenPath, job.targetDir);
              while (walk !== job.targetDir && walk.startsWith(job.targetDir)) {
                touchedDirs.add(walk);
                const next = parentFolder(walk, job.targetDir);
                if (next === walk) break;
                walk = next;
              }
              break;
            } catch (failure) {
              if (disposed || controller.signal.aborted || (failure instanceof RequestFailure && failure.kind === "cancelled")) {
                cancelled = true;
                break;
              }
              if (!overwrite && isExistsConflict(failure)) {
                const choice = await askConflict(item.relativePath, job.items.length - index);
                if (disposed || choice === "cancel") { cancelled = true; break; }
                if (choice === "skip") break;
                if (choice === "replace-all") replaceAll = true;
                overwrite = true;
                continue;
              }
              setError(`Could not upload "${item.relativePath}": ${machineError(failure)}`);
              break;
            }
          }
          completedBytes += item.file.size;
          if (cancelled) break;
        }
        if (activeController === controller) activeController = undefined;
        setProgress(undefined);
        if (uploadedCount > 0 && !disposed) {
          options.model.revealDirectories(touchedDirs, job.targetDir);
          options.onUploaded?.(touchedDirs);
          const folderLabel = fileName(job.targetDir) || job.targetDir;
          options.actions.notify(uploadedCount === 1
            ? `Uploaded ${lastUploadedName} to ${folderLabel}`
            : `Uploaded ${uploadedCount} files to ${folderLabel}`);
        }
        if (cancelled) queue.length = 0;
      }
    } finally {
      running = false;
      setProgress(undefined);
    }
  }

  const [newFolderDir, setNewFolderDir] = createSignal<string>();
  const [creatingFolder, setCreatingFolder] = createSignal(false);
  const [newFolderError, setNewFolderError] = createSignal("");
  createEffect(on(options.model.root, () => {
    setNewFolderDir(undefined);
    setNewFolderError("");
  }, { defer: true }));

  function openNewFolder(directory: string) {
    if (!options.enabled() || !options.model.capabilities().fileUploads) return;
    batch(() => {
      setNewFolderDir(directory);
      setNewFolderError("");
    });
  }

  function closeNewFolder() {
    batch(() => {
      setNewFolderDir(undefined);
      setNewFolderError("");
    });
  }

  async function createFolder(rawName: string): Promise<boolean> {
    const directory = newFolderDir();
    if (!directory || creatingFolder() || disposed) return false;
    const name = rawName.trim();
    if (!name) {
      setNewFolderError("Enter a folder name.");
      return false;
    }
    setCreatingFolder(true);
    setNewFolderError("");
    try {
      const reply = await options.actions.machineRequest(options.machineId, {
        operation: "file-mkdir",
        directory,
        name,
      });
      if (disposed) return false;
      if (reply.operation !== "file-mkdir") throw new Error("Unexpected folder creation response");
      batch(() => {
        setNewFolderDir(undefined);
        setNewFolderError("");
      });
      const touched = new Set<string>([directory]);
      let walk = parentFolder(reply.path, directory);
      while (walk !== directory && walk.startsWith(directory)) {
        touched.add(walk);
        const next = parentFolder(walk, directory);
        if (next === walk) break;
        walk = next;
      }
      options.model.revealDirectories(touched, directory);
      options.onUploaded?.(touched);
      options.actions.notify(`Created folder ${fileName(reply.path) || name}`);
      return true;
    } catch (failure) {
      if (!disposed) setNewFolderError(machineError(failure));
      return false;
    } finally {
      setCreatingFolder(false);
    }
  }

  function cancel() {
    queue.length = 0;
    const pendingConflict = resolveConflict;
    resolveConflict = undefined;
    setConflict(undefined);
    pendingConflict?.("cancel");
    activeController?.abort();
  }

  function dispose() {
    disposed = true;
    cancel();
    clearDrag();
    closeNewFolder();
  }

  return {
    dragging, dropTarget, progress, conflict, error,
    newFolderDir, creatingFolder, newFolderError,
    openNewFolder, closeNewFolder, createFolder,
    clearError: () => setError(""),
    onDragOver, onDragLeave, onDrop, uploadFiles, cancel, dispose,
  };
}

export type FileUploader = ReturnType<typeof createFileUploader>;
