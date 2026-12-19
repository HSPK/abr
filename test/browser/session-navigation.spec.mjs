import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE_HOSTNAME, expandSessionProjects } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
const card = (page, id) => page.locator(`.session-card[data-session-id="${id}"]`);
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("inventory hover adds information only for a clipped name or a more specific path", async ({ page, request }) => {
  await login(page);
  const name = card(page, PAYMENTS).locator(".card-title");
  await name.hover();
  await expect(name).not.toHaveAttribute("title");
  const group = page.locator(".project-group").filter({ has: card(page, PAYMENTS) });
  const path = await group.getAttribute("data-project");
  const project = group.locator(".project-name");
  await project.hover();
  await expect(project).toHaveAttribute("title", path);
  const longName = "A session name too long for the sidebar";
  await control(request, "session", { id: PAYMENTS, patch: { title: longName } });
  await expect(name).toHaveText(longName);
  await name.hover();
  await expect(name).toHaveAttribute("title", longName);
  await page.getByRole("button", { name: "New session", exact: true }).hover();
  await expect(name).not.toHaveAttribute("title");
});

for (const width of [1440, 390]) test(`isolated offline missing-directory sessions leave the list without retargeting at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.locator("#message").fill("Keep this exact session draft");
  await control(request, "session", { id: DOCS, patch: {
    pid: 4201, nativeDirectory: "present",
  } });
  await control(request, "session", { id: PAYMENTS, patch: {
    connected: false, activity: "unknown", nativeDirectory: "missing", processState: "present",
  } });
  await expect(card(page, PAYMENTS)).toHaveCount(0);
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator("#message")).toHaveValue("Keep this exact session draft");
  if (width < 600) await page.locator("#sessions-tab").click();
  await expect(card(page, DOCS)).toBeVisible();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  await page.screenshot({ path: info.outputPath("stale-offline-hidden.png"), animations: "disabled" });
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
  await expect(page.getByRole("button", { name: "Session actions", exact: true })).toBeFocused();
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
  await expect(page.locator("#sessions-tab")).not.toHaveAttribute("title");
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
  await expect(page.locator("#sessions-tab")).toHaveAccessibleName("Sessions");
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

for (const width of [1440, 390]) test.describe(`session inventory layout at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width < 820, isMobile: width < 820 });
  test("folder and leading status share a rail while stars stay at the trailing edge", async ({ page }, info) => {
    await login(page);
    if (width < 820) await page.locator("#conversation-nav-toggle").tap();
    const session = card(page, PAYMENTS), row = session.locator("..");
    const group = page.locator('.project-group[data-project="/workspace/services/payments-api"]');
    const project = group.locator(".project-toggle");
    const folderOpen = project.locator(".icon-folder-open"), folderClosed = project.locator(".icon-folder"), chevron = project.locator(".icon-chevron");
    const star = row.locator(".favorite-toggle");
    await expect(session).toHaveClass(/inventory-row/);
    await expect(project).toHaveClass(/inventory-row/);
    await expect(session.locator(".session-avatar, .session-source-icon")).toHaveCount(0);
    await expect(session.locator('.session-leading > .session-indicator[role="img"]')).toHaveAccessibleName("Working");
    await expect(folderOpen).toHaveCSS("opacity", "1");
    await expect(folderClosed).toHaveCount(0);
    await expect(chevron).toHaveCSS("opacity", "0");
    await expect(project.locator(".project-machine")).toHaveCount(0);
    if (width > 820) await row.hover();
    await expect(star).toBeHidden();
    await session.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Star", exact: true }).click();
    await expect(star).toBeVisible();
    await expect(star).toHaveCSS("opacity", "1");
    const geometry = await group.evaluate(element => {
      const rect = selector => element.querySelector(selector).getBoundingClientRect();
      const session = rect(".session-card"), projectRow = rect(".project-toggle"), dot = rect(".session-card .session-indicator");
      const leading = rect(".session-leading"), folderEl = element.querySelector(".project-leading .icon-folder-open"), folder = folderEl.getBoundingClientRect();
      const titleEl = element.querySelector(".session-card .card-title"), projectEl = element.querySelector(".project-name");
      const title = titleEl.getBoundingClientRect(), project = projectEl.getBoundingClientRect();
      const titleStyle = getComputedStyle(titleEl), projectStyle = getComputedStyle(projectEl);
      const star = rect(".project-sessions .inventory-row-shell > .favorite-toggle");
      const projectStarCount = element.querySelectorAll(".project-heading > .favorite-toggle").length;
      const railIcon = document.querySelector(".navigation-rail .workspace-tab[aria-selected='false'] svg");
      return { height: session.height, projectHeight: projectRow.height, folderFill: getComputedStyle(folderEl).fill,
        folderStroke: getComputedStyle(folderEl).strokeWidth, railStroke: getComputedStyle(railIcon).strokeWidth,
        railColor: getComputedStyle(railIcon).color, projectStarCount,
        slot: [leading.width, leading.height], dot: [dot.width, dot.height],
        titleFont: [titleStyle.fontFamily, titleStyle.fontSize, titleStyle.fontWeight, titleStyle.lineHeight, titleStyle.color],
        projectFont: [projectStyle.fontFamily, projectStyle.fontSize, projectStyle.fontWeight, projectStyle.lineHeight, projectStyle.color],
        railDifference: folder.x + folder.width / 2 - dot.x - dot.width / 2, titleDifference: title.x - project.x,
        dotBeforeTitle: dot.right <= title.left, starAfterTitle: star.left >= title.right,
        rightInset: session.right - star.right,
        starCenter: star.y + star.height / 2 - session.y - session.height / 2 };
    });
    expect(geometry.height).toBeCloseTo(width === 1440 ? 34 : 38, 1);
    expect(geometry.projectHeight).toBeCloseTo(geometry.height, 1);
    expect(geometry.folderFill).toBe("none");
    expect(geometry.folderStroke).toBe(geometry.railStroke);
    expect(geometry.railColor).toBe(geometry.titleFont[4]);
    expect(geometry.projectStarCount).toBe(0);
    expect(geometry.projectFont).toEqual(geometry.titleFont);
    expect(geometry.slot[0]).toBeCloseTo(18, 1);
    expect(geometry.slot[1]).toBeCloseTo(18, 1);
    expect(geometry.dot[0]).toBeCloseTo(7, 1);
    expect(geometry.dot[1]).toBeCloseTo(7, 1);
    expect(Math.abs(geometry.railDifference)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.titleDifference)).toBeLessThanOrEqual(1);
    expect(geometry.dotBeforeTitle && geometry.starAfterTitle).toBe(true);
    expect(geometry.rightInset).toBeCloseTo(6, 1);
    expect(Math.abs(geometry.starCenter)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath("session-inventory.png"), animations: "disabled" });
    if (width === 1440) {
      const selectedBg = await session.evaluate(element => getComputedStyle(element).backgroundColor);
      expect(selectedBg).not.toBe("rgba(0, 0, 0, 0)");
      const inactive = card(page, DOCS);
      await inactive.hover();
      const hoverBg = await inactive.evaluate(element => getComputedStyle(element).backgroundColor);
      expect(hoverBg).not.toBe("rgba(0, 0, 0, 0)");
      expect(hoverBg).not.toBe(selectedBg);
      await project.hover();
      await expect(folderOpen).toHaveCSS("opacity", "0");
      await expect(chevron).toHaveCSS("opacity", "1");
      await expect(project).toHaveCSS("background-color", hoverBg);
      await page.screenshot({ path: info.outputPath("project-chevron-hover.png"), animations: "disabled" });
      await page.locator("#session-search").hover();
      await expect(folderOpen).toHaveCSS("opacity", "1");
      await page.keyboard.press("Tab");
      await project.focus();
      await expect(folderOpen).toHaveCSS("opacity", "0");
      await expect(chevron).toHaveCSS("opacity", "1");
      await session.focus();
      await expect(star).toHaveCSS("opacity", "1");
      await page.setViewportSize({ width: 900, height: 900 });
      await expect(session).toHaveCSS("height", "34px");
      await expect(project).toHaveCSS("height", "34px");
      await expect.poll(async () => {
        const button = await star.boundingBox(), card = await session.boundingBox();
        return Math.abs(button.y + button.height / 2 - card.y - card.height / 2);
      }).toBeLessThanOrEqual(1);
    }
    await project.click();
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await expect(session).toBeHidden();
    await expect(folderOpen).toHaveCount(0);
    await expect(folderClosed).toHaveCount(1);
    if (width === 1440) {
      await page.locator("#session-search").hover();
      await expect(folderClosed).toHaveCSS("opacity", "1");
      await expect(chevron).toHaveCSS("opacity", "0");
      await project.hover();
      await expect(folderClosed).toHaveCSS("opacity", "0");
      await expect(chevron).toHaveCSS("opacity", "1");
    } else {
      await expect(folderClosed).toHaveCSS("opacity", "1");
      await expect(chevron).toHaveCSS("opacity", "0");
    }
    await expect(chevron).toHaveCSS("transform", "matrix(0, -1, 1, 0, 0, 0)");
  });
});

