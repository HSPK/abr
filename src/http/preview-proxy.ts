import { request, type IncomingMessage, type ServerResponse, type IncomingHttpHeaders } from "node:http";
import type { Duplex } from "node:stream";
import { createWebSocketStream, type WebSocket } from "ws";
import type { PreviewTarget } from "../protocol/browser-preview.js";

const requestFields = new Set(["accept", "accept-encoding", "accept-language", "content-type", "content-length",
  "range", "if-range", "if-none-match", "if-modified-since", "user-agent", "cache-control", "last-event-id"]);

export function previewFailure(output: ServerResponse | Duplex, status: number, reason: string) {
  if (output.destroyed || output.writableEnded) return;
  if (!("writeHead" in output)) { output.end(`HTTP/1.1 ${status} Error\r\nConnection: close\r\n\r\n`); return; }
  if (output.headersSent) { output.destroy(); return; }
  output.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  output.end(reason);
}

function responseHeaders(headers: IncomingHttpHeaders, local: URL, origin: string) {
  const result = { ...headers };
  for (const key of ["connection", "upgrade", "transfer-encoding", "keep-alive", "trailer", "set-cookie",
    "clear-site-data", "alt-svc", "strict-transport-security", "service-worker-allowed", "proxy-authenticate",
    "www-authenticate", "access-control-allow-origin", "access-control-allow-credentials"]) delete result[key];
  result["cache-control"] = "private, no-store";
  result["referrer-policy"] = "no-referrer";
  if (result.location) {
    const destination = new URL(result.location, local);
    if (destination.origin !== local.origin || destination.username || destination.password) throw new Error("Outside preview");
    result.location = origin + destination.pathname + destination.search + destination.hash;
  }
  return result;
}

export function proxyPreview(wire: WebSocket, target: PreviewTarget, origin: string, incoming: IncomingMessage,
  output: ServerResponse | Duplex, head?: Buffer) {
  const local = new URL(`http://${target.host}:${target.port}${incoming.url}`);
  const headers: IncomingHttpHeaders = { host: local.host, connection: head ? "Upgrade" : "close" };
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (requestFields.has(key) || head && key.startsWith("sec-websocket-")) headers[key] = value;
  }
  if (incoming.headers.origin) headers.origin = local.origin;
  if (head) headers.upgrade = "websocket";
  const stream = createWebSocketStream(wire);
  const fail = () => {
    // Cloudflare replaces 502 documents with an unembeddable error page. Keep API errors as 502.
    const destination = incoming.headers["sec-fetch-dest"];
    const navigation = destination === "iframe" || destination === "document" ||
      (!destination && incoming.headers.accept?.includes("text/html"));
    if (navigation && "writeHead" in output && !output.headersSent && !output.destroyed) {
      output.writeHead(424, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      output.end(`<!doctype html><html data-erga-unavailable><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Local service unavailable</title><p>Cannot reach ${local.host}. Check that the HTTP service is running and reload.</p></html>`);
    } else previewFailure(output, 502, "Local service unavailable. Check the port and reload.");
    stream.destroy();
  };
  stream.on("error", fail);
  const call = request({ method: incoming.method, path: incoming.url, headers, createConnection: () => stream });
  const timer = setTimeout(() => call.destroy(new Error("Preview timeout")), 30000);
  call.on("close", () => clearTimeout(timer));
  call.on("error", fail);
  output.once("close", () => { call.destroy(); stream.destroy(); });
  call.on("response", response => {
    clearTimeout(timer);
    response.on("error", fail);
    if (!("writeHead" in output)) return fail();
    try {
      output.writeHead(response.statusCode ?? 502, responseHeaders(response.headers, local, origin));
      response.pipe(output);
    } catch { fail(); }
  });
  call.on("upgrade", (res, socket, pending) => {
    clearTimeout(timer);
    if (!head || res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== "websocket") return fail();
    output.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n");
    for (const name of ["sec-websocket-accept", "sec-websocket-protocol", "sec-websocket-extensions"]) {
      if (res.headers[name]) output.write(`${name}: ${res.headers[name]}\r\n`);
    }
    output.write("\r\n");
    if (pending.length) output.write(pending);
    if (head.length) socket.write(head);
    socket.pipe(output).pipe(socket);
  });
  if (head) call.end();
  else incoming.pipe(call);
}
