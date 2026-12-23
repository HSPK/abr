import type { PDFPageProxy } from "pdfjs-dist";
import type { TextItem, TextStyle } from "pdfjs-dist/types/src/display/api";

interface Rect { left: number; top: number; width: number; height: number }
export interface PdfHit { page: number; rects: Rect[] }

function matchRect(item: TextItem, style: TextStyle, start: number, end: number,
  viewport: ReturnType<PDFPageProxy["getViewport"]>, context: CanvasRenderingContext2D): Rect {
  const [a, b, c, d, x, y] = item.transform;
  const height = Math.hypot(c, d) || item.height;
  const angle = Math.atan2(b, a) + (style.vertical ? Math.PI / 2 : 0);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const width = style.vertical ? item.height : item.width;
  context.font = `100px ${style.fontFamily}`;
  const measured = context.measureText(item.str).width;
  const offset = (i: number) => {
    if (i <= 0) return 0;
    if (i >= item.str.length) return width;
    return width * (measured ? context.measureText(item.str.slice(0, i)).width / measured : i / item.str.length);
  };
  const from = item.dir === "rtl" ? width - offset(end) : offset(start);
  const to = item.dir === "rtl" ? width - offset(start) : offset(end);
  const ascent = (style.ascent || 0.8) * height, descent = (style.descent || -0.2) * height;
  const point = (along: number, up: number) =>
    viewport.convertToViewportPoint(x + along * cos - up * sin, y + along * sin + up * cos);
  const corners = [point(from, ascent), point(to, ascent), point(from, descent), point(to, descent)];
  const xs = corners.map(p => p[0] / viewport.width), ys = corners.map(p => p[1] / viewport.height);
  const left = Math.min(...xs), top = Math.min(...ys);
  return { left, top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
}

export async function pageMatches(page: PDFPageProxy, query: string, hits: PdfHit[], context: CanvasRenderingContext2D) {
  const content = await page.getTextContent();
  const spans: { item: TextItem; start: number; end: number }[] = [];
  let text = "", newline = false;
  for (const item of content.items) {
    if (!("str" in item)) continue;
    if (item.str) {
      if (newline && !/\s$/.test(text) && !/^\s/.test(item.str) &&
        !(/\p{Script=Han}$/u.test(text) && /^\p{Script=Han}/u.test(item.str))) text += " ";
      const start = text.length;
      text += item.str.toLowerCase();
      spans.push({ item, start, end: text.length });
      newline = false;
    }
    if (item.hasEOL) newline = true;
  }
  const viewport = page.getViewport({ scale: 1 });
  let index = 0;
  for (let pos = text.indexOf(query); pos >= 0 && hits.length < 1000; pos = text.indexOf(query, pos + query.length)) {
    while (index < spans.length && spans[index].end <= pos) index++;
    const rects: Rect[] = [], end = pos + query.length;
    for (let j = index; j < spans.length && spans[j].start < end; j++) {
      const { item, start } = spans[j];
      if (!item.str.trim()) continue;
      rects.push(matchRect(item, content.styles[item.fontName], pos - start, end - start, viewport, context));
    }
    if (rects.length) hits.push({ page: page.pageNumber, rects });
  }
}
