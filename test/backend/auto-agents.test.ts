import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { manageClaudeMod } from "../../dist/claude/install.js";
import { initialize, setAutoAgents } from "../../dist/shared/config.js";
import { startDaemon } from "../../dist/daemon.js";

test("Claude auto-install only replaces and removes its own link", async t => {
  const home = await mkdtemp("/tmp/erga-mod-"), config = join(home, ".claude");
  t.after(() => rm(home, { recursive: true, force: true }));
  const link = join(config, "skills", "erga");
  await manageClaudeMod(home, true, config);
  const first = await readlink(link);
  assert.deepEqual(await readFile(join(link, "hooks/register.ts")),
    await readFile(new URL("../../extensions/claude/hooks/register.ts", import.meta.url)));
  await manageClaudeMod(home, true, config);
  assert.equal(await readlink(link), first);
  await manageClaudeMod(home, false, config);
  await assert.rejects(lstat(link), { code: "ENOENT" });
  await symlink(home, link);
  await assert.rejects(manageClaudeMod(home, true, config), /left unchanged/);
  await manageClaudeMod(home, false, config);
  assert.equal(await readlink(link), home);
  await unlink(link);
  await mkdir(link);
  await writeFile(join(link, "SKILL.md"), "user-owned");
  await assert.rejects(manageClaudeMod(home, true, config), /left unchanged/);
  assert.equal(await readFile(join(link, "SKILL.md"), "utf8"), "user-owned");
});

test("automatic native setup reuses the official socket and reattaches all loaded threads after disconnect", async t => {
  const home = await mkdtemp("/tmp/erga-auto-"), previous = process.env;
  const socket = join(home, "codex.sock"), bin = join(home, "codex");
  const options = { home, host: "127.0.0.1", port: 0, token: randomUUID(), machineId: randomUUID() };
  process.env = { HOME: home, PATH: home, ERGA_SERVER_TOKEN: "fixture-only", CLAUDE_CONFIG_DIR: join(home, ".claude") };
  const wss = new WebSocketServer({ noServer: true });
  const { createServer } = await import("node:http");
  const server = createServer();
  server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req)));
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  t.after(async () => {
    await daemon?.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await server[Symbol.asyncDispose]();
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  await initialize(home);
  await writeFile(bin, `#!/bin/sh
test "$*" = "app-server daemon start" || exit 2
test -z "$ERGA_SERVER_TOKEN" || exit 3
echo started >> "$HOME/starts"
echo '{"status":"alreadyRunning","socketPath":"${socket}"}'
`, { mode: 0o700 });
  server.listen(socket);
  await once(server, "listening");
  await chmod(socket, 0o600);
  const ids = [randomUUID(), randomUUID()];
  wss.on("connection", ws => ws.on("message", raw => {
    const { id, method, params } = JSON.parse(raw.toString());
    if (method === "initialized") return;
    const thread = { id: params.threadId, cwd: home, status: { type: "idle" } };
    const result = method === "initialize" ? { userAgent: "codex/fixture" } :
      method === "thread/loaded/list" ? { data: ids } :
      method === "thread/queue/list" ? { data: [] } : { thread };
    ws.send(JSON.stringify({ id, result }));
  }));
  daemon = await startDaemon(options);
  await assert.rejects(lstat(join(home, "starts")), { code: "ENOENT" });
  await daemon.close();
  await setAutoAgents(true, home);
  daemon = await startDaemon(options);
  const connected = () => daemon!.store.sessions().filter(s => s.connected);
  const waitForBoth = async (old: string[] = []) => {
    for (let i = 0; i < 250; i++) {
      if (connected().length === 2 && connected().every(s => !old.includes(s.generation))) return;
      await delay(20);
    }
    assert.fail("Missing Codex sessions");
  };
  await waitForBoth();
  assert.ok((await lstat(join(home, "claude.sock"))).isSocket());
  assert.ok((await lstat(join(home, ".claude/skills/erga"))).isSymbolicLink());
  const generations = connected().map(s => s.generation);
  for (const ws of wss.clients) ws.terminate();
  await waitForBoth(generations);
  assert.deepEqual(connected().map(s => s.nativeSessionId).sort(), ids.sort());
  assert.equal(await readFile(join(home, "starts"), "utf8"), "started\nstarted\n");
});
