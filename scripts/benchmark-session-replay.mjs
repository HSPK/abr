import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import WebSocket from "ws";
import { startDaemon } from "../dist/daemon.js";
import { startServer } from "../dist/server.js";
import { machineId, summary, timestamp } from "./session-workload.mjs";

const source = process.argv[2], samples = Number(process.env.ERGA_BENCH_SAMPLES ?? process.env.ABR_BENCH_SAMPLES ?? 5);
if (!source || !Number.isSafeInteger(samples) || samples < 1) {
  throw new Error("Usage: node scripts/benchmark-session-replay.mjs /path/to/events.jsonl");
}
process.umask(0o077);
const home = await mkdtemp(join(tmpdir(), "erga-replay-")), snapshot = join(home, "snapshot");
const token = randomUUID(), options = { token, port: 0, host: "127.0.0.1" };
const measurements = [];
let server, daemon, browser;
try {
  const original = await stat(source);
  if (!original.isFile()) throw new Error("Replay requires a regular journal file");
  await copyFile(source, snapshot, constants.COPYFILE_FICLONE);
  const current = await stat(source);
  if (current.ino !== original.ino || current.dev !== original.dev || current.ctimeMs !== original.ctimeMs || current.size !== original.size) {
    throw new Error("Journal changed during snapshot; use an inactive journal or an immutable private copy");
  }
  process.env.COPILOT_HOME = home;
  server = await startServer({ ...options, home: join(home, "server") });
  const origin = `http://127.0.0.1:${server.server.address().port}`;
  daemon = await startDaemon({ ...options, machineId, home: join(home, "daemon"), upstream: { url: origin, token } });
  browser = await chromium.launch();
  for (let i = 0; i < samples; i++) {
    const nativeSessionId = randomUUID(), id = `${machineId}:extension:${nativeSessionId}`;
    const dir = join(home, "session-state", nativeSessionId);
    await mkdir(dir, { recursive: true });
    await link(snapshot, join(dir, "events.jsonl"));
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    const socket = new WebSocket(`ws://127.0.0.1:${daemon.server.address().port}/bridge/extension`,
      { headers: { authorization: `Bearer ${token}` } });
    try {
      await once(socket, "open");
      const registered = once(socket, "message");
      socket.send(JSON.stringify({ type: "register", session: { id, nativeSessionId, machineId, generation: "replay",
        adapter: "extension", title: "Replay", cwd: home, connected: false, activity: "idle", updatedAt: timestamp,
        capabilities: { read: true, prompt: false, interrupt: false, terminal: false } } }));
      if (JSON.parse(String((await registered)[0])).type !== "registered") throw new Error("Replay registration failed");
      await page.route("**/*", route => {
        const url = new URL(route.request().url());
        return url.origin === origin && !url.pathname.endsWith("/avatar") ? route.continue() : route.abort();
      });
      await page.goto(origin);
      await page.locator("#token").fill(token);
      await page.locator("#connect").click();
      const group = page.locator("#session-list .project-toggle").first();
      await group.waitFor();
      if (await group.getAttribute("aria-expanded") === "false") await group.click();
      const card = page.locator(`.session-card[data-session-id="${id}"]`);
      await card.waitFor();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Performance.enable");
      const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
      const open = await card.evaluate(async card => {
        performance.clearResourceTimings();
        const viewport = document.getElementById("events"), start = performance.now();
        card.click();
        while (true) {
          await new Promise(requestAnimationFrame);
          const box = viewport.getBoundingClientRect();
          if (box.height && [...viewport.querySelectorAll(".event-content,.markdown,.tool-badge,.tool-toggle")].some(el => {
            const r = el.getBoundingClientRect();
            return r.height && r.bottom > box.top && r.top < box.bottom;
          })) break;
          if (performance.now() - start > 15000) throw new Error("No replay content painted");
        }
        await new Promise(requestAnimationFrame);
        const request = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname.endsWith("/bootstrap"));
        if (!request) throw new Error("First paint did not exercise a cold bootstrap");
        return { openMs: performance.now() - start, requestDelayMs: request.startTime - start,
          bootstrapMs: request.duration, payloadBytes: request.encodedBodySize };
      });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      // Separate cold paint from a settled reader: folded turns may prefill a second page.
      await page.locator("#events").evaluate(async viewport => {
        const start = performance.now();
        let last = "", stable = start;
        do {
          await new Promise(requestAnimationFrame);
          const key = `${viewport.dataset.oldestSequence}:${viewport.scrollHeight}`;
          if (key !== last) { last = key; stable = performance.now(); }
          if (performance.now() - stable >= 300) return;
        } while (performance.now() - start < 10000);
        throw new Error("Initial replay window did not settle");
      });
      const before = await metrics();
      const scroll = await page.locator("#events").evaluate(async viewport => {
        const frame = () => new Promise(requestAnimationFrame);
        const oldest = Number(viewport.dataset.oldestSequence), start = performance.now(), initialRows = Number(viewport.dataset.bufferedEvents);
        viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }));
        viewport.scrollTop = -viewport.scrollHeight;
        while (Number(viewport.dataset.oldestSequence) >= oldest) {
          if (performance.now() - start > 12000) throw new Error("Replay requires an earlier page");
          await frame();
        }
        await frame();
        const earlierMs = performance.now() - start;
        const previous = performance.getEntriesByType("resource").findLast(r => {
          const url = new URL(r.name);
          return url.pathname.endsWith("/events") && url.searchParams.has("before");
        });
        const times = [];
        const viewportBox = viewport.getBoundingClientRect();
        let last = await frame(), moved = 0, sawEarlier = false;
        for (let n = 0; n < 90; n++) {
          const from = viewport.scrollTop;
          viewport.scrollTop += n < 45 ? -72 : 72;
          moved += Math.abs(viewport.scrollTop - from);
          const now = await frame();
          times.push(now - last); last = now;
          if (!sawEarlier && n % 10 === 0) sawEarlier = [...viewport.querySelectorAll("[data-sequence]")].some(row => {
            if (Number(row.dataset.sequence) >= oldest) return false;
            const box = row.getBoundingClientRect();
            return box.height > 0 && box.bottom > viewportBox.top && box.top < viewportBox.bottom;
          });
        }
        if (moved < viewport.clientHeight) throw new Error("No sustained scroll in replay");
        if (!sawEarlier) throw new Error("Scrolled replay did not display earlier content");
        times.sort((a, b) => a - b);
        if (!previous) throw new Error("Replay did not exercise an earlier-page request");
        const pages = performance.getEntriesByType("resource").filter(r => new URL(r.name).pathname.endsWith("/events") && new URL(r.name).searchParams.has("before"));
        return { initialRows, firstEarlierMs: pages[0].duration, earlierMs, earlierRequestMs: previous.duration, scrollFrameP95Ms: times[Math.ceil(times.length * .95) - 1],
          slowFrames: times.filter(t => t > 25).length, scrolledPx: moved };
      });
      const after = await metrics();
      measurements.push({ ...open, ...scroll, layoutCount: after.LayoutCount - before.LayoutCount,
        layoutMs: (after.LayoutDuration - before.LayoutDuration) * 1000, scriptMs: (after.ScriptDuration - before.ScriptDuration) * 1000 });
    } finally { socket.terminate(); await page.close(); }
  }
  console.log(JSON.stringify({ bytes: (await stat(snapshot)).size, samples, ...Object.fromEntries(
    Object.keys(measurements[0]).map(k => [k, summary(measurements.map(row => row[k]))])) }));
} finally {
  await browser?.close(); await daemon?.close(); await server?.close();
  await rm(home, { recursive: true, force: true });
}
