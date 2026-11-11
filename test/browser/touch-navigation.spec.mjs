import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").tap();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).tap();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("reconnecting is yellow without a banner and recovery preserves the draft", async ({ page }, info) => {
  let transport, allow = true;
  const waiting = [];
  await page.routeWebSocket("**/bridge/browser", socket => {
    transport = socket;
    if (allow) socket.connectToServer();
    else waiting.push(socket);
  });
  await login(page);
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await page.locator("#message").fill("Keep my reconnecting draft");
  const before = await page.locator("#conversation-view").boundingBox();
  allow = false;
  transport.close({ code: 1012, reason: "Synthetic restart" });
  await expect(page.locator("#connection-status")).toHaveClass("connection-dot reconnecting");
  await expect(page.locator("#connection-status .connection-light")).toHaveCSS("background-color", "rgb(202, 138, 4)");
  await expect(page.locator("#connection-notice")).toHaveCount(0);
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  expect(await page.locator("#conversation-view").boundingBox()).toEqual(before);
  await page.screenshot({ path: info.outputPath("reconnecting-dot-mobile.png"), animations: "disabled" });
  await expect.poll(() => waiting.length).toBeGreaterThan(0);
  allow = true;
  for (const socket of waiting) socket.close({ code: 1012, reason: "Recovery allowed" });
  await expect(page.locator("#connection-status")).toHaveClass("connection-dot connected");
  await expect(page.locator("#message")).toHaveValue("Keep my reconnecting draft");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
});

for (const width of [390, 320]) test(`header actions toggle and keep drafts while the list has no extra session buttons at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 844 });
  await login(page);
  await page.locator("#message").fill("Keep the Payments draft");
  await page.locator("#sessions-tab").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await expect(page.locator("#session-list").getByRole("button", { name: /^Session actions:/ })).toHaveCount(0);
  await docs.tap();
  const more = page.getByRole("button", { name: "Session actions", exact: true });
  await more.tap();
  await expect(page.getByRole("menuitem", { name: "Info", exact: true })).toBeVisible();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await more.tap();
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await more.tap();
  await expect(page.getByRole("menuitem", { name: "Info", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("touch-session-menu.png"), animations: "disabled" });
  await page.getByRole("menuitem", { name: "Rename", exact: true }).tap();
  await page.locator("#session-name").fill("Touch renamed");
  await page.locator("#annotation-dialog").getByRole("button", { name: "Save", exact: true }).tap();
  await expect(docs.locator(".card-title")).toHaveText("Touch renamed");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Touch renamed");
  await more.tap();
  await page.getByRole("menuitem", { name: "Info", exact: true }).tap();
  await expect(page.locator("#inspector-session-title")).toHaveText("Touch renamed");
  await page.locator("#inspector-close").tap();
  await expect(page.locator("#sessions-tab")).toBeFocused();
  await page.locator("#sessions-tab").tap();
  await expect(page.getByRole("button", { name: /^Project actions:/ })).toHaveCount(0);
  const project = page.locator('.project-group[data-project="/workspace/docs"] .project-toggle');
  await project.tap();
  await expect(project).toHaveAttribute("aria-expanded", "false");
  await project.tap();
  await expect(project).toHaveAttribute("aria-expanded", "true");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).tap();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator("#message")).toHaveValue("Keep the Payments draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("tapping a message opens its copy menu without extra buttons", async ({ page }, info) => {
  await login(page);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async value => { window.__touchCopy = value; },
  } }));
  const message = page.locator(".event.user").first();
  const text = await message.locator(".event-content").textContent();
  await expect(page.locator(".message-menu")).toHaveCount(0);
  await message.locator(".event-content").tap();
  await expect(page.getByRole("menuitem", { name: "Copy message", exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__touchCopy)).toBeUndefined();
  await page.screenshot({ path: info.outputPath("touch-message-menu.png"), animations: "disabled" });
  await page.getByRole("menuitem", { name: "Copy message", exact: true }).tap();
  await expect.poll(() => page.evaluate(() => window.__touchCopy)).toBe(text);
  await page.screenshot({ path: info.outputPath("touch-message-actions.png"), animations: "disabled" });
});

test("message links and code-copy controls keep their own touch behavior", async ({ page }) => {
  await login(page);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async value => { window.__touchCopy = value; },
  } }));
  const link = page.locator(".markdown a").first();
  await link.evaluate(element => { element.setAttribute("href", "#fixture-link"); element.removeAttribute("target"); });
  await link.tap();
  await expect(page).toHaveURL(/#fixture-link$/);
  await expect(page.getByRole("menu")).toBeHidden();
  await page.locator(".code-block").first().getByRole("button", { name: "Copy code", exact: true }).tap();
  await expect.poll(() => page.evaluate(() => window.__touchCopy)).toContain("retryBudget");
  await expect(page.getByRole("menu")).toBeHidden();
});

test("mobile drawer and backdrop fade both ways and closing restores interaction immediately", async ({ page }, info) => {
  await login(page);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.evaluate(() => {
    window.__drawerSamples = [];
    window.__sampleDrawer = true;
    const sample = () => {
      window.__drawerSamples.push({
        panel: Number(getComputedStyle(document.getElementById("session-panel")).opacity),
        backdrop: Number(getComputedStyle(document.getElementById("app"), "::after").opacity),
      });
      if (window.__sampleDrawer) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.locator("#sessions-tab").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.panel > 0 && value.panel < 1))).toBe(true);
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.backdrop > 0 && value.backdrop < 1))).toBe(true);
  await page.screenshot({ path: info.outputPath("touch-drawer.png"), animations: "disabled" });
  await page.evaluate(() => { window.__drawerSamples = []; });
  await page.getByRole("button", { name: "Close sessions", exact: true }).tap();
  await expect(page.locator("#session-panel")).toHaveAttribute("inert");
  await expect(page.locator("#workspace")).not.toHaveAttribute("inert");
  await expect(page.locator("#session-panel")).toBeHidden();
  expect(await page.evaluate(() => window.__drawerSamples.some(value => value.panel > 0 && value.panel < 1))).toBe(true);
  await page.evaluate(() => { window.__sampleDrawer = false; });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#sessions-tab").tap();
  await expect(page.locator("#session-panel")).toHaveCSS("transition-duration", "0s");
});
