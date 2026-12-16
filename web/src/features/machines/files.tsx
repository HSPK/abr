import { Show, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import { createFileWorkspace } from "./file-workspace.ts";
import { FileTree } from "./file-tree.tsx";
import { FileSearch } from "./file-search.tsx";
import { FilePreview } from "./file-preview.tsx";
import { createFileUploader } from "./file-upload.ts";
import { FileUploadBar, FileUploadOverlay } from "./file-upload-bar.tsx";
import { fileTreeStatus } from "./file-model.ts";
import { watchFileResource } from "./file-refresh.ts";
import type { MachineActions, MachineSettings, MachineTab } from "./types.ts";
import { PaneResize, paneWidth } from "../../components/pane-resize.tsx";
import { machineError } from "./types.ts";

export function MachineFiles(props: { tab: MachineTab; active: boolean; online: boolean; settings: MachineSettings; actions: MachineActions }) {
  const model = createFileWorkspace(props.actions, props.tab.machineId, props.tab.path, () => props.settings.showHidden);
  const parentFolder = createMemo(() => {
    const path = model.root().replace(/[\\/]+$/, "");
    const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    if (separator < 0) return null;
    const parent = path.slice(0, Math.max(1, separator));
    return /^[a-z]:$/i.test(parent) ? parent + path[separator] : parent;
  });
  const [section, setSection] = createSignal<"explorer" | "search">("explorer");
  const [folder, setFolder] = createSignal(props.tab.path ?? "");
  const [showDocument, setShowDocument] = createSignal(false);
  const sidebarError = () => model.missingFolder() && (!view.compact || !showDocument());
  const [preferredWidth, setPreferredWidth] = createSignal<number | null>(null);
  const [gitRoot, setGitRoot] = createSignal<string>();
  const [decorations, setDecorations] = createSignal(new Map<string, string>());
  const [refreshVersion, setRefreshVersion] = createSignal(0);
  const [gitError, setGitError] = createSignal("");
  let container!: HTMLDivElement;
  let uploadInput!: HTMLInputElement;
  let uploadDir = "";
  const treeId = createUniqueId(), documentId = createUniqueId();
  const size = paneWidth(() => container, preferredWidth, 240);
  const uploader = createFileUploader({
    machineId: props.tab.machineId,
    model,
    actions: props.actions,
    enabled: () => props.active && props.online && !model.changingRoot(),
    onUploaded: () => setRefreshVersion(v => v + 1),
  });
  function pickUpload(path: string) {
    uploadDir = path;
    uploadInput.value = "";
    uploadInput.click();
  }
  createEffect(on(model.root, path => setFolder(path)));
  createEffect(on(() => [props.active, props.online] as const, ([active, online]) => model.activate(active && online)));
  createEffect(on(() => props.settings.showHidden, () => model.refresh(), { defer: true }));
  createEffect(() => {
    const active = props.active && props.online, path = model.root(), capable = model.capabilities().gitDiff;
    refreshVersion();
    setGitRoot(undefined); setGitError(""); setDecorations(new Map());
    if (!active || !path || !capable) return;
    const controller = new AbortController();
    const stop = watchFileResource(async () => {
      try {
        const reply = await props.actions.machineRequest(props.tab.machineId, { operation: "git-status", path }, controller.signal);
        if (controller.signal.aborted) return;
        if (reply.operation !== "git-status") throw new Error("Unexpected Git status response");
        setGitRoot(reply.root); setGitError(""); setDecorations(fileTreeStatus(path, reply.entries));
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (/not inside a Git repository|Git is unavailable/i.test(machineError(failure))) {
          setGitRoot(undefined); setDecorations(new Map()); setGitError("");
        } else setGitError(`Git diff is unavailable: ${machineError(failure)}`);
      }
    }, true);
    onCleanup(() => { stop(); controller.abort(); });
  });
  onCleanup(() => { uploader.dispose(); model.dispose(); });
  function openFile(path: string, line?: number, column?: number) {
    setShowDocument(true); void model.open(path, line, column);
  }
  async function changeRoot(path: string) {
    if (await model.changeRoot(path)) { setShowDocument(false); setSection("explorer"); }
  }
  async function navigate(direction: -1 | 1) {
    if (await model.navigateRoot(direction)) { setShowDocument(false); setSection("explorer"); }
  }
  return <section class="machine-files vscode-files" aria-label="File browser" data-compact={view.compact} data-document={showDocument()}>
    <form class="file-workspace-toolbar" onSubmit={event => {
      event.preventDefault(); void changeRoot(folder());
    }}>
      <div class="file-navigation-actions">
        <Button type="button" class="button icon-button" aria-label="Back folder" disabled={!props.online || !model.canBack() || model.changingRoot()}
          onClick={() => void navigate(-1)}><Icon name="back" /></Button>
        <Button type="button" class="button icon-button" aria-label="Forward folder" disabled={!props.online || !model.canForward() || model.changingRoot()}
          onClick={() => void navigate(1)}><Icon name="forward" /></Button>
        <Button type="button" class="button icon-button" aria-label="Parent folder" disabled={!props.online || !parentFolder() || model.changingRoot()}
          onClick={() => { const next = parentFolder(); if (next) void changeRoot(next); }}><Icon name="arrow-up" /></Button>
        <Button type="button" class="button icon-button" aria-label="Refresh files" disabled={!props.online}
          aria-busy={Boolean(model.branches().get(model.root())?.busy)}
          onClick={() => { model.refresh(); setRefreshVersion(v => v + 1); }}><Icon name="refresh" /></Button>
        <Button type="button" class="button icon-button" aria-label="Home folder" disabled={!props.online || model.changingRoot()}
          onClick={() => void changeRoot(props.tab.homePath ?? props.tab.path ?? "")}><Icon name="home" /></Button>
        <Button type="button" class="button icon-button" aria-label="Search files" aria-pressed={section() === "search"}
          onClick={() => { setSection(section() === "search" ? "explorer" : "search"); setShowDocument(false); }}><Icon name="search" /></Button>
      </div>
      <input class="file-path-input" aria-label="Workspace folder" value={folder()} maxlength="4096"
        spellcheck={false} autocomplete="off" disabled={!props.online || model.changingRoot()}
        onInput={event => setFolder(event.currentTarget.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); setFolder(model.root()); } }} />
    </form>
    <Show when={!props.online}><p class="file-pane-note" role="status">Machine is offline.</p></Show>
    <Show when={model.error() && !sidebarError()}><p class="file-pane-note" role="alert">{model.error()}</p></Show>
    <Show when={gitError()}><p class="file-pane-note" role="alert">{gitError()}</p></Show>
    <FileUploadBar uploader={uploader} />
    <div ref={container} class="file-workspace-body" style={{ "--explorer-width": `${size.width()}px` }}
      data-dragging={uploader.dragging() ? "true" : undefined}
      onDragOver={uploader.onDragOver} onDragLeave={uploader.onDragLeave} onDrop={uploader.onDrop}>
      <input ref={uploadInput} type="file" multiple class="visually-hidden" tabIndex={-1} aria-label="Upload files"
        onChange={event => {
          const files = event.currentTarget.files;
          if (files?.length) uploader.uploadFiles(uploadDir || model.root(), files);
          event.currentTarget.value = "";
        }} />
      <aside id={treeId} class="file-explorer-pane" aria-label="Explorer sidebar">
        <div class="file-tree-pane" hidden={section() !== "explorer"}><FileTree model={model}
          active={props.active && props.online && section() === "explorer" && (!view.compact || !showDocument())}
          openFile={path => openFile(path)} setRoot={path => void changeRoot(path)}
          uploadTo={pickUpload} createFolder={path => uploader.openNewFolder(path)}
          dropTarget={uploader.dropTarget()} status={path => decorations().get(path)} />
          <Show when={model.activePath() !== model.root() && model.branches().get(model.activePath())?.error}>{message => <p class="file-pane-note" role="alert">{message()}</p>}</Show>
        </div>
        <div class="file-search-container" hidden={section() !== "search"}><FileSearch model={model} openFile={openFile} /></div>
        <Show when={sidebarError()}><div class="file-tree-error file-sidebar-centered" role="alert">{model.error()}</div></Show>
        <PaneResize label="Resize file tree" controls={`${treeId} ${documentId}`} width={size.width()} min={size.min} max={size.max()}
          preferred={preferredWidth()} change={setPreferredWidth} disabled={view.compact || !props.active} />
      </aside>
      <div id={documentId} class="file-preview-pane"><FilePreview model={model} machineId={props.tab.machineId} actions={props.actions}
        active={props.active && props.online && (!view.compact || showDocument())} gitRoot={gitRoot()} back={() => setShowDocument(false)} /></div>
      <FileUploadOverlay uploader={uploader} />
    </div>
  </section>;
}
