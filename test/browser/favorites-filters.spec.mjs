import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS, MACHINE, expandSessionProjects } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, count = 3) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator(".session-card")).toHaveCount(count);
  await expandSessionProjects(page);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });
async function starFromMenu(page, card) {
  await card.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Star", exact: true }).click();
}

test("star and tag filters reveal matches without saving implicit project expansion", async ({ page }) => {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator('.project-toggle[aria-expanded="false"]')).toHaveCount(3);
  await page.locator("#session-search").fill("Documentation");
  const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await starFromMenu(page, docs);
  await expect(docs).toHaveAttribute("data-starred", "true");
  await page.locator("#session-search").fill("");
  await expect(docs).toBeHidden();
  await page.locator("#filter-toggle").click();
  await page.locator("#starred-filter").click();
  await page.keyboard.press("Escape");
  await expect(docs).toBeVisible();
  await page.locator("#clear-starred-filter").click();
  await expect(docs).toBeHidden();
  const response = await page.request.put(`/api/sessions/${encodeURIComponent(DOCS)}/annotations`, {
    headers: { origin: new URL(page.url()).origin }, data: { name: "", tags: ["triage"], revision: 0 },
  });
  expect(response.ok()).toBe(true);
  await page.locator("#filter-toggle").click();
  await page.locator("#tag-filter").click();
  await page.getByRole("option", { name: "triage", exact: true }).click();
  await page.locator("#filter-toggle").click();
  await expect(page.getByRole("dialog", { name: "Session filters", exact: true })).toBeHidden();
  await expect(docs).toBeVisible();
  await docs.click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await page.locator("#clear-tag-filter").click();
  await expect(page.locator(".session-card:visible")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.expandedProjects)).toEqual([]);
});

