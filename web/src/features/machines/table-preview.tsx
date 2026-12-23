import { For, Show, createEffect, createMemo, createSignal, createUniqueId, onCleanup, untrack } from "solid-js";
import { createVirtualizer } from "@tanstack/solid-virtual";
import { DeferredSelect } from "../../components/select-control.tsx";
import { textHint } from "../../shared/text-hint.ts";
import { FilePaneNote } from "./file-pane-note.tsx";
import type { PreviewProps } from "./preview-provider.tsx";
import type { PreviewTable } from "./table-data.ts";
import { previewReader, previewSource } from "./preview-bytes.ts";
import workbookUrl from "./workbook-worker.ts?worker&url";
import delimitedUrl from "./delimited-worker.ts?worker&url";
import rdsUrl from "./rds-worker.ts?worker&url";

export function TablePreview(props: PreviewProps) {
  const [table, setTable] = createSignal<PreviewTable>();
  const [error, setError] = createSignal("");
  const [loading, setLoading] = createSignal(true);
  createEffect(() => props.setLoading(loading()));
  const selectId = createUniqueId();
  let scroll!: HTMLDivElement;
  let selectSheet: (sheet: string) => void;
  const { source, complete } = previewSource(props);
  createEffect(() => {
    const file = source();
    if (!file) return;
    const format = props.format;
    const controller = new AbortController(), signal = controller.signal;
    let worker: Worker | undefined, timeout: ReturnType<typeof setTimeout>;
    onCleanup(() => { controller.abort(); clearTimeout(timeout); worker?.terminate(); });
    const fail = (message: string) => {
      if (signal.aborted) return;
      clearTimeout(timeout);
      worker?.terminate();
      setTable(undefined); setError(message); setLoading(false);
    };
    const done = (data: PreviewTable) => {
      if (signal.aborted) return;
      clearTimeout(timeout);
      if (!data.sheets || data.sheets.length <= 1) worker?.terminate();
      complete();
      if (untrack(table)?.sheet !== data.sheet) scroll.scrollTo(0, 0);
      setTable(data); setLoading(false);
    };
    setLoading(true); setError("");
    const binary = format === "xlsx" || format === "rds";
    if (!binary && (file.binary || file.startLine !== 1)) return fail("Table preview needs UTF-8 text from the start of the file. Use Source.");
    if (binary && file.size > 16 * 1024 * 1024) return fail("Table exceeds the 16 MiB preview limit. Download the original to view it.");
    const failed = () => fail(format === "rds"
      ? "Cannot preview this RDS object. Use a gzip or uncompressed data frame, matrix or vector within the preview limits."
      : format === "xlsx"
      ? "Unable to preview this workbook. It may be damaged, encrypted or too large. Download the original to view it."
      : "Unable to parse this table. Use Source to inspect the original.");
    void (async () => {
      const bytes = binary ? await previewReader(props, signal)(0, file.size) : undefined;
      if (signal.aborted) return;
      worker = new Worker(format === "rds" ? rdsUrl : format === "xlsx" ? workbookUrl : delimitedUrl, { type: "module" });
      worker.onerror = failed;
      worker.onmessage = (event: MessageEvent<PreviewTable | null>) => event.data ? done(event.data) : failed();
      selectSheet = sheet => {
        setLoading(true);
        timeout = setTimeout(failed, 15000);
        worker!.postMessage({ sheet });
      };
      timeout = setTimeout(failed, 15000);
      if (bytes) worker.postMessage({ bytes, sheet: table()?.sheet }, [bytes.buffer]);
      else worker.postMessage({ text: file.content, delimiter: format === "tsv" ? "\t" : ",", truncated: file.truncated });
    })().catch(failed);
  });
  const rows = () => table()?.rows ?? [];
  const columns = createMemo(() => {
    const widths: number[] = [];
    for (const row of rows()) row.forEach((value, index) => {
      widths[index] = Math.min(44, Math.max(widths[index] ?? 10, value.length + 4));
    });
    return widths;
  });
  const virtual = createVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    get count() { return Math.max(0, rows().length - 1); },
    getScrollElement: () => props.active ? scroll : null, estimateSize: () => 30, overscan: 6,
  });
  const visible = () => virtual.getVirtualItems();
  return <>
    <Show when={table()?.sheets && table()!.sheets!.length > 1}>
      <div class="document-tools">
        <DeferredSelect showLabel id={selectId} label="Worksheet" disabled={loading()} value={table()?.sheet}
          options={table()!.sheets!.map(value => ({ value, label: value }))} onChange={sheet => { if (sheet) selectSheet(sheet); }} />
      </div>
    </Show>
    <Show when={error()}><FilePaneNote role="alert">{error()}</FilePaneNote></Show>
    <Show when={table()?.truncated}><FilePaneNote role="status">Partial table. Download the original for all rows and columns.</FilePaneNote></Show>
    <Show when={!loading() && !rows().length && !error()}><FilePaneNote role="status">Empty table</FilePaneNote></Show>
    <div ref={scroll} class="document-scroll table-preview" aria-busy={loading()}>
      <Show when={rows().length}>
        <table aria-label="Table preview" aria-rowcount={rows().length} style={{ width: `${columns().reduce((a, b) => a + b, 0)}ch` }}>
          <thead><tr><For each={columns()}>{(width, i) =>
            <th scope="col" ref={textHint} style={{ width: `${width}ch` }}>{rows()[0]?.[i()]}</th>
          }</For></tr></thead>
          <tbody>
            <tr aria-hidden="true" style={{ height: `${visible()[0]?.start ?? 0}px` }} />
            <For each={visible()}>{item => <tr aria-rowindex={item.index + 2}>
              <For each={columns()}>{(_, i) => <td ref={textHint}>{rows()[item.index + 1]?.[i()]}</td>}</For>
            </tr>}</For>
            <tr aria-hidden="true" style={{ height: `${virtual.getTotalSize() - (visible().at(-1)?.end ?? 0)}px` }} />
          </tbody>
        </table>
      </Show>
    </div>
  </>;
}
