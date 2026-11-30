import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { WebAuth } from "../http/web-auth.js";
import { sendWire } from "../shared/transport.js";
import { terminalBrowserSchema, type TerminalOutput } from "../protocol/machine-terminal-protocol.js";

interface Client {
  request: IncomingMessage; timer: NodeJS.Timeout;
  binding?: { daemon: WebSocket; machineId: string; channelId: string };
}
export class MachineTerminalRelay {
  readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024,
    perMessageDeflate: {
      threshold: 256,
      zlibDeflateOptions: { level: 3 },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
    },
  });
  private readonly clients = new Map<WebSocket, Client>();
  private readonly channels = new Map<string, WebSocket>();
  constructor(private readonly auth: WebAuth, private readonly owner: (id: string) => WebSocket | undefined,
    private readonly capable: (socket: WebSocket) => boolean) {
    this.wss.on("connection", (socket, request) => {
      if (this.clients.size >= 32) { socket.close(1013, "Too many terminal connections"); return; }
      const timer = setTimeout(() => this.closeClient(socket, 1008, "Terminal attachment required"), 10000);
      this.clients.set(socket, { request, timer });
      socket.on("message", (data, binary) => {
        if (!this.authenticate(socket)) return;
        try {
          if (binary) throw new Error("Unexpected binary frame");
          const message = terminalBrowserSchema.parse(JSON.parse(data.toString()));
          const client = this.clients.get(socket)!;
          if (message.type === "attach") {
            if (client.binding) throw new Error("Cannot change a terminal connection target");
            const daemon = this.owner(message.machineId);
            if (!daemon || daemon.readyState !== WebSocket.OPEN) { this.error(socket, "Machine is offline"); return; }
            if (!this.capable(daemon)) { this.error(socket, "Update the owning daemon to enable terminal streaming"); return; }
            const channelId = randomUUID();
            client.binding = { daemon, machineId: message.machineId, channelId };
            this.channels.set(channelId, socket);
            clearTimeout(client.timer);
            if (!sendWire(daemon, { type: "machine-terminal-control", machineId: message.machineId, channelId,
              command: { type: "attach", terminalId: message.terminalId, cols: message.cols, rows: message.rows } })) {
              this.error(socket, "Machine disconnected while attaching terminal");
            }
          } else {
            const binding = client.binding;
            if (!binding || this.owner(binding.machineId) !== binding.daemon) throw new Error("Terminal connection changed");
            if (!sendWire(binding.daemon, { type: "machine-terminal-control", machineId: binding.machineId,
              channelId: binding.channelId, command: message })) this.error(socket, "Machine disconnected; input was not retried");
          }
        } catch { this.closeClient(socket, 1008, "Invalid terminal control frame"); }
      });
      socket.on("error", () => this.closeClient(socket, 1011, "Terminal connection failed"));
      socket.on("close", () => this.remove(socket));
    });
  }
  authenticate(socket: WebSocket) {
    const client = this.clients.get(socket);
    if (!client || socket.readyState !== WebSocket.OPEN) return false;
    try { this.auth.authenticate(client.request, { requireOrigin: true }); return true; }
    catch { this.closeClient(socket, 4401, "Browser session is no longer authenticated"); return false; }
  }
  receive(daemon: WebSocket, message: TerminalOutput) {
    const socket = this.channels.get(message.channelId);
    if (!socket) return;
    const client = this.clients.get(socket);
    if (client?.binding?.daemon !== daemon || client.binding.machineId !== message.machineId ||
        this.owner(message.machineId) !== daemon) throw new Error("Terminal output ownership mismatch");
    if (!this.authenticate(socket)) return;
    const data = JSON.stringify(message.event);
    if (socket.bufferedAmount + Buffer.byteLength(data) > 256 * 1024) {
      this.closeClient(socket, 1013, "Terminal client is too slow"); return;
    }
    socket.send(data);
    if (message.event.type === "error") this.closeClient(socket, 4000, "Terminal stream stopped");
  }
  invalidate(daemon: WebSocket) {
    for (const [socket, client] of this.clients) if (client.binding?.daemon === daemon) this.closeClient(socket, 1012, "Machine connection changed");
  }
  private error(socket: WebSocket, message: string) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "error", message }));
    this.closeClient(socket, 4000, "Terminal unavailable");
  }
  private remove(socket: WebSocket) {
    const client = this.clients.get(socket);
    if (!client) return;
    clearTimeout(client.timer);
    this.clients.delete(socket);
    if (client.binding) {
      const { daemon, machineId, channelId } = client.binding;
      this.channels.delete(channelId);
      sendWire(daemon, { type: "machine-terminal-control", machineId, channelId, command: { type: "detach" } });
    }
  }
  private closeClient(socket: WebSocket, code: number, message: string) {
    this.remove(socket);
    if (socket.readyState === WebSocket.CLOSED) return;
    socket.close(code, message);
    const timer = setTimeout(() => socket.terminate(), 1000);
    timer.unref();
    socket.once("close", () => clearTimeout(timer));
  }
  async close() {
    for (const socket of this.clients.keys()) { this.remove(socket); socket.terminate(); }
    for (const socket of this.wss.clients) socket.terminate();
    await new Promise<void>(resolve => this.wss.close(() => resolve()));
  }
}
