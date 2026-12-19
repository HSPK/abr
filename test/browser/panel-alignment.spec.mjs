import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { chooseMachineStatus, expectDividerCentered } from "./panels.mjs";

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
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1920, 1440, 390, 320]) test.describe(`aligned panels at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, isMobile: width <= 820, hasTouch: width <= 820 });
  test("requests join the timeline above the inset composer and styled selects preserve false and empty values", async ({ page, request }, info) => {
    const note = "Questions and forms are available only when observed by this extension; requests predating extension startup cannot be recovered.";
    await control(request, "interactions", { requests: [{ requestId: "typed-form", kind: "form", fingerprint: "a".repeat(64),
      title: "Rollout settings", message: "Choose the reviewed settings.", canRespond: true, fields: [
        { name: "region", title: "Region", type: "select", required: true,
          options: [{ value: "east", label: "East region" }, { value: "west", label: "West region" }, { value: "", label: "Empty value" },
            { value: "north", label: "North region" }, { value: "south", label: "South region" }, { value: "central", label: "Central region" }] },
        { name: "preview", title: "Preview", type: "boolean", required: true, default: false },
      ] }] });
    await page.route("**/interactions?**", async route => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { ...data, note, incomplete: true } });
    });
    await login(page);
    const panel = page.getByTestId("interaction-panel");
    await expect(panel).toBeVisible();
    await expect(panel).not.toContainText(note);
    await expect(panel).not.toContainText("This list is incomplete.");
    const bounds = await panel.boundingBox(), composer = await page.locator("#message-form").boundingBox();
    const history = await page.locator(".history-panel").boundingBox();
    expect(bounds.x).toBe(history.x);
    expect(bounds.width).toBe(history.width);
    expect(bounds.y).toBe(history.y + history.height);
    const inset = composer.x - history.x;
    expect(composer.width + inset * 2).toBe(history.width);
    const gutter = composer.y - bounds.y - bounds.height;
    expect(gutter).toBe(width >= 1440 ? 12 : 8);
    if (width >= 1440) {
      const rows = await page.locator("#events > .virtual-rows").boundingBox();
      expect(rows.x).toBe(composer.x);
      expect(rows.width).toBe(composer.width);
      expect(composer.width).toBe(1040);
      const input = await page.locator("#message").boundingBox();
      expect((await panel.locator(".interaction-message").boundingBox()).x).toBe(input.x);
    } else expect(inset).toBe(gutter);
    await expect(panel).toHaveCSS("border-width", "1px 0px 0px");
    await expect(panel).toHaveCSS("box-shadow", "none");
    await panel.getByRole("button", { name: "Send response", exact: true }).click();
    const region = panel.getByRole("button", { name: /^Region\b/ });
    await expect(region).toHaveAttribute("aria-invalid", "true");
    expect((await control(request, "commands")).commands).toHaveLength(0);
    if (width <= 820) await region.tap(); else await region.click();
    const options = page.getByRole("listbox", { name: "Region", exact: true });
    await expect(options).toBeVisible();
    const menu = await page.locator(".select-control-content").boundingBox();
    expect(menu.x).toBeGreaterThanOrEqual(0);
    expect(menu.x + menu.width).toBeLessThanOrEqual(width);
    expect(menu.y).toBeGreaterThanOrEqual(0);
    expect(menu.y + menu.height).toBeLessThanOrEqual(900);
    await page.screenshot({ path: info.outputPath("request-select.png"), animations: "disabled" });
    const empty = page.getByRole("option", { name: "Empty value", exact: true });
    if (width <= 820) await empty.tap(); else await empty.click();
    await expect(region).toContainText("Empty value");
    await expect(panel.getByRole("radio", { name: "No", exact: true })).toBeChecked();
    expect((await control(request, "commands")).commands).toHaveLength(0);
    await panel.getByRole("button", { name: "Send response", exact: true }).click();
    await expect(panel).toHaveCount(0);
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(1);
    expect(commands[0].response).toEqual({ action: "submit", values: { region: "", preview: false } });
  });

  test("Machines fills the same canvas bounds as Sessions", async ({ page, request }, info) => {
    await login(page);
    await page.locator("#message").fill("Preserve the active draft.");
    const history = await page.locator(".history-panel").boundingBox();
    const sidebar = await page.locator("#session-panel").boundingBox();
    const workspace = await page.locator("#workspace").boundingBox();
    const canvas = { x: width > 820 ? sidebar.x : history.x, right: history.x + history.width, top: history.y, bottom: workspace.y + workspace.height };
    if (width <= 820) await page.locator("#conversation-nav-toggle").click();
    await page.locator("#machines-tab").click();
    const box = await page.locator("#machines-page").boundingBox();
    expect(Math.abs(box.x - canvas.x)).toBeLessThan(1);
    expect(Math.abs(box.x + box.width - canvas.right)).toBeLessThan(1);
    if (width > 820) expect(Math.abs(box.y - canvas.top)).toBeLessThan(1);
    else {
      const rail = await page.locator("#navigation-rail").boundingBox();
      expect(box.y).toBe(rail.y + rail.height);
    }
    expect(Math.abs(box.y + box.height - canvas.bottom)).toBeLessThan(1);
    await expect(page.locator(".machine-row")).toHaveCount(2);
    await page.getByRole("button", { name: "Filter machines", exact: true }).click();
    await page.locator("#machine-status-filter").click();
    await expect(page.getByRole("option", { name: "Online", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("machines-aligned.png"), animations: "disabled" });
    await page.locator("#sessions-tab").click();
    await expect(page.locator("#message")).toHaveValue("Preserve the active draft.");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
});

test("the machine select supports keyboard navigation, page changes and refresh persistence", async ({ page }) => {
  await login(page);
  await page.locator("#machines-tab").click();
  await chooseMachineStatus(page, "offline");
  await page.reload();
  await expect(page.locator("#machines-tab")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#machine-status-filter")).toHaveText("Offline");
  await page.getByRole("button", { name: "Filter machines", exact: true }).click();
  await page.locator("#machine-status-filter").press("Enter");
  await expect(page.getByRole("listbox", { name: "Machine status", exact: true })).toBeVisible();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await expect(page.locator("#machine-status-filter")).toHaveText("All states");
  await page.locator("#machine-status-filter").click();
  await page.locator("#sessions-tab").click();
  await expect(page.locator(".select-control-content")).toHaveCount(0);
});

test("inventory tab dividers stay in the middle of their panel gutters", async ({ page }) => {
  await login(page);
  for (const width of [1440, 1000]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [tab, name, before, after] of [
      ["machines", "Resize machine list", "#machine-panel", "#machine-detail"],
      ["connections", "Resize connection list", "#connection-list-panel", "#connection-detail"],
    ]) {
      await page.locator(`#${tab}-tab`).click();
      const handle = page.getByRole("separator", { name, exact: true });
      await expectDividerCentered(handle, page.locator(before), page.locator(after));
      const initial = Number(await handle.getAttribute("aria-valuenow"));
      await handle.focus();
      await handle.press("ArrowRight");
      await expect(handle).toHaveAttribute("aria-valuenow", String(initial + 10));
      await expectDividerCentered(handle, page.locator(before), page.locator(after));
    }
  }
});

