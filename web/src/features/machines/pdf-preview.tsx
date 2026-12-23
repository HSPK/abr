import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { FILE_SERVE_CHUNK_BYTES } from "../../../../src/protocol/local-report-protocol.ts";
import { Button, Icon } from "../../components/index.ts";
import { SearchInput } from "../../components/search-input.tsx";
import { FilePaneNote } from "./file-pane-note.tsx";
import { previewReader, previewSource } from "./preview-bytes.ts";
import { pageMatches, type PdfHit } from "./pdf-search.ts";
import { PreviewPosition, PreviewZoom } from "./preview-position.tsx";
import type { PreviewProps } from "./preview-provider.tsx";

function PdfPage(props: { pdf: PDFDocumentProxy; page: number; width: number; ratio(value: number): void; hit?: PdfHit; settled(): void }) {
  let canvas!: HTMLCanvasElement;
  const [failed, setFailed] = createSignal(false);
  createEffect(() => {
    const pdf = props.pdf, width = props.width;
    let disposed = false, render: RenderTask | undefined;
    onCleanup(() => { disposed = true; render?.cancel(); canvas.width = canvas.height = 0; });
    void pdf.getPage(props.page).then(async page => {
      if (disposed) return;
      const size = page.getViewport({ scale: 1 }), ratio = size.height / size.width;
      if (!(ratio > 0 && ratio <= 20)) throw new Error("Invalid page dimensions");
      props.ratio(ratio);
      const pixels = Math.min(width * devicePixelRatio, Math.sqrt(5_000_000 / ratio), 8192 / Math.max(1, ratio));
      const viewport = page.getViewport({ scale: pixels / size.width });
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      render = page.render({ canvas, viewport, annotationMode: 0 });
      await render.promise;
      if (!disposed) setFailed(false);
    }).catch(() => { if (!disposed) setFailed(true); })
      .finally(() => { if (!disposed) props.settled(); });
  });
  return <>
    <canvas ref={canvas} aria-label={`Page ${props.page}`} />
    <Show when={failed()}><FilePaneNote role="alert">Page {props.page} could not be displayed.</FilePaneNote></Show>
    <For each={props.hit?.rects}>{rect => <mark style={{ left: `${rect.left * 100}%`, top: `${rect.top * 100}%`,
      width: `${rect.width * 100}%`, height: `${rect.height * 100}%` }} />}</For>
  </>;
}

