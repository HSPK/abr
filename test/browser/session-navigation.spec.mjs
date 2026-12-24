import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE_HOSTNAME, expandSessionProjects } from "./fixtures.mjs";
import { openSidebar, sidebarColors } from "./panels.mjs";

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
  await openSidebar(page);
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

test("Copy session ID uses the target's URL token, which also finds it in search", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await card(page, DOCS).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy session ID", exact: true }).click();
  const token = await page.evaluate(() => navigator.clipboard.readText());
  expect(token).toMatch(/^[\w-]{8}$/);
  await expect(card(page, PAYMENTS)).toHaveAttribute("aria-pressed", "true");
  await page.locator("#session-search").fill(token);
  await expect(card(page, PAYMENTS)).toHaveCount(0);
  await card(page, DOCS).click();
  await expect(page).toHaveURL(`/s/${token}`);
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
  await expect(page.locator("#inspector-session-title")).toHaveCSS("font-weight", "450");
  await page.locator("#copy-session").click();
  await expect(page.locator("#inspector-session-id")).toHaveText("mfTrtQP6");
  await expect.poll(() => page.evaluate(() => window.__copiedInfo)).toBe("mfTrtQP6");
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
  const pin = page.locator("#navigation-rail #session-pin");
  const position = await pin.locator("svg").boundingBox();
  await expect(pin).not.toHaveAttribute("title");
  await expect(page.locator("#navigation-rail .brand-mark")).toHaveCount(0);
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
  const trigger = page.locator("#sidebar-trigger");
  await expect(trigger).toBeFocused();
  await expect(trigger).not.toHaveAttribute("title");
  expect(await trigger.locator("svg").boundingBox()).toEqual(position);
  await trigger.hover();
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
  await expect(page.locator("#session-panel")).toBeVisible();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => window.__sidebarOpacity.some(value => value > 0 && value < 1))).toBe(true);
  await expect(page.locator("#sessions-tab")).not.toHaveAttribute("title");
  await expect(page.locator("#session-pin")).toHaveAccessibleName("Pin sidebar");
  await expect(pin).not.toHaveAttribute("title");
  await expect.poll(() => pin.locator("svg").boundingBox()).toEqual(position);
  const after = await page.locator(".history-panel").boundingBox();
  expect({ x: after.x, width: after.width }).toEqual({ x: before.x, width: before.width });
  await expect(page.locator("#session-search")).not.toBeFocused();
  await card(page, DOCS).hover();
  await page.screenshot({ path: info.outputPath("session-hover-desktop.png"), animations: "disabled" });
  await card(page, DOCS).click();
  await expect(page.locator("#session-panel")).toBeHidden();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await trigger.hover();
  await card(page, PAYMENTS).click();
  await expect(page.locator("#message")).toHaveValue("Preserved draft");
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.mouse.move(0, 600);
  await expect(page.locator("#session-panel")).toHaveCSS("transform", "none");
  expect(await page.locator(".history-panel").boundingBox()).toEqual(before);
  await page.mouse.move(900, 600);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.mouse.move(3, 300);
  await expect(page.locator("#session-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#session-panel")).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page.locator("#app")).toHaveClass(/sidebar-collapsed/);
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.mouse.move(900, 600);
  await trigger.hover();
  await page.locator("#session-pin").click();
  await expect(page.locator("#app")).not.toHaveClass(/sidebar-collapsed/);
  await expect(page.locator("#sessions-tab")).toHaveAccessibleName("Projects");
  await expect(page.locator("#session-pin")).toHaveAccessibleName("Collapse sidebar");
  await expect(page.locator("#session-pin")).toBeFocused();
  await expect(page.locator("#session-add .icon-compose")).toBeVisible();
  await expect(page.locator("#navigation-rail").getByRole("button", { name: "Global search" })).toBeVisible();
  await expect(page.locator("#app .icon-sidebar:visible")).toHaveCount(1);
  expect(await pin.locator("svg").boundingBox()).toEqual(position);
  await page.screenshot({ path: info.outputPath("pinned-sidebar.png"), animations: "disabled" });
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
  await openSidebar(page);
  await expect(page.locator("#session-panel")).toBeVisible();
  await expect(page.locator("#session-layout-toggle,#session-table")).toHaveCount(0);
  await card(page, DOCS).click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await expect(page.locator("#session-panel")).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("opening a group reveals only the clipped rows without scrolling the session list", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 380 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await control(request, "machine", { id: randomUUID(), hostname: "worker", connected: true });
  await login(page);
  const nav = page.locator("#workspace-tabs");
  const sessions = page.locator("#session-browser .registry-scroll");
  const machines = page.locator("#machines-tab");
  await sessions.evaluate(list => { list.scrollTop = 29; });
  await expect(sessions).toHaveJSProperty("scrollTop", 29);
  await expect(nav).toHaveJSProperty("scrollTop", 0);
  await machines.press("Enter");
  const reveal = await nav.evaluate(element => ({
    offset: element.scrollTop,
    remaining: element.getBoundingClientRect().bottom - element.querySelector("#machines-group").getBoundingClientRect().bottom,
  }));
  expect(reveal.offset).toBeGreaterThan(0);
  expect(reveal.remaining).toBe(0);
  await expect(machines).toBeFocused();
  await expect(sessions).toHaveJSProperty("scrollTop", 29);
});

