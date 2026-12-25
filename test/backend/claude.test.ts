import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request, type Server } from "node:http";
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startDaemon } from "../../dist/daemon.js";
import { startServer } from "../../dist/server.js";
import { ErgaClient } from "../../dist/client.js";
import { sessionKey, type Command } from "../../dist/protocol.js";
import { ClaudeDelivery } from "../../dist/claude/delivery.js";
import { receiptDeadline } from "../../dist/sessions/commands.js";
import { StopChecks, StopWindows } from "../../dist/sessions/stop-window.js";
import { BridgeStore } from "../../dist/storage/store.js";
import { RuntimeStore } from "../../dist/storage/runtime-store.js";
import { setToolDetailCapture } from "../../dist/shared/config.js";

const options = { host: "127.0.0.1", port: 0, token: "claude-native-fixture-".repeat(3) };
function url(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
async function until<T>(read: () => Promise<T | undefined>) {
  for (let n = 0; n < 200; n++) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(15);
  }
  throw new Error("Fixture timed out");
}

test("Claude claims distinguish late first delivery from replay without an eviction cutoff", context => {
  const store = new BridgeStore(":memory:", { history: false });
  context.after(() => store.close());
  const instance = randomUUID(), legacy = randomUUID(), first = randomUUID();
  const claim = (id: string, serial?: number) => store.claimPermission("machine:claude:s", instance, id, serial);
  assert.ok(claim(legacy));
  for (let n = 2; n <= 257; n++) {
    assert.ok(claim(randomUUID()));
    assert.ok(claim(randomUUID(), n));
  }
  assert.ok(claim(first, 1));
  for (let n = 258; n <= 5000; n++) assert.ok(claim(randomUUID(), n));
  assert.ok(!claim(legacy));
  assert.ok(!claim(first, 5001));
  assert.ok(!claim(randomUUID(), 1));
  assert.ok(claim(randomUUID(), 5001));
  assert.ok(store.claimPermission("machine:claude:other", instance, first, 1));
  assert.ok(store.claimPermission("machine:claude:s", randomUUID(), first, 1));
  assert.doesNotMatch(JSON.stringify(store.realtimeSnapshot()), /permission_claims|request_hash|serial_hash/);
});

test("concurrent Claude permission claims have one winner and survive reopening the worker", async context => {
  const home = await mkdtemp("/tmp/erga-claude-claims-"), path = join(home, "daemon.sqlite");
  const session = "machine:claude:s", instance = randomUUID(), id = randomUUID(), legacy = randomUUID();
  let store = await RuntimeStore.open(path);
  context.after(async () => { await store.closeAsync(); await rm(home, { recursive: true, force: true }); });
  const results = await Promise.all(Array.from({ length: 8 }, () => store.claimPermission(session, instance, id, 1)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.ok(await store.claimPermission(session, instance, legacy));
  assert.ok(await store.claimPermission(session, instance, randomUUID()));
  await store.closeAsync();
  store = await RuntimeStore.open(path);
  assert.ok(!await store.claimPermission(session, instance, legacy));
  assert.ok(!await store.claimPermission(session, instance, randomUUID(), 1));
  assert.ok(!await store.claimPermission(session, instance, id, 2));
  assert.ok(await store.claimPermission(session, instance, randomUUID(), 2));
});

test("Claude queue drains beyond the delivery window, prioritizes stop, and never retries lost receipts", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: 1 });
  context.mock.method(performance, "now", () => Date.now());
  const queue = new ClaudeDelivery();
  const target = { sessionId: "fixture", generation: "g" };
  const prompts = Array.from({ length: 40 }, (_, i) => ({ ...target, kind: "prompt", id: randomUUID(), text: `Q${i}`, mode: "enqueue" } as const));
  const replies = prompts.map(p => queue.submit(p, "main"));
  const active: string[] = [];
  for (let command; (command = queue.take("main", active));) active.push(command.id);
  assert.ok(active.length > 0 && active.length < prompts.length);
  const stop = queue.submit({ ...target, kind: "interrupt", id: randomUUID() }, "main");
  const interrupt = queue.take("main", active)!;
  assert.equal(interrupt.kind, "interrupt");
  assert.ok(queue.receipt(interrupt.id, "completed"));
  assert.equal((await stop).status, "completed");
  context.mock.timers.tick(60000);
  assert.equal(queue.take("main", active), undefined);
  const lost = active.shift()!;
  assert.equal(queue.take("main", active), undefined);
  context.mock.timers.tick(10001);
  for (const id of active) assert.ok(queue.receipt(id, "accepted"));
  const delivered = new Set([lost, ...active]);
  for (let command; (command = queue.take("main", []));) {
    assert.ok(!delivered.has(command.id));
    delivered.add(command.id);
    assert.ok(queue.receipt(command.id, "accepted"));
  }
  assert.deepEqual([...delivered], prompts.map(p => p.id));
  assert.equal((await replies[0]!).status, "delivery_unknown");
  assert.ok((await Promise.all(replies.slice(1))).every(r => r.status === "accepted"));
  const waiting = queue.submit(prompts[0]!, "main");
  queue.close();
  assert.equal((await waiting).status, "rejected");
});

