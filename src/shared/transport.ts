import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import WebSocket from "ws";
import { MAX_COMMAND_BYTES } from "../../extensions/copilot/image-input.mjs";
import { wireSchema, type WireMessage } from "../protocol.js";

export function authorized(request: IncomingMessage, token: string, allowProtocol = false): boolean {
  const header = request.headers.authorization;
  const protocol = allowProtocol
    ? request.headers["sec-websocket-protocol"]?.split(",").map((part) => part.trim()).find((part) => part.startsWith("abr-token."))
    : undefined;
  const supplied = header?.startsWith("Bearer ") ? header.slice(7) : protocol?.slice("abr-token.".length);
  if (!supplied) return false;
  const actual = Buffer.from(supplied);
  const expected = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function sendWire(socket: WebSocket, message: WireMessage): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > MAX_COMMAND_BYTES) {
    socket.close(1013, "Slow consumer; reconnect to replay");
    return false;
  }
  socket.send(JSON.stringify(message));
  return true;
}

export function parseWire(data: WebSocket.RawData): WireMessage {
  return wireSchema.parse(JSON.parse(data.toString()));
}

export function websocketUrl(base: string, path: string, options: { allowRemoteHttp?: boolean } = {}): string {
  const url = new URL(base);
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw new Error("Unsupported server URL protocol");
  if (url.username || url.password || url.search || url.hash) throw new Error("Server URL must not contain credentials, queries or fragments");
  if (url.pathname !== "/") throw new Error("Server URL must be an origin, without a path");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!local && ["http:", "ws:"].includes(url.protocol) &&
      !(options.allowRemoteHttp && path === "/bridge/daemon")) throw new Error("Remote bridge connections require HTTPS/WSS");
  url.protocol = ["https:", "wss:"].includes(url.protocol) ? "wss:" : "ws:";
  url.pathname = path;
  return url.toString();
}
