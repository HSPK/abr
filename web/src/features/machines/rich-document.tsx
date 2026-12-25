import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import createDOMPurify, { type WindowLike } from "dompurify";
import { view } from "../../app/state.ts";
import { Button, Icon } from "../../components/index.ts";
import { baseStyle } from "./static-preview.ts";
import { loadPreview, previewTask } from "./preview-bytes.ts";
import type { PreviewProps } from "./preview-provider.tsx";
import { PreviewPosition } from "./preview-position.tsx";
import { notebookHtml } from "./notebook.ts";
import officeUrl from "./office-worker.ts?worker&url";
import hanUrl from "@fontsource/noto-sans-sc/files/noto-sans-sc-chinese-simplified-400-normal.woff2?url";

let hanBytes: Promise<ArrayBuffer> | undefined;
function previewFont() {
  // Load the bundled face in the host; the document sandbox cannot request fonts.
  hanBytes ??= fetch(hanUrl, { mode: "same-origin", redirect: "error" })
    .then(response => response.arrayBuffer())
    .catch(error => { hanBytes = undefined; throw error; });
  return hanBytes.then(bytes => new FontFace("Erga Han", bytes).load());
}

const slideStyle = `
  html,body{margin:0;height:100%;overflow:hidden}body{display:flex;flex-direction:column;font-family:system-ui,sans-serif}
  main{flex:1;min-height:0;position:relative;overflow:hidden}
  nav{display:flex;gap:6px;padding:6px;overflow-x:auto;overscroll-behavior:none}
  button{flex:none;position:relative;width:100px;height:58px;padding:0;border:2px solid transparent;overflow:hidden;background:white;border-radius:4px}
  button[aria-current=true],button:focus-visible{border-color:#888}button>*{pointer-events:none;position:absolute;inset:0;transform-origin:0 0;transform:scale(.1)}
  main>div{position:absolute;left:50%;top:50%;width:960px;height:540px;margin:-270px 0 0 -480px;transform-origin:center}
`;

function slideDeck(doc: Document, slides: string[], selected: number, change: (index: number) => void,
  clean: (html: string) => DocumentFragment) {
  const main = doc.createElement("main"), strip = doc.createElement("nav");
  strip.setAttribute("aria-label", "Slide thumbnails");
  const stage = doc.createElement("div");
  stage.append(clean(slides[selected - 1]));
  main.append(stage);
  const start = Math.max(1, Math.min(selected - 4, slides.length - 8));
  for (let i = start; i <= Math.min(slides.length, start + 8); i++) {
    const button = doc.createElement("button"), thumb = doc.createElement("div");
    button.setAttribute("aria-label", `Slide ${i}`);
    button.setAttribute("aria-current", String(i === selected));
    thumb.inert = true;
    thumb.append(clean(slides[i - 1]));
    button.append(thumb);
    button.addEventListener("click", () => change(i));
    strip.append(button);
  }
  doc.body.replaceChildren(main, strip);
  const fit = () => {
    const scale = Math.min(main.clientWidth / 960, main.clientHeight / 540);
    stage.style.transform = `scale(${scale})`;
  };
  fit();
  const resize = new ResizeObserver(fit);
  resize.observe(main);
  onCleanup(() => resize.disconnect());
  const active = strip.querySelector("button[aria-current=true]") as HTMLElement;
  strip.scrollLeft = active.offsetLeft - (strip.clientWidth - active.offsetWidth) / 2;
}

export function DocumentPreview(props: PreviewProps) {
  const slides = props.format === "pptx";
  const [position, setPosition] = createSignal(1);
  let face: FontFace | undefined;
  const pages = loadPreview(props, 16, "Cannot display this document. It may be damaged, encrypted or too large. Download the original to view it.",
    async (_file, read, signal) => {
      const bytes = await read();
      const pages = props.format === "notebook" ? [notebookHtml(bytes)]
        : await previewTask<string[]>(officeUrl, { bytes, format: props.format }, signal, [bytes.buffer]);
      if (!face && pages.some(page => /\p{Script=Han}/u.test(page))) face = await previewFont().catch(() => undefined);
      return pages;
    });
  const current = () => Math.min(position(), pages()?.length ?? 1);
  const [ready, setReady] = createSignal(false);
  let frame!: HTMLIFrameElement;
  createEffect(() => {
    const content = pages();
    if (!ready() || !content) return;
    const doc = frame.contentDocument!, win = frame.contentWindow!;
    if (face && !doc.fonts.has(face)) doc.fonts.add(face);
    const purify = createDOMPurify(win as unknown as WindowLike);
    const clean = (html: string) => {
      const fragment = purify.sanitize(html, {
        RETURN_DOM_FRAGMENT: true,
        FORBID_TAGS: ["script", "style", "link", "iframe", "object", "embed", "base", "meta", "form", "video", "audio", "source"],
        FORBID_ATTR: ["srcset", "href", "xlink:href", "srcdoc", "ping", ...(slides ? [] : ["style"])],
      });
      if (fragment.querySelectorAll("*").length > 20000) throw new Error("Too many elements");
      for (const img of fragment.querySelectorAll("[src]")) {
        if (!/^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/i.test(img.getAttribute("src") ?? "")) img.removeAttribute("src");
      }
      return fragment;
    };
    const style = doc.createElement("style");
    const theme = getComputedStyle(frame.ownerDocument.body);
    doc.body.dataset.dark = String(view.theme === "dark");
    const fonts = theme.getPropertyValue("--cjk-font");
    style.textContent = (slides ? `${slideStyle}body{background:${theme.backgroundColor}}` : baseStyle(theme)) +
      `body,button{font-family:${fonts}}code{font-family:ui-monospace,"Erga Han",monospace}
       html,body{overscroll-behavior:none}section+section{margin-top:18px}td>p{margin:0}`;
    doc.head.replaceChildren(style);
    try {
      if (slides) {
        slideDeck(doc, content, current(), setPosition, clean);
        for (const node of doc.querySelectorAll<HTMLElement>("[style]")) {
          if (node.style.fontFamily && /\p{Script=Han}/u.test(node.textContent ?? "")) {
            node.style.fontFamily = `"Erga Han", ${node.style.fontFamily}`;
          }
        }
      } else {
        const { scrollX, scrollY } = win;
        doc.body.replaceChildren(clean(content[0]));
        win.scrollTo(scrollX, scrollY);
      }
    } catch {
      doc.body.replaceChildren();
      props.notice("Document is too complex to render. Download the original to view it.");
    }
  });
  return <>
    <Show when={slides && pages()?.length}>
      <div class="document-tools">
        <Button class="button icon-button" aria-label="Previous slide" disabled={current() <= 1} onClick={() => setPosition(current() - 1)}><Icon name="back" /></Button>
        <PreviewPosition label="Slide number" current={current()} count={pages()!.length} jump={setPosition} />
        <Button class="button icon-button" aria-label="Next slide" disabled={current() >= pages()!.length} onClick={() => setPosition(current() + 1)}><Icon name="forward" /></Button>
      </div>
    </Show>
    <iframe class="file-html-preview" ref={frame} title="Rendered file preview" src="/file-preview-surface" hidden={!pages()}
      sandbox="allow-same-origin" onLoad={() => setReady(true)} />
  </>;
}