test("Claude never dispatches an expired stop after a full delivery window frees up", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: 1 });
  context.mock.method(performance, "now", () => Date.now());
  const queue = new ClaudeDelivery();
  const active: string[] = [];
  const requests = Array.from({ length: 33 }, () => queue.submit({
    kind: "interrupt", id: randomUUID(), generation: "g", sessionId: "s",
  }, "same-turn"));
  for (let stop; (stop = queue.take("same-turn", active));) active.push(stop.id);
  assert.equal(active.length, 32);
  context.mock.timers.tick(32828);
  queue.receipt(active[0]!, "completed");
  assert.equal(queue.take("same-turn", active), undefined);
  assert.equal((await requests.at(-1)!).status, "rejected");
  assert.equal((await requests[1]!).status, "delivery_unknown");
});

test("Claude does not restart the Stop deadline when the command reaches its adapter", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: 1 });
  context.mock.method(performance, "now", () => Date.now());
  const queue = new ClaudeDelivery();
  const result = queue.submit({ kind: "interrupt", id: randomUUID(), generation: "g", sessionId: "s" },
    "same-turn", undefined, Date.now() + 500);
  context.mock.timers.tick(500);
  assert.equal(queue.take("same-turn", []), undefined);
  assert.equal((await result).status, "rejected");
});

test("Claude Stop deducts transit and confirmation time across unrelated clocks, and rejects unverifiable frames", async context => {
  const command = { kind: "interrupt" as const, id: randomUUID(), sessionId: "s", generation: "g" };
  let now = 100_000;
  context.mock.method(performance, "now", () => now);
  const server = new StopWindows();
  const frame = { type: "command" as const, command, ...server.issue(command, receiptDeadline(command, "claude")!) };
  const daemon = new StopChecks(check => {
    const sent = now;
    now = 103_500; // Server receives the check 3.5s after it sent Stop.
    const remaining = server.remaining(check);
    now = sent + 800;
    daemon.finish(check.id, remaining);
    return true;
  });
  now = 101_000; // 3s in transit, daemon clock 2s behind.
  assert.equal(await daemon.check({ type: "command", command }), 0);
  assert.equal(await daemon.check({ ...frame, stopDeadline: undefined }), 0);
  assert.equal(await daemon.check({ ...frame, stopDeadline: frame.stopDeadline + 2000 }), 0);
  now = 101_000;
  const deadline = await daemon.check(frame);
  assert.equal(deadline, 127_500);
  const queue = new ClaudeDelivery();
  const result = queue.submit(command, "same-turn", undefined, deadline);
  now = 129_000; // T+31s; adding a fresh local deadline would still allow this Stop.
  assert.equal(queue.take("same-turn", []), undefined);
  assert.equal((await result).status, "rejected");
  assert.equal(await daemon.check(frame), 0, "a replay cannot renew the window");
});

test("Claude Stop cannot use a delayed confirmation or a disconnected check", async context => {
  let now = 1000;
  context.mock.method(performance, "now", () => now);
  const command = { kind: "interrupt" as const, id: randomUUID(), sessionId: "s", generation: "g" };
  const frame = { type: "command" as const, command, stopCheck: true as const, stopDeadline: 500_000 };
  const daemon = new StopChecks(() => true);
  const delayed = daemon.check(frame);
  now += 1500;
  daemon.finish(command.id, 1000);
  assert.equal(await delayed, 0);
  const disconnected = daemon.check(frame);
  daemon.close();
  assert.equal(await disconnected, 0);
});