test("navigation and toolbar icons stay aligned and overflow actions use visible filled dots", async ({ page }, info) => {
  await login(page);
  const reference = page.locator("#sessions-tab svg");
  const iconStyle = icon => icon.evaluate(el => {
    const style = getComputedStyle(el);
    return [style.width, style.height, style.strokeWidth, style.strokeLinecap, style.strokeLinejoin];
  });
  const standard = await iconStyle(reference);
  const dots = async button => {
    const icon = button.locator("svg");
    expect(await iconStyle(icon)).toEqual(standard);
    await expect(icon).toHaveCSS("stroke", "none");
    await expect(icon).toHaveCSS("fill", await button.evaluate(el => getComputedStyle(el).color));
    const bounds = await icon.evaluate(el => {
      const { x, y, width, height } = el.getBBox();
      return { x, y, width, height };
    });
    expect(bounds.height).toBeGreaterThanOrEqual(4);
    expect(bounds.x + bounds.width / 2).toBe(12);
    expect(bounds.y + bounds.height / 2).toBe(12);
  };
  for (const selector of ["#workspace-menu-toggle", "#session-add", "#filter-toggle", ".image-add"]) {
    expect(await iconStyle(page.locator(`${selector} svg`))).toEqual(standard);
  }
  const actions = page.locator("#session-actions-toggle");
  await dots(actions);
  await dots(page.locator("#session-tools-toggle"));
  await actions.hover();
  const highlight = el => getComputedStyle(el, "::before").backgroundColor;
  const hover = await actions.evaluate(highlight);
  expect(hover).not.toBe("rgba(0, 0, 0, 0)");
  await actions.press("Enter");
  await expect(actions).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("menuitem", { name: "Info", exact: true }).hover();
  expect(await actions.evaluate(highlight)).toBe(hover);
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await expect(actions).toHaveAttribute("aria-expanded", "false");
  await page.locator("#session-pin").click();
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.screenshot({ path: info.outputPath("collapsed-icons.png"), animations: "disabled" });
  await page.locator("#spaces-tab").click();
  await dots(page.getByRole("button", { name: "Space options" }));
});

