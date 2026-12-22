import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";
import { writeFile } from "node:fs/promises";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  await openSidebar(page);
  await card.click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("compressed startup assets and inventory render the conversation with smaller transfers", async ({ page }, info) => {
  await login(page);
  const transfers = await page.evaluate(paths => paths.map(path => {
    const entry = performance.getEntriesByType("resource").find(entry => {
      const url = new URL(entry.name);
      return url.pathname === path && !url.searchParams.has("version");
    });
    return { path, encodedBytes: entry?.encodedBodySize ?? 0, decodedBytes: entry?.decodedBodySize ?? 0 };
  }), ["/assets/app.js", "/assets/index.css", "/api/sessions"]);
  for (const transfer of transfers) {
    expect(transfer.encodedBytes, transfer.path).toBeGreaterThan(0);
    expect(transfer.encodedBytes, transfer.path).toBeLessThan(transfer.decodedBytes / 2);
  }
  await info.attach("startup-transfers", { body: JSON.stringify(transfers), contentType: "application/json" });
});

test("refresh reuses unchanged public assets and still receives a fresh HTML nonce", async ({ page }, info) => {
  await login(page);
  const nonce = await page.locator('meta[name="abr-style-nonce"]').getAttribute("content");
  await page.reload();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  expect(await page.locator('meta[name="abr-style-nonce"]').getAttribute("content")).not.toBe(nonce);
  const transfers = await page.evaluate(() => ["/assets/app.js", "/assets/index.css"].map(path => {
    const entry = performance.getEntriesByType("resource").findLast(entry => new URL(entry.name).pathname === path);
    return { path, transferBytes: entry?.transferSize, decodedBytes: entry?.decodedBodySize };
  }));
  for (const transfer of transfers) {
    expect(transfer.decodedBytes, transfer.path).toBeGreaterThan(1024);
    expect(transfer.transferBytes, transfer.path).toBeLessThan(1024);
  }
  await info.attach("refresh-transfers", { body: JSON.stringify(transfers), contentType: "application/json" });
});

test("refresh startup latency is measured with delayed authenticated reads", async ({ page }, info) => {
  await login(page);
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.selection?.id)).toBe(PAYMENTS);
  const reads = [];
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path !== "/api/auth/session" && path !== "/api/sessions" && !path.endsWith("/bootstrap")) return route.continue();
    const record = { path, started: Date.now() };
    reads.push(record);
    const response = await route.fetch();
    await new Promise(resolve => setTimeout(resolve, 120));
    record.finished = Date.now();
    await route.fulfill({ response });
  });
  const start = Date.now();
  await page.reload();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  const result = { refreshMs: Date.now() - start, reads: reads.map(read => ({
    ...read, started: read.started - start, finished: read.finished === undefined ? undefined : read.finished - start,
  })) };
  await writeFile(info.outputPath("refresh-performance.json"), JSON.stringify(result, null, 2));
  await info.attach("refresh-performance", { body: JSON.stringify(result), contentType: "application/json" });
});

test("a cold conversation opens with one small bootstrap without waiting for a slow inventory refresh", async ({ page, request }, info) => {
  let release;
  const reads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.includes(encodeURIComponent(DOCS)) && /\/(bootstrap|events|user-messages|sync)$/.test(url.pathname)) reads.push(url);
  });
  await control(request, "session", { id: DOCS, patch: { connected: false } });
  await login(page);
  await page.route(url => url.pathname === "/api/sessions", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await control(request, "session", { id: PAYMENTS, patch: { modelName: "Inventory refresh" } });
    await expect.poll(() => typeof release).toBe("function");
    const started = Date.now();
    await select(page, DOCS);
    await expect(page.locator("#events")).toContainText("Documentation build is complete");
    const firstPaintMs = Date.now() - started;
    await info.attach("cold-first-paint", { body: JSON.stringify({ firstPaintMs }), contentType: "application/json" });
    expect(firstPaintMs).toBeLessThan(1500);
    expect(reads.filter(url => url.pathname.endsWith("/bootstrap"))).toHaveLength(1);
    expect(reads.find(url => url.pathname.endsWith("/bootstrap")).searchParams.get("limit")).toBe("80");
    expect(reads.filter(url => url.searchParams.get("tail") === "true")).toHaveLength(0);
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  } finally { release?.(); }
});

test("pressing a cold session starts one read without switching and catches up after release", async ({ page, request }) => {
  await login(page);
  const card = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  const bootstrap = url => url.pathname.endsWith(`/${encodeURIComponent(DOCS)}/bootstrap`);
  let reads = 0;
  page.on("request", req => { if (bootstrap(new URL(req.url()))) reads++; });
  await card.hover();
  await Promise.all([page.waitForResponse(response => bootstrap(new URL(response.url()))), page.mouse.down()]);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await control(request, "events", { id: DOCS, type: "assistant.message", prefix: "During press", count: 1 });
  await page.mouse.up();
  await expect(page.locator("#events")).toContainText("During press");
  expect(reads).toBe(1);
});

test("a canceled touch does not select a session or reuse its speculative response", async ({ page }) => {
  await login(page);
  const card = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  const nextRead = () => page.waitForResponse(response =>
    new URL(response.url()).pathname.endsWith(`/${encodeURIComponent(DOCS)}/bootstrap`));
  await Promise.all([nextRead(), card.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true, button: 0 })]);
  await card.dispatchEvent("pointercancel", { pointerType: "touch", isPrimary: true });
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await Promise.all([nextRead(), card.press("Enter")]);
  await expect(page.locator("#events")).toContainText("Documentation build is complete");
});