for (const width of [1440, 390, 320]) {
  test.describe(`stars and filter popup at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width < 820, hasTouch: width < 820 });
    test("stars pin within the correct section without selecting a session or collapsing its project", async ({ page, request }, info) => {
      await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/services/payments-api" } });
      await login(page);
      await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
      await page.locator("#message").fill("Preserve my draft");
      if (width < 820) await page.locator("#conversation-nav-toggle").click();
      const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
      const row = card.locator("..");
      if (width > 820) await row.hover();
      await card.focus();
      await expect(row.locator(".favorite-toggle, .inventory-action-space")).toHaveCount(0);
      await starFromMenu(page, card);
      await expect(card).toHaveAttribute("data-starred", "true");
      await expect(row.locator(".favorite-toggle")).toBeVisible();
      await expect(row.locator(".favorite-toggle")).toHaveAttribute("aria-pressed", "true");
      await expect(card.locator(".star-marker")).toHaveCount(0);
      await page.locator("#navigation-rail > span").last().click();
      await expect(row.locator(".favorite-toggle")).toHaveCSS("opacity", "1");
      await expect(row.locator(".icon-star")).toHaveCount(1);
      await expect(card).toHaveAttribute("aria-pressed", "false");
      const group = page.locator('.project-group[data-project="/workspace/services/payments-api"]');
      await expect(group.locator(".session-card").first()).toHaveAttribute("data-session-id", PAYMENTS);
      await expect(page.locator(".project-heading .favorite-toggle")).toHaveCount(0);
      await expect(page.locator("#message")).toHaveValue("Preserve my draft");
      await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Documentation build");
      await page.screenshot({ path: info.outputPath("starred-workspace.png"), animations: "disabled" });
      await page.reload();
      await expect(page.locator("#app")).toBeVisible();
      await expect(page.locator("#message")).toHaveValue("Preserve my draft");
      await openSidebar(page);
      await expect(card).toHaveAttribute("data-starred", "true");
      await expect(page.locator(".project-heading .favorite-toggle")).toHaveCount(0);
      if (width > 820) {
        await row.hover(); await row.getByRole("button", { name: "Unstar session Payments API", exact: true }).click();
      } else {
        await card.tap();
        await page.locator("#session-actions-toggle").tap();
        await page.getByRole("menuitem", { name: "Unstar", exact: true }).tap();
        await page.locator("#conversation-nav-toggle").tap();
        await expect(row.locator(".favorite-toggle")).toBeHidden();
      }
      await expect(group.locator(".session-card").first()).toHaveAttribute("data-session-id", DOCS);
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });

    test("filter popup overlays the list, has status icons and leaves spaced chips", async ({ page }, info) => {
      await login(page);
      const before = await page.locator("#session-list").boundingBox();
      const toggle = page.locator("#filter-toggle"), popup = page.getByRole("dialog", { name: "Session filters", exact: true });
      await toggle.click(); await expect(popup).toBeVisible();
      const after = await page.locator("#session-list").boundingBox();
      expect(after.y).toBe(before.y);
      await popup.locator("#status-filter").click();
      await expect(popup.locator('#status-filters [role="option"] .select-icon-label > .ui-icon')).toHaveCount(4);
      await expect(popup.locator('#status-filters [data-value="all"]')).toHaveAttribute("aria-selected", "true");
      await popup.locator('[data-status="working"]').click();
      await expect(popup).toBeHidden();
      await expect(toggle).toBeFocused();
      await expect(page.locator("#status-scope-label")).toHaveText("Working");
      const chip = await page.locator("#status-scope").boundingBox(), toolbar = await page.locator("#sessions-group .sidebar-toolbar").boundingBox();
      const list = await page.locator("#session-list").boundingBox();
      expect(chip.x).toBeCloseTo(list.x, 0);
      expect(chip.y - toolbar.y - toolbar.height).toBeGreaterThanOrEqual(0);
      expect(chip.y - toolbar.y - toolbar.height).toBeLessThanOrEqual(8);
      expect(list.y - chip.y - chip.height).toBeGreaterThanOrEqual(0);
      expect(list.y - chip.y - chip.height).toBeLessThanOrEqual(8);
      await toggle.click();
      await popup.locator("#reset-filters").focus(); await page.keyboard.press("Tab");
      await expect(popup.getByLabel("Find a filter")).toBeFocused();
      const bounds = await popup.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(8);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 8);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(900);
      await page.screenshot({ path: info.outputPath("filters-popup.png"), animations: "disabled" });
      if (width === 1440) {
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(popup).not.toHaveCSS("background-color", "rgb(255, 255, 255)");
        await page.screenshot({ path: info.outputPath("filters-popup-dark.png"), animations: "disabled" });
      }
      await page.keyboard.press("Escape"); await expect(toggle).toBeFocused();
      await toggle.click(); await page.locator("#navigation-rail > span").last().click(); await expect(popup).toBeHidden();
      await page.screenshot({ path: info.outputPath("active-filter-chips.png"), animations: "disabled" });
      await page.locator("#clear-status-filter").click();
      await expect(page.locator(".session-card")).toHaveCount(3);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await toggle.click();
      await page.setViewportSize({ width, height: 360 });
      await expect.poll(async () => {
        const bounds = await popup.boundingBox();
        return bounds && bounds.y + bounds.height;
      }).toBeLessThanOrEqual(352);
    });

  });
}

test("the popup remains usable from an unpinned hover-preview sidebar", async ({ page }) => {
  await login(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#session-pin").click();
  await expect(page.locator("#app")).toHaveClass(/sidebar-collapsed/);
  await page.locator("#message").hover();
  await page.locator("#sidebar-trigger").hover();
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
  await page.locator("#filter-toggle").click();
  const popup = page.getByRole("dialog", { name: "Session filters", exact: true });
  await popup.hover();
  await expect(popup).toBeVisible();
  await popup.locator("#status-filter").click();
  await popup.locator('[data-status="working"]').click();
  await expect(page.locator("#status-scope-label")).toHaveText("Working");
  await expect(page.locator("#app")).toHaveClass(/sidebar-preview/);
});

test("a starred session remains in the first page after clearing a search", async ({ page, request }) => {
  await control(request, "reset", { manySessions: 150 });
  await login(page, 100);
  const card = page.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await expect(card).toHaveCount(0);
  await page.locator("#session-search").fill(PAYMENTS);
  await expect(card).toBeVisible();
  await starFromMenu(page, card);
  await expect(card).toHaveAttribute("data-starred", "true");
  await page.locator("#session-search").fill("");
  await expect(page.locator(".session-card")).toHaveCount(100);
  await expect(card).toBeVisible();
  await expect(page.locator('.project-group[data-project="/workspace/services/payments-api"] .session-card').first()).toHaveAttribute("data-session-id", PAYMENTS);
});

test("stars synchronize between independent browser sessions and failed writes stay unchanged", async ({ page, browser, request }) => {
  await login(page);
  const other = await browser.newContext(), peer = await other.newPage();
  try {
    await login(peer);
    const row = page.locator(`.session-card[data-session-id="${DOCS}"]`).locator("..");
    await starFromMenu(page, row.locator(".session-card"));
    await expect(peer.locator(`.session-card[data-session-id="${DOCS}"]`)).toHaveAttribute("data-starred", "true");
    await page.route("**/api/favorites", route => route.fulfill({ status: 503, json: { error: "Storage unavailable" } }));
    await row.hover(); await row.getByRole("button", { name: "Unstar session Documentation build", exact: true }).click();
    await expect(row.locator(".session-card")).toHaveAttribute("data-starred", "true");
    await expect(page.locator("#toast")).toBeHidden();
    await page.unroute("**/api/favorites");
    const remoteRow = peer.locator(`.session-card[data-session-id="${DOCS}"]`).locator("..");
    await remoteRow.hover(); await remoteRow.getByRole("button", { name: "Unstar session Documentation build", exact: true }).click();
    await expect(row.locator(".session-card")).toHaveAttribute("data-starred", "false");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { await other.close(); }
});

test("projects can be reordered arbitrarily by drag-and-drop, context menu, and keyboard and persist across reloads", async ({ page }) => {
  await login(page);
  const projectPaths = () => page.locator(".project-group").evaluateAll(items => items.map(item => item.dataset.project));
  expect(await projectPaths()).toEqual(["/workspace/archive", "/workspace/docs", "/workspace/services/payments-api"]);

  // Live pointer drag: order updates immediately while dragging, without collapsing the folder on release.
  const source = page.locator('.project-group[data-project="/workspace/services/payments-api"] .project-heading');
  const target = page.locator('.project-group[data-project="/workspace/archive"] .project-heading');
  const sourceBox = await source.boundingBox(), targetBox = await target.boundingBox();
  await page.mouse.move(sourceBox.x + 24, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + 24, targetBox.y + 8, { steps: 8 });
  await expect(page.locator('.project-group[data-project="/workspace/services/payments-api"]')).toHaveAttribute("data-dragging", "true");
  await expect(source.locator(".project-open")).toHaveCSS("cursor", "default");
  await expect.poll(projectPaths).toEqual(["/workspace/services/payments-api", "/workspace/archive", "/workspace/docs"]);
  const list = page.locator("#session-list"), dragged = list.locator('.project-group[data-dragging="true"]');
  const bounds = await list.boundingBox();
  await page.mouse.move(targetBox.x + 24, bounds.y - 40);
  expect((await dragged.boundingBox()).y).toBeCloseTo(bounds.y);
  await page.mouse.up();
  await expect(page.locator('.project-group[data-project="/workspace/services/payments-api"] .project-toggle')).toHaveAttribute("aria-expanded", "true");

  // Pressing Escape mid-drag reverts to the pre-drag order.
  const topBox = await page.locator('.project-group[data-project="/workspace/services/payments-api"] .project-heading').boundingBox();
  const bottomBox = await page.locator('.project-group[data-project="/workspace/docs"] .project-heading').boundingBox();
  await page.mouse.move(topBox.x + 24, topBox.y + topBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(bottomBox.x + 24, bottomBox.y + bottomBox.height - 4, { steps: 6 });
  await expect.poll(projectPaths).toEqual(["/workspace/archive", "/workspace/docs", "/workspace/services/payments-api"]);
  await page.mouse.move(bottomBox.x + 24, bounds.y + bounds.height + 60);
  const atEnd = await dragged.boundingBox();
  expect(atEnd.y + atEnd.height).toBeCloseTo(bounds.y + bounds.height);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(projectPaths).toEqual(["/workspace/services/payments-api", "/workspace/archive", "/workspace/docs"]);

  // Move the top project down via the project context menu.
  await page.locator('.project-group[data-project="/workspace/services/payments-api"] .project-heading').click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Move project up", exact: true })).toBeDisabled();
  // Focus the next keyboard target as soon as the menu disappears, before deferred focus restoration.
  const docsToggle = page.locator('.project-group[data-project="/workspace/docs"] .project-toggle');
  await docsToggle.evaluate(button => {
    const menu = document.querySelector('.context-menu[role="menu"]');
    const observer = new MutationObserver(() => {
      if (menu.isConnected) return;
      observer.disconnect();
      button.focus();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await page.getByRole("menuitem", { name: "Move project down", exact: true }).click();
  await expect.poll(projectPaths).toEqual(["/workspace/archive", "/workspace/services/payments-api", "/workspace/docs"]);

  // Move the last project up with Alt+ArrowUp.
  await expect(page.getByRole("menu", { name: "Actions" })).toHaveCount(0);
  await expect(docsToggle).toBeFocused();
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(projectPaths).toEqual(["/workspace/archive", "/workspace/docs", "/workspace/services/payments-api"]);
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(projectPaths).toEqual(["/workspace/docs", "/workspace/archive", "/workspace/services/payments-api"]);

  // Wait for debounced page-state persistence, then reload and verify order is kept.
  await page.waitForTimeout(200);
  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator(".project-group")).toHaveCount(3);
  expect(await projectPaths()).toEqual(["/workspace/docs", "/workspace/archive", "/workspace/services/payments-api"]);
});

test("expanded projects stay inside the scrollport during edge scrolling", async ({ page, request }) => {
  await control(request, "reset", { manySessions: 30, projectGroups: 10 });
  await page.setViewportSize({ width: 1200, height: 560 });
  await login(page, 33);
  const scroll = page.locator("#session-browser .registry-scroll");
  await scroll.evaluate(el => { el.scrollTop = 0; });
  const group = scroll.locator('.project-group[data-project="/workspace/docs"]');
  const heading = await group.locator(".project-heading").boundingBox();
  const bounds = await scroll.boundingBox();
  const x = heading.x + 40;
  await page.mouse.move(x, heading.y + heading.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, bounds.y + bounds.height + 80);
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(30);
  const bottom = await group.boundingBox();
  expect(bottom.y + bottom.height).toBeCloseTo(bounds.y + bounds.height);
  await page.mouse.move(x, bounds.y - 40);
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(0);
  expect((await group.boundingBox()).y).toBeCloseTo(bounds.y);
  await page.mouse.up();
});

test("sessions reorder fluidly within starred and unstarred groups without crossing boundaries or changing selection", async ({ page, request }) => {
  await control(request, "reset", { manySessions: 3 });
  const extra0 = `${MACHINE}:extension:extra-0`;
  const extra1 = `${MACHINE}:extension:extra-1`;
  const extra2 = `${MACHINE}:extension:extra-2`;
  await control(request, "session", { id: extra0, patch: { title: "Alpha Worker" } });
  await control(request, "session", { id: extra1, patch: { title: "Beta Worker" } });
  await control(request, "session", { id: extra2, patch: { title: "Gamma Worker" } });
  await login(page, 6);

  const project = page.locator('.project-group[data-project="/workspace/services/payments-api"]');
  const sessionIds = () => project.locator(".session-card").evaluateAll(nodes => nodes.map(node => node.dataset.sessionId));

  // Star Alpha Worker and Beta Worker so the project has 2 starred + 2 unstarred sessions.
  for (const id of [extra0, extra1]) {
    const row = project.locator(`.inventory-row-shell[data-session-key="${id}"]`);
    await starFromMenu(page, row.locator(".session-card"));
    await expect(row.locator(".session-card")).toHaveAttribute("data-starred", "true");
  }
  await expect.poll(sessionIds).toEqual([extra0, extra1, extra2, PAYMENTS]);

  // Select PAYMENTS and type a draft to verify drag reordering never switches selection or loses draft.
  await project.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
  await page.locator("#message").fill("keep draft during session drag");

  // 1. Live drag within starred sessions: drag Alpha Worker below Beta Worker.
  const s0Box = await project.locator(`.inventory-row-shell[data-session-key="${extra0}"]`).boundingBox();
  const s1Box = await project.locator(`.inventory-row-shell[data-session-key="${extra1}"]`).boundingBox();
  await page.mouse.move(s0Box.x + 24, s0Box.y + s0Box.height / 2);
  await page.mouse.down();
  await page.mouse.move(s1Box.x + 24, s1Box.y + s1Box.height - 4, { steps: 6 });
  // Must already reorder live mid-drag before mouse up!
  await expect.poll(sessionIds).toEqual([extra1, extra0, extra2, PAYMENTS]);
  await page.mouse.up();
  await expect.poll(sessionIds).toEqual([extra1, extra0, extra2, PAYMENTS]);
  await expect(page.locator("#message-form")).toHaveAttribute("aria-label", "Message Payments API");
  await expect(page.locator("#message")).toHaveValue("keep draft during session drag");

  // 2. Attempt to drag starred session across into unstarred section: must stop at boundary.
  const s1Now = await project.locator(`.inventory-row-shell[data-session-key="${extra1}"]`).boundingBox();
  const pBox = await project.locator(`.inventory-row-shell[data-session-key="${PAYMENTS}"]`).boundingBox();
  await page.mouse.move(s1Now.x + 24, s1Now.y + s1Now.height / 2);
  await page.mouse.down();
  await page.mouse.move(pBox.x + 24, pBox.y + pBox.height / 2, { steps: 8 });
  await expect.poll(sessionIds).toEqual([extra0, extra1, extra2, PAYMENTS]);
  await page.mouse.up();
  await expect.poll(sessionIds).toEqual([extra0, extra1, extra2, PAYMENTS]);

  // 3. Attempt to drag unstarred session up into starred section: must stop at boundary (swaps only within unstarred).
  const uBottom = await project.locator(`.inventory-row-shell[data-session-key="${PAYMENTS}"]`).boundingBox();
  const sTop = await project.locator(`.inventory-row-shell[data-session-key="${extra0}"]`).boundingBox();
  await page.mouse.move(uBottom.x + 24, uBottom.y + uBottom.height / 2);
  await page.mouse.down();
  await page.mouse.move(sTop.x + 24, sTop.y + 4, { steps: 8 });
  await expect.poll(sessionIds).toEqual([extra0, extra1, PAYMENTS, extra2]);
  await page.mouse.up();
  await expect.poll(sessionIds).toEqual([extra0, extra1, PAYMENTS, extra2]);

  // 4. Escape mid-drag reverts to the pre-drag order.
  const uTop = await project.locator(`.inventory-row-shell[data-session-key="${PAYMENTS}"]`).boundingBox();
  const uSecond = await project.locator(`.inventory-row-shell[data-session-key="${extra2}"]`).boundingBox();
  await page.mouse.move(uTop.x + 24, uTop.y + uTop.height / 2);
  await page.mouse.down();
  await page.mouse.move(uSecond.x + 24, uSecond.y + uSecond.height - 4, { steps: 6 });
  await expect.poll(sessionIds).toEqual([extra0, extra1, extra2, PAYMENTS]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(sessionIds).toEqual([extra0, extra1, PAYMENTS, extra2]);

  // 5. Context menu Move session up/down respects starred/unstarred boundaries.
  await project.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Move session up", exact: true })).toBeDisabled();
  await page.getByRole("menuitem", { name: "Move session down", exact: true }).click();
  await expect.poll(sessionIds).toEqual([extra0, extra1, extra2, PAYMENTS]);

  // 6. Alt+ArrowUp/Down keyboard reordering respects boundaries.
  const betaCard = project.locator(`.session-card[data-session-id="${extra1}"]`);
  await betaCard.focus();
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(sessionIds).toEqual([extra1, extra0, extra2, PAYMENTS]);
  // Pressing Alt+ArrowUp on top unstarred item must NOT cross into starred section.
  const gammaCard = project.locator(`.session-card[data-session-id="${extra2}"]`);
  await gammaCard.focus();
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(sessionIds).toEqual([extra1, extra0, extra2, PAYMENTS]);

  // 7. Order persists across page reload.
  await page.waitForTimeout(200);
  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  await expect.poll(sessionIds).toEqual([extra1, extra0, extra2, PAYMENTS]);
});
