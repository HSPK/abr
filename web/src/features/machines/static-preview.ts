import createDOMPurify from "dompurify";
import type { WindowLike } from "dompurify";
import { markdownHtml } from "../../shared/markdown-fragment.ts";
import { binaryBytes } from "../../../../extensions/copilot/image-input.mjs";
import { FILE_SERVE_CHUNK_BYTES } from "../../../../src/protocol/local-report-protocol.ts";
import type { WorkspaceReply } from "../../../../src/protocol/machine-workspace-protocol.ts";
import { fileName } from "./file-model.ts";
import { previewResponse } from "./preview-bytes.ts";
import type { MachineActions } from "./types.ts";
import type { OpenFile } from "./file-workspace.ts";
import type { PreviewFormat } from "./preview-format.ts";

type Asset = Extract<WorkspaceReply, { operation: "asset" }>;
export const baseStyle = (theme: CSSStyleDeclaration) => `body{margin:0;padding:20px;font:14px/1.65 system-ui,sans-serif;color:#202124;background:#fff;overflow-wrap:anywhere}
body[data-dark=true]{color:${theme.color};background:${theme.backgroundColor}}h1,h2,h3{line-height:1.35}pre{overflow:auto;padding:12px;background:#8881;border-radius:6px}
code{font:12px/1.6 ui-monospace,monospace}img{max-width:100%;height:auto}table{border-collapse:collapse;max-width:100%}td,th{padding:6px 10px;border:1px solid #8885}
a{color:#2563ab}body[data-dark=true] a{color:#8cb7ed}blockquote{margin-left:0;padding-left:16px;border-left:3px solid #8885}hr{border:0;border-top:1px solid #8885}`;

interface PreviewOptions {
  format: PreviewFormat;
  root: string; machineId: string; actions: MachineActions; dark: boolean; signal: AbortSignal; preserveScroll: boolean;
  capabilities: Extract<WorkspaceReply, { operation: "file-capabilities" }>;
}

async function selectedImage(file: OpenFile, { actions, machineId, root, capabilities, signal }: PreviewOptions) {
  if (file.size > 32 * 1024 * 1024) return { error: "Image exceeds the 32 MiB preview limit. Download it to view the original." };
  if (!capabilities.fileServing) {
    if (!capabilities.assets) return { error: "Image preview is unavailable on this machine." };
    const item = await actions.machineRequest(machineId, { operation: "asset", root, base: file.path, url: encodeURIComponent(fileName(file.path)) }, signal);
    if (item.operation !== "asset" || !item.mime.startsWith("image/")) return { error: "Unsupported image type." };
    return { src: `data:${item.mime};base64,${item.data}` };
  }
  const length = file.size <= FILE_SERVE_CHUNK_BYTES ? file.size : 0;
  const item = await actions.machineRequest(machineId, { operation: "file-serve", cwd: root || file.path, path: file.path,
    offset: 0, length, revision: file.revision }, signal);
  if (item.operation !== "file-serve" || item.path !== file.path || item.size !== file.size || !item.mime.startsWith("image/"))
    return { error: "Image changed or is unavailable. Reopen the file." };
  if (length) return { src: `data:${item.mime};base64,${item.data}` };
  const response = await previewResponse(machineId, item, signal).catch(() => undefined);
  if (!response) return { error: "Image transfer failed. Reopen the file." };
  // The sandbox accepts data: images only, never authenticated download URLs.
  const blob = await response.blob();
  signal.throwIfAborted();
  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal.addEventListener("abort", abort, { once: true });
    reader.onloadend = () => {
      signal.removeEventListener("abort", abort);
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(reader.error ?? signal.reason);
    };
    reader.readAsDataURL(blob.slice(0, blob.size, item.mime));
  });
  return { src };
}

