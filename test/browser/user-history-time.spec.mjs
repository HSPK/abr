import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openUserIndex } from "./panels.mjs";

const times = ["2026-09-14T08:30:15.000Z", "2026-09-15T10:00:05.000Z", "2026-09-15T10:00:40.000Z"];
test.use({ locale: "en-US", timezoneId: "UTC" });
async function login(page, incomplete = false) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", /[1-9]/);
  if (!incomplete) await expect(page.locator(".overview-marker")).toHaveCount(3);
}
async function openIndex(page) {
  await openUserIndex(page);
  await expect(page.locator("#user-message-rail")).toHaveClass(/is-open/);
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { navigationTimes: times } });
  expect(response.ok()).toBe(true);
});

for (const width of [390, 320]) {
  test.describe(`dated user navigation at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: true, hasTouch: true });
    test("recorded times distinguish identical prompts before tapping and preserve the draft", async ({ page }, info) => {
      let indexReads = 0;
      page.on("request", request => { if (new URL(request.url()).pathname.endsWith("/user-messages")) indexReads++; });
      await login(page);
      await page.locator("#message").fill("Keep this draft while browsing history.");
      await expect(page.locator(".marker-time").first()).toBeHidden();
      const before = indexReads;
      await openIndex(page);
      await expect(page.locator(".marker-preview")).toHaveText(["Continue", "Continue", "Continue"]);
      await expect(page.locator(".marker-time")).toHaveText([
        "#1 · 09/14/2026, 08:30:15", "#2 · 09/15/2026, 10:00:05", "#3 · 09/15/2026, 10:00:40",
      ]);
      expect(new Set(await page.locator(".message-marker").evaluateAll(items => items.map(item => item.getAttribute("aria-label")))).size).toBe(3);
      for (const marker of await page.locator(".message-marker").all()) {
        expect((await marker.boundingBox()).height).toBeGreaterThanOrEqual(60);
      }
      expect(indexReads).toBe(before);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("dated-user-index.png"), fullPage: true });
      await page.locator(".message-marker").filter({ has: page.locator(`time[datetime="${times[1]}"]`) }).tap();
      await expect(page.locator(".user-anchor-active time")).toHaveAttribute("datetime", times[1]);
      await expect(page.locator("#message")).toHaveValue("Keep this draft while browsing history.");
      await expect(page.locator(".marker-time").first()).toBeHidden();
      await expect(page.locator("#user-message-rail")).not.toHaveClass(/is-open/);
    });
  });
}

test("compact overview exposes exact recorded time before keyboard confirmation", async ({ page }) => {
  await login(page);
  const track = page.locator("#user-overview");
  await track.focus();
  await track.press("Home");
  await track.press("ArrowDown");
  await expect(page.locator("#user-preview-time")).toHaveText("#2 · 09/15/2026, 10:00:05");
  await expect(page.locator("#user-preview-text")).toHaveText("Continue");
  await track.press("Enter");
  await expect(page.locator(".user-anchor-active time")).toHaveAttribute("datetime", times[1]);
});

test("missing timestamp metadata is explicit rather than an invented date", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.route("**/bootstrap?**", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.users.messages[0].timestamp = null;
    await route.fulfill({ response, json: data });
  });
  await page.route("**/user-overview?**", route => route.fulfill({ status: 503, json: { error: "Index unavailable" } }));
  await login(page, true);
  await openIndex(page);
  await expect(page.locator(".marker-time").first()).toHaveText("Time unavailable");
  await expect(page.locator(".marker-time").first()).not.toHaveAttribute("datetime");
});
