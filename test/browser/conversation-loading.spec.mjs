import { test, expect } from "@playwright/test";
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
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  if (!await card.isVisible() || await card.evaluate(element => Boolean(element.closest("[inert]")))) {
    await page.locator("#sessions-tab").click();
  }
  await card.click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("compressed startup assets and inventory render the conversation with smaller transfers", async ({ page }, info) => {
  await login(page);
  const transfers = await page.evaluate(paths => paths.map(path => {
    const entry = performance.getEntriesByName(location.origin + path, "resource").at(-1);
    return { path, encodedBytes: entry?.encodedBodySize ?? 0, decodedBytes: entry?.decodedBodySize ?? 0 };
  }), ["/assets/app.js", "/assets/index.css", "/api/sessions"]);
  for (const transfer of transfers) {
    expect(transfer.encodedBytes, transfer.path).toBeGreaterThan(0);
    expect(transfer.encodedBytes, transfer.path).toBeLessThan(transfer.decodedBytes / 2);
  }
  await info.attach("startup-transfers", { body: JSON.stringify(transfers), contentType: "application/json" });
});

test("a cold conversation opens with one small bootstrap without waiting for a slow inventory refresh", async ({ page, request }, info) => {
  await login(page);
  let release;
  const reads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.includes(encodeURIComponent(DOCS)) && /\/(bootstrap|events|user-messages|sync)$/.test(url.pathname)) reads.push(url);
  });
  await page.route("**/api/sessions", async route => {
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

for (const width of [1440, 390]) test(`slow cold reads keep navigation and drafts responsive at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  let release;
  await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/bootstrap?**`, async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await select(page, DOCS);
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    await expect(page.locator("#events")).toHaveAttribute("aria-busy", "true");
    await expect(page.locator("#history-empty")).toContainText("Loading conversation");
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