test("collapsed lists restore their offsets and the search shortcut reveals Sessions", async ({ page, request }) => {
  await page.setViewportSize({ width: 1200, height: 380 });
  for (let i = 0; i < 6; i++) await control(request, "machine", { id: randomUUID(), hostname: `worker-${i}`, connected: true });
  await login(page);
  const sessions = page.locator("#sessions-tab"), machines = page.locator("#machines-tab");
  const list = page.locator("#session-browser .registry-scroll"), tree = page.locator("#machine-tree-scroll");
  await list.evaluate(el => { el.scrollTop = 29; });
  await sessions.click();
  await machines.click();
  await tree.evaluate(el => { el.scrollTop = 64; });
  await machines.click();
  await page.reload();
  await expect(sessions).toHaveAttribute("aria-expanded", "false");
  await expect(machines).toHaveAttribute("aria-expanded", "false");
  await machines.click();
  await expect(tree).toHaveJSProperty("scrollTop", 64);
  await page.locator("#connections-tab").click();
  await expect(page.locator(".connection-select")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("/");
  await expect(page.locator("#session-search")).toBeFocused();
  await expect(page.locator("#session-search")).toBeInViewport({ ratio: 1 });
  await expect(list).toHaveJSProperty("scrollTop", 29);
  await page.locator("#connections-tab").focus();
  await page.locator("#workspace-tabs").evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(sessions).not.toBeInViewport();
  await page.keyboard.press("/");
  await expect(page.locator("#session-search")).toBeFocused();
  await expect(page.locator("#session-search")).toBeInViewport({ ratio: 1 });
});

for (const width of [1440, 390]) test.describe(`session inventory layout at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width < 820, isMobile: width < 820 });
  test("sidebar items share text and icon columns without icon tiles", async ({ page, request }, info) => {
    if (width < 820) await page.emulateMedia({ colorScheme: "dark" });
    await control(request, "teams", { accounts: [{ name: "active@example.com", type: "user", current: true }] });
    await login(page);
    await openSidebar(page);
    await page.locator("#machines-tab").click();
    await page.locator("#connections-tab").click();
    await expect(page.locator(".connection-select").first()).toBeInViewport({ ratio: 1 });
    const palette = await sidebarColors(page);
    await expect(page.locator("#session-panel")).toHaveCSS("background-color", palette.background);
    const fontSize = width === 1440 ? "13px" : "14px";
    for (const label of ["#navigation-rail", "#sessions-tab", ".project-name", ".session-card .card-title"]) {
      const item = page.locator(`#session-panel ${label}`).first();
      await expect(item).toHaveCSS("font-size", fontSize);
      await expect(item).toHaveCSS("font-weight", "475");
      await expect(item).toHaveCSS("cursor", "default");
    }
    await expect(page.locator("#sessions-tab")).toHaveCSS("color", palette.muted);
    const caret = page.locator("#sessions-tab .icon-caret");
    await expect(caret).toHaveCSS("fill", palette.muted);
    await expect(caret).toHaveCSS("stroke", "none");
    await expect(page.locator("#session-add .icon-compose")).toHaveCSS("width", "16px");
    for (const name of ["sessions", "machines", "connections"]) {
      await expect(page.locator(`#${name}-group .search-field`)).toHaveCSS("clip-path", "inset(50%)");
    }
    const metrics = await page.locator("#session-panel").evaluate(panel => {
      const row = (selector, leading, label) => {
        const button = panel.querySelector(selector);
        const slot = button.querySelector(leading);
        const icon = slot.querySelector("svg, .session-indicator");
        const text = button.querySelector(label);
        const style = getComputedStyle(text);
        return {
          height: button.getBoundingClientRect().height, left: text.getBoundingClientRect().left,
          font: [style.fontSize, style.fontWeight, style.lineHeight],
          center: icon.getBoundingClientRect().left + icon.getBoundingClientRect().width / 2,
          background: getComputedStyle(slot).backgroundColor,
        };
      };
      return [row(".project-heading", ".project-leading", ".project-name"),
        row(".machine-select", ".session-leading", ".inventory-title"),
        row(".connection-select", ".session-leading", ".inventory-title")];
    });
    expect(metrics[0].background).toBe("rgba(0, 0, 0, 0)");
    const panel = await page.locator("#session-panel").boundingBox();
    const leadingCenter = panel.x + 12 + 8 + 7;
    expect(metrics[0].center).toBe(leadingCenter);
    expect(metrics[0].left).toBe(leadingCenter + 7 + 6);
    expect(metrics[0].font).toEqual([fontSize, "475", "16px"]);
    expect(metrics[1]).toEqual(metrics[0]);
    expect(metrics[2]).toEqual(metrics[1]);
    const gaps = await page.locator("#session-panel").evaluate(panel => {
      const between = (a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().bottom;
      const [first, next] = panel.querySelectorAll(".project-group");
      const [machine, other] = panel.querySelectorAll(".machine-select");
      const groups = [...panel.querySelectorAll(".navigation-group")];
      const headings = groups.map(group => {
        const toggle = group.querySelector(".group-toggle");
        const highlight = getComputedStyle(toggle, "::before");
        const rect = toggle.getBoundingClientRect();
        return { top: rect.top + parseFloat(highlight.top), bottom: rect.bottom - parseFloat(highlight.bottom) };
      });
      return {
        headers: headings.map(({ top, bottom }, i) =>
          [bottom - top, groups[i].querySelector(".inventory-row").getBoundingClientRect().top - bottom]),
        rows: [between(first.querySelector(".project-toggle"), first.querySelector(".session-card")), between(machine, other)],
        projects: between(first.querySelector(".project-sessions"), next),
        sections: headings.slice(1).map(({ top }, i) => top - groups[i].getBoundingClientRect().bottom),
      };
    });
    expect(gaps).toEqual({ headers: metrics.map(row => [row.height, 6]), rows: [1, 1], projects: 2, sections: [8, 8] });
    const settings = page.locator("#workspace-menu-toggle");
    await expect(settings).toHaveAccessibleName("Settings");
    await expect(settings).not.toHaveAttribute("title");
    await expect(settings).toHaveText("");
    await expect(settings).toHaveCSS("color", palette.label);
    const icon = await settings.locator("svg").boundingBox();
    expect([icon.x + icon.width / 2, icon.width, icon.height]).toEqual([leadingCenter, 14, 14]);
    await page.screenshot({ path: info.outputPath("shared-sidebar.png"), fullPage: true, animations: "disabled" });

    for (const name of ["connections", "machines", "sessions"]) {
      const toggle = page.locator(`#${name}-tab`);
      await toggle.press("Enter");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
    }
    const collapsed = await page.locator(".workspace-navigation").evaluate(nav => {
      const [projects, machines, connections] = [...nav.querySelectorAll(".group-toggle")].map(el => el.getBoundingClientRect());
      return {
        firstGap: projects.top - nav.getBoundingClientRect().top,
        gaps: [machines.top - projects.bottom, connections.top - machines.bottom],
        heights: [projects.height, machines.height, connections.height],
      };
    });
    const inset = (collapsed.heights[0] - metrics[0].height) / 2;
    expect(collapsed.firstGap + inset).toBe(8);
    expect(collapsed.gaps.map(gap => gap + 2 * inset)).toEqual([8, 8]);
    expect(Math.min(...collapsed.heights)).toBeGreaterThanOrEqual(width < 820 ? 36 : 32);
    await page.mouse.move(0, 0);
    await page.locator("#session-panel").evaluate(panel => {
      if (panel.contains(document.activeElement)) document.activeElement.blur();
    });
    await page.screenshot({ path: info.outputPath("collapsed-sidebar.png"), fullPage: true, animations: "disabled" });
  });

  test("project mark and leading status share a rail while stars stay at the trailing edge", async ({ page }, info) => {
    await login(page);
    if (width < 820) await page.locator("#conversation-nav-toggle").tap();
    const session = card(page, PAYMENTS), row = session.locator("..");
    const group = page.locator('.project-group[data-project="/workspace/services/payments-api"]');
    const project = group.locator(".project-toggle");
    const mark = project.locator(".project-mark.icon-cube");
    const star = row.locator(".favorite-toggle");
    const search = page.locator("#session-search");
    const field = search.locator("..");
    await expect(page.locator("#session-panel")).toHaveCSS("transform", "none");
    const searchBox = await search.boundingBox();
    const listTop = (await page.locator("#session-list").boundingBox()).y;
    const underline = () => field.evaluate(el => getComputedStyle(el, "::before").content);
    expect(await underline()).toBe("none");
    await page.locator("#sessions-tab").press("Shift+F10");
    await page.getByRole("menuitem", { name: "Search sessions" }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveCSS("border-width", "0px");
    expect(await underline()).toBe("none");
    await expect.poll(async () => (await search.boundingBox()).width).toBeGreaterThan(searchBox.width * 2);
    const input = await search.boundingBox(), filter = await page.locator("#filter-toggle").boundingBox();
    expect(input.x + input.width).toBeLessThanOrEqual(filter.x + 1);
    expect(filter.x + filter.width).toBeLessThanOrEqual((await page.locator("#session-add").boundingBox()).x);
    await expect(page.locator("#sessions-tab")).toHaveAccessibleName("Projects");
    expect((await page.locator("#session-list").boundingBox()).y).toBe(listTop);
    await search.blur();
    await expect(session).toHaveClass(/inventory-row/);
    await expect(project).toHaveClass(/inventory-row/);
    await expect(session.locator(".session-avatar, .session-source-icon")).toHaveCount(0);
    await expect(session.locator('.session-leading > .session-indicator[role="img"]')).toHaveAccessibleName("Working");
    await expect(mark).toBeVisible();
    await expect(group.locator(".project-heading .icon-chevron")).toHaveCount(0);
    await expect(project.locator(".project-machine")).toHaveCount(0);
    if (width > 820) await row.hover();
    await expect(star).toBeHidden();
    await session.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Star", exact: true }).click();
    await expect(star).toBeVisible();
    await expect(star).toHaveCSS("opacity", "1");
    await expect(star.locator(".icon-star")).toHaveCSS("width", "12px");
    const geometry = await group.evaluate(element => {
      const rect = selector => element.querySelector(selector).getBoundingClientRect();
      const session = rect(".session-card"), projectRow = rect(".project-toggle"), dot = rect(".session-card .session-indicator");
      const leading = rect(".session-leading"), icon = rect(".project-leading .project-mark");
      const titleEl = element.querySelector(".session-card .card-title"), projectEl = element.querySelector(".project-name");
      const title = titleEl.getBoundingClientRect(), project = projectEl.getBoundingClientRect();
      const titleStyle = getComputedStyle(titleEl), projectStyle = getComputedStyle(projectEl);
      const headingStyle = getComputedStyle(document.querySelector(".conversation-heading h1"));
      const navigationStyle = getComputedStyle(document.querySelector("#workspace-menu-toggle"));
      const star = rect(".project-sessions .inventory-row-shell > .favorite-toggle");
      const projectStarCount = element.querySelectorAll(".project-heading > .favorite-toggle").length;
      const railIcon = document.querySelector("#workspace-menu-toggle svg");
      return { height: session.height, projectHeight: projectRow.height,
        railColor: getComputedStyle(railIcon).color, projectStarCount,
        caretGap: rect(".project-toggle .icon-caret").left - project.right,
        slot: [leading.width, leading.height], dot: [dot.width, dot.height],
        titleFont: [titleStyle.fontFamily, titleStyle.fontSize, titleStyle.fontWeight, titleStyle.lineHeight],
        projectFont: [projectStyle.fontFamily, projectStyle.fontSize, projectStyle.fontWeight, projectStyle.lineHeight],
        titleColor: titleStyle.color, projectColor: projectStyle.color,
        headingFont: headingStyle.fontFamily, titleSpacing: titleStyle.letterSpacing,
        navigationText: [navigationStyle.fontSize, navigationStyle.lineHeight, navigationStyle.letterSpacing],
        railDifference: icon.x + icon.width / 2 - dot.x - dot.width / 2, titleDifference: title.x - project.x,
        dotBeforeTitle: dot.right <= title.left, starAfterTitle: star.left >= title.right,
        starTarget: [star.width, star.height], titleGap: star.left - title.right,
        starCenter: star.y + star.height / 2 - session.y - session.height / 2 };
    });
    expect(geometry.height).toBeCloseTo(width === 1440 ? 28 : 32, 1);
    expect(geometry.projectHeight).toBeCloseTo(geometry.height, 1);
    await expect(mark).toHaveCSS("fill", geometry.railColor);
    expect(geometry.projectStarCount).toBe(0);
    expect(geometry.caretGap).toBeCloseTo(4, 0);
    expect(geometry.titleFont[0]).toBe(geometry.headingFont);
    expect(await page.evaluate(async () => (await document.fonts.load('475 13px "Inter Variable"')).length)).toBe(1);
    expect(geometry.navigationText).toEqual([geometry.titleFont[1], geometry.titleFont[3], geometry.titleSpacing]);
    expect(geometry.titleFont[2]).toBe("475");
    expect(geometry.projectFont).toEqual(geometry.titleFont);
    const palette = await sidebarColors(page);
    expect(geometry.titleColor).toBe(palette.text);
    expect(geometry.projectColor).toBe(palette.label);
    expect(geometry.titleColor).not.toBe(geometry.projectColor);
    expect(geometry.slot).toEqual([14, 14]);
    expect(geometry.dot).toEqual([6, 6]);
    expect(Math.abs(geometry.railDifference)).toBeLessThanOrEqual(1);
    expect(Math.abs(geometry.titleDifference)).toBeLessThanOrEqual(1);
    expect(geometry.dotBeforeTitle && geometry.starAfterTitle).toBe(true);
    expect(geometry.starTarget).toEqual([geometry.height, geometry.height]);
    expect(geometry.titleGap).toBeLessThanOrEqual(4);
    expect(Math.abs(geometry.starCenter)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath("session-inventory.png"), animations: "disabled" });
    if (width === 1440) {
      await star.hover();
      await expect(star).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(star.locator(".icon-star")).toHaveCSS("fill", "none");
      await page.screenshot({ path: info.outputPath("unstar-hover.png"), animations: "disabled" });
      await session.hover();
      await expect(star.locator(".icon-star")).not.toHaveCSS("fill", "none");
      await expect(session).toHaveCSS("transition-duration", "0s");
      await expect(session).toHaveCSS("background-color", palette.selected);
      expect(palette.selected).not.toBe("rgba(0, 0, 0, 0)");
      const inactive = card(page, DOCS);
      await inactive.hover();
      await expect(inactive).toHaveCSS("background-color", palette.hover);
      expect(palette.hover).not.toBe("rgba(0, 0, 0, 0)");
      expect(palette.hover).not.toBe(palette.selected);
      const caret = project.locator(".icon-caret");
      for (const [target, folds] of [[group.locator(".project-open"), false], [project, true], [mark, true]]) {
        await target.hover();
        await expect(group.locator(".project-heading")).toHaveCSS("background-color", palette.hover);
        await expect(target).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await expect(group.locator(".project-name")).toHaveCSS("color", palette.text);
        if (folds) await expect(caret).toHaveCSS("opacity", "1");
        else await expect(caret).not.toHaveCSS("opacity", "1");
      }
      await expect(mark).toHaveCSS("color", palette.muted);
      await page.screenshot({ path: info.outputPath("project-mark-hover.png"), animations: "disabled" });
      await page.locator("#sessions-tab").hover();
      await expect(mark).toHaveCSS("opacity", "1");
      await page.keyboard.press("Tab");
      await project.focus();
      await expect(mark).toHaveCSS("opacity", "1");
      await expect(group.locator(".project-heading")).toHaveCSS("background-color", palette.hover);
      await expect(project).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await session.focus();
      await expect(star).toHaveCSS("opacity", "1");
      await page.setViewportSize({ width: 900, height: 900 });
      await expect(session).toHaveCSS("height", "28px");
      await expect(project).toHaveCSS("height", "28px");
      await expect.poll(async () => {
        const button = await star.boundingBox(), card = await session.boundingBox();
        return Math.abs(button.y + button.height / 2 - card.y - card.height / 2);
      }).toBeLessThanOrEqual(1);
    }
    if (width < 820) await mark.tap();
    else await mark.click();
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await expect(session).toBeHidden();
    await expect(mark).toBeVisible();
    await mark.click();
    await expect(session).toBeVisible();
    await expect(page.locator("#sessions-page")).toBeVisible();
    await group.locator(".project-name").click();
    await expect(page.locator("#project-heading")).toHaveAccessibleName("payments-api");
    await expect(project).toHaveAttribute("aria-expanded", "true");
  });
});

