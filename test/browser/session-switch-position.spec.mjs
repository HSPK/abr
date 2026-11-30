import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  if (!await card.isVisible() || await card.evaluate(element => Boolean(element.closest("[inert]")))) await page.locator("#sessions-tab").click();
  await card.click();
}
async function frames(page, count = 20) {
  await page.evaluate(count => new Promise(resolve => {
    const next = () => --count > 0 ? requestAnimationFrame(next) : resolve();
    requestAnimationFrame(next);
  }), count);
}

for (const width of [1440, 390]) for (const scenario of ["tail", "reading", "image"]) {
  test(`session restoration has no intermediate message offset at ${width}px, ${scenario}`, async ({ page, request }, info) => {
    const reading = scenario === "reading";
    await page.setViewportSize({ width, height: 900 });
    await control(request, "reset", { smoothHistory: 60, longMessages: true });
    await control(request, "events", { id: DOCS, data: { content: "Another session with a different draft and activity." } });
    if (scenario === "image") {
      const data = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 400; canvas.height = 300;
        canvas.getContext("2d").fillRect(0, 0, 400, 300);
        return canvas.toDataURL("image/png").split(",")[1];
      });
      await control(request, "events", { type: "user.message", data: {
        content: "Inspect this reference image", attachments: [{ type: "blob", displayName: "reference.png", mimeType: "image/png", data }],
      } });
      await control(request, "events", { data: { content: "The reply after the reference image." } });
    }
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText(scenario === "image" ? "The reply after the reference image." : "Response 0059");
    if (scenario === "image") await expect(page.locator("#events .message-picture img")).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    if (reading) {
      await page.locator("#events").evaluate(element => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
        element.scrollTop = element.scrollHeight * .55 - (element.scrollHeight - element.clientHeight);
      });
    }
    await frames(page);
    const anchor = await page.locator("#events").evaluate((element, reading) => {
      const top = element.getBoundingClientRect().top;
      const messages = [...element.querySelectorAll(".event[data-entry-key]")];
      const message = reading ? messages.find(item => item.getBoundingClientRect().bottom > top + 2) : messages.at(-1);
      return { key: message.dataset.entryKey, offset: message.getBoundingClientRect().top - top };
    }, reading);
    await select(page, DOCS);
    await expect(page.locator("#events")).toContainText("Another session");
    await page.locator("#message").fill("A different draft\nwith several lines\nkeeps this composer taller\nthan the previous session.");
    await frames(page);
    await page.evaluate(anchor => {
      window.__switchPositions = [];
      window.__watchSwitch = true;
      const sample = () => {
        const viewport = document.getElementById("events");
        const message = viewport.querySelector(`[data-entry-key="${CSS.escape(anchor.key)}"]`);
        if (message) window.__switchPositions.push({
          offset: message.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
          top: viewport.scrollTop, height: viewport.clientHeight,
          bottom: -viewport.scrollTop,
        });
        if (window.__watchSwitch) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, anchor);
    try {
      await select(page, PAYMENTS);
      await expect(page.locator(`[data-entry-key="${anchor.key}"]`)).toBeVisible();
      await expect(page.locator("#message")).toHaveValue("");
      await frames(page);
      const positions = await page.evaluate(() => window.__switchPositions);
      await info.attach("restored-frame-positions", { body: JSON.stringify({ anchor, positions }, null, 2), contentType: "application/json" });
      expect(positions.length).toBeGreaterThan(0);
      expect(Math.max(...positions.map(position => Math.abs(position.offset - anchor.offset)))).toBeLessThan(2);
      if (!reading) expect(Math.max(...positions.map(position => Math.abs(position.bottom)))).toBeLessThan(2);
    } finally { await page.evaluate(() => { window.__watchSwitch = false; }); }
  });
}
