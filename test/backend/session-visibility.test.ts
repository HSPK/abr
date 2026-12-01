import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { Server } from "node:http";
import WebSocket from "ws";
import { Command } from "commander";
import { NativeHistoryReader } from "../../dist/history/native-history.js";
import { listedSessions, registeredProcessState } from "../../dist/sessions/session-visibility.js";
import { registrationSchema, sessionKey, type Session } from "../../dist/protocol.js";
import { registerSessionCommands } from "../../dist/cli/session-cli.js";
import { startDaemon } from "../../dist/daemon.js";
import { startServer } from "../../dist/server.js";

function session(overrides: Partial<Session> = {}): Session {
  const nativeSessionId = randomUUID();
  return {
    id: `machine:extension:${nativeSessionId}`, nativeSessionId, machineId: "machine", adapter: "extension",
    generation: "generation", title: "Not a fallback name", cwd: "/fixture", pid: 123,
    connected: false, activity: "unknown", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false }, ...overrides,
  };
}

test("offline missing-directory entries are omitted even without a replacement on their shared host", () => {
  const missing = session({ nativeDirectory: "missing", processState: "present" });
  const live = session({ connected: true, nativeDirectory: "present" });
  const archived = session({ nativeDirectory: "present" });
  const unverified = session({ nativeDirectory: "unknown" });
  const onlineMissing = session({ connected: true, nativeDirectory: "missing" });
  const otherMachine = session({ machineId: "another", nativeDirectory: "missing" });
  const otherProject = session({ cwd: "/another", nativeDirectory: "missing" });
  const otherPid = session({ pid: 456, nativeDirectory: "missing" });
  const noPid = session({ pid: undefined, nativeDirectory: "missing" });
  const otherAdapter = session({ adapter: "process", nativeDirectory: "missing" });
  const entries = [missing, live, archived, unverified, onlineMissing, otherMachine, otherProject, otherPid, noPid, otherAdapter];
  assert.deepEqual(listedSessions(entries), [live, archived, unverified, onlineMissing, otherAdapter]);
  assert.equal(entries.length, 10);
  assert.equal(listedSessions(entries)[0], live);
  assert.deepEqual(listedSessions([missing]), []);
  assert.deepEqual(listedSessions([missing, { ...live, connected: false }]).map(s => s.id), [live.id]);
  assert.equal(listedSessions([missing, { ...live, nativeDirectory: "unknown" }]).length, 1);
  assert.equal(listedSessions([{ ...missing, nativeDirectory: "present" }, live]).length, 2);
  assert.equal(listedSessions([{ ...missing, connected: true }, live]).length, 2);
});

test("registrations cannot supply daemon-observed process, directory or history timestamps", () => {
  const live = session({ connected: true });
  assert.equal("historyUpdatedAt" in registrationSchema.parse({ ...live, historyUpdatedAt: live.updatedAt }), false);
  assert.equal("nativeDirectory" in registrationSchema.parse({ ...live, nativeDirectory: "missing" }), false);
  assert.equal("processState" in registrationSchema.parse({ ...live, processState: "missing" }), false);
});

test("missing registered PIDs hide offline sessions without hiding live bridges or uncertain process checks", () => {
  const missing = session({ processState: "missing", nativeDirectory: "present" });
  const live = session({ processState: "missing", connected: true });
  const uncertain = session({ processState: "unknown" });
  const noPid = session({ pid: undefined, processState: "missing" });
  assert.deepEqual(listedSessions([missing, live, uncertain, noPid]), [live, uncertain, noPid]);
  assert.equal(registeredProcessState(process.pid), "present");
  assert.equal(registeredProcessState(123, () => { throw Object.assign(new Error("not found"), { code: "ESRCH" }); }), "missing");
  assert.equal(registeredProcessState(123, () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); }), "unknown");
  assert.equal(registeredProcessState(0, () => { throw new Error("Must not probe process group"); }), "unknown");
});

test("directory evidence distinguishes absent sessions from empty, unsafe or unavailable roots", async context => {
  const home = await mkdtemp(join(process.cwd(), ".abr-directory-state-"));
  const reader = new NativeHistoryReader({ copilotHome: home });
  context.after(async () => { reader.close(); await rm(home, { recursive: true, force: true }); });
  const nativeId = randomUUID();
  assert.equal(await reader.directoryState(nativeId), "unknown");
  await mkdir(join(home, "session-state"));
  assert.equal(await reader.directoryState(nativeId), "missing");
  await mkdir(join(home, "session-state", nativeId));
  assert.equal(await reader.directoryState(nativeId), "present", "an empty but real session directory must remain visible");
  assert.equal(await reader.directoryState("../outside"), "unknown");
  const linkedId = randomUUID();
  await symlink(join(home, "session-state", nativeId), join(home, "session-state", linkedId));
  assert.equal(await reader.directoryState(linkedId), "unknown");
  const file = join(home, "session-state", nativeId, "events.jsonl"), date = new Date("2020-06-01T10:00:00Z");
  await writeFile(file, "history metadata does not require decoding records\n");
  await utimes(file, date, date);
  assert.deepEqual(await reader.inventoryMetadata(nativeId), { nativeDirectory: "present", historyUpdatedAt: date.toISOString() });
  assert.deepEqual(await reader.inventoryMetadata(linkedId), { nativeDirectory: "unknown" });
  const emptyId = randomUUID();
  await mkdir(join(home, "session-state", emptyId));
  await symlink(file, join(home, "session-state", emptyId, "events.jsonl"));
  assert.deepEqual(await reader.inventoryMetadata(emptyId), { nativeDirectory: "present" });
  assert.equal(reader.stats().bytesRead, 0);
});

