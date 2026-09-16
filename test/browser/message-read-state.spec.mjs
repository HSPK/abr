import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, DOCS } from "./fixtures.mjs";

const source = "Long native response. ".repeat(4000).slice(0, 70000);
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) {
  test.describe(`message read limits at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width <= 820, hasTouch: width <= 820 });
    for (const type of ["assistant.message", "user.message"]) {
      test(`${type} shows completed truncation rather than indefinite loading`, async ({ page, request }, info) => {
        await control(request, "events", { id: DOCS, type, prefix: source });
        let reads = 0;
        await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/events/*`, async route => {
          const response = await route.fetch();
          const data = await response.json();
          data.event.data.content = source.slice(0, 65536);
          Object.assign(data.event.data, { contentTruncated: true, truncated: true, fullContentLength: source.length });
          reads++;
          await route.fulfill({ response, json: data });
        });
        await login(page);
        const article = page.locator(type === "assistant.message" ? ".event.assistant" : ".event.user").last();
        await expect(article.locator(".message-load-note")).toHaveAttribute("data-state", "truncated");
        await expect(article.locator(".message-load-note")).toHaveText("Message truncated. Loaded 65,536 of 70,000 characters.");
        await expect(article.locator(".message-detail-retry")).toHaveCount(0);
        await expect(article.locator(":scope > .field-help")).toHaveCount(1);
        await page.locator("#message").fill("Keep draft while reading.");
        await page.locator("#events").press("End");
        await page.screenshot({ path: info.outputPath("completed-truncation.png"), fullPage: true });
        await expect(page.locator("#message")).toHaveValue("Keep draft while reading.");
        expect(reads).toBe(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      });
    }
  });
}

test("retry immediately leaves the failure state and removes the notice after a complete response", async ({ page, request }) => {
  await control(request, "events", { id: DOCS, prefix: source.slice(0, 4000) });
  let attempts = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/events/*`, async route => {
    attempts++;
    if (attempts === 1) {
      await route.fulfill({ status: 500, json: { error: "Synthetic detail failure" } });
      return;
    }
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  try {
    await login(page);
    const article = page.locator(".event.assistant").last();
    await expect(article.locator(".message-load-note")).toHaveAttribute("data-state", "error");
    await page.locator("#message").fill("Draft survives retries.");
    await article.locator(".message-detail-retry").click();
    await expect(article.locator(".message-load-note")).toHaveAttribute("data-state", "loading");
    await expect(article.locator(".message-detail-retry")).toHaveCount(0);
    expect(attempts).toBe(2);
    release();
    await expect(article.locator(".message-load-note")).toHaveCount(0);
    await expect(article.locator(".message-detail-retry")).toHaveCount(0);
    await expect(page.locator("#message")).toHaveValue("Draft survives retries.");
  } finally { release(); }
});
