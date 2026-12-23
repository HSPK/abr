import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openUserIndex } from "./panels.mjs";

const names = ["view", "bash", "glob", "apply_patch", "task", "rg", "web_fetch", "web_search", "view"];
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBeTruthy();
  return response.json();
}
async function login(page, count = names.length) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  if (count === 0) {
    await expect(page.locator("#events .tool-toggle")).toHaveAttribute("aria-expanded", "false");
    return;
  }
  await page.locator("#events .tool-toggle").click();
  if (count === null) await expect(page.locator(".tool-call").first()).toBeVisible();
  else await expect(page.locator(".tool-call")).toHaveCount(count);
}
test.beforeEach(async ({ request }) => { await control(request, "reset", { toolBadges: names }); });

for (const width of [1440, 390]) test.describe(`tool list at ${width}px`, () => {
  const touch = width === 390;
  test.use({ viewport: { width, height: 844 }, isMobile: touch, hasTouch: touch });
  test("tool disclosures animate both directions, reverse immediately and respect reduced motion", async ({ page, request }, info) => {
    await control(request, "reset", { denseTools: 4, toolTail: true });
    await login(page, 0);
    const toggle = page.locator("#events .tool-toggle");
    const activate = () => touch ? toggle.tap() : toggle.click();
    const capture = () => page.evaluate(() => {
      window.addEventListener("click", () => {
        const effects = document.querySelector("#events").getAnimations({ subtree: true })
          .filter(animation => animation.id === "row-disclosure");
        window.foldFrames = effects.map(animation => animation.effect.getKeyframes().map(frame => frame.opacity));
      }, { once: true });
    });
    for (const open of [true, false]) {
      await capture();
      await activate();
      await expect(toggle).toHaveAttribute("aria-expanded", String(open));
      expect(await page.evaluate(() => window.foldFrames)).toContainEqual(open ? ["0", "1"] : ["1", "0"]);
    }
    await toggle.evaluate(button => { button.click(); button.click(); button.click(); });
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("#events .fold-exit")).toHaveCount(0);
    await expect(page.locator("#events .tool-badge")).toHaveCount(4);
    await page.screenshot({ path: info.outputPath("expanded-tools.png"), fullPage: true, animations: "disabled" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await capture();
    await activate();
    expect(await page.evaluate(() => window.foldFrames)).toEqual([]);
    await expect(page.locator("#events .tool-badge")).toHaveCount(0);
  });

  test("the blank space beside a tool summary is not interactive", async ({ page, request }) => {
    await control(request, "reset", { denseTools: 6, toolTail: true });
    await login(page, 0);
    await page.evaluate(() => document.fonts.ready);
    const toggle = page.locator("#events .tool-toggle");
    const label = toggle.locator(".tool-name");
    const box = await label.boundingBox();
    const x = box.x + box.width + 12, y = box.y + box.height / 2;
    if (touch) await page.touchscreen.tap(x, y);
    else {
      await page.mouse.move(x, y);
      await expect(label).toHaveCSS("text-decoration-line", "none");
      await page.mouse.click(x, y);
    }
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    if (touch) await label.tap();
    else await label.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  test("collapsing after scrolling through tools restores the normal tail gap", async ({ page, request }, info) => {
    await control(request, "reset", { denseTools: 6, toolTail: true });
    await login(page, 0);
    await page.evaluate(() => document.fonts.ready);
    const viewport = page.locator("#events");
    const toggle = viewport.locator(".tool-toggle");
    const gap = () => toggle.evaluate(el => el.closest("#events").getBoundingClientRect().bottom - el.getBoundingClientRect().bottom);
    const initial = await gap();
    for (let i = 0; i < 2; i++) {
      if (touch) await toggle.tap();
      else await toggle.click();
      await expect(viewport.locator(".tool-badge")).toHaveCount(6);
      if (touch) await viewport.press("End");
      else {
        await viewport.hover();
        await page.mouse.wheel(0, 112);
      }
      await expect.poll(gap).toBeGreaterThan(initial + 100);
      if (touch) await toggle.locator(".activity-marker").tap();
      else await toggle.locator(".activity-marker").click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect.poll(gap).toBeCloseTo(initial, 0);
      expect(await viewport.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    }
    await page.screenshot({ path: info.outputPath("collapsed-tail.png"), fullPage: true });
  });
});

test("keyboard focus underlines the tool group label without boxing the disclosure icon", async ({ page }) => {
  await login(page, 0);
  const toggle = page.locator("#events .tool-toggle");
  await page.keyboard.press("Tab");
  await toggle.focus();
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toBeFocused();
  await expect(toggle.locator(".activity-marker")).toHaveCSS("outline-style", "none");
  await expect(toggle.locator(".tool-name")).toHaveCSS("text-decoration-line", "underline");
});

test("tool calls use compact neutral labels with readable contrast and unchanged hit areas in both themes", async ({ page }, info) => {
  await login(page);
  await expect(page.locator(".tool-call .tool-body")).toHaveCount(0);
  const initial = await page.locator(".tool-call").evaluateAll((cards) => cards.map((card) => card.dataset.toolColor));
  expect(new Set(initial)).toEqual(new Set(["neutral"]));
  for (const theme of ["light", "dark"]) {
    if (theme === "dark") {
      await page.locator("#workspace-menu-toggle").click();
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await expect(page.locator("html")).not.toHaveClass(/theme-changing/);
    }
    for (let index = 0; index < names.length; index++) {
      const badge = page.locator(".tool-badge").nth(index);
      const name = names[index];
      await expect(badge.locator(".tool-name")).toHaveText(({ rg: "Search files", glob: "Find files", web_search: "Search the web" })[name] ?? `Inspect ${name}`);
      await badge.hover();
      const appearance = await badge.evaluate((element) => {
        const style = getComputedStyle(element);
        const surface = getComputedStyle(element.closest(".events"));
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d");
        const luminance = (value) => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = value; context.fillRect(0, 0, 1, 1);
          const rgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((channel) => {
            const c = channel / 255;
            return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
          });
          return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
        };
        const foreground = luminance(getComputedStyle(element.querySelector(".tool-name")).color), background = luminance(surface.backgroundColor);
        const bounds = element.getBoundingClientRect();
        return {
          ratio: (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05),
          width: bounds.width, height: bounds.height, available: element.parentElement.clientWidth
            - parseFloat(getComputedStyle(element.parentElement).paddingLeft) - parseFloat(getComputedStyle(element.parentElement).paddingRight),
          outline: style.outlineWidth, border: style.borderTopWidth,
        };
      });
      expect(appearance.ratio).toBeGreaterThanOrEqual(4.5);
      expect(appearance.width).toBeCloseTo(appearance.available, 0);
      expect(appearance.height).toBe(28);
      expect(appearance.outline).toBe("0px");
      expect(appearance.border).toBe("0px");
    }
    await page.locator("#sessions-tab").hover();
    await expect(page.locator("#tool-preview")).toBeHidden();
    await page.screenshot({ path: info.outputPath(`tool-capsules-${theme}.png`) });
    expect(await page.locator(".tool-call").evaluateAll((cards) => cards.map((card) => card.dataset.toolColor))).toEqual(initial);
  }
});

test("expanded calls keep separate rows across widths without losing identity or crossing messages", async ({ page }, info) => {
  await login(page);
  await page.evaluate(async () => { await document.fonts.ready; });
  const rows = () => page.locator(".tool-badge").evaluateAll((badges) => new Set(badges.map((badge) => Math.round(badge.getBoundingClientRect().top))).size);
  await expect.poll(rows).toBeGreaterThan(1);
  const wideRows = await rows();
  expect(wideRows).toBe(names.length);
  const first = page.locator('.tool-call[data-tool-call-id="badge-0"]');
  await first.evaluate((element) => { element.dataset.preserved = "yes"; });
  await page.setViewportSize({ width: 900, height: 1000 });
  await page.getByRole("separator", { name: "Resize sidebar" }).press("End");
  await expect.poll(rows).toBe(wideRows);
  await expect(first).toHaveAttribute("data-preserved", "yes");
  await expect(page.locator(".tool-call .tool-body")).toHaveCount(0);
  const boundaries = await page.evaluate(() => ({
    user: document.querySelector(".event.user").getBoundingClientRect().bottom,
    first: document.querySelector(".tool-badge").getBoundingClientRect().top,
    last: Math.max(...[...document.querySelectorAll(".tool-badge")].map((element) => element.getBoundingClientRect().bottom)),
    response: document.querySelector(".event.assistant").getBoundingClientRect().top,
    overflow: document.querySelector("#events").scrollWidth > document.querySelector("#events").clientWidth,
  }));
  expect(boundaries.first).toBeGreaterThanOrEqual(boundaries.user);
  expect(boundaries.response).toBeGreaterThanOrEqual(boundaries.last);
  expect(boundaries.overflow).toBe(false);
  await page.setViewportSize({ width: 390, height: 844 });
  const viewport = page.locator("#events");
  await expect(viewport).toHaveAttribute("data-total-items", String(names.length + 4));
  await viewport.press("End");
  await expect(viewport.locator('[data-tool-call-id="badge-8"] .tool-name')).toHaveText("Inspect view");
  const mounted = await viewport.locator(".tool-call").evaluateAll(items => items.map(item => item.dataset.entryKey));
  expect(new Set(mounted).size).toBe(mounted.length);
  expect(await rows()).toBe(mounted.length);
  await page.screenshot({ path: info.outputPath("wrapped-capsules-mobile.png") });
});

test("hover has no tooltip or detail reads; clicking opens the recorded call", async ({ page }, info) => {
  const requests = [];
  page.on("request", (request) => { if (request.url().includes("/tool-calls/")) requests.push(request.url()); });
  await login(page);
  const tool = page.locator('.tool-call[data-tool-call-id="badge-1"]');
  await tool.locator(".tool-badge").hover();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
  await expect(tool.locator(".tool-body")).toHaveCount(0);
  expect(requests).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("tool-hover.png") });
  await tool.locator(".tool-badge").click();
  await expect(page.locator("#tool-dialog")).toBeVisible();
  await expect(page.locator("#tool-preview")).toBeHidden();
  expect(requests).toHaveLength(0);
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="arguments"]')).toContainText("src/fixture-1.ts");
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("Completed output for bash");
  expect(requests).toHaveLength(1);
  await page.screenshot({ path: info.outputPath("tool-details.png") });
  await page.locator("#tool-dialog-close").click();
  await expect(page.locator(".tool-body")).toHaveCount(0);
  await tool.locator(".tool-badge").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#tool-dialog")).toBeVisible();
  expect(requests).toHaveLength(1);
});

