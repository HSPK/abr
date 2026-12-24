import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, DOCS, MACHINE } from "./fixtures.mjs";

const source = "Long native response. ".repeat(4000).slice(0, 70000);
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("native history can open the seventeenth inline image by its original index", async ({ page, request }) => {
  const id = `${MACHINE}:claude:docs`;
  await control(request, "session", { id: DOCS, patch: { id, adapter: "claude" } });
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA1sAAAAASUVORK5CYII=";
  const images = Array.from({ length: 17 }, (_, index) => ({ index, name: `Image ${index + 1}`, mimeType: "image/png" }));
  await control(request, "events", { id, type: "user.message", data: { content: "Images", images, imageNotice: "1 image over the 16 MiB read budget",
    attachments: images.map(image => ({ type: "blob", mimeType: image.mimeType, displayName: image.name, data })) } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  const last = page.waitForResponse(response => /\/images\/[^/]+\/16\?/.test(response.url()));
  await page.locator(`.session-card[data-session-id="${id}"]`).click();
  const pictures = page.locator("#events .message-picture img");
  await expect(pictures).toHaveCount(17);
  expect((await last).ok()).toBe(true);
  await expect(pictures.last()).toHaveJSProperty("naturalWidth", 1);
  await expect(page.locator("#events")).toContainText("1 image over the 16 MiB read budget");
});

for (const width of [1440, 320]) for (const type of ["assistant.message", "user.message"]) {
  test(`${type} loading stays beside time without changing vertical layout in chat at ${width}px`, async ({ page, request }, info) => {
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
      await login(page);
      const log = page.locator("#events");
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
    test("native message segments replace the visible part without losing the draft", async ({ page, request }, info) => {
      const adapter = width === 390 ? "codex" : "claude";
      const id = `${MACHINE}:${adapter}:docs`;
      await control(request, "session", { id: DOCS, patch: { id, adapter } });
      await control(request, "events", { id, prefix: source });
      const offsets = [];
      await page.route(`**/api/sessions/${encodeURIComponent(id)}/events/*`, async route => {
        const url = new URL(route.request().url());
        const offset = Number(url.searchParams.get("offset") ?? 0);
        url.searchParams.delete("offset");
        const response = await route.fetch({ url: url.href }), result = await response.json();
        expect(url.searchParams.get("sequence")).toBe(String(result.sequence));
        expect(url.searchParams.get("historyEpoch")).toBe(result.historyEpoch);
        offsets.push(offset);
        result.event.generation = `native:${result.historyEpoch}`;
        result.event.data = { content: offset ? "End of native answer" : "Start of native answer", contentTruncated: true,
          contentOffset: offset, fullContentLength: 70000, ...(offset ? { previousContentOffset: 0 } : { nextContentOffset: 65536 }) };
        await route.fulfill({ response, json: result });
      });
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN);
      await page.locator("#connect").click();
      await expandSessionProjects(page);
      const press = button => width === 390 ? button.tap() : button.click();
      await press(page.locator(`.session-card[data-session-id="${id}"]`));
      const message = page.locator("#events .event.assistant").last();
      await expect(message).toContainText("Start of native answer");
      await page.locator("#message").fill("Keep this draft");
      expect(offsets).toEqual([0]);
      await press(message.getByRole("button", { name: "Next part" }));
      await expect(message).toContainText("End of native answer");
      await expect(message).not.toContainText("Start of native answer");
      await page.screenshot({ path: info.outputPath("message-part.png"), fullPage: true });
      await press(message.getByRole("button", { name: "Previous part" }));
      await expect(message).toContainText("Start of native answer");
      await expect(page.locator("#message")).toHaveValue("Keep this draft");
      expect(offsets).toEqual([0, 65536, 0]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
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
