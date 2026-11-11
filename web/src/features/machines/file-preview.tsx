import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import { Button, Icon } from "../../components/index.tsx";
import { view } from "../../app/state.ts";
import { machineError, type MachineActions } from "./types.ts";
import { fileSize } from "./file-model.ts";
import { renderStaticPreview } from "./static-preview.ts";
import type { FileWorkspace } from "./file-workspace.ts";
import type { createSourceView } from "./source-view.ts";

export function FilePreview(props: { model: FileWorkspace; machineId: string; actions: MachineActions; active: boolean; back(): void }) {
  let sourceHost!: HTMLDivElement, frame!: HTMLIFrameElement;
  let editor: ReturnType<typeof createSourceView> | undefined, disposed = false, renderVersion = 0;
  let controller: AbortController | undefined;
  const [mode, setMode] = createSignal<"source" | "preview">("source");
  const [frameReady, setFrameReady] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const file = props.model.document;
  const previewable = () => /\.(?:html?|md|markdown|png|jpe?g|gif|webp|svg|ico)$/i.test(file()?.path ?? "");
  createEffect(() => {
    const current = file();
    setMode(current && previewable() && !current.targetLine ? "preview" : "source");
    setNotice("");
  });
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
  return <section class="file-document" aria-label="File preview" data-open={Boolean(file() || props.model.opening())}>
    <Show when={file()} fallback={<div class="file-document-empty" role="status">{props.model.opening() ? "Opening file…" : "Select a file"}</div>}>{current => <>
      <header class="file-document-heading">
        <Button class="button icon-button file-explorer-back" aria-label="Back to files" onClick={props.back}><Icon name="back" /></Button>
        <span class="file-document-name" title={current().path}>{current().path.split(/[\\/]/).at(-1)}</span>
        <Show when={previewable()}><div class="file-preview-modes" role="group" aria-label="File display mode">
          <Button class="button text-button" aria-pressed={mode() === "source"} onClick={() => setMode("source")}>Source</Button>
          <Button class="button text-button" aria-pressed={mode() === "preview"} onClick={() => setMode("preview")}>Preview</Button>
        </div></Show>
        <Button class="button icon-button" aria-label="Reload file" onClick={() => void props.model.open(current().path, current().targetLine, current().column)}><Icon name="refresh" /></Button>
        <Button class="button icon-button" aria-label="Close file preview" onClick={() => { props.model.clearFile(); props.back(); }}><Icon name="close" /></Button>
      </header>
      <Show when={notice()}><p class="file-pane-note" role="status">{notice()}</p></Show>
      <Show when={current().binary && mode() === "source"}><p class="file-pane-note">Binary file. Source view is unavailable.</p></Show>
    </>}</Show>
    <div ref={sourceHost} class="file-source-view" hidden={!file() || mode() !== "source" || file()?.binary} aria-busy={busy()} />
    <iframe ref={frame} class="file-html-preview" title="Rendered file preview" src="/file-preview-surface" sandbox="allow-same-origin"
      hidden={!file() || mode() !== "preview"} onLoad={() => setFrameReady(true)} />
    <Show when={file()}>{current => <footer class="file-document-footer">
      <span>{fileSize(current().size)} · Read-only{mode() === "preview" ? " · Static preview" : ""}</span>
      <Show when={current().truncated}><span>Bounded preview{current().startLine > 1 ? ` · from line ${current().startLine}` : ""}</span></Show>
    </footer>}</Show>
  </section>;
}