test("machine and connection rows use one leading status dot aligned with sessions", async ({ page, request }) => {
  await control(request, "teams", { accounts: [{ name: "fixture@example.com", type: "user", current: true }] });
  await login(page);
  for (const [tab, selector, count] of [
    ["#machines-tab", ".machine-select", 2],
    ["#connections-tab", ".connection-select", 1],
  ]) {
    await page.locator(tab).click();
    const rows = page.locator(selector);
    await expect(rows).toHaveCount(count);
    await expect(rows.locator("svg")).toHaveCount(0);
    await expect(rows.locator(".session-indicator")).toHaveCount(count);
    await expect(rows.locator('.session-leading > .session-indicator[role="img"][aria-label]')).toHaveCount(count);
    await expect(rows.locator(".session-indicator").first()).toHaveCSS("animation-name", "none");
    if (tab === "#machines-tab") {
      await expect(rows.locator('.session-indicator[data-state="working"]').first()).toHaveCSS("animation-name", "none");
    }
    expect(await rows.evaluateAll(items => items.every(row => {
      const sessionDot = document.querySelector(".session-card .session-indicator").getBoundingClientRect();
      const title = row.querySelector(".inventory-title").getBoundingClientRect();
      const dot = row.querySelector(".session-indicator").getBoundingClientRect();
      return row.getBoundingClientRect().height === document.querySelector(".session-card").getBoundingClientRect().height &&
        dot.x === sessionDot.x && dot.width === sessionDot.width && dot.right < title.left;
    }))).toBe(true);
  }
});