test("explicit message jumps supersede background filling of a wrapped tail", async ({ page, request }) => {
  await control(request, "reset", { denseTools: 2000 });
  let release;
  let intercepted = false;
  await page.route("**/events?**", async (route) => {
    if (intercepted || !new URL(route.request().url()).searchParams.has("before")) { await route.continue(); return; }
    intercepted = true;
    const response = await route.fetch();
    await new Promise((resolve) => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await login(page, null);
    await expect.poll(() => typeof release).toBe("function");
    await openUserIndex(page);
    await page.getByRole("button", { name: /Jump to user message: Dense tool workload start/ }).click();
    await expect(page.locator(".user-anchor-active")).toContainText("Dense tool workload start");
    const summary = page.locator("#events .tool-toggle[aria-expanded=false]");
    if (await summary.count()) await summary.locator(".tool-name").click();
    await expect.poll(async () => Number(await page.locator("#events").getAttribute("data-total-rows"))).toBeGreaterThan(20);
    let previous = -1, stable = 0;
    await expect.poll(async () => {
      const count = Number(await page.locator("#events").getAttribute("data-total-items"));
      stable = count === previous ? stable + 1 : 0;
      previous = count;
      return stable;
    }, { intervals: [50] }).toBeGreaterThanOrEqual(2);
    const count = await page.locator("#events").getAttribute("data-total-items");
    release();
    release = undefined;
    await page.waitForTimeout(150);
    await expect(page.locator(".user-anchor-active")).toContainText("Dense tool workload start");
    expect(await page.locator("#events").getAttribute("data-total-items")).toBe(count);
  } finally { release?.(); }
});

test("focused capsules track lifecycle changes without creating previews", async ({ page, request }) => {
  await login(page, 0);
  await control(request, "events", { type: "tool.execution_start", data: { toolCallId: "live-badge", toolName: "view", arguments: "Read current content" } });
  const tool = page.locator('.tool-call[data-tool-call-id="live-badge"]');
  await expect(tool).toHaveCount(1);
  const color = await tool.locator(".tool-badge").evaluate(element => getComputedStyle(element).color);
  await page.keyboard.press("Tab");
  await tool.locator(".tool-badge").focus();
  await expect(tool).toHaveAttribute("data-tool-status", "Running");
  await expect(page.locator("#tool-preview")).toHaveCount(0);
  await control(request, "events", { type: "tool.execution_complete", data: { toolCallId: "live-badge", success: false, error: "Updated failure" } });
  await expect(tool).toHaveAttribute("data-tool-status", "Failed");
  await expect.poll(() => tool.locator(".tool-badge").evaluate(element => getComputedStyle(element).color)).not.toBe(color);
  await expect(tool.locator(".tool-badge")).toBeFocused();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
});

test("scrolling a capsule into view does not create hover overlays", async ({ page, request }) => {
  await control(request, "reset", { toolBadges: Array.from({ length: 160 }, (_, index) => names[index % names.length]) });
  await page.setViewportSize({ width: 1440, height: 480 });
  await login(page, null);
  await page.locator("#events").hover();
  await page.mouse.wheel(0, -10000);
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", "164");
  await page.mouse.wheel(0, -10000);
  await expect.poll(() => page.locator("#events").evaluate((element) => element.scrollHeight - element.clientHeight + element.scrollTop)).toBeLessThan(1);
  await page.locator(".tool-badge").last().hover();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
});

test.describe("touch tool calls", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("a capsule opens details directly without relying on hover", async ({ page }) => {
    await login(page);
    const tool = page.locator('.tool-call[data-tool-call-id="badge-2"]');
    const badge = tool.locator(".tool-badge");
    expect(await badge.evaluate((element) => element.getBoundingClientRect().height)).toBe(28);
    await badge.tap();
    await expect(page.locator("#tool-dialog")).toBeVisible();
    await page.getByRole("tab", { name: "Arguments & Output", exact: true }).tap();
    await expect(page.locator('#tool-dialog [data-tool-field="error"] pre')).toHaveText("Fixture failure");
    await expect(page.locator("#tool-preview")).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});
