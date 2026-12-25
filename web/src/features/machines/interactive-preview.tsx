import { createEffect, createSignal, onCleanup } from "solid-js";
import { htmlPreview } from "../settings/html-preview.tsx";
import { fileName, relativeFilePath } from "./file-model.ts";
import { previewResponse } from "./preview-bytes.ts";
import type { PreviewProps } from "./preview-provider.tsx";
import { previewAssets } from "./static-preview.ts";
import { machineError } from "./types.ts";

const unavailable = "Some HTML preview resources are unavailable, blocked or over the preview limit.";

export function InteractivePreview(props: PreviewProps) {
  const [frame, setFrame] = createSignal<HTMLIFrameElement>();
  createEffect(() => {
    if (!props.active) return;
    const { file, actions, machineId, model } = props;
    const { origins } = htmlPreview();
    const controller = new AbortController(), { signal } = controller;
    const element = document.createElement("iframe");
    element.title = "Rendered file preview";
    element.className = "file-html-preview";
    element.sandbox.add("allow-scripts");
    element.referrerPolicy = "no-referrer";
    element.setAttribute("credentialless", "");
    const folderEnd = file.path.length - fileName(file.path).length - 1;
    const root = file.path.slice(0, Math.max(/^[a-z]:[\\/]/i.test(file.path) ? 3 : 1, folderEnd));
    const assets = previewAssets({ root, machineId, actions, signal, capabilities: model.capabilities() }, origins);
    let port: MessagePort | undefined;
    let requests = 0, cssBytes = 0;
    props.setLoading(true);
    props.notice("");
    const timeout = setTimeout(() => fail("HTML preview timed out. Reopen the file."), 20000);
    function fail(message: string) {
      if (signal.aborted) return;
      controller.abort();
      port?.close();
      clearTimeout(timeout);
      setFrame(undefined);
      props.setLoading(false);
      props.notice(message);
    }
    async function resource(data: { kind: string; value: string }) {
      if (++requests > 256 || typeof data.value !== "string") return;
      if (data.kind === "css") {
        if ((cssBytes += data.value.length) > 1024 * 1024) return;
        return assets.css(data.value, file.path);
      }
      if (data.kind !== "asset" || data.value.length > 4096) return;
      const item = await assets.asset(file.path, data.value);
      if (!item) return;
      if (item.mime === "text/css") return { mime: item.mime, css: await assets.css(assets.text(item), item.path) };
      return { mime: item.mime, data: item.data };
    }
    async function receive({ data }: MessageEvent) {
      if (signal.aborted || !data) return;
      if (data.kind === "error") return fail("Could not render interactive HTML. Use Source or disable interactive previews.");
      if (data.kind === "ready") {
        clearTimeout(timeout);
        props.setLoading(false);
        if (data.blocked || assets.omitted()) props.notice(unavailable);
        return;
      }
      if (!Number.isSafeInteger(data.id)) return;
      const result = await resource(data).catch(() => undefined);
      if (signal.aborted) return;
      if (result === undefined) props.notice(unavailable);
      port?.postMessage({ id: data.id, result });
    }
    async function readHtml() {
      if (!file.truncated) return file.content;
      // The initial text window can arrive before revision tracking is negotiated.
      const item = await actions.machineRequest(machineId, {
        operation: "file-serve", cwd: root, root, path: file.path, revision: file.revision, offset: 0, length: 0,
      }, signal);
      if (item.operation !== "file-serve" || item.path !== file.path || item.root !== root || item.size !== file.size ||
        file.revision && item.revision !== file.revision) throw new Error("File changed during preview");
      const response = await previewResponse(machineId, item, signal);
      return new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
    }
    async function start(event: MessageEvent) {
      if (port || event.source !== element.contentWindow || event.origin !== "null" ||
        event.data !== "erga-html-preview" || !event.ports[0]) return;
      window.removeEventListener("message", start);
      port = event.ports[0];
      port.onmessage = receive;
      try {
        const html = await readHtml();
        if (!signal.aborted) port.postMessage({ html, origins });
      } catch (error) { fail(machineError(error)); }
    }
    onCleanup(() => {
      controller.abort();
      clearTimeout(timeout);
      port?.close();
      setFrame(undefined);
      props.setLoading(false);
    });
    if (file.binary || file.size > 8 * 1024 * 1024) return fail("Interactive previews require UTF-8 HTML up to 8 MiB.");
    if (!relativeFilePath(model.root(), file.path)) return fail("Open the HTML file within its folder to preview it.");
    window.addEventListener("message", start, { signal });
    element.src = `/interactive-preview-surface?${new URLSearchParams({ origins: origins.join(" ") })}`;
    setFrame(element);
  });
  return <>{frame()}</>;
}