test("CLI list omits an isolated missing-directory entry but exact-ID info still resolves it", async context => {
  const missing = session({ cwd: "/closed", nativeDirectory: "missing", processState: "present" });
  const live = session({ connected: true, nativeDirectory: "present" });
  const output: string[] = [];
  context.mock.method(console, "log", (value: string) => output.push(value));
  const program = new Command();
  registerSessionCommands(program, async () => ({
    sessions: async () => [missing, live],
    send: async () => { throw new Error("Unexpected send"); },
    interrupt: async () => { throw new Error("Unexpected interrupt"); },
  }));
  await program.parseAsync(["session", "list", "--json"], { from: "user" });
  assert.deepEqual(JSON.parse(output.pop()!).sessions.map((s: Session) => s.id), [live.id]);
  await program.parseAsync(["session", "info", missing.id, "--json"], { from: "user" });
  assert.equal(JSON.parse(output.pop()!).id, missing.id);
});

test("daemon checks an isolated offline session on a live shared host and restores it when files appear", async context => {
  const home = await mkdtemp(join(process.cwd(), ".abr-visibility-integration-"));
  const previousHome = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = join(home, "copilot");
  const sockets: WebSocket[] = [];
  const services: Awaited<ReturnType<typeof startServer>>[] = [];
  context.after(async () => {
    for (const socket of sockets) socket.terminate();
    for (const service of services.reverse()) await service.close();
    if (previousHome === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const origin = (server: Server) => {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };
  const token = "visibility-integration-test-token";
  const machineId = randomUUID();
  const old = session({ machineId, pid: process.pid, cwd: "/fixture/old-workspace" });
  old.id = sessionKey(machineId, "extension", old.nativeSessionId);
  const live = session({ machineId, pid: process.pid });
  live.id = sessionKey(machineId, "extension", live.nativeSessionId);
  await mkdir(join(process.env.COPILOT_HOME, "session-state", live.nativeSessionId), { recursive: true });
  const file = join(process.env.COPILOT_HOME, "session-state", live.nativeSessionId, "events.jsonl");
  const past = new Date("2020-01-02T03:04:05Z");
  await writeFile(file, "{}\n");
  await utimes(file, past, past);
  const server = await startServer({ host: "127.0.0.1", port: 0, token, home: join(home, "server") });
  services.push(server);
  const daemon = await startDaemon({
    host: "127.0.0.1", port: 0, token, home: join(home, "daemon"), machineId,
    upstream: { url: origin(server.server), token },
  });
  services.push(daemon);
  const register = async (target: Session) => {
    const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`,
      ["abr", `abr-token.${token}`]);
    sockets.push(socket);
    await once(socket, "open");
    const registered = once(socket, "message");
    socket.send(JSON.stringify({ type: "register", session: registrationSchema.parse(target) }));
    await registered;
    return socket;
  };
  const oldSocket = await register(old);
  const liveSocket = await register(live);
  const closed = once(oldSocket, "close");
  oldSocket.close();
  await closed;
  const waitFor = async (ready: () => boolean) => {
    const deadline = Date.now() + 20000;
    while (!ready()) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for directory metadata");
      await delay(20);
    }
  };
  await waitFor(() => server.store.getSession(old.id)?.nativeDirectory === "missing");
  await waitFor(() => server.store.getSession(live.id)?.historyUpdatedAt === past.toISOString());
  const heartbeat = once(liveSocket, "message");
  liveSocket.send(JSON.stringify({ type: "heartbeat" }));
  await heartbeat;
  assert.equal(daemon.store.getSession(live.id)?.historyUpdatedAt, past.toISOString());
  assert.equal(server.store.getSession(live.id)?.processState, "present");
  const response = await fetch(`${origin(server.server)}/api/sessions`, { headers: { authorization: `Bearer ${token}` } });
  const inventory = await response.json() as { sessions: Session[] };
  assert.equal(inventory.sessions.length, 2, "canonical inventory retains exact IDs");
  assert.deepEqual(listedSessions(inventory.sessions).map(s => s.id), [live.id]);
  assert.equal(daemon.store.getSession(old.id)?.connected, false);
  await mkdir(join(process.env.COPILOT_HOME, "session-state", old.nativeSessionId));
  await waitFor(() => server.store.getSession(old.id)?.nativeDirectory === "present");
  assert.equal(listedSessions(server.store.sessions()).length, 2);
});
