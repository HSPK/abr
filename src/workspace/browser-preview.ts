import { connect } from "node:net";
import WebSocket, { createWebSocketStream } from "ws";
import type { WireMessage } from "../protocol.js";
import { websocketUrl } from "../shared/transport.js";

type Target = Extract<WireMessage, { type: "browser-preview" }>;

// Each HTTP exchange has its own flow-controlled stream, separate from conversation traffic.
export class BrowserPreviewChannels {
  private readonly channels = new Set<WebSocket>();
  constructor(private readonly server: { url: string; token: string }) {}

  open({ channel, host, port }: Target) {
    if (this.channels.size >= 48) return;
    const wire = new WebSocket(websocketUrl(this.server.url, "/bridge/preview"), {
      headers: { authorization: `Bearer ${this.server.token}`, "erga-channel": channel },
      handshakeTimeout: 8000, maxPayload: 1024 * 1024, perMessageDeflate: false,
    });
    this.channels.add(wire);
    wire.once("close", () => this.channels.delete(wire));
    wire.on("error", () => wire.terminate());
    wire.once("open", () => {
      const stream = createWebSocketStream(wire);
      const local = connect({ port, host: host === "[::1]" ? "::1" : host,
        // Never resolve even localhost through an external resolver.
        ...(host === "localhost" ? { lookup: (_name, options, callback) => {
          if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
          else callback(null, "127.0.0.1", 4);
        }, autoSelectFamily: true } : {}),
      });
      const timeout = setTimeout(() => local.destroy(), 6000);
      local.once("connect", () => clearTimeout(timeout));
      local.on("error", () => wire.terminate());
      local.once("close", () => { clearTimeout(timeout); if (!local.readableEnded) wire.terminate(); });
      stream.on("error", () => local.destroy());
      wire.once("close", () => local.destroy());
      stream.pipe(local).pipe(stream);
    });
  }

  close() {
    for (const channel of this.channels) channel.terminate();
    this.channels.clear();
  }
}