test("session indicators stay distinct in both themes and retain draft and permission priority", async ({ page, request }) => {
  await login(page);
  const indicator = card(page, PAYMENTS).locator(".session-indicator");
  const idleIndicator = card(page, DOCS).locator(".session-indicator");
  await expect(indicator).toHaveAttribute("data-state", "working");
  await expect(indicator).toHaveCSS("opacity", "1");
  await expect(idleIndicator).toHaveAttribute("data-state", "idle");
  for (const [colorScheme, gray, green] of [
    ["light", "rgb(212, 212, 216)", "rgb(21, 128, 61)"], ["dark", "rgb(82, 82, 91)", "rgb(74, 222, 128)"],
  ]) {
    await page.emulateMedia({ colorScheme });
    await expect(indicator).toHaveCSS("background-color", green);
    expect(await indicator.evaluate(dot => getComputedStyle(dot, "::before").animationName)).toBe("none");
    await expect(idleIndicator).toHaveCSS("opacity", "1");
    await expect(idleIndicator).toHaveCSS("background-color", gray);
    await expect(idleIndicator).toHaveCSS("border-color", gray);
  }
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
  if (width === 320) await expect(page.locator(".conversation-status .session-indicator")).toHaveCSS("animation-name", "none");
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
  const palette = await sidebarColors(page);
  const offlineTitle = card(page, PAYMENTS).locator(".card-title");
  await expect(offlineTitle).toHaveCSS("color", palette.text);
  await openSidebar(page);
  await card(page, DOCS).click();
  await expect(offlineTitle).toHaveCSS("color", palette.muted);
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
