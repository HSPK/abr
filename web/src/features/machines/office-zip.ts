import { Unzip, UnzipInflate, zipSync } from "fflate";

const main = { docx: "word/document.xml", pptx: "ppt/presentation.xml", xlsx: "xl/workbook.xml" };
const allowed = {
  xlsx: /^xl\/(?:_rels\/workbook\.xml\.rels|(?:workbook|metadata|sharedStrings|styles|theme\/theme\d+|worksheets\/[^/]+)\.xml)$/i,
  docx: /^word\/(?:[\w./-]+\.(?:xml|rels)|media\/[^/]+\.(?:png|jpe?g|gif|webp|bmp))$/i,
  pptx: /^ppt\/(?:[\w./-]+\.(?:xml|rels)|media\/[^/]+\.(?:png|jpe?g|gif|webp|bmp))$/i,
};

// Count actual inflated bytes before handing selected parts to a whole-document parser.
export function boundedOfficeZip(bytes: Uint8Array, format: keyof typeof main) {
  const parts: Record<string, Uint8Array> = Object.create(null);
  let total = 0, entries = 0, slides = 0;
  const archive = new Unzip(entry => {
    if (++entries > 4096) throw new Error("Too many entries");
    const name = entry.name;
    if (name.includes("..") || !(allowed[format].test(name) || name === "[Content_Types].xml" || name === "_rels/.rels")) return;
    if (/^ppt\/slides\/slide\d+\.xml$/i.test(name) && ++slides > 250) throw new Error("Too many slides");
    const chunks: Uint8Array[] = [];
    let size = 0;
    entry.ondata = (error, chunk, final) => {
      if (error) throw error;
      if ((total += chunk.length) > 32 * 1024 * 1024) throw new Error("Office document exceeds preview limit");
      size += chunk.length;
      chunks.push(chunk);
      if (!final) return;
      const part = new Uint8Array(size);
      let offset = 0;
      for (const piece of chunks) { part.set(piece, offset); offset += piece.length; }
      parts[name] = part;
    };
    entry.start();
  });
  archive.register(UnzipInflate);
  for (let i = 0; i < bytes.length; i += 8192) archive.push(bytes.subarray(i, i + 8192), i + 8192 >= bytes.length);
  if (!parts[main[format]]) throw new Error("Missing document");
  return zipSync(parts, { level: 0 });
}
