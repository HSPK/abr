import { Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { machineError, type MachineActions } from "./types.ts";
import { fileLanguage, fileLineCount, fileSize } from "./file-model.ts";
import { previewFormat } from "./preview-format.ts";
import { RegisteredPreview } from "./preview-provider.tsx";
import type { FileWorkspace } from "./file-workspace.ts";
import type { createSourceView } from "./source-view.ts";
import { FileDiff } from "./file-diff.tsx";
import { FilePaneNote } from "./file-pane-note.tsx";
import { FileViewSwitch } from "./file-toolbar.tsx";
import { watchFileResource } from "./file-refresh.ts";
import { loadSourceView } from "./source-runtime.ts";

export function FilePreview(props: {
  model: FileWorkspace; machineId: string; actions: MachineActions; active: boolean; back(): void;
  fileScope?: JSX.Element; sessionFooterHost?: HTMLElement; findHost?: HTMLElement; refreshed?(): void; gitRoot?: string;
}) {
  let sourceHost!: HTMLDivElement;
  let editor: ReturnType<typeof createSourceView> | undefined, disposed = false, renderVersion = 0;
  const [mode, setMode] = createSignal<"source" | "preview" | "diff">("source");
  const [notice, setNotice] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [previewBusy, setPreviewBusy] = createSignal(false);
  const [visible, setVisible] = createSignal(!document.hidden);
  const [diffFind, setDiffFind] = createSignal<() => void>();
  const file = props.model.document;
  const previewFile = createMemo(file, undefined, { equals: (a, b) => {
    if (a === b) return true;
    if (!a || !b || a.path !== b.path || a.binary !== b.binary || a.size !== b.size) return false;
    if (a.binary) return !!a.revision && a.revision === b.revision && a.mediaUrl === b.mediaUrl;
    return a.content === b.content && a.truncated === b.truncated && a.startLine === b.startLine &&
      (!a.truncated || a.revision === b.revision);
  } });
  const openingName = () => props.model.openingPath().split(/[\\/]/).at(-1) || "file";
  const format = createMemo(() => previewFormat(file()?.path ?? ""));
  const previewActive = () => props.active && visible() && mode() === "preview";
  const loading = () => props.model.opening() || busy() || (previewActive() && previewBusy());
  const mountedPreview = createMemo<string | undefined>(previous => {
    const path = previewFile()?.path;
    return format() && (previewActive() || previous === path) ? path : undefined;
  });
  const canDiff = () => Boolean(props.gitRoot && props.model.capabilities().gitDiff);
  const nextMode = () => {
    if (mode() === "source" && canDiff()) return "diff";
    if (mode() !== "preview" && format()) return "preview";
    return "source";
  };
  const lineCount = () => fileLineCount(file()?.content ?? "");
  createEffect(() => { if (mode() === "diff" && !canDiff()) setMode("source"); });
  createEffect(on(() => props.active, active => {
    if (!active) return;
    setVisible(!document.hidden);
    const visibilityChanged = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibilityChanged);
    onCleanup(() => document.removeEventListener("visibilitychange", visibilityChanged));
  }));
  let lastWatched: string | undefined;
  const watchedPath = createMemo(() => props.active && visible() && (mode() !== "diff" || !file()) && (file()?.path ?? props.model.fileProblem()?.path));
  createEffect(on(watchedPath, path => {
    if (!path) return;
    const stop = watchFileResource(async () => {
      const changed = await props.model.refreshFile();
      if (changed && !disposed && props.active) props.refreshed?.();
      return changed;
    }, path === lastWatched);
    lastWatched = path;
    onCleanup(() => { stop(); props.model.cancelFileRefresh(); });
  }));
  createEffect(on(file, (current, previous) => {
    if (format()?.stream) setMode("preview");
    else if (current?.targetLine && (current.path !== previous?.path || current.targetLine !== previous?.targetLine || current.column !== previous?.column)) setMode("source");
    else if (current?.path !== previous?.path && mode() !== "diff") setMode(format() && !current?.targetLine ? "preview" : "source");
    if (current?.path !== previous?.path) setNotice("");
  }));
  createEffect(on(mode, () => setNotice("")));
  createEffect(() => {
    const current = file(), version = ++renderVersion;
    if (!current || current.binary || mode() !== "source" || !props.active || !visible()) { setBusy(false); return; }
    setBusy(true);
    void loadSourceView().then(runtime => {
      if (disposed || version !== renderVersion) return;
      editor ??= runtime.createSourceView(sourceHost);
      editor.update(current);
      setNotice("");
    }).catch(error => { if (version === renderVersion) setNotice(machineError(error)); })
      .finally(() => { if (version === renderVersion) setBusy(false); });
  });
  onCleanup(() => { disposed = true; renderVersion++; editor?.destroy(); });
  const findButton = () => <Show when={props.active && (mode() === "source" && !file()?.binary || mode() === "diff" && diffFind())}>
    <Button type="button" class="button icon-button file-find-toggle" aria-label="Find in file" aria-keyshortcuts="Control+f Meta+f"
      disabled={busy() || props.model.opening() || mode() === "source" && !editor}
      onClick={() => mode() === "diff" ? diffFind()?.() : editor?.find()}><Icon name="search" /></Button>
  </Show>;
  const hasSelection = () => Boolean(file() || props.model.fileProblem());
  const footer = () => <Show when={hasSelection() || props.sessionFooterHost}><footer class="file-document-footer">
    {props.fileScope}
    <Show when={file() && props.active && !format()?.stream && nextMode() !== mode()}>
      <FileViewSwitch current={mode()} next={nextMode()} onClick={() => setMode(nextMode())} />
    </Show>
    <Show when={hasSelection()}>
      <Button class="button icon-button file-explorer-back" aria-label="Back to files" onClick={props.back}><Icon name="back" /></Button>
    </Show>
    <Show when={file()}>{current => <>
      <Show when={!props.sessionFooterHost}><div class="file-document-info"><span class="file-document-name" title={props.model.openingPath() || current().path}>
        {props.model.opening() ? openingName() : current().path.split(/[\\/]/).at(-1)}
      </span>
      <span class="file-document-meta" hidden={props.model.opening()} title={fileSize(current().size)}>
        <Show when={!current().binary} fallback={`${fileSize(current().size)} · `}>
          {current().startLine > 1 ? `Lines ${current().startLine}–${current().startLine + lineCount() - 1}`
            : `${lineCount().toLocaleString()}${current().truncated ? "+" : ""} lines`} ·{" "}
        </Show>{fileLanguage(current().path, current().binary)}
      </span></div></Show>
      {props.findHost ? <Portal mount={props.findHost}>{findButton()}</Portal> : findButton()}
    </>}</Show>
    <Show when={hasSelection() && !props.sessionFooterHost}><Button class="button icon-button file-preview-close" aria-label="Close file preview"
      onClick={() => { props.model.clearFile(); props.back(); }}><Icon name="close" /></Button></Show>
  </footer></Show>;
  return <section class="file-document" aria-label="File preview" aria-busy={loading()} data-open={hasSelection() || props.model.opening()} data-loading={loading()}>
    <Show when={loading()}>
      <LoadingPlaceholder class="file-document-progress" label={props.model.opening() ? `Opening ${openingName()}` : "Loading file preview"} />
    </Show>
    <Show when={file()} fallback={
      <div class="file-document-empty">
        <Show when={props.model.fileProblem()} fallback={
          <Show when={!props.model.opening()}><span role="status">Select a file</span></Show>
        }>
          {problem => <span role="alert">{problem().message}</span>}
        </Show>
      </div>
    }>{current => <>
      <Show when={props.model.fileProblem()}>{problem => <FilePaneNote role="alert">{problem().message}</FilePaneNote>}</Show>
      <Show when={notice()}><FilePaneNote role="status">{notice()}</FilePaneNote></Show>
      <Show when={current().binary && mode() === "source"}><FilePaneNote>Binary file. Source view is unavailable.</FilePaneNote></Show>
    </>}</Show>
    <div ref={sourceHost} class="file-source-view" hidden={!file() || mode() !== "source" || file()?.binary} aria-busy={busy()} />
    <Show when={mountedPreview()} keyed>{_path =>
      <div class="registered-preview" hidden={mode() !== "preview"}>
        <RegisteredPreview provider={format()!.provider} format={format()!.key} file={previewFile()!}
          active={previewActive()} machineId={props.machineId} actions={props.actions} model={props.model} notice={setNotice}
          setLoading={setPreviewBusy} />
      </div>
    }</Show>
    <Show when={mode() === "diff" && props.gitRoot}>{root =>
      <Show when={file()}>{current => <FileDiff path={current().path} root={root()} machineId={props.machineId}
        actions={props.actions} active={props.active && visible()} setFind={action => setDiffFind(() => action)} />}</Show>
    }</Show>
    {props.sessionFooterHost ? <Portal mount={props.sessionFooterHost}>{footer()}</Portal> : footer()}
  </section>;
}
