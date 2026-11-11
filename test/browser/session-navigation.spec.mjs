import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE_HOSTNAME } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
const card = (page, id) => page.locator(`.session-card[data-session-id="${id}"]`);
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test(`missing-directory siblings leave the list without retargeting at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.locator("#message").fill("Keep this exact session draft");
  await control(request, "session", { id: DOCS, patch: {
    pid: 4201, cwd: "/workspace/services/payments-api", nativeDirectory: "present",
  } });
  await control(request, "session", { id: PAYMENTS, patch: {
    connected: false, activity: "unknown", nativeDirectory: "missing",
  } });
  await expect(card(page, PAYMENTS)).toHaveCount(0);
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator("#message")).toHaveValue("Keep this exact session draft");
  if (width < 600) await page.locator("#sessions-tab").click();
  await expect(card(page, DOCS)).toBeVisible();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  await page.screenshot({ path: info.outputPath("missing-sibling-hidden.png"), animations: "disabled" });
  await control(request, "session", { id: PAYMENTS, patch: { nativeDirectory: "present" } });
  await expect(card(page, PAYMENTS)).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("Keep this exact session draft");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await control(request, "session", { id: DOCS, patch: { pid: 9876, connected: false, processState: "missing" } });
  await expect(card(page, DOCS)).toHaveCount(0);
  await expect(card(page, PAYMENTS)).toBeVisible();
  await control(request, "session", { id: DOCS, patch: { processState: "unknown" } });
  await expect(card(page, DOCS)).toBeVisible();
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("Info inspects the right-clicked session without retargeting the conversation or draft", async ({ page, request }, info) => {
  await control(request, "session", { id: DOCS, patch: { extensionVersion: "0.1.0" } });
  await login(page);
  await page.locator("#message").fill("Keep my Payments draft");
  await page.locator("#input-mode").click();
  await card(page, DOCS).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-session-title")).toHaveText("Documentation build");
  await expect(page.locator("#target-machine")).toHaveText(MACHINE_HOSTNAME);
  await expect(page.locator("#target-machine")).not.toHaveAttribute("title");
  await expect(page.locator("#target-path")).toHaveText("/workspace/docs");
  await expect(page.locator("#inspector-extension-version")).toHaveText("0.1.0");
  await expect(page.locator("#session-inspector")).not.toContainText("Fixture model");
  await expect(page.locator("#session-inspector")).not.toContainText("Recent session activity");
  await expect(page.locator("#session-activity")).toHaveCount(0);
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator("#message")).toHaveValue("Keep my Payments draft");
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async value => { window.__copiedInfo = value; },
  } }));
  await expect(page.locator("#session-inspector details,#session-inspector summary")).toHaveCount(0);
  await expect(page.locator("#inspector-session-title")).toHaveCSS("font-weight", "400");
  await page.locator("#copy-session").click();
  await expect.poll(() => page.evaluate(() => window.__copiedInfo)).toBe(DOCS);
  await page.screenshot({ path: info.outputPath("session-info-desktop.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(card(page, DOCS)).toBeFocused();
  await expect(page.locator("#message")).toHaveValue("Keep my Payments draft");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("collapsed navigation previews a selectable panel without resizing or pinning the conversation", async ({ page }, info) => {
  await login(page);
  await page.locator("#message").fill("Preserved draft");
  await page.locator("#session-pin").click();
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.evaluate(() => {
    window.__sidebarOpacity = [];
    const start = performance.now();
    const sample = () => {
      window.__sidebarOpacity.push(Number(getComputedStyle(document.getElementById("session-panel")).opacity));
      if (performance.now() - start < 800) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  const before = await page.locator(".history-panel").boundingBox();
  await page.mouse.move(900, 600);
  await page.locator("#sessions-tab").hover();
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
  await expect(page.locator("#session-panel")).toBeVisible();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => window.__sidebarOpacity.some(value => value > 0 && value < 1))).toBe(true);
  await expect(page.locator("#sessions-tab")).toHaveAttribute("title", "Sessions");
  await expect(page.locator("#session-pin")).toHaveAttribute("aria-label", "Pin sessions");
  const after = await page.locator(".history-panel").boundingBox();
  expect({ x: after.x, width: after.width }).toEqual({ x: before.x, width: before.width });
  await expect(page.locator("#session-search")).not.toBeFocused();
  await card(page, DOCS).hover();
  await page.screenshot({ path: info.outputPath("session-hover-desktop.png"), animations: "disabled" });
  await card(page, DOCS).click();
  await expect(page.locator("#session-panel")).toBeHidden();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await page.locator("#sessions-tab").hover();
  await card(page, PAYMENTS).click();
  await expect(page.locator("#message")).toHaveValue("Preserved draft");
  await page.locator("#sessions-tab").hover();
  await expect(page.locator("#session-panel")).toBeVisible();
  await page.mouse.move(900, 600);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#sessions-tab").hover();
  await expect(page.locator("#session-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#app")).toHaveClass(/sidebar-collapsed/);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.mouse.move(900, 600);
  await page.locator("#sessions-tab").hover();
  await page.locator("#session-pin").click();
  await expect(page.locator("#app")).not.toHaveClass(/sidebar-collapsed/);
  await expect(page.locator("#sessions-tab")).toHaveAttribute("title", "Sessions");
  await expect(page.locator("#session-pin")).toHaveAttribute("aria-label", "Unpin sessions");
  await expect(page.locator("#session-add .icon-plus")).toBeVisible();
});

for (const width of [390, 320]) test(`mobile Info and session selection fit at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await expect(page.locator("#inspector-session-title")).toHaveText("Payments API");
  await expect(page.locator("#inspector-extension-version")).toHaveText("Not reported");
  await expect(page.locator("#inspector-close")).toBeInViewport();
  await page.screenshot({ path: info.outputPath("session-info-mobile.png"), animations: "disabled" });
  await page.locator("#inspector-close").click();
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#session-panel")).toBeVisible();
  await expect(page.locator("#session-layout-toggle,#session-table")).toHaveCount(0);
  await card(page, DOCS).click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await expect(page.locator("#session-panel")).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("session indicators retain draft and permission priority without a table", async ({ page, request }) => {
  await login(page);
  const indicator = card(page, PAYMENTS).locator(".session-indicator");
  await expect(indicator).toHaveAttribute("data-state", "working");
  await expect(card(page, DOCS).locator(".session-indicator")).toHaveAttribute("data-state", "idle");
  await page.locator("#message").fill("Unsent draft");
  await expect(indicator).toHaveAttribute("data-state", "draft");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "waiting_permission" } });
  await expect(indicator).toHaveAttribute("data-state", "attention");
});

