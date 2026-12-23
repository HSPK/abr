import { GlobalWorkerOptions, version } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = `${workerUrl}${workerUrl.includes("?") ? "&" : "?"}build=${version}`;
export { getDocument, PDFDataRangeTransport } from "pdfjs-dist";
