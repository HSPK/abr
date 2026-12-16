import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { Button, EmptyState, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { view, isConversationPage } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { createFileWorkspace } from "../machines/file-workspace.ts";
import { FileTree } from "../machines/file-tree.tsx";
import { FileActionsMenu } from "../machines/file-actions-menu.tsx";
import { createFileUploader } from "../machines/file-upload.ts";
import { FileUploadBar, FileUploadOverlay } from "../machines/file-upload-bar.tsx";
import { fileName, fileTreeStatus } from "../machines/file-model.ts";
import { FileIcon } from "../machines/file-icon.tsx";
import { FilePreview } from "../machines/file-preview.tsx";
import { fileRefreshInterval, watchFileResource } from "../machines/file-refresh.ts";
import { recentFileRead } from "../machines/file-read-cache.ts";
import { machineError } from "../machines/types.ts";
import type { GitStatusEntry, WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { PaneResize, paneWidth } from "../../components/pane-resize.tsx";
import { sessionToolsView } from "./controller.ts";
import { sessionFileReads, sessionFileState, updateSessionFileState, sessionFileTarget, setSessionFileTarget, type SessionFileTab } from "./file-state.ts";
import { SessionFileTabs, type CloseFileTabs } from "./file-tabs.tsx";

type GitStatus = Extract<WorkspaceReply, { operation: "git-status" }>;
const structuralPaths = (status: GitStatus) => new Map(status.entries
  .filter(entry => entry.untracked || ["A", "D", "R", "C"].includes(entry.status)).map(entry => [entry.path, entry.status === "D" ? "deleted" : "present"]));
const parent = (root: string, path: string) => path.slice(root.length).replace(/^[/\\]/, "").split(/[\\/]/).slice(0, -1).join("/");
const parentPath = (path: string) => {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index < 0 ? path : path.slice(0, Math.max(/^[a-z]:[\\/]/i.test(path) ? 3 : 1, index));
};

export function SessionFiles(props: { actions: () => ApplicationActions; binding: string }) {
  const machineId = sessionToolsView.machineId;
  const cwd = () => sessionToolsView.root;
  const sessionId = props.binding.split("\0", 1)[0]!;
  const saved = sessionFileState(sessionId);
  const [mode, setModeValue] = createSignal<"changes" | "repository">(saved?.mode ?? "changes");
  const [git, setGit] = createStore<{ status?: GitStatus }>({});
  const [loading, setLoading] = createSignal(false);
  const [showDocument, setShowDocument] = createSignal(false);
  const [preferredWidth, setPreferredWidth] = createSignal<number | null>(saved?.listWidth ?? null);
  const [sidebarHidden, setSidebarHidden] = createSignal(saved?.sidebarHidden ?? false);
  const [files, setFiles] = createSignal<SessionFileTab[]>(saved?.files ?? []);
  const [activeFile, setActiveFile] = createSignal(saved?.activeFile ?? "");
  const initialRoot = saved?.root || cwd();
  const [folder, setFolder] = createSignal(initialRoot);
  let container!: HTMLDivElement;
  let footerHost!: HTMLDivElement;
  let findHost!: HTMLSpanElement;
  let uploadInput!: HTMLInputElement;
  let uploadDir = "";
  let refreshGitStatus: (() => void) | undefined;
  let restored = false, disposed = false, openVersion = 0;
  const cache = sessionFileReads(machineId);
  const model = createFileWorkspace(props.actions(), machineId, initialRoot, () => true, {
    cache,
    initialExpanded: saved?.expanded,
    onExpandedChange: expanded => updateSessionFileState(sessionId, { root: model.root() || cwd(), mode: mode(), expanded }),
  });
  const savedExpanded = () => [...model.expanded()].filter(path => path !== (model.root() || cwd()));
  const persist = () => updateSessionFileState(sessionId, { root: model.root() || cwd(), mode: mode(), expanded: savedExpanded(),
    files: files(), activeFile: activeFile(), sidebarHidden: sidebarHidden(), listWidth: preferredWidth() });
  const setMode = (value: "changes" | "repository") => {
    setModeValue(value);
    updateSessionFileState(sessionId, { root: model.root() || cwd(), mode: value, expanded: savedExpanded() });
  };
  const decorations = createMemo(() => fileTreeStatus(model.root(), git.status?.entries ?? []));
  const compact = () => view.compact;
  const sidebarVisible = () => !sidebarHidden() && (!compact() || !showDocument());
  const sidebarError = () => model.missingFolder() && sidebarVisible();
  const size = paneWidth(() => container, preferredWidth, 260);
  createEffect(() => { const root = model.root(); if (root) setFolder(root); });
  async function changeFolder(path: string) {
    if (!await model.changeRoot(path)) return;
    setFolder(model.root()); setShowDocument(false); setSidebarHidden(false);
    persist();
  }
  async function navigate(direction: -1 | 1) {
    if (!await model.navigateRoot(direction)) return;
    setFolder(model.root()); setShowDocument(false); setSidebarHidden(false);
    persist();
  }
  const active = createMemo(() => isConversationPage(view.page) && view.sessionPanel === "files" && Boolean(machineId && cwd() && sessionToolsView.online));
  const uploader = createFileUploader({
    machineId,
    model,
    actions: props.actions(),
    enabled: () => active() && !model.changingRoot(),
    onUploaded: () => refreshGitStatus?.(),
  });
  function pickUpload(path: string) {
    uploadDir = path;
    uploadInput.value = "";
    uploadInput.click();
  }
  createEffect(on(active, enabled => {
    model.activate(enabled);
    if (enabled) {
      if (!restored) {
        restored = true;
        const file = files().find(file => file.path === activeFile());
        if (file && sessionFileTarget()?.binding !== props.binding) {
          const hit = model.restoreFile(file.path, file.line, file.column);
          if (hit) {
            setShowDocument(true);
            if (hit === "stale") void model.refreshFile()?.then(changed => { if (changed && !disposed) void refreshLines(); });
          } else void open(file.path, file.line, file.column);
        }
      }
    }
  }));
  let statusPath: string | undefined;
  createEffect(on(createMemo(() => active() && (model.root() || cwd())), path => {
    if (!path) return;
    const controller = new AbortController();
    let fingerprint: string | undefined, outsideGit = false;
    const hit = cache.git.get(path);
    if (path !== statusPath) {
      statusPath = path;
      setGit("status", undefined);
      if (hit?.value) setGit("status", hit.value);
    }
    if (git.status) fingerprint = JSON.stringify(git.status);
    if (hit?.value === null) { outsideGit = true; setMode("repository"); }
    setLoading(!git.status && !outsideGit);
    const runGit = async () => {
      try {
        const reply = await props.actions().machineRequest(machineId, { operation: "git-status", path }, controller.signal);
        if (controller.signal.aborted) return;
        if (reply.operation !== "git-status") throw new Error("Unexpected Git status response");
        outsideGit = false;
        const signature = JSON.stringify(reply);
        cache.git.set(path, reply);
        if (signature === fingerprint) return false;
        fingerprint = signature;
        if (git.status?.root === reply.root) {
          const previous = structuralPaths(git.status), next = structuralPaths(reply);
          const directories = new Set<string>();
          for (const file of new Set([...previous.keys(), ...next.keys()])) {
            if (previous.get(file) === next.get(file)) continue;
            let folder = parentPath(file);
            while (!model.branches().has(folder) && folder !== parentPath(folder)) folder = parentPath(folder);
            directories.add(folder);
          }
          model.invalidateDirectories(directories);
        }
        setGit("status", reconcile(reply, { key: "path" }));
        return true;
      } catch (failure) {
        if (controller.signal.aborted) return;
        const message = machineError(failure);
        if (/not inside a Git repository|Git is unavailable/i.test(message)) {
          outsideGit = true; fingerprint = undefined;
          cache.git.set(path, null);
          setGit("status", undefined); setMode("repository");
        } else if (!git.status) {
          setMode("repository");
        }
      } finally { if (!controller.signal.aborted) setLoading(false); }
    };
    refreshGitStatus = () => { void runGit(); };
    const stop = watchFileResource(runGit, !hit || !recentFileRead(hit.at), () => sidebarVisible() && mode() === "changes" ? 5_000 : fileRefreshInterval);
    onCleanup(() => { refreshGitStatus = undefined; stop(); controller.abort(); });
  }));
  createEffect(on(() => [active(), sessionFileTarget()] as const, ([enabled, request]) => {
    if (!enabled || request?.binding !== props.binding) return;
    setSessionFileTarget(undefined);
    const target = request.target;
    if (target.path) void open(target.path, target.line, target.column);
    else void changeFolder(target.folder);
  }));
  onCleanup(() => { disposed = true; openVersion++; uploader.dispose(); model.dispose(); });
  function pinFile(path: string) {
    if (!files().some(file => file.path === path && file.preview)) return;
    setFiles(previous => previous.map(file => file.path === path ? { ...file, preview: false } : file));
    persist();
  }
  async function open(path: string, line?: number, column?: number) {
    if (!active() || disposed) return;
    const alreadyOpen = files().find(file => file.path === path);
    const previousTab = alreadyOpen ?? files().find(file => file.path === activeFile() && file.preview);
    if (!previousTab && files().length >= 20) return;
    const file = { path, preview: alreadyOpen ? alreadyOpen.preview : true, ...(line ? { line, column } : {}) };
    if (path === activeFile() && !line && !model.fileProblem() && git.status?.entries.find(entry => entry.path === path)?.status !== "D"
      && (model.openingPath() === path || !model.opening() && model.document()?.path === path)) {
      model.setActivePath(path); setShowDocument(true); return;
    }
    const requestVersion = ++openVersion;
    if (!alreadyOpen || alreadyOpen.line !== file.line || alreadyOpen.column !== file.column) {
      setFiles(previous => previousTab ? previous.map(item => item === previousTab ? file : item) : [...previous, file]);
    }
    setActiveFile(path);
    setShowDocument(true);
    persist();
    if (!await model.open(path, line, column) || disposed || requestVersion !== openVersion || !active()) return;
    const root = model.root().replace(/[\\/]+$/, "");
    if (path !== root && !path.startsWith(`${root}/`) && !path.startsWith(`${root}\\`)) {
      if (!await model.changeRoot(parentPath(path), undefined, model.document())) return;
      if (disposed || requestVersion !== openVersion || !active()) return;
      setFolder(model.root());
      persist();
    }
    await refreshLines();
  }
  async function refreshLines() {
    const current = model.document(), requestVersion = openVersion;
    if (!current || current.binary) return;
    const path = current.path;
    const entry = git.status?.entries.find(candidate => candidate.path === path);
    const repository = git.status?.root;
    if (!repository || !entry || entry.untracked) {
      if (current.gitLines?.length) model.setGitLines(path, []);
      return;
    }
    try {
      const reply = await props.actions().machineRequest(machineId, { operation: "git-lines", cwd: repository, path });
      if (!disposed && requestVersion === openVersion && reply.operation === "git-lines") model.setGitLines(reply.path, reply.lines);
    } catch {
      // File content remains readable without Git line markers.
    }
  }
  function closeFiles(path: string, scope: CloseFileTabs = "one") {
    const before = files(), index = before.findIndex(file => file.path === path);
    if (index < 0) return;
    const remaining = scope === "all" ? [] : scope === "others" ? [before[index]!] : scope === "right" ? before.slice(0, index + 1)
      : before.filter(file => file.path !== path);
    setFiles(remaining);
    if (!remaining.some(file => file.path === activeFile())) {
      openVersion++; model.clearFile();
      const next = remaining[Math.min(before.findIndex(file => file.path === activeFile()), remaining.length - 1)];
      setActiveFile(next?.path ?? "");
      if (next) void open(next.path, next.line, next.column);
      else { setShowDocument(false); setSidebarHidden(false); }
    }
    persist();
  }
  function moveFile(path: string, index: number) {
    const before = files(), from = before.findIndex(file => file.path === path);
    if (from < 0 || from === index || index < 0 || index >= before.length) return;
    const next = before.filter(file => file.path !== path);
    next.splice(index, 0, before[from]!);
    setFiles(next);
    persist();
  }
  function toggleSidebar() {
    const visible = sidebarVisible();
    setSidebarHidden(visible); setShowDocument(visible);
    persist();
  }
  const changesLoading = () => mode() === "changes" && !git.status && loading();
  return <section class="session-files" aria-label="Session files" data-document={showDocument()} data-compact={compact()} data-sidebar-hidden={sidebarHidden()}>
    <form class="file-workspace-toolbar session-files-folder" onSubmit={event => { event.preventDefault(); void changeFolder(folder()); }}>
      <div class="file-navigation-actions">
        <Button type="button" class="button icon-button" aria-label={sidebarVisible() ? "Hide file sidebar" : "Show file sidebar"}
          aria-expanded={sidebarVisible()} aria-controls="session-file-list" onClick={toggleSidebar}><Icon name="sidebar" /></Button>
        <Button type="button" class="button icon-button" aria-label="Back folder" disabled={!model.canBack() || model.changingRoot()}
          onClick={() => void navigate(-1)}><Icon name="back" /></Button>
        <Button type="button" class="button icon-button" aria-label="Forward folder" disabled={!model.canForward() || model.changingRoot()}
          onClick={() => void navigate(1)}><Icon name="forward" /></Button>
        <Button type="button" class="button icon-button" aria-label="Session working folder" disabled={model.changingRoot()}
          onClick={() => { setFolder(cwd()); void changeFolder(cwd()); }}><Icon name="home" /></Button>
      </div>
      <input class="file-path-input" aria-label="Working folder" value={folder()} autocomplete="off" spellcheck={false} maxLength={4096}
        onInput={event => setFolder(event.currentTarget.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); setFolder(model.root()); } }} />
      <span ref={findHost} class="file-find-host" />
    </form>
    <Show when={model.error() && !sidebarError()}><p class="file-pane-note" role="alert">{model.error()}</p></Show>
    <FileUploadBar uploader={uploader} />
    <div ref={footerHost} class="session-files-status-host" />
    <div ref={container} class="session-files-body" style={{ "--session-file-list-width": `${size.width()}px` }}
      data-dragging={uploader.dragging() ? "true" : undefined}
      onDragOver={uploader.onDragOver} onDragLeave={uploader.onDragLeave} onDrop={uploader.onDrop}>
      <input ref={uploadInput} type="file" multiple class="visually-hidden" tabIndex={-1} aria-label="Upload files"
        onChange={event => {
          const files = event.currentTarget.files;
          if (files?.length) uploader.uploadFiles(uploadDir || model.root(), files);
          event.currentTarget.value = "";
        }} />
      <aside id="session-file-list" class="session-files-list" aria-label={mode() === "changes" ? "Changed files" : "Repository files"} aria-busy={changesLoading()}>
        <Show when={mode() === "changes"} fallback={<FileTree model={model} active={active() && sidebarVisible()} openFile={path => void open(path)}
          pinFile={pinFile} setRoot={path => void changeFolder(path)} uploadTo={pickUpload}
          createFolder={path => uploader.openNewFolder(path)} dropTarget={uploader.dropTarget()}
          status={path => decorations().get(path)} />}>
          <FileActionsMenu model={model} surface={{ class: "session-change-list" }}>
            <For each={git.status?.entries ?? []}>{entry => <button class="session-change-row" data-git-status={entry.status}
              data-path={entry.path} data-file-action={entry.status !== "D" ? "file" : undefined}
              aria-pressed={model.activePath() === entry.path} disabled={entry.status === "D"}
              aria-description={entry.status === "D" ? `${entry.path} · Deleted file; preview unavailable` : entry.path}
              onClick={event => { if (event.detail <= 1) void open(entry.path); }}
              onDblClick={() => pinFile(entry.path)}>
              <FileIcon path={entry.path} />
              <span><strong>{fileName(entry.path)}</strong><small>{parent(git.status!.root, entry.path)}</small></span>
              <abbr aria-label={gitLabel(entry)}>{entry.untracked ? "U" : entry.status}</abbr>
            </button>}</For>
            <Show when={git.status && !git.status.entries.length}><EmptyState loading={changesLoading()} message="No repository changes" /></Show>
          </FileActionsMenu>
          <Show when={changesLoading()}><LoadingPlaceholder variant="overlay" label="Loading changed files" /></Show>
        </Show>
        <Show when={sidebarError()}><div class="file-tree-error file-sidebar-centered" role="alert">{model.error()}</div></Show>
        <PaneResize label="Resize session file list" controls="session-file-list session-file-preview" width={size.width()}
          min={size.min} max={size.max()} preferred={preferredWidth()} change={value => { setPreferredWidth(value); persist(); }} disabled={compact() || sidebarHidden()} />
      </aside>
      <div class="session-files-editor">
        <SessionFileTabs model={model} files={files()} active={activeFile()} pin={pinFile}
          select={file => void open(file.path, file.line, file.column)} close={closeFiles} move={moveFile} />
        <div id="session-file-preview" class="session-files-preview"><FilePreview model={model} machineId={machineId} actions={props.actions()}
          active={active() && (!compact() || showDocument())} gitRoot={git.status?.root} refreshed={() => void refreshLines()}
          back={() => { setShowDocument(false); setSidebarHidden(false); persist(); }} sessionFooterHost={footerHost} findHost={findHost} fileScope={
            <div class="session-file-scope" role="group" aria-label="File scope">
              <Show when={git.status}><Button class="button icon-button" aria-label="Changes" title="Changes" aria-pressed={mode() === "changes"}
                onClick={() => { setMode("changes"); setShowDocument(false); setSidebarHidden(false); persist(); }}><Icon name="fork" /></Button></Show>
              <Button class="button icon-button" aria-label="Repository" title="Repository" aria-pressed={mode() === "repository"}
                onClick={() => { setMode("repository"); setShowDocument(false); setSidebarHidden(false); persist(); }}><Icon name="folder" /></Button>
            </div>
          } /></div>
      </div>
      <FileUploadOverlay uploader={uploader} />
    </div>
  </section>;
}

function gitLabel(entry: GitStatusEntry) {
  if (entry.conflicted) return "Conflict";
  if (entry.untracked) return "Untracked";
  if (entry.status === "A") return "Added";
  if (entry.status === "D") return "Deleted";
  if (entry.status === "R") return "Renamed";
  return entry.staged && entry.unstaged ? "Staged and modified" : entry.staged ? "Staged" : "Modified";
}