for (const width of [1440, 320]) test(`header status and distinct session colors fit at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const status = page.getByRole("status", { name: "Session status", exact: true });
  const indicator = card(page, PAYMENTS).locator(".session-indicator");
  await expect(status).toHaveText("Working");
  const workingColor = await indicator.evaluate(element => getComputedStyle(element).borderColor);
  await page.locator("#message").fill("Draft does not replace activity in the header");
  await expect(status).toHaveText("Working");
  await expect(indicator).toHaveAttribute("data-state", "draft");
  await page.locator("#message").fill("");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "unknown" } });
  await expect(status).toHaveText("Idle");
  await expect(indicator).toHaveAttribute("data-state", "idle");
  const idleColor = await indicator.evaluate(element => getComputedStyle(element).borderColor);
  expect(idleColor).not.toBe(workingColor);
  await control(request, "session", { id: PAYMENTS, patch: {
    title: "A long session title that should truncate without hiding its status",
    activity: "waiting_permission",
  } });
  await expect(status).toHaveText("Approval required");
  await expect(page.getByRole("button", { name: "Session actions", exact: true })).toBeInViewport();
  const heading = await page.locator(".conversation-heading h1").boundingBox();
  const state = await status.boundingBox();
  expect(heading.width).toBeGreaterThan(20);
  expect(state.x).toBeGreaterThanOrEqual(heading.x + heading.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("header-status.png"), animations: "disabled" });
  await control(request, "session", { id: PAYMENTS, patch: { connected: false, activity: "unknown" } });
  await expect(status).toHaveText("Offline");
  await expect(indicator).toHaveAttribute("data-state", "offline");
  const offlineColor = await indicator.evaluate(element => getComputedStyle(element).borderColor);
  expect(offlineColor).not.toBe(idleColor);
  const unknownColor = await page.evaluate(() => {
    const dot = document.createElement("span");
    dot.className = "session-indicator"; dot.dataset.state = "unknown";
    document.body.append(dot);
    const color = getComputedStyle(dot).borderColor;
    dot.remove();
    return color;
  });
  expect(unknownColor).not.toBe(offlineColor);
  expect(unknownColor).not.toBe(idleColor);
});