test("Claude legacy polls and disappearing active fields cannot strand a queued prompt", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: 1 });
  context.mock.method(performance, "now", () => Date.now());
  for (const previouslyActive of [false, true]) {
    const queue = new ClaudeDelivery();
    const requests = Array.from({ length: 9 }, () => queue.submit({
      kind: "prompt", mode: "enqueue", text: "fixture", id: randomUUID(), generation: "g", sessionId: "s",
    }, "same-turn"));
    const active: string[] = [];
    for (let command; (command = queue.take("same-turn", previouslyActive ? active : undefined));) active.push(command.id);
    assert.equal(active.length, 8);
    context.mock.timers.tick(32828);
    const ninth = queue.take("same-turn")!;
    assert.ok(!active.includes(ninth.id));
    assert.ok(queue.receipt(ninth.id, "accepted"));
    const results = await Promise.all(requests);
    assert.ok(results.slice(0, 8).every(r => r.status === "delivery_unknown"));
    assert.equal(results[8]?.status, "accepted");
  }
});

test("Claude Mod → daemon → server: exact delivery, bounded native sync and one-shot decisions", async context => {
  const home = await mkdtemp("/tmp/erga-claude-"), machineId = randomUUID(), id = randomUUID();
  const old = process.env.CLAUDE_CONFIG_DIR;
  const oldOffline = process.env.ERGA_CLAUDE_OFFLINE;
  process.env.ERGA_CLAUDE_OFFLINE = "1";
  process.env.CLAUDE_CONFIG_DIR = home;
  const server = await startServer({ ...options, home });
  const client = new ErgaClient(url(server.server), options.token);
  const daemon = await startDaemon({ ...options, home, machineId, claude: true, upstream: { url: url(server.server), token: options.token } });
  context.after(async () => {
    await daemon.close();
    await server.close();
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old;
    if (oldOffline === undefined) delete process.env.ERGA_CLAUDE_OFFLINE; else process.env.ERGA_CLAUDE_OFFLINE = oldOffline;
    await rm(home, { recursive: true, force: true });
  });
  const socketPath = join(home, "claude.sock");
  assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
  const sessionId = sessionKey(machineId, "claude", id), instance = randomUUID();
  const folder = join(home, "projects", "-work"), transcript = join(folder, `${id}.jsonl`);
  await mkdir(folder, { recursive: true });
  const binding = { id, instance, generation: undefined as string | undefined };
  function post(path: string, data: object, status = 200) {
    return new Promise<{ generation: string; command?: Command; action?: string; commandId?: string }>((ok, fail) => {
      const req = request({ socketPath, path: `/${path}`, method: "POST", headers: { "content-type": "application/json" } }, res => {
        let raw = "";
        res.on("data", chunk => { raw += chunk; });
        res.on("end", () => res.statusCode === status ? ok(JSON.parse(raw)) : fail(new Error(`${path}: HTTP ${res.statusCode}`)));
      });
      req.on("error", fail);
      req.end(JSON.stringify({ ...binding, ...data }));
    });
  }
  const poll = { cwd: "/work", transcript, revision: 1, status: "idle" };
  await post("poll", { ...poll, transcript: join(home, `${id}.jsonl`) }, 403);
  binding.generation = (await post("poll", poll)).generation;
  await post("poll", { ...poll, generation: randomUUID() }, 410);
  const session = await until(async () => (await client.sessions()).find(s => s.id === sessionId));
  assert.equal(session.generation, binding.generation);
  await context.test("more than 64 opted-in terminals can register independently", async () => {
    for (let i = 0; i < 65; i++) {
      const other = randomUUID();
      const reply = await post("poll", { ...poll, id: other, generation: undefined,
        instance: randomUUID(), transcript: join(folder, `${other}.jsonl`) });
      assert.notEqual(reply.generation, session.generation);
    }
    await until(async () => (await client.sessions()).filter(s => s.adapter === "claude" && s.connected).length === 66 ? true : undefined);
  });
  await assert.rejects(client.readHistory(session, { operation: "history", options: {} }), /not found/i);
  const line = (type: string, content: unknown, extra = {}) => JSON.stringify({
    message: { content, role: type }, type, uuid: randomUUID(), timestamp: new Date().toISOString(), sessionId: id, ...extra,
  }) + "\n";
  await writeFile(transcript, line("user", "hello") + line("user", "private-meta", { isMeta: true }) +
    line("assistant", "private-child", { isSidechain: true }) + line("assistant", "private-other", { sessionId: randomUUID() }) +
    line("assistant", [{ type: "thinking", text: "private-thinking" }, { type: "image", source: { data: "x".repeat(500000) } },
      { type: "text", text: `answer ${options.token}` }, { type: "tool_use", name: "Read", id: "call", input: { text: "private-input" } }]) +
    line("user", [{ type: "tool_result", tool_use_id: "call", content: "private-result" }]) + '{"type":"assistant"');
  const open = async () => {
    const [tail, navigation] = await Promise.all([
      client.readHistory(session, { operation: "sync", options: { tail: true, after: 0, usersAfter: 0 } }),
      client.readHistory(session, { operation: "user-overview" }),
    ]);
    assert.equal(tail.historyEpoch, navigation.historyEpoch);
    assert.ok("samples" in navigation && "users" in tail);
    assert.equal(navigation.samples[0]?.id, tail.users.messages[0]?.id);
    assert.equal(navigation.samples[0]?.generation, `native:${tail.historyEpoch}`);
    return tail;
  };
  const first = await open();
  assert.ok("users" in first);
  assert.deepEqual(first.events.events.map(e => e.event.type), ["user.message", "assistant.message", "tool.execution_start", "tool.execution_complete"]);
  assert.equal(first.users.messages[0]?.preview, "hello");
  assert.doesNotMatch(JSON.stringify(first), /private-|claude-native-fixture/);
  const { highWatermark: after, historyEpoch } = first;
  const toolQuery = { operation: "tool-details", historyEpoch, toolCallId: "call" } as const;
  const disabled = await client.readHistory(session, toolQuery);
  assert.ok("tool" in disabled && !disabled.tool && disabled.status === "unavailable");
  await setToolDetailCapture(true, home);
  const tool = await client.readHistory(session, toolQuery);
  assert.ok("tool" in tool && tool.tool?.arguments?.includes("private-input") && tool.tool.output === "private-result");
  const wrong = await client.readHistory(session, { ...toolQuery, eventId: "other" });
  assert.ok("tool" in wrong && wrong.status === "missing");
  await setToolDetailCapture(false, home);
  assert.deepEqual(await client.readHistory(session, toolQuery), disabled);
  await post("poll", { ...poll, revision: 2, turnId: "main", preview: { id: randomUUID(), text: "partial", tool: "Read" } });
  const stream = await client.readHistory(session, { operation: "sync", historyEpoch, options: { after, usersAfter: after } });
  assert.ok("users" in stream && stream.preview?.text === "partial" && stream.preview.tool === "Read");
  assert.equal(stream.highWatermark, after);
  assert.equal(stream.events.events.length, 0);
  await post("poll", { ...poll, revision: 3, turnId: "main", preview: {
    id: randomUUID(), offset: 20000, text: "x".repeat(9210) + "latest",
  } });
  const rolled = await client.readHistory(session, { operation: "sync", historyEpoch, options: { after, usersAfter: after } });
  assert.ok("users" in rolled && rolled.preview?.text.endsWith("latest") && rolled.preview.offset === 21024);
  await post("poll", { ...poll, revision: 3 });
  await appendFile(transcript, "}\n" + line("user", "second") + line("assistant", "other"));
  const next = await client.readHistory(session, { operation: "sync", historyEpoch, options: { after, usersAfter: after, limit: 1 } });
  assert.ok("users" in next && next.events.hasMore && next.events.cursor < next.highWatermark);
  assert.equal(next.preview, undefined);
  const overview = await client.readHistory(session, { operation: "user-overview", historyEpoch });
  assert.ok("total" in overview && overview.total === 2);
  const replaced = Array.from({ length: 80 }, (_, i) => line("user", `Q${i}`)).join("");
  await writeFile(transcript, replaced);
  await assert.rejects(client.readHistory(session, { operation: "history", historyEpoch, options: {} }), /changed/i);
  const second = await open();
  assert.notEqual(second.historyEpoch, historyEpoch);
  await writeFile(transcript, replaced.replace("Q0", "R0"));
  await assert.rejects(client.readHistory(session, { operation: "user-overview", historyEpoch: second.historyEpoch }), /changed/i);
  const third = await open();
  assert.notEqual(third.historyEpoch, second.historyEpoch);
  assert.equal(third.users.messages[0]?.preview, "R0");
  await context.test("Claude command envelopes show the typed command without rewriting ordinary messages", async () => {
    const clear = `<command-name>/clear</command-name>
            <command-message>clear</command-message>
            <command-args></command-args>`;
    const args = clear.replaceAll("clear", "compact").replace("<command-args>", `<command-args>focus on ${options.token}`);
    const literal = [`Example: ${clear}`, `${clear} trailing`, clear.replace(">clear<", ">other<"),
      "<command-name>/clear</command-name>", clear.replaceAll("\n            ", "")];
    await writeFile(transcript, line("user", clear) + line("user", [{ type: "text", text: args }]) +
      literal.map(text => line("user", text)).join("") + line("assistant", clear));
    const page = await open();
    assert.deepEqual(page.events.events.map(entry => entry.event.data.content),
      ["/clear", "/compact focus on [redacted]", ...literal, clear]);
    assert.equal(page.users.messages[0]?.preview, "/clear");
    assert.equal(page.events.events[1]?.event.data.contentRedacted, true);
    const first = page.events.events[0]!;
    const detail = await client.readHistory(session, { operation: "event", eventId: first.event.id,
      sequence: first.sequence, historyEpoch: page.historyEpoch });
    assert.ok("event" in detail && detail.event.data.content === "/clear");
    const search = await client.readHistory(session, { operation: "search", options: { q: "/compact focus" } });
    assert.ok("events" in search && Array.isArray(search.events));
    assert.deepEqual(search.events.map(entry => entry.sequence), [2]);
  });
  await context.test("Claude command offsets always refer to the same visible text in both directions", async () => {
    const envelope = (args: string) => `<command-name>/compact</command-name>
            <command-message>compact</command-message>
            <command-args>${args}</command-args>`;
    for (const size of [32759, 32760, 33000, 34000, 35000, 98500]) {
      const args = "a".repeat(32758) + (size > 35000 ? "😀" : "") + "b".repeat(size - 32759) + "Z";
      const text = `/compact ${args}`, raw = envelope(args);
      await writeFile(transcript, line("user", raw) + line("user", [{ type: "text", text: raw }]));
      const page = await open();
      assert.equal(page.events.events.length, 2);
      for (const row of page.events.events) {
        assert.equal(row.event.data.fullContentLength, text.length);
        assert.equal(row.event.data.content, text.slice(0, 2048));
        let offset: number | undefined = 0, joined = "";
        const read = async (at: number) => {
          const reply = await client.readHistory(session, { operation: "event", eventId: row.event.id, sequence: row.sequence,
            historyEpoch: page.historyEpoch, offset: at });
          assert.ok("event" in reply);
          const data = reply.event.data;
          assert.equal(data.fullContentLength, text.length);
          assert.equal(data.contentOffset, at);
          assert.doesNotMatch(String(data.content), /[\uD800-\uDFFF]/u);
          return data;
        };
        let last = 0;
        while (offset !== undefined) {
          last = offset;
          const data = await read(offset);
          joined += data.content;
          offset = data.nextContentOffset as number | undefined;
        }
        assert.ok(joined === text);
        offset = last;
        joined = "";
        while (offset !== undefined) {
          const data = await read(offset);
          joined = data.content + joined;
          offset = data.previousContentOffset as number | undefined;
        }
        assert.ok(joined === text);
      }
      await post("poll", poll);
    }
    const search = await client.readHistory(session, { operation: "search", options: { q: "bbbZ" } });
    assert.ok("events" in search && Array.isArray(search.events) && search.events.length === 2);
    assert.doesNotMatch(JSON.stringify(search.events), /command-args/);
    const markup = await client.readHistory(session, { operation: "search", options: { q: "command-name" } });
    assert.ok("events" in markup && Array.isArray(markup.events) && !markup.events.length);
    const malformed = envelope("x".repeat(35000) + "<tag>");
    await writeFile(transcript, line("user", malformed));
    const literal = await open();
    assert.equal(literal.events.events[0]?.event.data.fullContentLength, malformed.length);
    assert.equal(literal.events.events[0]?.event.data.content, malformed.slice(0, 2048));
  });
  const target = { sessionId, generation: session.generation };
  await context.test("only exact public inline user images can be read and no bytes appear in inventory", async () => {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=";
    const image = { source: { data, media_type: "image/png", type: "base64" }, type: "image" };
    const remote = { type: "image", source: { type: "url", url: "https://example.invalid/image.png" } };
    const literal = "[Image](abr-image:Image%201) hello";
    await writeFile(transcript, line("user", [image, { type: "text", text: literal }, remote]) +
      line("user", Array(17).fill(image)) + line("user", [image], { isMeta: true }) + line("assistant", [image]) +
      line("user", [remote, image]) + line("user", [remote]));
    const page = await open();
    assert.equal(page.events.events.length, 4);
    assert.doesNotMatch(JSON.stringify(page), /iVBOR|example\.invalid/);
    assert.equal(page.users.messages[0]?.preview, literal);
    assert.match(String(page.events.events[0]?.event.data.imageNotice), /1 unsupported/);
    assert.match(String(page.events.events[3]?.event.data.content), /1 unsupported/);
    assert.deepEqual(page.users.messages.map(entry => entry.imageIndices), [[0], Array.from({ length: 17 }, (_, i) => i), [1], undefined]);
    const row = page.events.events[1]!;
    const query = { operation: "image", eventId: row.event.id, sequence: row.sequence, historyEpoch: page.historyEpoch, index: 16 } as const;
    const found = await client.readHistory(session, query);
    assert.ok("status" in found && found.status === "ready" && found.data === data);
    await assert.rejects(client.readHistory(session, { ...query, sequence: 1 }), /not found/);
    const sparse = page.events.events[2]!;
    const secondImage = await client.readHistory(session, { ...query, sequence: sparse.sequence, eventId: sparse.event.id, index: 1 });
    assert.ok("status" in secondImage && secondImage.status === "ready" && secondImage.data === data);
    await writeFile(transcript, line("user", Array(513).fill(image)));
    const many = await open();
    assert.equal(many.users.messages[0]?.imageIndices?.length, 513);
    await writeFile(transcript, line("user", Array.from({ length: 513 }, () => ({ type: "text", text: "x" }))) +
      line("user", "latest"));
    const tail = await client.readHistory(session, { operation: "history", options: { tail: true, limit: 1 } });
    assert.ok("events" in tail && Array.isArray(tail.events) && tail.events.length === 1);
    assert.equal(tail.events[0]?.event.data.content, "latest");
    assert.equal(tail.events[0]?.sequence, 514);
    await writeFile(transcript, line("user", Array(1200).fill(image)));
    await assert.rejects(client.readHistory(session, { operation: "history", options: {} }), /metadata read budget/);
    const [before, after] = line("user", [image, { type: "text", text: "caption" }]).split(data);
    await writeFile(transcript, before!);
    const chunk = "A".repeat(1024 * 1024);
    for (let i = 0; i < 22; i++) await appendFile(transcript, chunk);
    await appendFile(transcript, after!);
    const large = await client.readHistory(session, { operation: "history", options: { compact: true } });
    assert.ok("events" in large && Array.isArray(large.events));
    assert.equal(large.events[0]?.event.data.content, "caption");
    assert.match(String(large.events[0]?.event.data.imageNotice), /16 MiB read budget/);
    await post("poll", poll);
  });
  await context.test("history segments round-trip astral Unicode, retain offsets and redact across boundaries", async () => {
    const large = "A".repeat(32767) + "😀" + "B".repeat(300000) + "final";
    const secret = "x".repeat(32750) + options.token + " after";
    await writeFile(transcript, line("user", "first") + line("assistant", [
      { type: "thinking", text: "never show" }, { type: "text", text: large }, { type: "text", text: secret },
      ...Array.from({ length: 9 }, (_, i) => ({ type: "text", text: "t".repeat(39000) + `tail-${i}` })),
    ]));
    const page = await open();
    const read = (index: number, offset?: number) => {
      const row = page.events.events[index]!;
      return client.readHistory(session, { operation: "event", historyEpoch: page.historyEpoch,
        sequence: row.sequence, eventId: row.event.id, ...(offset === undefined ? {} : { offset }) });
    };
    let offset: number | undefined, joined = "";
    do {
      const part = await read(1, offset);
      assert.ok("event" in part);
      const data = part.event.data;
      assert.equal(data.contentOffset, offset ?? 0);
      assert.equal(data.fullContentLength, large.length);
      assert.ok(typeof data.content === "string" && !/[\uD800-\uDFFF]/u.test(data.content) && data.content.length <= 32769);
      joined += data.content;
      offset = data.nextContentOffset as number | undefined;
    } while (offset !== undefined);
    assert.equal(joined, large);
    const tail = await read(2, 32768);
    assert.ok("event" in tail);
    assert.equal(tail.event.data.previousContentOffset, 0);
    assert.equal(tail.event.data.content, "[redacted] after");
    const later = await read(11, 32768);
    assert.ok("event" in later && String(later.event.data.content).endsWith("tail-8"));
    const hit = await client.readHistory(session, { operation: "search", options: { q: "tail-8" } });
    assert.ok("events" in hit && Array.isArray(hit.events) && hit.events.length === 1);
    assert.equal(hit.events[0]?.event.id, page.events.events[11]?.event.id);
    assert.match(String(hit.events[0]?.event.data.searchPreview), /tail-8/);
    await assert.rejects(read(1, large.length), /offset/);
    await appendFile(transcript, line("user", "later"));
    const next = await client.readHistory(session, { operation: "sync", historyEpoch: page.historyEpoch,
      options: { after: page.highWatermark, usersAfter: page.highWatermark } });
    assert.ok("users" in next && next.events.events[0]?.event.data.content === "later");
  });
  const prompt = { ...target, id: randomUUID(), kind: "prompt", text: "isolated", mode: "enqueue" } as const;
  assert.equal((await client.submit(prompt)).status, "queued");
  assert.deepEqual(await until(async () => (await post("poll", poll)).command), prompt);
  await post("receipt", { commandId: prompt.id, status: "accepted" });
  await until(async () => (await client.command(prompt.id)).result.status === "accepted" ? true : undefined);
  assert.equal((await client.submit(prompt)).status, "accepted");
  assert.equal((await post("poll", poll)).command, undefined);
  if (process.env.ERGA_TEST_CLAUDE_WAIT === "1") await context.test("active Queue remains pending beyond both 30s hops", async () => {
    const queued = { ...prompt, id: randomUUID() };
    await client.submit(queued);
    const entry = await until(async () => (await post("poll", { ...poll, active: [] })).command);
    assert.equal(entry.id, queued.id);
    const deadline = Date.now() + 31000;
    while (Date.now() < deadline) {
      await delay(1000);
      assert.equal((await post("poll", { ...poll, active: [queued.id] })).command, undefined);
    }
    assert.equal((await client.command(queued.id)).result.status, "queued");
    assert.equal((await daemon.store.commandReceipt(queued.id))?.result.status, "queued");
    await post("receipt", { commandId: queued.id, status: "accepted" });
    await until(async () => (await client.command(queued.id)).result.status === "accepted" ? true : undefined);
    assert.equal((await client.submit(queued)).status, "accepted");
    assert.equal((await post("poll", { ...poll, active: [] })).command, undefined);
  });
  await assert.rejects(client.submit({ ...prompt, id: randomUUID(), generation: randomUUID() }), /changed/);
  await assert.rejects(client.slash(session, "/help"), /Unsupported/);
  const requestId = randomUUID();
  const decision = post("permission", { requestId, tool: "Read", input: '{"file_path":"fixture"}' });
  const pending = await until(async () => (await client.interactions(session)).requests[0]);
  await assert.rejects(client.respond(session, requestId, "0".repeat(64), { action: "allow_once" }), /changed/);
  const accepted = await client.respond(session, requestId, pending.fingerprint, { action: "allow_once" });
  const answer = await decision;
  assert.equal(answer.commandId, accepted.commandId);
  assert.equal(answer.action, "allow_once");
  await post("receipt", { commandId: answer.commandId, status: "accepted" });
  await post("permission", { requestId, tool: "Read", input: '{"file_path":"fixture"}' }, 409);
  await assert.rejects(client.respond(session, requestId, pending.fingerprint, { action: "allow_once" }), /changed/);
  const approvals = Array.from({ length: 18 }, (_, i) => ({
    requestId: randomUUID(), serial: i + 1, tool: "Read", input: JSON.stringify({ file_path: `fixture-${i}` }),
  }));
  const decisions = approvals.map(value => post("permission", value));
  await until(async () => daemon.store.getSession(sessionId)?.pendingInteractions === 18 ? true : undefined);
  const snapshot = await client.interactions(session);
  assert.equal(snapshot.requests.length, 16);
  assert.ok(snapshot.incomplete);
  for (let i = 0; i < 18; i++) {
    const request = (await client.interactions(session)).requests[0]!;
    const receipt = await client.respond(session, request.requestId, request.fingerprint, { action: "deny" });
    await until(async () => daemon.store.getSession(sessionId)?.pendingInteractions === 17 - i ? true : undefined);
    await post("receipt", { commandId: receipt.commandId, status: "accepted" });
  }
  assert.ok((await Promise.all(decisions)).every(d => d.action === "deny"));
  await post("poll", { ...poll, status: "busy", turnId: "turn-1" });
  await until(async () => server.store.getSession(sessionId)?.capabilities.interrupt ? true : undefined);
  if (process.env.ERGA_TEST_CLAUDE_WAIT === "1") await context.test("an expired Stop cannot slip through when the Mod frees a slot", async () => {
    const active: string[] = [];
    const busy = { ...poll, status: "busy", turnId: "turn-1", active };
    for (let i = 0; i < 32; i++) {
      const sent = await client.interrupt(session);
      const entry = await until(async () => (await post("poll", busy)).command);
      assert.equal(entry.id, sent.commandId);
      active.push(entry.id);
    }
    const blocked = await client.interrupt(session);
    await until(async () => (await daemon.store.commandReceipt(blocked.commandId))?.result);
    const started = Date.now();
    while (Date.now() - started < 28_500) {
      assert.equal((await post("poll", busy)).command, undefined);
      await delay(500);
    }
    await delay(32_000 - (Date.now() - started));
    await post("receipt", { commandId: active.shift(), status: "completed" });
    assert.equal((await post("poll", busy)).command, undefined);
    await until(async () => (await client.command(blocked.commandId)).result.status === "rejected" ? true : undefined);
    assert.equal((await daemon.store.commandReceipt(blocked.commandId))?.result.status, "rejected");
  });
  const stop = await client.interrupt(session);
  await until(async () => (await daemon.store.commandReceipt(stop.commandId))?.result);
  assert.equal((await post("poll", { ...poll, turnId: "turn-2" })).command, undefined);
  await until(async () => (await client.command(stop.commandId)).result.status === "rejected" ? true : undefined);
  const uncertain = await client.send(session, "do not resend");
  assert.equal((await until(async () => (await post("poll", poll)).command)).id, uncertain.commandId);
  await post("detach", {});
  await post("poll", poll, 410);
  await until(async () => server.store.getSession(sessionId)?.connected === false ? true : undefined);
  const saved = await client.readHistory(session, { operation: "history", options: { tail: true, limit: 1 } });
  assert.ok("events" in saved && Array.isArray(saved.events) && saved.events[0]?.event.data.content === "later");
  await appendFile(transcript, line("user", "not shared"));
  await assert.rejects(client.readHistory(session, { operation: "history", options: {} }), /reconnect Claude/);
  const replacement = await post("poll", { ...poll, generation: undefined });
  assert.notEqual(replacement.generation, session.generation);
  await until(async () => server.store.getSession(sessionId)?.generation === replacement.generation ? true : undefined);
  await until(async () => (await client.command(uncertain.commandId)).result.status === "delivery_unknown" ? true : undefined);
  await assert.rejects(client.send(session, "stale"), /changed/);
  await post("receipt", { commandId: uncertain.commandId, status: "accepted" }, 410);
  binding.generation = replacement.generation;
  await post("permission", approvals[0]!, 409);
  await post("permission", { ...approvals[0], requestId: randomUUID() }, 409);
  await post("permission", { ...approvals[0], serial: 19 }, 409);
  await post("permission", { requestId, tool: "Read", input: '{"file_path":"fixture"}' }, 409);
  const rebound = server.store.getSession(sessionId)!;
  assert.equal((await client.interactions(rebound)).requests.length, 0);
  const fresh = post("permission", { ...approvals[0], serial: 19, requestId: randomUUID() });
  const current = await until(async () => (await client.interactions(rebound)).requests[0]);
  await client.respond(rebound, current.requestId, current.fingerprint, { action: "deny" });
  const final = await fresh;
  assert.equal(final.action, "deny");
  await post("receipt", { commandId: final.commandId, status: "accepted" });
});
