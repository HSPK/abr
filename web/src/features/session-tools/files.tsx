import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { createStore, reconcile, unwrap } from "solid-js/store";
import { Button, EmptyState, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { createFileWorkspace } from "../machines/file-workspace.ts";
import { FileTree } from "../machines/file-tree.tsx";
import { FilePreview } from "../machines/file-preview.tsx";
import { machineError } from "../machines/types.ts";
import type { GitStatusEntry, WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { PaneResize, paneWidth } from "../../components/pane-resize.tsx";
import { sessionToolsView } from "./controller.ts";
import { sessionFileState, updateSessionFileState } from "./file-state.ts";

type GitStatus = Extract<WorkspaceReply, { operation: "git-status" }>;
const structuralPaths = (status: GitStatus) => JSON.stringify(status.entries
  .filter(entry => entry.untracked || ["A", "D", "R", "C"].includes(entry.status)).map(entry => entry.path).sort());
const basename = (path: string) => path.split(/[\\/]/).at(-1) || path;
const parent = (root: string, path: string) => path.slice(root.length).replace(/^[/\\]/, "").split(/[\\/]/).slice(0, -1).join("/");
const parentPath = (path: string) => path.replace(/[\\/][^\\/]+$/, "");

export function SessionFiles(props: { actions: () => ApplicationActions; binding: string }) {
  const machineId = () => sessionToolsView.machineId;
  const cwd = () => sessionToolsView.root;
  const sessionId = props.binding.split("\0", 1)[0]!;
  const saved = sessionFileState(sessionId);
  const [mode, setModeValue] = createSignal<"changes" | "repository">(saved?.mode ?? "changes");
  const [git, setGit] = createStore<{ status?: GitStatus }>({});
  const [loading, setLoading] = createSignal(false);
  const [manualLoading, setManualLoading] = createSignal(false);
  const [showDocument, setShowDocument] = createSignal(false);
  const [preferredWidth, setPreferredWidth] = createSignal<number | null>(null);
  const initialRoot = saved?.root || cwd();
  const [folder, setFolder] = createSignal(initialRoot);
  let container!: HTMLDivElement;
  let footerHost!: HTMLDivElement;
  let version = 0, refreshTimer: ReturnType<typeof setInterval> | undefined;
  let lastError = "";
  const model = createFileWorkspace(props.actions(), machineId(), initialRoot, () => true, {
    initialExpanded: saved?.expanded,
    onExpandedChange: expanded => updateSessionFileState(sessionId, { root: model.root() || cwd(), mode: mode(), expanded }),
  });
  const savedExpanded = () => [...model.expanded()].filter(path => path !== (model.root() || cwd()));
  const setMode = (value: "changes" | "repository") => {
    setModeValue(value);
    updateSessionFileState(sessionId, { root: model.root() || cwd(), mode: value, expanded: savedExpanded() });
  };
  const decorations = createMemo(() => {
    const values = new Map<string, string>();
    const root = model.root();
    for (const entry of git.status?.entries ?? []) {
      values.set(entry.path, entry.untracked ? "U" : entry.status);
      for (let folder = parentPath(entry.path); folder && folder !== parentPath(folder); folder = parentPath(folder)) {
        if (folder === root || folder.startsWith(`${root}/`) || folder.startsWith(`${root}\\`)) values.set(folder, values.get(folder) ?? "M");
        if (folder === root) break;
      }
    }
    return values;
  });
  const compact = () => view.compact;
  const size = paneWidth(() => container, preferredWidth, 260, 160, 500, 260);
  createEffect(() => { const root = model.root(); if (root) setFolder(root); });
  async function refresh(manual = false) {
    const requestVersion = ++version;
    setLoading(true);
    if (manual) setManualLoading(true);
    try {
      const reply = await props.actions().machineRequest(machineId(), { operation: "git-status", path: model.root() || cwd() });
      if (requestVersion !== version || reply.operation !== "git-status") return;
      lastError = "";
      if (JSON.stringify(reply) === JSON.stringify(unwrap(git.status))) return;
      const structureChanged = git.status?.root === reply.root && structuralPaths(git.status) !== structuralPaths(reply);
      setGit("status", reconcile(reply, { key: "path" }));
      if (mode() === "repository" && structureChanged) model.refresh();
    } catch (failure) {
      if (requestVersion === version) {
        const message = machineError(failure);
        setGit("status", undefined);
        setMode("repository");
        if (!/git|repository/i.test(message) && message !== lastError) {
          lastError = message;
          props.actions().notify(message);
        }
      }
    } finally { if (requestVersion === version) { setLoading(false); setManualLoading(false); } }
  }
  async function changeFolder(path: string) {
    if (!await model.changeRoot(path)) {
      if (model.error()) props.actions().notify(model.error());
      return;
    }
    setFolder(model.root()); setShowDocument(false);
    updateSessionFileState(sessionId, { root: model.root(), mode: mode(), expanded: [] });
    await refresh();
  }
  async function navigate(direction: -1 | 1) {
    if (!await model.navigateRoot(direction)) return;
    setFolder(model.root()); setShowDocument(false);
    updateSessionFileState(sessionId, { root: model.root(), mode: mode(), expanded: [] });
    await refresh();
  }
  createEffect(() => {
    const active = view.sessionPanel === "files" && Boolean(machineId() && cwd() && view.controls.ready);
    model.activate(active);
    clearInterval(refreshTimer);
    refreshTimer = undefined;
    if (active) {
      void refresh();
      refreshTimer = setInterval(() => {
        if (!document.hidden && !loading()) void refresh();
      }, 3000);
    }
  });
  onCleanup(() => { clearInterval(refreshTimer); version++; model.dispose(); });
  async function open(path: string) {
    const entry = git.status?.entries.find(candidate => candidate.path === path);
    if (entry?.status === "D") {
      setShowDocument(false);
      props.actions().notify("This file was deleted and is no longer available to preview.");
      return;
    }
    setShowDocument(true);
    await model.open(path);
    const repository = git.status?.root;
    if (!repository || !entry || entry.untracked) return;
    try {
      const reply = await props.actions().machineRequest(machineId(), { operation: "git-lines", cwd: repository, path });
      if (reply.operation === "git-lines") model.setGitLines(reply.path, reply.lines);
    } catch (failure) { props.actions().notify(`File opened, but Git line markers are unavailable: ${machineError(failure)}`); }
  }
  const changesLoading = () => mode() === "changes" && ((!git.status && loading()) || manualLoading() || model.changingRoot());
  return <section class="session-files" aria-label="Session files" data-document={showDocument()} data-compact={compact()}>
    <form class="file-workspace-toolbar session-files-folder" onSubmit={event => { event.preventDefault(); void changeFolder(folder()); }}>
      <div class="file-navigation-actions">
        <Button type="button" class="button icon-button" aria-label="Back folder" disabled={!model.canBack() || model.changingRoot()}
          onClick={() => void navigate(-1)}><Icon name="back" /></Button>
        <Button type="button" class="button icon-button" aria-label="Forward folder" disabled={!model.canForward() || model.changingRoot()}
          onClick={() => void navigate(1)}><Icon name="forward" /></Button>
        <Button type="button" class="button icon-button" aria-label="Session working folder" disabled={model.changingRoot()}
          onClick={() => { setFolder(cwd()); void changeFolder(cwd()); }}><Icon name="home" /></Button>
      </div>
      <input class="file-path-input" aria-label="Working folder" title={model.root()} value={folder()} autocomplete="off" spellcheck={false} maxLength={4096}
        onInput={event => setFolder(event.currentTarget.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); setFolder(model.root()); } }} />
    </form>
    <div ref={footerHost} class="session-files-status-host" />
    <div ref={container} class="session-files-body" style={{ "--session-file-list-width": `${size.width()}px` }}>
      <aside id="session-file-list" class="session-files-list" aria-label={mode() === "changes" ? "Changed files" : "Repository files"} aria-busy={changesLoading()}>
        <Show when={mode() === "changes"} fallback={<FileTree model={model} openFile={path => void open(path)} setRoot={path => void changeFolder(path)}
          status={path => decorations().get(path)} />}>
          <div class="session-change-list">
            <For each={git.status?.entries ?? []}>{entry => <button class="session-change-row" data-git-status={entry.status}
              aria-pressed={model.activePath() === entry.path} disabled={entry.status === "D"}
              title={entry.status === "D" ? `${entry.path} · Deleted file; preview unavailable` : entry.path} onClick={() => void open(entry.path)}>
              <Icon name="file" />
              <span><strong>{basename(entry.path)}</strong><small>{parent(git.status!.root, entry.path)}</small></span>
              <abbr title={gitLabel(entry)}>{entry.untracked ? "U" : entry.status}</abbr>
            </button>}</For>
            <Show when={git.status && !git.status.entries.length}><EmptyState loading={changesLoading()} message="No repository changes" /></Show>
          </div>
          <Show when={changesLoading()}><LoadingPlaceholder variant="overlay" label="Loading changed files" /></Show>
        </Show>
        <PaneResize label="Resize session file list" controls="session-file-list session-file-preview" width={size.width()}
          min={size.min} max={size.max()} preferred={preferredWidth()} change={setPreferredWidth} disabled={compact()} />
      </aside>
      <div id="session-file-preview" class="session-files-preview"><FilePreview model={model} machineId={machineId()} actions={props.actions()}
        active={view.sessionPanel === "files"} back={() => setShowDocument(false)} footerHost={footerHost} footerLeading={<>
          <div class="session-file-scope" role="group" aria-label="File scope">
            <Show when={git.status}><Button class="button text-button" aria-pressed={mode() === "changes"}
              onClick={() => { setMode("changes"); setShowDocument(false); }}>Changes</Button></Show>
            <Button class="button text-button" aria-pressed={mode() === "repository"}
              onClick={() => { setMode("repository"); setShowDocument(false); }}>Repository</Button>
          </div>
          <Show when={git.status}><span class="session-files-branch" title={git.status?.root}>{git.status?.branch}</span></Show>
          <Button class="button icon-button file-refresh-button session-files-refresh" aria-label="Refresh files" disabled={loading()} aria-busy={loading()}
            onClick={() => void refresh(true)}><Icon name="refresh" /></Button>
          <span class="session-file-divider" aria-hidden="true" />
        </>} /></div>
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