for (const width of [780, 1440]) test(`toolbar hover stays centered without resizing targets at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 800 });
  await page.emulateMedia({ colorScheme: width === 780 ? "light" : "dark" });
  await login(page);
  const compact = width === 780;
  if (compact) await expect(page.locator("#navigation-rail")).toBeHidden();
  const controls = compact ? ["#conversation-nav-toggle", "#message-panel-choice"] : ["#session-add", "#filter-toggle", "#session-tools-toggle"];
  const sample = el => {
    const surface = getComputedStyle(el, "::before");
    return { background: getComputedStyle(el).backgroundColor, fill: surface.backgroundColor,
      height: surface.height, width: surface.width, radius: surface.borderRadius,
      top: surface.top, bottom: surface.bottom, square: el.matches(".icon-button, .session-tools-button") };
  };
  const clear = "rgba(0, 0, 0, 0)";
  let paint;
  for (const selector of [...controls, "#session-actions-toggle", ".image-add", "#input-mode", "#model-settings"]) {
    const button = page.locator(selector);
    const before = await button.boundingBox();
    await button.hover();
    const style = await button.evaluate(sample);
    paint ??= style.fill;
    expect(style.fill, selector).not.toBe(clear);
    expect(style, selector).toMatchObject({ background: clear, fill: paint, height: "32px", radius: "8px" });
    expect(style.top).toBe(style.bottom);
    if (style.square) expect(style.width).toBe("32px");
    expect(await button.boundingBox()).toEqual(before);
    if (compact) expect(before.height).toBeGreaterThanOrEqual(44);
    if (["#conversation-nav-toggle", "#message-panel-choice", "#model-settings"].includes(selector)) {
      const region = selector === "#model-settings" ? "#message-form" : ".conversation-heading";
      await page.locator(region).screenshot({ path: info.outputPath(`${selector.slice(1)}-hover.png`), animations: "disabled" });
    }
    await page.mouse.move(width / 2, 200);
    expect((await button.evaluate(sample)).fill).toBe(clear);
  }
});

test("all panel headers share consistent height and spacing across desktop panels", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await page.locator("#session-tools-toggle").click();
  await expect(page.locator("#session-tools-panel")).toBeVisible();
  const headerMetrics = async (selector) => page.locator(selector).evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      height: rect.height,
      paddingTop: parseFloat(style.paddingTop),
      paddingBottom: parseFloat(style.paddingBottom),
      paddingLeft: parseFloat(style.paddingLeft),
      paddingRight: parseFloat(style.paddingRight),
      gap: parseFloat(style.columnGap || style.gap || "0"),
    };
  });
  const sidebar = await headerMetrics("#session-panel .sidebar-toolbar");
  const conversation = await headerMetrics(".conversation-heading");
  const tools = await headerMetrics(".session-tools-heading");
  const rail = page.locator("#navigation-rail");
  const sidebarColor = await rail.evaluate(el => getComputedStyle(el).backgroundColor);
  for (const pane of [rail, page.locator("#session-panel"), page.locator(".history-panel"), page.locator("#session-tools-panel")]) {
    await expect(pane).toHaveCSS("border-radius", "0px");
    await expect(pane).toHaveCSS("box-shadow", "none");
  }
  await expect(page.locator("#session-panel")).toHaveCSS("background-color", sidebarColor);
  await expect(page.locator("#session-panel")).toHaveCSS("border-right-width", "1px");
  await expect(page.locator("#session-tools-panel")).toHaveCSS("border-left-width", "1px");
  expect(Math.abs(conversation.height - sidebar.height)).toBeLessThan(1);
  expect(Math.abs(tools.height - sidebar.height)).toBeLessThan(1);
  for (const metrics of [sidebar, conversation, tools]) {
    expect(metrics.paddingTop).toBe(0);
    expect(metrics.paddingBottom).toBe(0);
    expect(metrics.paddingRight).toBe(sidebar.paddingRight);
  }
  expect(tools.paddingLeft).toBe(conversation.paddingLeft);
  expect(tools.gap).toBe(conversation.gap);
  const sidebarBtn = await page.locator("#session-panel .sidebar-toolbar .icon-button:visible").first().boundingBox();
  const conversationBtn = await page.locator("#session-actions-toggle").boundingBox();
  const toolsBtn = await page.locator(".session-tools-actions .icon-button:visible").first().boundingBox();
  expect(Math.abs(conversationBtn.width - sidebarBtn.width)).toBeLessThan(1);
  expect(Math.abs(conversationBtn.height - sidebarBtn.height)).toBeLessThan(1);
  expect(Math.abs(toolsBtn.width - sidebarBtn.width)).toBeLessThan(1);
  expect(Math.abs(toolsBtn.height - sidebarBtn.height)).toBeLessThan(1);

  await page.locator("#machines-tab").click();
  await page.locator(".machine-row").first().click();
  await expect(page.locator("#machine-panel")).toHaveCSS("background-color", sidebarColor);
  const machineSidebar = await headerMetrics("#machine-panel .sidebar-toolbar");
  const machineDetail = await headerMetrics("#machine-detail .machine-detail-heading");
  expect(Math.abs(machineSidebar.height - sidebar.height)).toBeLessThan(1);
  expect(Math.abs(machineDetail.height - sidebar.height)).toBeLessThan(1);
  expect(machineDetail.paddingTop).toBe(0);
  expect(machineDetail.paddingBottom).toBe(0);
  expect(machineDetail.paddingRight).toBe(sidebar.paddingRight);

  await page.locator("#connections-tab").click();
  await expect(page.locator("#connection-list-panel")).toHaveCSS("background-color", sidebarColor);
  const connSidebar = await headerMetrics("#connection-list-panel .sidebar-toolbar");
  expect(Math.abs(connSidebar.height - sidebar.height)).toBeLessThan(1);
  expect(connSidebar.paddingLeft).toBe(sidebar.paddingLeft);
  expect(connSidebar.paddingRight).toBe(sidebar.paddingRight);

  await page.locator("#workspace-menu-toggle").click();
  const settings = await headerMetrics(".settings-header");
  expect(Math.abs(settings.height - sidebar.height)).toBeLessThan(1);
  expect(settings.paddingTop).toBe(0);
  expect(settings.paddingBottom).toBe(0);
  expect(settings.paddingLeft).toBe(conversation.paddingLeft);

  await page.locator("#sessions-tab").click();
  const projectToggle = page.locator("#session-list .project-toggle").first();
  const projectH = (await projectToggle.boundingBox()).height;
  if ((await projectToggle.getAttribute("aria-expanded")) !== "true") await projectToggle.click();
  const sessionCardH = (await page.locator("#session-list .session-card").first().boundingBox()).height;
  expect(Math.abs(projectH - sessionCardH)).toBeLessThan(1);

  await page.locator("#focus-tab").click();
  const focusToolbar = await headerMetrics("#focus-tree .sidebar-toolbar");
  const focusFooter = await headerMetrics("#focus-tree .focus-status-strip");
  expect(Math.abs(focusToolbar.height - sidebar.height)).toBeLessThan(1);
  expect(Math.abs(focusToolbar.height - conversation.height)).toBeLessThan(1);
  expect(Math.abs(focusFooter.height - focusToolbar.height)).toBeLessThan(1);
  expect(focusToolbar.paddingLeft).toBe(sidebar.paddingLeft);
  expect(focusToolbar.paddingRight).toBe(sidebar.paddingRight);
  expect(focusFooter.paddingLeft).toBe(sidebar.paddingLeft);
  expect(focusFooter.paddingRight).toBe(sidebar.paddingRight);
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await page.getByLabel("New task title").fill("Height check");
  await page.getByRole("button", { name: "Create task" }).click();
  const focusRowH = (await page.locator("#focus-tree .focus-row").first().boundingBox()).height;
  expect(Math.abs(focusRowH - sessionCardH)).toBeLessThan(1);
  await page.locator("#focus-tree .focus-task").filter({ hasText: "Height check" }).click();
  const focusDetailHeader = await headerMetrics("#focus-task-bar");
  expect(Math.abs(focusDetailHeader.height - conversation.height)).toBeLessThan(1);
  expect(focusDetailHeader.paddingLeft).toBe(conversation.paddingLeft);
  expect(focusDetailHeader.paddingRight).toBe(conversation.paddingRight);
});
