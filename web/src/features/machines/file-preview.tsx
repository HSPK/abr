import { Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import { machineError, type MachineActions } from "./types.ts";
import { fileLanguage, fileLineCount, fileSize } from "./file-model.ts";
import { renderStaticPreview } from "./static-preview.ts";
import type { FileWorkspace } from "./file-workspace.ts";
import type { createSourceView } from "./source-view.ts";
import { FileDiff } from "./file-diff.tsx";
import { FileVideo } from "./file-video.tsx";
import { watchFileResource } from "./file-refresh.ts";
import { loadSourceView } from "./source-runtime.ts";

export function FilePreview(props: {
  model: FileWorkspace; machineId: string; actions: MachineActions; active: boolean; back(): void;
  fileScope?: JSX.Element; sessionFooterHost?: HTMLElement; findHost?: HTMLElement; refreshed?(): void; gitRoot?: string;
}) {
  let sourceHost!: HTMLDivElement, frame!: HTMLIFrameElement;
  let editor: ReturnType<typeof createSourceView> | undefined, disposed = false, renderVersion = 0;
  let controller: AbortController | undefined;
  const [mode, setMode] = createSignal<"source" | "preview" | "diff">("source");
  const [needsFrame, setNeedsFrame] = createSignal(false);
  const [frameReady, setFrameReady] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [visible, setVisible] = createSignal(!document.hidden);
  const [diffFind, setDiffFind] = createSignal<() => void>();
  const file = props.model.document;
  const previewFile = createMemo(file, undefined, { equals: (a, b) => a === b ||
    Boolean(a && b && !a.binary && !b.binary && a.path === b.path && a.content === b.content) });
  const openingName = () => props.model.openingPath().split(/[\\/]/).at(-1) || "file";
  const previewable = () => /\.(?:html?|md|markdown|png|jpe?g|gif|webp|svg|ico)$/i.test(file()?.path ?? "");
  const video = () => file()?.videoUrl;
  const canDiff = () => Boolean(props.gitRoot && props.model.capabilities().gitDiff);
  const lineCount = () => fileLineCount(file()?.content ?? "");
  createEffect(() => { if (mode() === "diff" && !canDiff()) setMode("source"); });
  let renderedPath = "";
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
    if (current?.videoUrl) setMode("preview");
    else if (current?.targetLine && (current.targetLine !== previous?.targetLine || current.column !== previous?.column)) setMode("source");
    else if (current?.path !== previous?.path && mode() !== "diff") setMode(current && previewable() && !current.targetLine ? "preview" : "source");
    if (current?.path !== previous?.path) setNotice("");
  }));
  createEffect(on(mode, () => setNotice("")));
  createEffect(() => { if (props.active && visible() && mode() === "preview" && file() && !video()) setNeedsFrame(true); });
  createEffect(() => {
    const selectedMode = mode(), current = selectedMode === "preview" ? previewFile() : file();
    const ready = frameReady(), active = props.active && visible(), dark = view.theme === "dark", root = props.model.root();
    controller?.abort(); controller = new AbortController();
    const version = ++renderVersion, signal = controller.signal;
    if (!current || current.videoUrl || !active) { setBusy(false); return; }
    setBusy(true);
    void (async () => {
      try {
        if (selectedMode === "source" && !current.binary) {
          const runtime = await loadSourceView();
          if (disposed || version !== renderVersion) return;
          editor ??= runtime.createSourceView(sourceHost);
          editor.update(current);
          setNotice("");
        } else if (selectedMode === "preview" && ready) {
          const sameFile = renderedPath === current.path;
          const message = await renderStaticPreview(frame, current, { root, machineId: props.machineId, actions: props.actions,
            capabilities: props.model.capabilities(), dark, signal, preserveScroll: sameFile });
          if (version === renderVersion) {
            renderedPath = current.path;
            setNotice(message);
          }
        }
      } catch (error) { if (!disposed && version === renderVersion && !signal.aborted) setNotice(machineError(error)); }
      finally { if (version === renderVersion) setBusy(false); }
    })();
  });
  onCleanup(() => { disposed = true; renderVersion++; controller?.abort(); editor?.destroy(); });
  const findButton = () => <Show when={props.active && (mode() === "source" && !file()?.binary || mode() === "diff" && diffFind())}>
    <Button type="button" class="button icon-button" aria-label="Find in file" aria-keyshortcuts="Control+f Meta+f"
      disabled={busy() || props.model.opening() || mode() === "source" && !editor}
      onClick={() => mode() === "diff" ? diffFind()?.() : editor?.find()}><Icon name="search" /></Button>
  </Show>;
  const hasSelection = () => Boolean(file() || props.model.fileProblem());
  const footer = () => <Show when={hasSelection() || props.sessionFooterHost}><footer class="file-document-footer">
    {props.fileScope}
    <Show when={hasSelection()}>
      <Button class="button icon-button file-explorer-back" aria-label="Back to files" onClick={props.back}><Icon name="back" /></Button>
    </Show>
    <Show when={file()}>{current => <>
      <Show when={!props.sessionFooterHost}><div class="file-document-info"><span class="file-document-name" role={props.model.opening() ? "status" : undefined} title={props.model.openingPath() || current().path}>
        {props.model.opening() ? `Opening ${openingName()}…` : current().path.split(/[\\/]/).at(-1)}
      </span>
      <span class="file-document-meta" title={fileSize(current().size)}>
        <Show when={!current().binary} fallback={`${fileSize(current().size)} · `}>
          {current().startLine > 1 ? `Lines ${current().startLine}–${current().startLine + lineCount() - 1}`
            : `${lineCount().toLocaleString()}${current().truncated ? "+" : ""} lines`} ·{" "}
        </Show>{fileLanguage(current().path, current().binary)}
      </span></div></Show>
      <div class="file-preview-actions">
        {props.findHost ? <Portal mount={props.findHost}>{findButton()}</Portal> : findButton()}
        <Show when={!video() && (previewable() || canDiff())}><div class="file-preview-modes" role="group" aria-label="File display mode">
          <Button class="button text-button" aria-pressed={mode() === "source"} onClick={() => setMode("source")}>Source</Button>
          <Show when={previewable()}><Button class="button text-button" aria-pressed={mode() === "preview"} onClick={() => setMode("preview")}>Preview</Button></Show>
          <Show when={canDiff()}><Button class="button text-button" aria-pressed={mode() === "diff"} onClick={() => setMode("diff")}>Diff</Button></Show>
        </div></Show>
      </div>
    </>}</Show>
    <Show when={hasSelection() && !props.sessionFooterHost}><Button class="button icon-button file-preview-close" aria-label="Close file preview"
      onClick={() => { props.model.clearFile(); props.back(); }}><Icon name="close" /></Button></Show>
  </footer></Show>;
  return <section class="file-document" aria-label="File preview" aria-busy={Boolean(props.model.opening() || busy())} data-open={hasSelection() || props.model.opening()} data-loading={props.model.opening()}>
    <Show when={props.model.opening() && file()}>
      <LoadingPlaceholder variant="overlay" class="file-document-progress" label={`Opening ${openingName()}`} />
    </Show>
    <Show when={file()} fallback={
      <div class="file-document-empty">
        <Show when={props.model.fileProblem()} fallback={
          <Show when={props.model.opening()} fallback={<span role="status">Select a file</span>}>
            <LoadingPlaceholder variant="overlay" label={`Opening ${openingName()}`} />
          </Show>
        }>
          {problem => <span role="alert">{problem().message}</span>}
        </Show>
      </div>
    }>{current => <>
      <Show when={props.model.fileProblem()}>{problem => <p class="file-pane-note" role="alert">{problem().message}</p>}</Show>
      <Show when={notice()}><p class="file-pane-note" role="status">{notice()}</p></Show>
      <Show when={current().binary && mode() === "source"}><p class="file-pane-note">Binary file. Source view is unavailable.</p></Show>
    </>}</Show>
    <div ref={sourceHost} class="file-source-view" hidden={!file() || mode() !== "source" || file()?.binary} aria-busy={busy()} />
    <Show when={needsFrame()}><iframe ref={frame} class="file-html-preview" title="Rendered file preview" src="/file-preview-surface" sandbox="allow-same-origin"
      hidden={!file() || video() !== undefined || mode() !== "preview"} onLoad={() => setFrameReady(true)} /></Show>
    <Show when={props.active && visible() && mode() === "preview" && video()} keyed>{url =>
      <FileVideo url={url} download={() => { const current = file(); if (current) void props.model.download(current.path); }} />
    }</Show>
    <Show when={mode() === "diff" && props.gitRoot}>{root =>
      <Show when={file()}>{current => <FileDiff path={current().path} root={root()} machineId={props.machineId}
        actions={props.actions} active={props.active && visible()} setFind={action => setDiffFind(() => action)} />}</Show>
    }</Show>
    {props.sessionFooterHost ? <Portal mount={props.sessionFooterHost}>{footer()}</Portal> : footer()}
  </section>;
}