test("machine and connection rows retain their avatar and trailing indicator layout", async ({ page, request }) => {
  await control(request, "teams", { accounts: [{ name: "fixture@example.com", type: "user", current: true }] });
  await login(page);
  for (const [tab, selector, icon, count] of [
    ["#machines-tab", ".machine-select", "machines", 2],
    ["#connections-tab", ".connection-select", "plug", 1],
  ]) {
    await page.locator(tab).click();
    const rows = page.locator(selector);
    await expect(rows).toHaveCount(count);
    await expect(rows.locator(`.inventory-avatar .icon-${icon}`)).toHaveCount(count);
    await expect(rows.locator(".session-leading")).toHaveCount(0);
    await expect(rows.locator(".session-indicator").first()).toHaveCSS("animation-name", "none");
    if (tab === "#machines-tab") {
      await expect(rows.locator('.session-indicator[data-state="working"]').first()).toHaveCSS("animation-name", "none");
    }
    expect(await rows.evaluateAll(items => items.every(row => {
      const avatar = row.querySelector(".inventory-avatar").getBoundingClientRect();
      const title = row.querySelector(".inventory-title").getBoundingClientRect();
      const dot = row.querySelector(".session-indicator").getBoundingClientRect();
      return row.getBoundingClientRect().height === 44 && avatar.right <= title.left && title.right < dot.left;
    }))).toBe(true);
  }
});

