import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";

const headers = { authorization: `Bearer ${TEST_TOKEN}` };
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  if (!await card.isVisible() || await card.evaluate(element => Boolean(element.closest("[inert]")))) await page.locator("#sessions-tab").click();
  await card.click();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test(`unopened sessions never fetch history, including after reply notifications at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  const reads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.includes(encodeURIComponent(DOCS)) && /\/(bootstrap|sync|events|user-messages|user-overview)$/.test(url.pathname)) reads.push(url);
  });
  await login(page);
  await control(request, "events", { id: DOCS, prefix: "Unopened native reply" });
  await control(request, "session", { id: DOCS, patch: { lastResponse: { id: "unopened", completed: true } } });
  await expect(page.locator("#history-syncing")).toBeHidden();
  await page.waitForTimeout(700);
  expect(reads).toHaveLength(0);
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Unopened native reply");
  expect(reads.filter(url => url.pathname.endsWith("/bootstrap"))).toHaveLength(1);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 390]) test(`six visited sessions retain their windows and drafts without background reads at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { manySessions: 4 });
  const extra = Array.from({ length: 4 }, (_, index) => ({ id: `${MACHINE}:extension:extra-${index}`, text: `Frequent session ${index}` }));
  for (const { id, text } of extra) await control(request, "events", { id, prefix: text });
  const visits = [{ id: DOCS, text: "Documentation build is complete" }, ...extra, { id: PAYMENTS, text: "Retry strategy" }];
  const bootstraps = new Map(), pending = new Set();
  const release = () => { for (const resolve of pending) resolve(); pending.clear(); };
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/bootstrap")) {
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      bootstraps.set(id, (bootstraps.get(id) ?? 0) + 1);
    }
  });
  await login(page);
  for (const { id, text } of visits) {
    await select(page, id);
    await expect(page.locator("#events")).toContainText(text);
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
    await page.locator("#message").fill(`Draft for ${id}`);
  }
  await page.route("**/sync?**", async route => {
    const response = await route.fetch();
    await new Promise(resolve => pending.add(resolve));
    await route.fulfill({ response });
  });
  try {
    for (let round = 0; round < 2; round++) for (const { id, text } of visits) {
      await select(page, id);
      await expect.poll(() => pending.size).toBeGreaterThan(0);
      await expect(page.locator("#events")).toContainText(text);
      await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "restored");
      await expect(page.locator("#message")).toHaveValue(`Draft for ${id}`);
      release();
      await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
    }
    for (const { id } of visits) expect(bootstraps.get(id), id).toBe(1);
    await page.screenshot({ path: info.outputPath("six-visited-sessions.png"), animations: "disabled" });
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }))).not.toContain("Documentation build is complete");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { release(); }
});

test("a visited session with a newer reply reads its current tail without paging through a stale backlog", async ({ page, request }) => {
  await login(page);
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Documentation build is complete");
  await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
  await select(page, PAYMENTS);
  await control(request, "events", { id: DOCS, count: 401, prefix: "New native reply" });
  const response = await request.get(`/api/sessions/${encodeURIComponent(DOCS)}/bootstrap?limit=80`, { headers });
  const source = await response.json();
  const updated = page.waitForResponse(async response => {
    if (new URL(response.url()).pathname !== "/api/sessions" || !response.ok()) return false;
    return (await response.json()).sessions.some(session => session.id === DOCS && session.lastResponse?.id === source.events.events.at(-1).event.id);
  });
  await control(request, "session", { id: DOCS, patch: { lastResponse: { id: source.events.events.at(-1).event.id, completed: true } } });
  await updated;
  let staleReads = 0;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.includes(encodeURIComponent(DOCS)) && url.pathname.endsWith("/sync") && Number(url.searchParams.get("after")) < source.highWatermark) staleReads++;
  });
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("New native reply 400");
  expect(staleReads).toBe(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
