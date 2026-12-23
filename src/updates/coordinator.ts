import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import { newer, releaseChanged, type UpdateReply, type UpdateStatus } from "../protocol/updates.js";
import { HttpError } from "../shared/service.js";
import { sendWire } from "../shared/transport.js";
import { version } from "../shared/version.js";
import { latestRelease, preparationTimeoutMs } from "./release.js";
import { manualUpdate, type RuntimeUpdate } from "./runtime.js";

type Peer = UpdateStatus["daemons"][number] & { socket: WebSocket };
type Pending = { peer: Peer; target: string; activate: boolean; finish: (error?: string) => void };
const manualDaemonUpdates = new Set([
  "Automatic updates require abr-daemon.service under user systemd.",
  "Automatic updates require abr daemon run as the main process of a persistent user systemd service.",
  manualUpdate("daemon"),
]);

export class UpdateCoordinator {
  private readonly peers = new Map<string, Peer>();
  private readonly pending = new Map<string, Pending>();
  private latest: string | null = null;
  private phase: UpdateStatus["phase"] = "idle";
  private error: string | null = null;
  private checkedAt = 0;
  private closed = false;
  constructor(private runtime: Pick<RuntimeUpdate, "prepare" | "activate">, private guard: () => void,
    private lookup = latestRelease) {}

  register(id: string, socket: WebSocket, hostname: string, reported?: string) {
    this.peers.set(id, { id, socket, hostname, version: reported ?? null });
    for (const request of this.pending.values()) {
      if (request.peer.id !== id || request.peer.socket === socket) continue;
      request.finish(request.activate && reported === request.target ? undefined : "Reconnected without the requested version.");
    }
  }
  disconnect(id: string, socket: WebSocket) {
    if (this.peers.get(id)?.socket === socket) this.peers.delete(id);
    for (const request of this.pending.values()) {
      if (request.peer.socket === socket && !request.activate) request.finish("Disconnected during preparation.");
    }
  }
  close() {
    this.closed = true;
    for (const request of this.pending.values()) request.finish("Server is shutting down.");
  }
  receive(socket: WebSocket, reply: UpdateReply) {
    const request = this.pending.get(reply.id);
    if (request?.peer.socket !== socket) return;
    if (!request.activate && reply.error && manualDaemonUpdates.has(reply.error)) {
      // Older Web clients already treat a null version as manual-only. Reprobe on reconnect.
      request.peer.version = null;
      request.finish();
    } else if (!request.activate || reply.error) request.finish(reply.error);
  }
  private request(peer: Peer, target: string, action: "prepare" | "activate") {
    return new Promise<void>((resolve, reject) => {
      const id = randomUUID();
      const activate = action === "activate";
      const finish = (error?: string) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(new Error(`${peer.hostname}: ${error}`));
        else resolve();
      };
      const timer = setTimeout(() => finish(activate ? "Restart not confirmed." : "Preparation timed out."),
        activate ? 120000 : preparationTimeoutMs);
      timer.unref();
      this.pending.set(id, { peer, target, activate, finish });
      if (!sendWire(peer.socket, { type: "update-request", id, action, version: target, machineId: peer.id })) finish("Disconnected.");
    });
  }
  status(): UpdateStatus {
    return { current: version, latest: this.latest, phase: this.phase, error: this.error,
      daemons: [...this.peers.values()].map(({ id, hostname, version }) => ({ id, hostname, version })) };
  }
  private get busy() { return this.phase !== "idle" && this.phase !== "failed"; }
  private fail(error: unknown) {
    this.phase = "failed";
    this.error = error instanceof Error ? error.message : "Update failed.";
    if (this.error.includes(releaseChanged)) this.latest = null;
  }
  refresh() {
    if (Date.now() - this.checkedAt > 60 * 60 * 1000) void this.check();
  }
  async check() {
    if (this.busy || Date.now() - this.checkedAt < 5000 && this.latest) return;
    this.checkedAt = Date.now();
    this.phase = "checking";
    this.error = null;
    try {
      this.latest = (await this.lookup()).version;
      this.phase = "idle";
    } catch (error) {
      this.latest = null;
      this.fail(error);
    }
  }
  install(target: string) {
    if (this.busy || this.latest !== target || this.closed) throw new HttpError(409, "Update unavailable. Check again.");
    const peers = [...this.peers.values()].filter(peer => peer.version);
    const upgrade = newer(target, version);
    const outdated = peers.filter(peer => peer.version && newer(target, peer.version));
    if (!upgrade && !outdated.length) throw new HttpError(409, "Already up to date.");
    this.phase = "preparing";
    this.error = null;
    void this.run(target, peers, outdated, upgrade).catch(error => this.fail(error));
  }
  private async run(target: string, peers: Peer[], outdated: Peer[], upgrade: boolean) {
    const guard = () => {
      if (this.closed) throw new Error("Server is shutting down.");
      this.guard();
    };
    guard();
    const prepare = outdated.map(peer => this.request(peer, target, "prepare"));
    if (upgrade) prepare.push(this.runtime.prepare(target));
    await complete(prepare);
    guard();
    const managed = peers.filter(peer => peer.version);
    const prepared = outdated.filter(peer => peer.version);
    if (managed.some(peer => this.peers.get(peer.id)?.socket !== peer.socket)) throw new Error("A daemon changed. Check again.");
    this.phase = "daemons";
    await complete(prepared.map(peer => this.request(peer, target, "activate")));
    const confirmVersions = () => {
      if (managed.some(peer => this.peers.get(peer.id)?.version !== (prepared.includes(peer) ? target : peer.version))) {
        throw new Error("Daemon versions could not be confirmed.");
      }
    };
    if (upgrade) {
      this.phase = "server";
      await this.runtime.activate(target, () => {
        guard();
        confirmVersions();
      });
      setTimeout(() => this.fail(new Error("Server restart not confirmed. Check the service log.")), 120000).unref();
    } else {
      confirmVersions();
      this.phase = "idle";
    }
  }
}

async function complete(jobs: Promise<void>[]) {
  const failures = (await Promise.allSettled(jobs)).filter(result => result.status === "rejected");
  if (failures.length) throw new Error(failures.map(result => result.reason.message).join(" "));
}