test("session indicators stay distinct in both themes and retain draft and permission priority", async ({ page, request }) => {
  await login(page);
  const indicator = card(page, PAYMENTS).locator(".session-indicator");
  const idleIndicator = card(page, DOCS).locator(".session-indicator");
  await expect(indicator).toHaveAttribute("data-state", "working");
  await expect(indicator).toHaveCSS("opacity", "1");
  const pulse = () => indicator.evaluate(element => getComputedStyle(element, "::before").animationName);
  await expect.poll(pulse).not.toBe("none");
  await expect(idleIndicator).toHaveAttribute("data-state", "idle");
  for (const [colorScheme, gray] of [["light", "rgb(212, 212, 216)"], ["dark", "rgb(82, 82, 91)"]]) {
    await page.emulateMedia({ colorScheme });
    await expect(idleIndicator).toHaveCSS("opacity", "1");
    await expect(idleIndicator).toHaveCSS("background-color", gray);
    await expect(idleIndicator).toHaveCSS("border-color", gray);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(pulse).toBe("none");
  await page.locator("#message").fill("Unsent draft");
  await expect(indicator).toHaveAttribute("data-state", "draft");
  await expect(indicator).toHaveCSS("opacity", "1");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "waiting_permission" } });
  await expect(indicator).toHaveAttribute("data-state", "attention");
  await expect(indicator).toHaveCSS("opacity", "1");
});

for (const width of [1440, 320]) test(`header status and distinct session colors fit at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const status = page.getByRole("status", { name: "Session status", exact: true });
  const indicator = card(page, PAYMENTS).locator(".session-indicator");
  await expect(status).toHaveText("Working");
  await expect(status).toHaveClass("visually-hidden");
  await expect(status).toHaveCSS("clip-path", "inset(50%)");
  await expect(page.locator(".conversation-status")).not.toContainText("|");
  await expect(page.locator(".conversation-status > :not(.visually-hidden):not(.session-indicator)")).toHaveCount(0);
  const workingColor = await indicator.evaluate(element => getComputedStyle(element).borderColor);
  await page.locator("#message").fill("Draft does not replace activity in the header");
  await expect(status).toHaveText("Working");
  await expect(indicator).toHaveAttribute("data-state", "draft");
  await page.locator("#message").fill("");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "unknown" } });
  await expect(status).toHaveText("Idle");
  await expect(indicator).toHaveAttribute("data-state", "idle");
  await expect(indicator).not.toHaveCSS("border-color", workingColor);
  const idleColor = await indicator.evaluate(element => getComputedStyle(element).borderColor);
  expect(idleColor).not.toBe(workingColor);
  await control(request, "session", { id: PAYMENTS, patch: {
    title: "A long session title that should truncate without crowding its actions",
    activity: "waiting_permission",
  } });
  await expect(status).toHaveText("Approval required");
  await expect(page.getByRole("button", { name: "Session actions", exact: true })).toBeInViewport();
  const heading = await page.locator(".conversation-heading h1").boundingBox();
  expect(heading.width).toBeGreaterThan(20);
  expect((await status.boundingBox()).width).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("header-status.png"), animations: "disabled" });
  await control(request, "session", { id: PAYMENTS, patch: { connected: false, activity: "unknown" } });
  await expect(status).toHaveText("Offline");
  await expect(indicator).toHaveAttribute("data-state", "offline");
  await expect(indicator).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(card(page, PAYMENTS).locator(".card-title")).toHaveCSS("color", "rgb(102, 102, 102)");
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
  expect(new Set([workingColor, idleColor, offlineColor, unknownColor]).size).toBe(4);
});
