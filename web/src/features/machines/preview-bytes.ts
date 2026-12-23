import { FILE_SERVE_CHUNK_BYTES } from "../../../../src/protocol/local-report-protocol.ts";
import { binaryBytes } from "../../../../extensions/copilot/image-input.mjs";
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { fileTransferUrl } from "./file-model.ts";
import type { PreviewProps } from "./preview-provider.tsx";

export async function previewResponse(machineId: string, file: { path: string; root: string; revision: string; size: number }, signal: AbortSignal) {
  const response = await fetch(fileTransferUrl(machineId, "download", file), {
    signal, mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
  });
  if (!response.ok || response.headers.get("content-length") !== String(file.size)) {
    await response.body?.cancel();
    throw new Error("Incomplete file transfer");
  }
  return response;
}

export function previewReader({ file, actions, machineId, model }: PreviewProps, signal: AbortSignal) {
  const cwd = model.root() || file.path;
  const transfer = file.transferRoot && file.revision && file.size > FILE_SERVE_CHUNK_BYTES
    ? { path: file.path, revision: file.revision, size: file.size, root: file.transferRoot } : undefined;
  async function read(begin = 0, end = file.size, requestSignal = signal) {
    requestSignal.throwIfAborted();
    if (begin === 0 && end === file.size) {
      if (!file.binary && !file.truncated) return new TextEncoder().encode(file.content);
      if (transfer) {
        const response = await previewResponse(machineId, transfer, requestSignal);
        return new Uint8Array(await response.arrayBuffer());
      }
    }
    if (!file.revision || !Number.isSafeInteger(begin) || !Number.isSafeInteger(end) ||
      begin < 0 || end > file.size || end <= begin) throw new Error("Invalid preview range");
    const result = new Uint8Array(end - begin);
    for (let offset = begin; offset < end; offset += FILE_SERVE_CHUNK_BYTES) {
      const length = Math.min(FILE_SERVE_CHUNK_BYTES, end - offset);
      const item = await actions.machineRequest(machineId, { operation: "file-serve", path: file.path, cwd,
        offset, length, revision: file.revision }, requestSignal);
      requestSignal.throwIfAborted();
      if (item.operation !== "file-serve" || item.path !== file.path || item.revision !== file.revision ||
        item.size !== file.size || item.offset !== offset) throw new Error("File changed during preview");
      const chunk = binaryBytes(atob(item.data));
      if (chunk.length !== length) throw new Error("Incomplete preview");
      result.set(chunk, offset - begin);
    }
    return result;
  }
  read.blob = async () => transfer
    ? (await previewResponse(machineId, transfer, signal)).blob()
    : new Blob([await read()]);
  return read;
}

export function previewTask<T>(url: string, input: object, signal: AbortSignal, transfer: Transferable[] = []) {
  signal.throwIfAborted();
  const worker = new Worker(url, { type: "module" });
  let timer: ReturnType<typeof setTimeout>;
  let abort: () => void;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(new Error("Preview cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(abort, 20_000);
    worker.onerror = () => reject(new Error("Preview worker failed"));
    worker.onmessage = event => event.data == null ? reject(new Error("Unsupported file")) : resolve(event.data);
    worker.postMessage(input, transfer);
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    worker.terminate();
  });
}

// Keep exactly the mounted revision, but cancel an unfinished read when its pane is hidden.
export function previewSource(props: PreviewProps) {
  const [completed, setCompleted] = createSignal<PreviewProps["file"]>();
  const source = createMemo(() => (props.active || completed() === props.file) ? props.file : undefined);
  return { source, complete: () => setCompleted(props.file) };
}

export function loadPreview<T>(props: PreviewProps, limitMiB: number, failure: string,
  parse: (file: PreviewProps["file"], read: ReturnType<typeof previewReader>, signal: AbortSignal) => Promise<T>) {
  const [data, setData] = createSignal<T>();
  const { source, complete } = previewSource(props);
  createEffect(() => {
    const file = source();
    if (!file) return;
    const controller = new AbortController(), { signal } = controller;
    onCleanup(() => controller.abort());
    props.notice("");
    if (file.size > limitMiB * 1024 * 1024) {
      setData(undefined); props.setLoading(false);
      props.notice(`File exceeds the ${limitMiB} MiB preview limit. Download the original to view it.`);
      return;
    }
    props.setLoading(true);
    const read = previewReader(props, signal);
    void parse(file, read, signal).then(result => {
      if (!signal.aborted) { complete(); setData(() => result); }
    }).catch(() => {
      if (!signal.aborted) { setData(undefined); props.notice(failure); }
    }).finally(() => { if (!signal.aborted) props.setLoading(false); });
  });
  return data;
}
