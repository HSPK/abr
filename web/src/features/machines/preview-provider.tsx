import { Show, createEffect, createSignal, onCleanup, type Component } from "solid-js";
import { Dynamic } from "solid-js/web";
import { view } from "../../app/state.ts";
import { FileMedia } from "./file-video.tsx";
import { ArchivePreview } from "./archive-preview.tsx";
import { DocumentPreview } from "./rich-document.tsx";
import { RasterPreview } from "./raster-preview.tsx";
import type { FileWorkspace, OpenFile } from "./file-workspace.ts";
import type { PreviewFormat, PreviewProvider } from "./preview-format.ts";
import { renderStaticPreview } from "./static-preview.ts";
import { InteractivePreview } from "./interactive-preview.tsx";
import { htmlPreview } from "../settings/html-preview.tsx";
import { previewSource } from "./preview-bytes.ts";
import { machineError, type MachineActions } from "./types.ts";
import { TablePreview } from "./table-preview.tsx";
import { JsonPreview } from "./json-preview.tsx";
import { PdfPreview } from "./pdf-preview.tsx";
import "./document-preview.css";

export interface PreviewProps {
  active: boolean;
  file: OpenFile;
  format: PreviewFormat;
  model: FileWorkspace;
  machineId: string;
  actions: MachineActions;
  notice(message: string): void;
  setLoading(loading: boolean): void;
}

function StaticPreview(props: PreviewProps) {
  let frame!: HTMLIFrameElement;
  const [ready, setReady] = createSignal(false);
  const { source, complete } = previewSource(props);
  let rendered = false;
  props.setLoading(true);
  createEffect(() => {
    const file = source();
    if (!ready() || !file) return;
    const controller = new AbortController(), signal = controller.signal;
    onCleanup(() => controller.abort());
    void renderStaticPreview(frame, file, {
      format: props.format, actions: props.actions, machineId: props.machineId, root: props.model.root(),
      capabilities: props.model.capabilities(), dark: view.theme === "dark", signal, preserveScroll: rendered,
    }).then(message => {
      if (!signal.aborted) { complete(); props.notice(message); }
    }).catch(error => { if (!signal.aborted) props.notice(machineError(error)); })
      .finally(() => { if (!signal.aborted) { rendered = true; props.setLoading(false); } });
  });
  return <iframe ref={frame} class="file-html-preview" title="Rendered file preview" src="/file-preview-surface"
    sandbox="allow-same-origin" onLoad={() => setReady(true)} />;
}

const providers: Record<PreviewProvider, Component<PreviewProps>> = {
  static: props => <Show when={props.format === "html" && htmlPreview().enabled} fallback={<StaticPreview {...props} />}>
    <InteractivePreview {...props} />
  </Show>,
  archive: ArchivePreview,
  document: DocumentPreview,
  raster: RasterPreview,
  media: props => <Show when={props.file.mediaUrl} keyed>{url =>
    <FileMedia url={url} active={props.active} audio={props.format === "audio"} download={() => void props.model.download(props.file.path)} />
  }</Show>,
  table: TablePreview,
  json: JsonPreview,
  pdf: PdfPreview,
};

export function RegisteredPreview(props: PreviewProps & { provider: PreviewProvider }) {
  onCleanup(() => props.setLoading(false));
  return <Dynamic component={providers[props.provider]} {...props} />;
}