export function PdfPreview(props: PreviewProps) {
  let scroll!: HTMLDivElement, search!: HTMLInputElement;
  const [pdf, setPdf] = createSignal<PDFDocumentProxy>();
  const [error, setError] = createSignal("");
  const [zoom, setZoom] = createSignal(1);
  const [container, setContainer] = createSignal({ width: 0, height: 0 });
  const [top, setTop] = createSignal(0);
  const [ratios, setRatios] = createSignal(new Map<number, number>());
  const [hits, setHits] = createSignal<PdfHit[]>([]);
  const [match, setMatch] = createSignal(0);
  const [status, setStatus] = createSignal("");
  const [searching, setSearching] = createSignal(false);
  const [finding, setFinding] = createSignal(false);
  const [ready, setReady] = createSignal(false);
  const [painted, setPainted] = createSignal(false);
  createEffect(() => props.setLoading(!painted() && !error()));
  let searchVersion = 0;
  const width = () => Math.max(100, Math.floor((container().width - 16) * zoom()));
  const count = () => pdf()?.numPages ?? 0;
  const offsets = createMemo(() => {
    const values = [8], sizes = ratios(), fallback = sizes.get(1) ?? 1.414;
    for (let i = 1; i <= count(); i++) values.push(values[i - 1] + Math.ceil(width() * (sizes.get(i) ?? fallback)) + 8);
    return values;
  });
  function pageAt(y: number) {
    const starts = offsets();
    let lo = 1, hi = count();
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  const current = createMemo(() => top() > 0 && top() + container().height >= offsets()[count()] - 1
    ? count() : pageAt(top() + Math.min(64, container().height / 4)));
  const visible = createMemo(() => {
    if (!props.active || !ready() || !container().width) return [];
    const first = Math.max(1, pageAt(top()) - 1);
    const last = Math.min(count(), pageAt(top() + container().height) + 1, first + 9);
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  });
  const height = (page: number) => offsets()[page] - offsets()[page - 1] - 8;
  function jump(page: number, fraction = 0) {
    const y = offsets()[page - 1] + height(page) * fraction - 8;
    scroll.scrollTop = Math.max(0, y);
    setTop(scroll.scrollTop);
  }
  function preserve(update: () => void) {
    const page = current(), fraction = (top() + 8 - offsets()[page - 1]) / height(page);
    update();
    if (count()) jump(Math.min(page, count()), Number.isFinite(fraction) ? fraction : 0);
  }
  onMount(() => {
    const observer = new ResizeObserver(() => {
      if (scroll.clientWidth) preserve(() => setContainer({ width: scroll.clientWidth, height: scroll.clientHeight }));
    });
    observer.observe(scroll);
    onCleanup(() => observer.disconnect());
  });
  function resetSearch() {
    searchVersion++;
    setHits([]); setMatch(0); setStatus(""); setSearching(false);
  }
  function showHit(index: number) {
    const hit = hits()[index];
    if (!hit) return;
    setMatch(index);
    const first = hit.rects[0];
    jump(hit.page, Math.max(0, first.top - 0.15));
    scroll.scrollLeft = Math.max(0, first.left * width() - container().width / 3);
  }
  async function find() {
    const doc = pdf(), query = search.value.trim().toLowerCase();
    if (!doc || !query) return;
    if (hits().length) return showHit((match() + 1) % hits().length);
    if (searching()) return;
    const version = ++searchVersion, results: PdfHit[] = [];
    const context = document.createElement("canvas").getContext("2d")!;
    setSearching(true);
    try {
      for (let page = 1; page <= doc.numPages && results.length < 1000; page++) {
        await pageMatches(await doc.getPage(page), query, results, context);
        if (version !== searchVersion) return;
        if (results.length && !hits().length) { setHits([...results]); showHit(0); }
      }
      setHits(results);
      setStatus(results.length ? "" : "No matches");
    } catch { if (version === searchVersion) setStatus("Search interrupted"); }
    finally { if (version === searchVersion) setSearching(false); }
  }
  const { source, complete } = previewSource(props);
  createEffect(() => { if (!props.active && searching()) resetSearch(); });
  createEffect(() => {
    const file = source();
    if (!file) return;
    const size = file.size, controller = new AbortController(), signal = controller.signal;
    const read = previewReader(props, signal);
    let loading: PDFDocumentLoadingTask | undefined;
    const stop = () => {
      if (signal.aborted) return;
      setReady(false);
      controller.abort(); resetSearch(); void loading?.destroy().catch(() => {});
    };
    onCleanup(stop);
    const fail = () => {
      if (signal.aborted) return;
      setPdf(undefined);
      setError("PDF unavailable. Reopen the file or download the original if it is encrypted or damaged.");
      stop();
    };
    setError("");
    if (size > 128 * 1024 * 1024) { setError("PDF exceeds the 128 MiB preview limit. Download the original to view it."); setPdf(undefined); return; }
    void import("./pdf-engine.ts").then(async engine => {
      const first = await read(0, Math.min(size, FILE_SERVE_CHUNK_BYTES));
      if (signal.aborted) return;
      const range = new engine.PDFDataRangeTransport(size, first);
      range.requestDataRange = (begin, end) => {
        void read(begin, end).then(bytes => { if (!signal.aborted) range.onDataRange(begin, bytes); }).catch(fail);
      };
      loading = engine.getDocument({ range, rangeChunkSize: FILE_SERVE_CHUNK_BYTES, disableStream: true,
        disableAutoFetch: true, useWorkerFetch: false, useWasm: false, maxImageSize: 16_000_000 });
      const doc = await loading.promise;
      if (signal.aborted) return;
      if (doc.numPages > 5000) { setError("PDF exceeds the 5,000 page preview limit."); setPdf(undefined); stop(); return; }
      const firstPage = (await doc.getPage(1)).getViewport({ scale: 1 });
      if (signal.aborted) return;
      const ratio = firstPage.height / firstPage.width;
      if (!(ratio > 0 && ratio <= 20)) return fail();
      complete();
      preserve(() => {
        setRatios(new Map([[1, ratio]]));
        setPdf(doc);
        setReady(true);
      });
    }).catch(fail);
  });
  return <>
    <Show when={error()}><FilePaneNote role="alert">{error()}</FilePaneNote></Show>
    <Show when={pdf()}>
      <div class="document-tools">
        <PreviewPosition label="Page number" current={current()} count={count()} jump={jump} />
        <PreviewZoom value={zoom()} change={value => preserve(() => setZoom(value))} />
        <form class="pdf-find" hidden={!finding()} onSubmit={event => { event.preventDefault(); void find(); }}>
          <SearchInput ref={search} aria-label="Search PDF" placeholder="Search PDF" onInput={resetSearch}
            onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setFinding(false); resetSearch(); } }} />
          <output aria-busy={searching()}>{hits().length ? `${match() + 1}/${hits().length}${hits().length === 1000 ? "+" : ""}` : searching() ? "Searching…" : status()}</output>
          <Button type="button" class="button icon-button" aria-label="Previous match" disabled={!hits().length}
            onClick={() => showHit((match() + hits().length - 1) % hits().length)}><Icon name="arrow-up" /></Button>
          <Button type="submit" class="button icon-button" aria-label="Next match"><Icon name="arrow-down" /></Button>
        </form>
        <Button class="button icon-button" aria-label="Find in PDF" aria-pressed={finding()} onClick={() => {
          setFinding(!finding()); resetSearch();
          if (finding()) search.focus();
        }}><Icon name="search" /></Button>
      </div>
    </Show>
    <div ref={scroll} class="document-scroll pdf-preview" aria-label="PDF preview" onScroll={() => setTop(scroll.scrollTop)}>
      <div style={{ height: `${offsets().at(-1)}px`, width: `${width()}px` }}>
        <For each={visible()}>{page =>
          <div class="pdf-page" style={{ top: `${offsets()[page - 1]}px`, height: `${height(page)}px` }}>
            <PdfPage pdf={pdf()!} page={page} width={width()} hit={hits()[match()]?.page === page ? hits()[match()] : undefined}
              settled={() => setPainted(true)}
              ratio={value => {
                if (ratios().get(page) !== value) preserve(() => setRatios(new Map(untrack(ratios)).set(page, value)));
              }} />
          </div>
        }</For>
      </div>
    </div>
  </>;
}
