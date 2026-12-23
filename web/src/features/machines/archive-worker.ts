import SevenZip from "7z-wasm";
import { createTarDecoder } from "modern-tar";

export interface ArchiveItem { path: string; size: number; directory: boolean; index: number; readable: boolean }
interface Request { blob: Blob; format: "7z" | "tar" | "tgz"; selected?: ArchiveItem }

async function tar({ blob, format, selected }: Request) {
  const stream = format === "tgz" ? blob.stream().pipeThrough(new DecompressionStream("gzip")) : blob.stream();
  let total = 0;
  const bounded = stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if ((total += chunk.length) > 257 * 1024 * 1024) throw new Error("Archive too large");
      controller.enqueue(chunk);
    },
  }));
  const reader = bounded.pipeThrough(createTarDecoder({ strict: true })).getReader();
  const items: ArchiveItem[] = [];
  for (let index = 0; ; index++) {
    const { done, value } = await reader.read();
    if (done) break;
    if (index >= 4096) throw new Error("Too many entries");
    const { header, body } = value;
    if (header.type !== "file" && header.type !== "directory") { await body.cancel(); continue; }
    if (selected?.index === index) {
      if (header.size !== selected.size || header.type !== "file") throw new Error("Invalid member");
      return new Uint8Array(await new Response(body).arrayBuffer());
    }
    items.push({ path: header.name, size: header.size, directory: header.type === "directory",
      index, readable: header.type === "file" });
    await body.cancel();
  }
  if (selected) throw new Error("Missing member");
  return items;
}

function listing(text: string) {
  const items: ArchiveItem[] = [];
  for (const record of text.trimEnd().split(/\r?\n\r?\n/)) {
    if (items.length >= 4096) throw new Error("Too many entries");
    const fields = new Map<string, string>();
    for (const line of record.split(/\r?\n/)) {
      const split = line.indexOf(" = ");
      if (split > 0) fields.set(line.slice(0, split), line.slice(split + 3));
    }
    const path = fields.get("Path");
    if (!path) throw new Error("Missing archive path");
    const attributes = fields.get("Attributes") ?? "";
    const directory = fields.get("Folder") === "+" || attributes.startsWith("D");
    const link = fields.get("Symbolic Link") || fields.get("Hard Link") || /(?:^| )l[rwx-]{9}/.test(attributes);
    items.push({ path, size: Number(fields.get("Size")), directory, index: items.length,
      readable: !directory && !link && fields.get("Encrypted") !== "+" });
  }
  return items;
}

async function archive(request: Request) {
  if (request.format !== "7z") return tar(request);
  const { blob, selected } = request;
  const output = new Uint8Array(selected?.size ?? 2 * 1024 * 1024);
  let length = 0;
  const archive = await SevenZip({
    stdin: () => -1, stderr: () => {},
    stdout(byte) {
      if (length === output.length) throw new Error("Archive output limit exceeded");
      output[length++] = byte;
    },
  });
  // WORKERFS reads the Blob on demand. Member bytes go only to stdout, never to a path.
  archive.FS.mkdir("/input");
  archive.FS.mount(archive.WORKERFS, { blobs: [{ name: "archive", data: blob }] }, "/input");
  const mode = selected ? ["x", "-so", "-spd"] : ["l", "-slt"];
  const status = archive.callMain([...mode, "-t7z", "-ba", "-sccUTF-8", "--", "/input/archive",
    ...(selected ? [selected.path] : [])]) as unknown as number;
  if (status || selected && length !== selected.size) throw new Error("Incomplete archive");
  return selected ? output : listing(new TextDecoder("utf-8", { fatal: true }).decode(output.subarray(0, length)));
}

self.onmessage = ({ data }: MessageEvent<Request>) => {
  void archive(data).then(result => {
    if (result instanceof Uint8Array) self.postMessage(result, { transfer: [result.buffer] });
    else self.postMessage(result);
  }).catch(() => self.postMessage(null));
};
