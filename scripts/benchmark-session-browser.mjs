import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import WebSocket from "ws";
import { startDaemon } from "../dist/daemon.js";
import { startServer } from "../dist/server.js";
import { machineId, profiles, record, seed, summary } from "./session-workload.mjs";

const samples = +(process.env.ERGA_BENCH_SAMPLES ?? process.env.ABR_BENCH_SAMPLES ?? 5);
if (!Number.isSafeInteger(samples) || samples < 1) throw new Error("Invalid ERGA_BENCH_SAMPLES");
const home = await mkdtemp(join(tmpdir(), "erga-session-browser-"));
process.env.COPILOT_HOME = home;
const token = randomUUID(), origin = server => `http://127.0.0.1:${server.address().port}`;
const serviceOptions = { token, port: 0, host: "127.0.0.1" };
let server, daemon, browser;
const sockets = new Set(), rows = {};
try {
  server = await startServer({ ...serviceOptions, home: join(home, "server") });
  const url = origin(server.server);
  daemon = await startDaemon({ ...serviceOptions, machineId, home: join(home, "daemon"), upstream: { url, token } });
  browser = await chromium.launch();
  for (let i = 0; i < samples; i++) {
    const targets = [];
    for (const name of ["medium", "children", "small", "ranged", "long", "pressed"]) {
      const fixture = await seed(home, name === "pressed" ? "medium" : name);
      if (name === "pressed") {
        fixture.session.title = name;
        await appendFile(fixture.path, record(profiles.medium.records, "assistant.message", { content: "## End of pressed" }));
      }
      const socket = new WebSocket(`${origin(daemon.server).replace("http:", "ws:")}/bridge/extension`,
        { headers: { authorization: `Bearer ${token}` } });
      sockets.add(socket);
      await once(socket, "open");
      const registered = once(socket, "message");
      socket.send(JSON.stringify({ type: "register", session: fixture.session }));
      if (JSON.parse(String((await registered)[0])).type !== "registered") throw new Error("Fixture registration failed");
      targets.push(fixture);
    }
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    try {
      // Capture elapsed time in Chromium, not Playwright's locator polling/dispatch time.
      await page.addInitScript(() => {
        const json = Response.prototype.json;
        window.benchJson = [];
        window.benchRequests = [];
        const fetch = window.fetch;
        window.fetch = function (request, ...rest) {
          window.benchRequests.push({ path: new URL(request.url ?? request, location.href).pathname, at: performance.now() });
          return fetch.call(this, request, ...rest);
        };
        Response.prototype.json = async function () {
          const value = await json.call(this);
          if (/\/(?:bootstrap|sync)\?/.test(this.url)) window.benchJson.push({ url: this.url, end: performance.now() });
          return value;
        };
      });
      await page.goto(url);
      await page.locator("#token").fill(token);
      await page.locator("#connect").click();
      await page.locator("#session-list .project-toggle").first().waitFor();
      for (const group of await page.locator("#session-list .project-toggle").all()) {
        if (await group.getAttribute("aria-expanded") === "false") await group.click();
      }
      const measure = async (label, target, live = false, pressMs = 0) => {
        const card = `.session-card[data-session-id="${target.session.id}"]`;
        await page.locator(card).waitFor();
        await page.evaluate(async ({ card, live, pressMs }) => {
          performance.clearResourceTimings();
          window.benchJson.length = 0;
          window.benchRequests.length = 0;
          if (pressMs) {
            document.querySelector(card).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
            await new Promise(resolve => setTimeout(resolve, pressMs));
          }
          window.benchStart = performance.now();
          if (!live) document.querySelector(card).click();
        }, { card, live, pressMs });
        if (live) await appendFile(target.path, record(profiles.medium.records, "assistant.message", { content: "## Live update" }));
        const result = await page.evaluate(async ({ text, start }) => {
          const begin = window.benchStart;
          let found = false;
          while (performance.now() - begin < 12000) {
            await new Promise(requestAnimationFrame);
            const viewport = document.querySelector("#events").getBoundingClientRect();
            found = [...document.querySelectorAll("#events h2")].some(h => {
              const rect = h.getBoundingClientRect();
              return h.textContent === text && rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
            });
            if (found) break;
          }
          if (!found) throw new Error(`Missing rendered sentinel: ${text}`);
          await new Promise(requestAnimationFrame);
          const paint = performance.now() - begin;
          const bootstrap = performance.getEntriesByType("resource").findLast(r => r.startTime >= begin && new URL(r.name).pathname.endsWith(start));
          const json = window.benchJson.findLast(entry => entry.url === bootstrap?.name);
          return { paint, requests: window.benchRequests.length,
            ...(bootstrap ? { requestDelay: bootstrap.startTime - begin, network: bootstrap.duration, payload: bootstrap.encodedBodySize,
            concurrentNavigation: window.benchRequests.filter(r => r.at < bootstrap.responseEnd && /\/user-(overview|window|messages)$/.test(r.path)).length,
            responseToPaint: begin + paint - bootstrap.responseEnd } : {}),
            ...(json ? { decodeAfterResponse: json.end - bootstrap.responseEnd, jsonToPaint: begin + paint - json.end } : {}) };
        }, { text: live ? "Live update" : `End of ${target.session.title}`, start: live ? "/sync" : "/bootstrap" });
        for (const [k, v] of Object.entries(result)) ((rows[label] ??= {})[k] ??= []).push(v);
        await page.waitForFunction(() => document.querySelector("#events")?.dataset.cacheState === "fresh");
      };
      const pressed = targets.pop();
      for (const target of targets) {
        await measure(`${target.session.title}-cold`, target);
        if (target.session.title === "ranged") {
          await page.locator("#events").hover();
          await page.mouse.wheel(0, -1);
          await page.waitForTimeout(200);
          const actions = await page.evaluate(async () => {
            const viewport = document.querySelector("#events");
            async function painted(ready) {
              const start = performance.now();
              while (!ready()) {
                if (performance.now() - start > 12000) throw new Error("Historical reading did not advance");
                await new Promise(requestAnimationFrame);
              }
              await new Promise(requestAnimationFrame);
              await new Promise(requestAnimationFrame);
              return performance.now() - start;
            }
            const oldest = +viewport.dataset.oldestSequence;
            viewport.scrollTop = viewport.clientHeight * 1.5 - viewport.scrollHeight;
            const earlier = await painted(() => +viewport.dataset.oldestSequence < oldest);
            document.querySelector("#user-overview").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
            const index = await painted(() => !document.querySelector("#user-index-panel").hidden && document.querySelector(".message-marker"));
            const search = document.querySelector("#user-index-search");
            search.value = "Question 0";
            search.dispatchEvent(new Event("input", { bubbles: true }));
            const marker = () => [...document.querySelectorAll(".message-marker")].find(el => el.textContent.includes("Question 0"));
            const lookup = await painted(marker);
            marker().click();
            const jump = await painted(() => [...viewport.querySelectorAll(".event-content")].some(el => el.textContent === "Question 0"));
            return { earlier, index, lookup, jump };
          });
          for (const [k, v] of Object.entries(actions)) ((rows["ranged-reading"] ??= {})[k] ??= []).push(v);
        }
      }
      await measure("medium-restored", targets[0]);
      await measure("medium-live-watch", targets[0], true);
      await measure("medium-cold-after-80ms-press", pressed, false, 80);
    } finally { await page.close(); }
    for (const socket of sockets) socket.terminate();
    sockets.clear();
  }
  for (const [operation, row] of Object.entries(rows)) console.log(JSON.stringify({ operation, samples,
    ...Object.fromEntries(Object.entries(row).map(([k, v]) => [k, summary(v)])) }));
} finally {
  for (const socket of sockets) socket.terminate();
  await browser?.close(); await daemon?.close(); await server?.close();
  await rm(home, { recursive: true, force: true });
}