test("opening another session reads its history while the previous command response is pending", async ({ page, request }) => {
  await login(page);
  let release, submissions = 0;
  await page.route("**/api/commands", async route => {
    submissions++;
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await page.locator("#message").fill("Keep this command bound to Payments");
    await page.locator("#message").press("Enter");
    await expect.poll(() => typeof release).toBe("function");
    await select(page, DOCS);
    await expect(page.locator("#events")).toContainText("Documentation build is complete", { timeout: 1500 });
    expect(submissions).toBe(1);
    release(); release = undefined;
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    const response = await request.post(`${CONTROL_URL}/commands`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    const { commands } = await response.json();
    expect(commands).toHaveLength(1);
    expect(commands[0].sessionId).toBe(PAYMENTS);
  } finally { release?.(); }
});

for (const blocked of ["inventory", "command"]) test(`a warm session reads new messages without waiting for a blocked ${blocked}`, async ({ page, request }) => {
  await login(page);
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Documentation build is complete");
  await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
  await select(page, PAYMENTS);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  let release, submissions = 0;
  await page.route(blocked === "inventory" ? url => url.pathname === "/api/sessions" : "**/api/commands", async route => {
    if (blocked === "command") submissions++;
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    if (blocked === "inventory") await control(request, "session", { id: PAYMENTS, patch: { modelName: "Slow inventory" } });
    else {
      await page.locator("#message").fill("Keep this request on Payments");
      await page.locator("#message").press("Enter");
    }
    await expect.poll(() => typeof release).toBe("function");
    await control(request, "events", { id: DOCS, prefix: "Fresh reply while another request is blocked" });
    await select(page, DOCS);
    await expect(page.locator("#events")).toContainText("Fresh reply while another request is blocked", { timeout: 1500 });
    release(); release = undefined;
    await page.locator("#message").fill("Keep the Docs draft");
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    await expect(page.locator("#message")).toHaveValue("Keep the Docs draft");
    const response = await request.post(`${CONTROL_URL}/commands`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    const { commands } = await response.json();
    expect(commands).toHaveLength(blocked === "command" ? 1 : 0);
    expect(submissions).toBe(blocked === "command" ? 1 : 0);
    if (commands.length) expect(commands[0].sessionId).toBe(PAYMENTS);
  } finally { release?.(); }
});

for (const width of [1440, 390]) test(`slow cold reads keep navigation and drafts responsive at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  let release;
  await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/bootstrap?**`, async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await login(page);
    await select(page, DOCS);
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    await expect(page.locator("#events")).toHaveAttribute("aria-busy", "true");
    await expect(page.locator("#history-empty")).toContainText("Loading conversation");
    await expect(page.locator("#history-empty")).toHaveCSS("font-size", "0px");
    await page.locator("#message").fill("A draft while history is loading");
    await page.screenshot({ path: info.outputPath("conversation-loading.png"), animations: "disabled" });
    release(); release = undefined;
    await expect(page.locator("#events")).toContainText("Documentation build is complete");
    await expect(page.locator("#message")).toHaveValue("A draft while history is loading");
    await expect(page.locator("#history-empty")).toBeHidden();
  } finally { release?.(); }
});

test("older servers fall back explicitly and a late cold response cannot overwrite a new selection", async ({ page }) => {
  await page.route("**/bootstrap?**", route => route.fulfill({ status: 404, json: { error: "Not found" } }));
  await login(page);
  await page.unroute("**/bootstrap?**");
  let release;
  await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/bootstrap?**`, async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await select(page, DOCS);
    await expect.poll(() => typeof release).toBe("function");
    await select(page, PAYMENTS);
    await expect(page.locator("#events")).toContainText("Retry strategy");
    release(); release = undefined;
    await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
    await expect(page.locator("#events")).not.toContainText("Documentation build is complete");
  } finally { release?.(); }
});

for (const blocked of ["inventory", "submission", "receipt"]) test(`active history updates independently of a blocked ${blocked}`, async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  let release, submissions = 0;
  const pending = new Promise(resolve => { release = resolve; });
  let entered = false;
  const routePattern = blocked === "inventory" ? url => url.pathname === "/api/sessions"
    : blocked === "submission" ? "**/api/commands" : "**/api/commands/*";
  await page.route(routePattern, async route => {
    if (route.request().method() === "POST") submissions++;
    const response = await route.fetch();
    entered = true;
    await pending;
    await route.fulfill({ response });
  });
  try {
    if (blocked === "inventory") await control(request, "session", { id: PAYMENTS, patch: { modelName: "Slow metadata" } });
    else {
      await page.locator("#message").fill("One explicit fixture submission");
      await page.locator("#message").press("Enter");
    }
    await expect.poll(() => entered).toBe(true);
    await control(request, "events", { id: PAYMENTS, prefix: "Live reply while unrelated reads are blocked" });
    await expect(page.locator("#events")).toContainText("Live reply while unrelated reads are blocked", { timeout: 1500 });
    if (blocked === "inventory") expect(submissions).toBe(0);
    if (blocked === "submission") expect(submissions).toBe(1);
  } finally { release(); }
});
