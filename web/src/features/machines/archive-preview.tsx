import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { toggleLazyDetails } from "../../components/disclosure.ts";
import { fileName, fileSize } from "./file-model.ts";
import { FileIcon } from "./file-icon.tsx";
import { FilePaneNote } from "./file-pane-note.tsx";
import { loadPreview, previewTask } from "./preview-bytes.ts";
import type { PreviewProps } from "./preview-provider.tsx";
import type { ArchiveItem } from "./archive-worker.ts";
import archiveUrl from "./archive-worker.ts?worker&url";

const memberLimit = 4 * 1024 * 1024;

async function openLocalArchive(blob: Blob, name: string, signal: AbortSignal) {
  if (/\.gz$/i.test(name) && !/\.tar\.gz$/i.test(name)) {
    const reader = blob.stream().pipeThrough(new DecompressionStream("gzip"), { signal }).getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let length = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > memberLimit) {
        await reader.cancel();
        throw new Error("Archive output too large");
      }
      chunks.push(value);
    }
    const plain = new Blob(chunks);
    return {
      items: [{ path: name.slice(0, -3), size: length, directory: false, index: 0, readable: true }],
      extract: async () => new Uint8Array(await plain.arrayBuffer()),
    };
  }
  const request = { blob, format: /\.7z$/i.test(name) ? "7z" : /\.tar$/i.test(name) ? "tar" : "tgz" };
  const items = await previewTask<ArchiveItem[]>(archiveUrl, request, signal);
  return { items, extract: (selected: ArchiveItem, cancel: AbortSignal) =>
    previewTask<Uint8Array<ArrayBuffer>>(archiveUrl, { ...request, selected }, cancel) };
}

interface Folder { folders: Map<string, Folder>; files: ArchiveItem[] }
function directory(items: ArchiveItem[]) {
  const folder = (): Folder => ({ folders: new Map(), files: [] });
  const root = folder();
  let count = 0, total = 0, pathBytes = 0;
  for (const item of items) {
    if (!Number.isSafeInteger(item.size) || item.size < 0 || (total += item.size) > 256 * 1024 * 1024 ||
      (pathBytes += item.path.length) > 256 * 1024) throw new Error("Archive exceeds preview limit");
    item.path = item.path.replaceAll("\\", "/").replace(/^(\.\/)+/, "").replace(/\/$/, "");
    const path = item.path.split("/");
    if (path.length > 32 || path.some(part => !part || part === ".." || part === ".") || /^[a-z]:/i.test(item.path)) continue;
    item.readable &&= item.size <= memberLimit;
    if (!item.directory) path.pop();
    let current = root;
    for (const name of path) {
      if (!current.folders.has(name)) {
        if (++count > 4096) throw new Error("Too many folders");
        current.folders.set(name, folder());
      }
      current = current.folders.get(name)!;
    }
    if (!item.directory) current.files.push(item);
  }
  if (!root.folders.size && !root.files.length) throw new Error("No files");
  return root;
}

function FolderContents(props: { folder: Folder; open(item: ArchiveItem): void }) {
  return <>
    <For each={[...props.folder.folders]}>{([name, folder]) => {
      const [expanded, setExpanded] = createSignal(false);
      return <details onToggle={event => toggleLazyDetails(event.currentTarget, setExpanded)}>
        <summary class="file-tree-row"><span class="file-tree-chevron" data-open={expanded()}><Icon name="chevron" /></span>
          <span class="file-tree-name">{name}</span>
        </summary>
        <Show when={expanded()}><FolderContents folder={folder} open={props.open} /></Show>
      </details>;
    }}</For>
    <For each={props.folder.files}>{item =>
      <Button class="file-tree-row archive-entry" disabled={!item.readable} onClick={() => props.open(item)}
        title={item.readable ? undefined : "Encrypted, linked or larger than 4 MiB"}>
        <FileIcon path={item.path} /><span class="file-tree-name">{fileName(item.path)}</span><small>{fileSize(item.size)}</small>
      </Button>
    }</For>
  </>;
}

export function ArchivePreview(props: PreviewProps) {
  const [selected, select] = createSignal<ArchiveItem>();
  const [content, setContent] = createSignal<{ image?: string; text?: string; error?: string }>();
  const archive = loadPreview(props, 32, "Archive is empty, encrypted, invalid or too large to preview.",
    async (file, read, signal) => {
      const archive = /\.zip$/i.test(file.path)
        ? await (await import("./zip-preview.ts")).openZip(file.size, read, signal)
        : await openLocalArchive(await read.blob(), fileName(file.path), signal);
      return { ...archive, folder: directory(archive.items) };
    });
  const item = createMemo(() => {
    const target = selected();
    return target && archive()?.items.find(entry => entry.index === target.index && entry.path === target.path && entry.readable);
  });
  const [loaded, setLoaded] = createSignal<ArchiveItem>();
  const requested = createMemo(() => (props.active || loaded() === item()) ? item() : undefined);
  createEffect(() => {
    const target = requested(), source = archive();
    if (!source || !target) return;
    const controller = new AbortController(), { signal } = controller;
    let url: string | undefined;
    onCleanup(() => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      props.setLoading(false);
    });
    setContent(undefined);
    props.setLoading(true);
    void source.extract(target, signal).then(bytes => {
      if (signal.aborted) return;
      setLoaded(target);
      const image = /\.(png|jpe?g|gif|webp|avif|bmp)$/i.exec(target.path)?.[1].toLowerCase();
      if (image) {
        url = URL.createObjectURL(new Blob([bytes], { type: `image/${image === "jpg" ? "jpeg" : image}` }));
        setContent({ image: url });
      } else {
        if (bytes.includes(0) || bytes.length > 512 * 1024) throw new Error("Unsupported entry");
        setContent({ text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
      }
    }).catch(() => { if (!signal.aborted) setContent({ error: "Preview supports small UTF-8 text files and images." }); })
      .finally(() => { if (!signal.aborted) props.setLoading(false); });
  });
  return <>
    <div class="document-scroll archive-tree" hidden={!!item()}>
      <Show when={archive()} keyed>{source => <FolderContents folder={source.folder} open={select} />}</Show>
    </div>
    <Show when={item()}>{entry => <>
      <div class="document-tools compact-tools">
        <Button class="button icon-button" aria-label="Back to archive" onClick={() => select(undefined)}><Icon name="back" /></Button>
        <span class="file-document-name">{entry().path}</span>
      </div>
      <div class="document-scroll archive-content">
        <Show when={content()?.error}>{message => <FilePaneNote role="alert">{message()}</FilePaneNote>}</Show>
        <Show when={content()?.image}>{src => <img src={src()} alt={entry().path}
          onError={() => setContent({ error: "Image cannot be displayed." })} />}</Show>
        <Show when={content()?.text !== undefined}><pre>{content()?.text}</pre></Show>
      </div>
    </>}</Show>
  </>;
}
