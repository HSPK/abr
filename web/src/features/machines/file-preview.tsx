import { Show, createEffect, createSignal, on, onCleanup, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { view } from "../../app/state.ts";
import { machineError, type MachineActions } from "./types.ts";
import { fileSize } from "./file-model.ts";
import { renderStaticPreview } from "./static-preview.ts";
import type { FileWorkspace } from "./file-workspace.ts";
import type { createSourceView } from "./source-view.ts";

export function FilePreview(props: {
  model: FileWorkspace; machineId: string; actions: MachineActions; active: boolean; back(): void;
  footerLeading?: JSX.Element; footerHost?: HTMLElement;
}) {
  let sourceHost!: HTMLDivElement, frame!: HTMLIFrameElement;
  let editor: ReturnType<typeof createSourceView> | undefined, disposed = false, renderVersion = 0;
  let controller: AbortController | undefined;
  const [mode, setMode] = createSignal<"source" | "preview">("source");
  const [frameReady, setFrameReady] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const file = props.model.document;
  const openingName = () => props.model.openingPath().split(/[\\/]/).at(-1) || "file";
  const previewable = () => /\.(?:html?|md|markdown|png|jpe?g|gif|webp|svg|ico)$/i.test(file()?.path ?? "");
  createEffect(on(file, (current, previous) => {
    if (current?.targetLine && (current.targetLine !== previous?.targetLine || current.column !== previous?.column)) setMode("source");
    else if (current?.path !== previous?.path) setMode(current && previewable() && !current.targetLine ? "preview" : "source");
    setNotice("");
  }));
  createEffect(() => {
    const current = file(), selectedMode = mode(), ready = frameReady(), active = props.active, dark = view.theme === "dark", root = props.model.root();
    controller?.abort(); controller = new AbortController();
    const version = ++renderVersion, signal = controller.signal;
    if (!current || !active) { setBusy(false); return; }
    setNotice(""); setBusy(true);
    void (async () => {
      try {
        if (selectedMode === "source" && !current.binary) {
          const runtime = await import("./source-view.ts");
          if (disposed || version !== renderVersion) return;
          editor ??= runtime.createSourceView(sourceHost);
          editor.update(current);
        } else if (selectedMode === "preview" && ready) {
          frame.contentDocument?.body.replaceChildren();
          const message = await renderStaticPreview(frame, current, { root, machineId: props.machineId, actions: props.actions,
            assets: props.model.capabilities().assets, dark, signal });
          if (version === renderVersion) setNotice(message);
        }
      } catch (error) { if (!disposed && version === renderVersion && !signal.aborted) setNotice(machineError(error)); }
      finally { if (version === renderVersion) setBusy(false); }
    })();
  });
  onCleanup(() => { disposed = true; renderVersion++; controller?.abort(); editor?.destroy(); });
  const footer = () => <Show when={file() || props.footerLeading}><footer class="file-document-footer">
    {props.footerLeading}
    <Show when={file()}>{current => <>
      <Button class="button icon-button file-explorer-back" aria-label="Back to files" onClick={props.back}><Icon name="back" /></Button>
      <span class="file-document-name" role={props.model.opening() ? "status" : undefined} title={props.model.openingPath() || current().path}>
        {props.model.opening() ? `Opening ${openingName()}…` : current().path.split(/[\\/]/).at(-1)}
      </span>
      <span class="file-document-meta">{fileSize(current().size)} · Read-only{mode() === "preview" ? " · Static preview" : ""}
        {current().truncated ? ` · Bounded preview${current().startLine > 1 ? ` from line ${current().startLine}` : ""}` : ""}</span>
      <Show when={previewable()}><div class="file-preview-modes" role="group" aria-label="File display mode">
        <Button class="button text-button" aria-pressed={mode() === "source"} onClick={() => setMode("source")}>Source</Button>
        <Button class="button text-button" aria-pressed={mode() === "preview"} onClick={() => setMode("preview")}>Preview</Button>
      </div></Show>
      <Button class="button icon-button file-refresh-button" aria-label="Reload file" aria-busy={props.model.opening()} disabled={props.model.opening()}
        onClick={() => void props.model.open(current().path, current().targetLine, current().column)}><Icon name="refresh" /></Button>
      <Button class="button icon-button" aria-label="Close file preview" onClick={() => { props.model.clearFile(); props.back(); }}><Icon name="close" /></Button>
    </>}</Show>
  </footer></Show>;
  return <section class="file-document" aria-label="File preview" aria-busy={Boolean(props.model.opening() || busy())} data-open={Boolean(file() || props.model.opening())} data-loading={Boolean(props.model.opening() || busy())}>
    <Show when={props.model.opening() && file()}><div class="file-document-progress" aria-hidden="true" /></Show>
    <Show when={file()} fallback={
      <div class="file-document-empty">
        <Show when={props.model.opening()} fallback={<span role="status">Select a file</span>}>
          <LoadingPlaceholder variant="overlay" label={`Opening ${openingName()}`} />
        </Show>
      </div>
    }>{current => <>
      <Show when={notice()}><p class="file-pane-note" role="status">{notice()}</p></Show>
      <Show when={current().binary && mode() === "source"}><p class="file-pane-note">Binary file. Source view is unavailable.</p></Show>
    </>}</Show>
    <div ref={sourceHost} class="file-source-view" hidden={!file() || mode() !== "source" || file()?.binary} aria-busy={busy()} />
    <iframe ref={frame} class="file-html-preview" title="Rendered file preview" src="/file-preview-surface" sandbox="allow-same-origin"
      hidden={!file() || mode() !== "preview"} onLoad={() => setFrameReady(true)} />
    {props.footerHost ? <Portal mount={props.footerHost}>{footer()}</Portal> : footer()}
  </section>;
}