export async function renderStaticPreview(frame: HTMLIFrameElement, file: OpenFile, options: PreviewOptions) {
  const doc = frame.contentDocument, win = frame.contentWindow;
  if (!doc || !win) return "Preview document is unavailable.";
  const signal = options.signal;
  const purify = createDOMPurify(win as unknown as WindowLike);
  const markdown = options.format === "markdown";
  const image = options.format === "image";
  const html = markdown ? markdownHtml(file.content) : file.content;
  const cleanNode = image ? doc.implementation.createHTMLDocument().documentElement
    : purify.sanitize(html, { WHOLE_DOCUMENT: true, RETURN_DOM: true, ADD_TAGS: ["style", "link"],
    FORBID_TAGS: ["script", "iframe", "object", "embed", "base", "meta"], FORBID_ATTR: ["srcdoc", "srcset", "ping"] });
  if (cleanNode.nodeType !== 1) return "The document could not be prepared for preview.";
  const clean = cleanNode as Element;
  if (clean.querySelectorAll("*").length > 10000) return "This document is too large for a rendered preview. Use Source.";
  const { asset, css, text, uri, omitted } = previewAssets(options);
  for (const style of [...clean.querySelectorAll("style")]) style.textContent = await css(style.textContent ?? "", file.path);
  for (const link of [...clean.querySelectorAll("link")]) {
    if (link.getAttribute("rel")?.toLowerCase() === "stylesheet") {
      const item = await asset(file.path, link.getAttribute("href") ?? "");
      if (item?.mime === "text/css") {
        const style = doc.createElement("style");
        style.textContent = await css(text(item), item.path);
        const media = link.getAttribute("media");
        if (media !== null) style.media = media;
        link.replaceWith(style); continue;
      }
    }
    link.remove();
  }
  for (const element of [clean, ...clean.querySelectorAll<HTMLElement>("[style]")]) {
    if (element.hasAttribute("style")) element.setAttribute("style", await css(element.getAttribute("style") ?? "", file.path));
  }
  for (const img of [...clean.querySelectorAll("img")]) {
    const reference = img.getAttribute("src") ?? "";
    if (/^data:image\//i.test(reference) && reference.length <= 700000) continue;
    const item = await asset(file.path, reference);
    if (item?.mime.startsWith("image/")) { img.setAttribute("src", uri(item)); img.setAttribute("loading", "lazy"); }
    else { img.removeAttribute("src"); img.setAttribute("alt", img.getAttribute("alt") || "Image unavailable"); }
  }
  return mountPreview(frame, file, options, clean, omitted());
}

export function previewAssets(options: Pick<PreviewOptions, "actions" | "machineId" | "root" | "capabilities" | "signal">,
  origins?: readonly string[]) {
  const { signal } = options;
  let bytes = 0, requests = 0, omitted = 0;
  const cache = new Map<string, Promise<Asset | undefined>>();
  function asset(base: string, url: string): Promise<Asset | undefined> {
    signal.throwIfAborted();
    const key = `${base}\0${url}`;
    if (cache.has(key)) return cache.get(key)!;
    if (!options.capabilities.assets || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url.trim()) || requests >= 8) { omitted++; return Promise.resolve(undefined); }
    requests++;
    const pending = options.actions.machineRequest(options.machineId, { operation: "asset", root: options.root, base, url,
      ...(origins ? { interactive: true as const } : {}) }, signal).then(reply => {
      if (reply.operation !== "asset" || (bytes += reply.size) > 2 * 1024 * 1024) { omitted++; return undefined; }
      return reply;
    }).catch(() => { signal.throwIfAborted(); omitted++; return undefined; });
    cache.set(key, pending); return pending;
  }
  const uri = (item: Asset) => `data:${item.mime};base64,${item.data}`;
  const text = (item: Asset) => new TextDecoder("utf-8", { fatal: true }).decode(binaryBytes(atob(item.data)));
  function remote(url: string) {
    if (!origins?.length || !/^https:\/\//i.test(url.trim())) return false;
    try { return origins.includes(new URL(url).origin); } catch { return false; }
  }
  async function css(value: string, base: string, depth = 0): Promise<string> {
    let result = "", start = 0;
    const imports = /@import\s+(?:url\(\s*["']?([^"')]+)["']?\s*\)|["']([^"']+)["'])\s*([^;]*);/gi;
    for (const match of value.matchAll(imports)) {
      result += value.slice(start, match.index);
      const reference = match[1] ?? match[2]!;
      if (remote(reference)) {
        result += match[0];
        start = match.index + match[0].length;
        continue;
      }
      const imported = depth < 2 ? await asset(base, reference) : undefined;
      if (imported?.mime === "text/css") {
        const body = await css(text(imported), imported.path, depth + 1);
        result += match[3]?.trim() ? `@media ${match[3]}{${body}}` : body;
      } else omitted++;
      start = match.index + match[0].length;
    }
    value = result + value.slice(start); result = ""; start = 0;
    for (const match of value.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
      result += value.slice(start, match.index);
      const reference = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (reference.startsWith("data:") && reference.length <= 700000 || reference.startsWith("#") || remote(reference)) result += match[0];
      else {
        const item = await asset(base, reference);
        result += item && item.mime !== "text/css" ? `url("${uri(item)}")` : "url(\"\")";
      }
      start = match.index + match[0].length;
    }
    return result + value.slice(start);
  }
  return { asset, css, text, uri, omitted: () => omitted };
}

async function mountPreview(frame: HTMLIFrameElement, file: OpenFile, options: PreviewOptions, clean: Element, omitted: number) {
  const { signal } = options;
  signal.throwIfAborted();
  const doc = frame.contentDocument, win = frame.contentWindow;
  if (!doc || !win) return "Preview document is unavailable.";
  const markdown = options.format === "markdown", image = options.format === "image";
  const head = clean.querySelector("head"), body = clean.querySelector("body");
  const left = options.preserveScroll ? win.scrollX : 0, top = options.preserveScroll ? win.scrollY : 0;
  doc.head.replaceChildren(...(head ? [...head.childNodes] : []));
  doc.body.replaceChildren(...(body ? [...body.childNodes] : [...clean.childNodes]));
  for (const attribute of [...doc.body.attributes]) doc.body.removeAttribute(attribute.name);
  for (const attribute of [...doc.documentElement.attributes]) doc.documentElement.removeAttribute(attribute.name);
  for (const attribute of [...clean.attributes]) doc.documentElement.setAttribute(attribute.name, attribute.value);
  if (body) for (const attribute of [...body.attributes]) doc.body.setAttribute(attribute.name, attribute.value);
  if (markdown || image) {
    const style = doc.createElement("style");
    style.textContent = baseStyle(getComputedStyle(frame.ownerDocument.body));
    doc.head.prepend(style);
    doc.body.dataset.dark = String(options.dark);
  }
  const scrollStyle = doc.createElement("style");
  scrollStyle.textContent = "html,body{overscroll-behavior:none!important}";
  doc.head.append(scrollStyle);
  if (image) {
    const result = await selectedImage(file, options);
    signal.throwIfAborted();
    if (result.src === undefined) return result.error;
    const img = doc.createElement("img");
    img.alt = "Image preview";
    img.src = result.src;
    try { await img.decode(); }
    catch {
      signal.throwIfAborted();
      return "This image could not be decoded. It may be damaged or unsupported by this browser.";
    }
    signal.throwIfAborted();
    doc.body.append(img);
    win.scrollTo(left, top);
    return "";
  }
  win.scrollTo(left, top);
  const ElementClass = (win as unknown as { Element: typeof Element }).Element;
  const click = (event: MouseEvent) => {
    const link = event.target instanceof ElementClass ? ElementClass.prototype.closest.call(event.target, "a[href]") : null;
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("#")) {
      try { doc.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView(); } catch {}
    } else {
      try { const url = new URL(href); if (["http:", "https:"].includes(url.protocol)) window.open(url.href, "_blank", "noopener,noreferrer"); } catch {}
    }
  };
  doc.addEventListener("click", click, { signal });
  return omitted && !markdown ? "Some preview assets were blocked, unavailable, or exceeded the local preview limit." : "";
}
