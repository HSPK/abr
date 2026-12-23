import { DOMParser } from "@xmldom/xmldom";
import { pptxToHtml } from "@jvmr/pptx-to-html";
import mammoth from "mammoth";
import { boundedOfficeZip } from "./office-zip.ts";

// pptx-to-html uses namespace-only tag selectors, which xmldom exposes via getElementsByTagNameNS.
function parseFromString(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  function querySelector(this: Document | Element, selector: string) {
    return this.getElementsByTagNameNS("*", selector.split(/[|:]/).at(-1)!)[0] ?? null;
  }
  Object.assign(doc, { querySelector });
  for (const node of Array.from(doc.getElementsByTagName("*"))) Object.assign(node, { querySelector });
  return doc as unknown as Document;
}

self.onmessage = async ({ data }: MessageEvent<{ bytes: Uint8Array; format: "docx" | "pptx" }>) => {
  try {
    const input = boundedOfficeZip(data.bytes, data.format).buffer as ArrayBuffer;
    const pages = data.format === "docx"
      ? [(await mammoth.convertToHtml({ arrayBuffer: input }, { externalFileAccess: false, includeEmbeddedStyleMap: false })).value]
      : await pptxToHtml(input, { width: 960, height: 540, scaleToFit: true, domParserFactory: () => ({ parseFromString }) });
    if (!pages.length || pages.length > 250 || pages.reduce((sum, html) => sum + html.length, 0) > 32 * 1024 * 1024)
      throw new Error("Document exceeds preview limit");
    self.postMessage(pages);
  } catch { self.postMessage(null); }
};
