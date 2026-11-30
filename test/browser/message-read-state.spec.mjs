import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, DOCS, expandBoardProjects } from "./fixtures.mjs";

const source = "Long native response. ".repeat(4000).slice(0, 70000);
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page, board = false) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  if (board) {
    await page.locator("#boards-tab").click();
    await expandBoardProjects(page);
  } else await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 320]) for (const board of [false, true]) for (const type of ["assistant.message", "user.message"]) {
  test(`${type} loading stays beside time without changing vertical layout in ${board ? "board" : "chat"} at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await control(request, "events", { id: DOCS, type, prefix: source.slice(0, 4000) });
    let release, preview;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/events/*`, async route => {
      const response = await route.fetch(), data = await response.json();
      await gate;
      data.event.data.content = preview ?? data.event.data.content;
      delete data.event.data.contentTruncated;
      delete data.event.data.truncated;
      delete data.event.data.fullContentLength;
      await route.fulfill({ response, json: data });
    });
    try {
      await login(page, board);
      const log = board ? page.locator(`.board-panel[data-session-id="${DOCS}"]`).getByRole("log") : page.locator("#events");
      const note = log.locator(".sender-line .message-load-note");
      await expect(note).toHaveAttribute("data-state", "loading");
      await expect(note).toHaveText("Loading full message\u2026");
      expect(await note.evaluate(element => element.previousElementSibling?.tagName)).toBe("TIME");
      await expect(log.locator(".event > .message-load-note")).toHaveCount(0);
      await page.evaluate(() => document.fonts.ready);
      await note.scrollIntoViewIfNeeded();
      await expect(note).toBeInViewport();
      const article = log.locator(type === "assistant.message" ? ".event.assistant" : ".event.user").last();
      preview = await article.locator(".markdown, .event-content").textContent();
      const layout = () => log.evaluate(element => [...element.querySelectorAll(".event, .speaker-row")].map(row => {
        const bounds = row.getBoundingClientRect(), body = row.querySelector(".markdown, .event-content")?.getBoundingClientRect();
        return { key: row.dataset.entryKey, height: bounds.height, bodyTop: body ? body.top - bounds.top : null };
      }));
      const before = await layout();
      const metadata = await note.evaluate(element => {
        const note = element.getBoundingClientRect(), time = element.previousElementSibling.getBoundingClientRect();
        return { afterTime: note.left >= time.right, aligned: Math.abs(note.top - time.top),
          fits: element.parentElement.scrollWidth <= element.parentElement.clientWidth };
      });
      expect(metadata.afterTime).toBe(true);
      expect(metadata.aligned).toBeLessThan(1);
      expect(metadata.fits).toBe(true);
      await page.screenshot({ path: info.outputPath("inline-message-loading.png"), animations: "disabled" });
      release();
      await expect(log.locator(".message-load-note")).toHaveCount(0);
      await expect.poll(layout).toEqual(before);
    } finally { release(); }
  });
}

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
    await expect(page.locator("#events .sender-line .message-load-note")).toHaveAttribute("data-state", "loading");
    await expect(article.locator(".message-detail-retry")).toHaveCount(0);
    expect(attempts).toBe(2);
    release();
    await expect(page.locator("#events .message-load-note")).toHaveCount(0);
    await expect(article.locator(".message-detail-retry")).toHaveCount(0);
    await expect(page.locator("#message")).toHaveValue("Draft survives retries.");
  } finally { release(); }
});
