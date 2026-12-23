import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, MACHINE, OTHER_MACHINE, PAYMENTS } from "./fixtures.mjs";
import { openMachine, openWorkspaceControls, newMachineTab, showMachineList } from "./panels.mjs";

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
async function openFile(page, name, compact = false) {
  await page.getByRole("treeitem", { name, exact: true }).click();
}
async function terminalText(panel, text) {
  await panel.frameLocator("iframe").locator(".xterm-helper-textarea").press("Control+Shift+f");
  const search = panel.getByRole("searchbox", { name: "Find terminal text", exact: true });
  await search.fill(text);
  await expect(panel.locator(".terminal-find-count")).toHaveText(/^[1-9]\d* \/ [1-9]\d*$/);
  await panel.getByRole("button", { name: "Close terminal search", exact: true }).click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("returning to a machine reveals the active tab and freeing a slot clears the tab limit", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await login(page);
  await openMachine(page, MACHINE);
  for (let i = 0; i < 8; i++) await newMachineTab(page, "files");
  const active = page.locator(".machine-tab-item[data-active=true]");
  const id = await active.getAttribute("data-tab-id");
  await openMachine(page, OTHER_MACHINE);
  await expect(page.locator("#machine-overview")).toBeVisible();
  await openMachine(page, MACHINE);
  await expect(active).toHaveAttribute("data-tab-id", id);
  await expect(active).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".machine-tabs")).toHaveCSS("overscroll-behavior-x", "none");
  await newMachineTab(page, "files");
  const limit = page.getByText("Close an existing tab before opening another.", { exact: true }).filter({ visible: true });
  await expect(limit).toBeVisible();
  await active.locator(".machine-tab-close").click();
  await expect(limit).toBeHidden();
  await newMachineTab(page, "files");
  await expect(page.locator(".machine-tab-item")).toHaveCount(8);
  await expect(limit).toBeHidden();
});

test("a failed terminal close keeps the terminal and dismissal never retries it", async ({ page }) => {
  await login(page);
  await showMachineList(page);
  await openMachine(page, MACHINE);
  await newMachineTab(page, "terminal");
  const terminal = page.locator(".machine-terminal");
  await expect(terminal).toHaveAttribute("data-terminal-ready", "true");
  let closes = 0;
  await page.route("**/workspace", route => {
    if (route.request().postDataJSON().operation !== "terminal-close") return route.continue();
    closes++;
    return route.fulfill({ status: 503, json: { error: "Terminal close unavailable" } });
  });
  await page.getByRole("button", { name: "Close Terminal", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Close terminal?", exact: true });
  await expect(dialog.locator(".dialog-target")).toContainText("dev-workstation");
  await dialog.getByRole("button", { name: "Close terminal", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(terminal).toHaveAttribute("data-terminal-ready", "true");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(closes).toBe(1);
  await page.getByRole("button", { name: "Close Terminal", exact: true }).click();
  const exit = await dialog.evaluate(element => {
    const before = element.querySelector(".dialog-target").textContent;
    element.querySelector("#keep-terminal").click();
    element.querySelector(".destructive").click();
    return { before, after: element.querySelector(".dialog-target").textContent };
  });
  expect(exit.after).toBe(exit.before);
  expect(exit.after).toContain("dev-workstation");
  await expect(dialog).toHaveCount(0);
  expect(closes).toBe(1);
  await expect(terminal).toHaveAttribute("data-terminal-ready", "true");
});

for (const width of [1440, 390, 320]) {
  test.describe(`machine workspace at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width < 820, hasTouch: width < 820 });
    test("shared flat machine list, real files and tabs preserve the conversation draft", async ({ page, request }, info) => {
      const terminalLoads = [];
      page.on("request", request => { if (request.url().endsWith("/terminal-runtime.js")) terminalLoads.push(request.url()); });
      await login(page);
      const height = await page.locator(".session-card").first().evaluate(element => element.getBoundingClientRect().height);
      await page.locator("#message").fill("Preserved conversation draft");
      await showMachineList(page);
      const row = page.locator(`.machine-row[data-machine-id="${MACHINE}"]`);
      expect(await row.evaluate(element => element.getBoundingClientRect().height)).toBe(height);
      await expect(row.locator(".inventory-row")).toHaveCount(1);
      await expect(page.locator("#machines-page .machine-expand,#machines-page .machine-project,#machines-page .machine-session")).toHaveCount(0);
      await control(request, "session", { id: PAYMENTS, patch: { title: "Refreshed title" } });
      await expect(row).not.toContainText("Refreshed title");
      await openMachine(page, MACHINE);
      await expect(page.locator("#machine-overview")).toContainText("Browse root");
      await expect(page.getByRole("button", { name: "New tab", exact: true })).toBeEnabled();
      await page.screenshot({ path: info.outputPath("machine-overview.png"), fullPage: true });
      await newMachineTab(page, "files");
      await expect(page.getByRole("button", { name: "Close Files", exact: true })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("treeitem", { name: "README.txt", exact: true })).toBeVisible();
      await expect(page.getByRole("treeitem", { name: ".hidden", exact: true })).toBeVisible();
      await openFile(page, "README.txt", width < 820);
      await expect(page.locator(".file-source-view .cm-content")).toContainText("<script>not executable</script>");
      await page.screenshot({ path: info.outputPath("machine-files.png"), fullPage: true });
      await page.getByRole("tab", { name: "Overview", exact: true }).click();
      await expect(page.getByLabel("Show hidden files")).toBeChecked();
      await page.getByLabel("Show hidden files").uncheck();
      await page.getByRole("tab", { name: "Files", exact: true }).click();
      if (width < 820) await page.getByRole("button", { name: "Back to files", exact: true }).click();
      await expect(page.getByRole("treeitem", { name: ".hidden", exact: true })).toHaveCount(0);
      await page.getByRole("tab", { name: "Overview", exact: true }).click();
      await page.getByLabel("Show hidden files").check();
      await page.getByRole("tab", { name: "Files", exact: true }).click();
      await expect(page.getByRole("treeitem", { name: ".hidden", exact: true })).toBeVisible();
      await openFile(page, "src", width < 820);
      await expect(page.getByRole("treeitem", { name: "note.txt", exact: true })).toBeVisible();
      await openFile(page, "src");
      await expect(page.getByRole("treeitem", { name: "README.txt", exact: true })).toBeVisible();
      expect(terminalLoads).toHaveLength(0);
      if (width < 820) await newMachineTab(page, "files");
      await page.locator('.machine-tab-item[data-active="true"] .machine-tab-close').click();
      const overview = page.getByRole("tab", { name: "Overview", exact: true });
      await expect(overview).toHaveAttribute("aria-selected", "true");
      await expect(overview).toBeFocused();
      await expect(overview).toBeInViewport({ ratio: 1 });
      await openWorkspaceControls(page);
      await page.locator("#theme-toggle").click();
      await page.keyboard.press("Escape");
      await page.screenshot({ path: info.outputPath("machine-overview-dark.png"), fullPage: true, animations: "disabled" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByRole("button", { name: `View sessions on machine ${MACHINE}`, exact: true }).click();
      await expect(page.locator("#message")).toHaveValue("Preserved conversation draft");
      expect((await control(request, "commands")).commands).toHaveLength(0);
    });
  });
}

for (const width of [1440, 390]) test(`independent terminal runs shell input and reopens after refresh at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => {
    window.__styleViolations = [];
    document.addEventListener("securitypolicyviolation", event => {
      if (event.effectiveDirective.startsWith("style-src")) window.__styleViolations.push(event.blockedURI);
    });
  });
  const legacyRequests = [];
  let outputFrames = 0;
  page.on("request", request => {
    if (request.url().includes("/workspace") && /^terminal-(read|input|resize)$/.test(request.postDataJSON()?.operation ?? "")) legacyRequests.push(request.url());
  });
  page.on("websocket", socket => {
    if (socket.url().endsWith("/bridge/machine-terminal")) socket.on("framereceived", () => { outputFrames++; });
  });
  await login(page);
  await openMachine(page, MACHINE);
  await newMachineTab(page, "terminal");
  const panel = page.locator(".machine-terminal");
  await expect(panel).toHaveAttribute("data-terminal-ready", "true");
  const display = panel.frameLocator("iframe");
  await expect(panel.locator(".terminal-toolbar,.terminal-keybar")).toHaveCount(0);
  await expect(page.locator(".machine-target-footer")).toBeHidden();
  const input = display.locator(".xterm-helper-textarea");
  await input.focus();
  await page.keyboard.type("printf '\\nabr-browser-%s\\n' terminal");
  await page.keyboard.press("Enter");
  await expect(display.locator(".xterm-accessibility-tree")).toHaveCount(0);
  let terminalId;
  await expect.poll(async () => {
    const read = await page.request.post(`/api/machines/${MACHINE}/workspace`, { data: { operation: "info" }, headers: { origin: new URL(page.url()).origin } });
    expect(read.ok()).toBe(true);
    const data = await read.json();
    terminalId = data.terminals?.[0]?.id;
    return data.terminals?.length;
  }).toBe(1);
  await terminalText(panel, "abr-browser-terminal");
  await input.press("Control+Shift+f");
  const search = panel.getByRole("searchbox", { name: "Find terminal text" });
  await expect(search).toBeFocused();
  await expect(search).toHaveAttribute("autocomplete", "off");
  const defaults = await search.evaluate(field => [
    { key: "Enter", isComposing: true }, { key: "Escape", isComposing: true }, { key: "Escape", keyCode: 229 },
  ].map(init => field.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }))));
  expect(defaults).toEqual([true, true, true]);
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(search).toBeHidden();
  const renderer = await display.locator("#terminal-root").getAttribute("data-renderer");
  expect(["dom", "webgl"]).toContain(renderer);
  if (renderer === "dom") {
    await expect(display.locator(".xterm-rows")).toHaveCSS("font-family", /IBM Plex Mono/);
    await expect(display.locator(".xterm-rows span").first()).toHaveCSS("display", "inline-block");
  } else await expect(display.locator("canvas").first()).toBeVisible();
  expect(await page.evaluate(() => window.__styleViolations)).toEqual([]);
  expect(await display.locator("body").evaluate(() => window.__styleViolations)).toEqual([]);
  await input.focus();
  await page.keyboard.type("printf 'fit-line\\n%.0s' {1..100}; printf 'fit-bottom-%s\\n' marker");
  await page.keyboard.press("Enter");
  await terminalText(panel, "fit-bottom-marker");
  const bottomOverflow = () => display.locator(".xterm-screen").evaluate(screen =>
    screen.getBoundingClientRect().bottom - (innerHeight - parseFloat(getComputedStyle(document.body).paddingBottom)));
  await expect.poll(bottomOverflow).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width, height: 740 });
  await expect.poll(bottomOverflow).toBeLessThanOrEqual(1);
  await expect(display.locator(".xterm-viewport")).toHaveCSS("background-color",
    await display.locator("body").evaluate(element => getComputedStyle(element).backgroundColor));
  await page.screenshot({ path: info.outputPath("machine-terminal.png"), fullPage: true });
  await input.focus();
  await page.keyboard.type("printf '\\nabr-hidden-%s\\n' start; sleep 1; printf '\\nabr-hidden-%s\\n' done");
  await page.keyboard.press("Enter");
  await terminalText(panel, "abr-hidden-start");
  await page.getByRole("tab", { name: "Overview", exact: true }).click();
  await page.waitForTimeout(100);
  const initial = outputFrames;
  await page.waitForTimeout(1200);
  expect(outputFrames).toBe(initial);
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await expect(panel).toHaveAttribute("data-terminal-ready", "true");
  await terminalText(panel, "abr-hidden-done");
  await input.focus();
  await display.locator("body").evaluate(() => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "printf '\\nabr-fast-%s\\n' switch\n");
    const input = document.querySelector(".xterm-helper-textarea");
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    window.parent.document.getElementById("machine-overview-tab").click();
  });
  await expect(page.getByRole("tab", { name: "Overview", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await expect(panel).toHaveAttribute("data-terminal-ready", "true");
  await terminalText(panel, "abr-fast-switch");
  await openMachine(page, OTHER_MACHINE);
  await expect(page.getByRole("tab", { name: "Terminal", exact: true })).toHaveCount(0);
  await openMachine(page, MACHINE);
  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator("#machines-page")).toBeVisible();
  await openMachine(page, MACHINE);
  await page.getByRole("button", { name: `Open terminal ${terminalId.slice(0, 8)}`, exact: true }).click();
  await expect(panel).toHaveAttribute("data-terminal-ready", "true");
  await input.focus();
  await page.keyboard.type("printf '\\nabr-reopened-%s\\n' terminal");
  await page.keyboard.press("Enter");
  await terminalText(panel, "abr-reopened-terminal");
  await page.getByRole("button", { name: "Close Terminal", exact: true }).click();
  const close = page.getByRole("dialog", { name: "Close terminal?", exact: true });
  const keep = close.getByRole("button", { name: "Keep open", exact: true });
  const confirm = close.getByRole("button", { name: "Close terminal", exact: true });
  await expect(keep).toBeFocused();
  const height = await close.evaluate(el => getComputedStyle(el).getPropertyValue("--chip-height").trim());
  for (const button of [keep, confirm]) {
    await expect(button).toHaveCSS("height", height);
    await expect(button).toHaveCSS("border-radius", "999px");
  }
  await expect(confirm).toHaveCSS("background-color", "rgb(179, 63, 56)");
  if (width > 820) {
    await confirm.hover();
    await expect(confirm).toHaveCSS("background-color", "rgb(163, 58, 50)");
  }
  await page.screenshot({ path: info.outputPath("close-terminal.png"), animations: "disabled" });
  await keep.click();
  await expect(panel).toHaveAttribute("data-terminal-ready", "true");
  await page.getByRole("button", { name: "Close Terminal", exact: true }).click();
  await confirm.click();
  await expect(panel).toHaveCount(0);
  await expect.poll(async () => {
    const response = await page.request.post(`/api/machines/${MACHINE}/workspace`, { data: { operation: "info" }, headers: { origin: new URL(page.url()).origin } });
    expect(response.ok()).toBe(true);
    return (await response.json()).terminals.length;
  }).toBe(0);
  expect(legacyRequests).toHaveLength(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("file reads cannot replace another machine and sign-out disposes private tab contents", async ({ page }) => {
  await login(page);
  await page.locator("#machines-tab").click();
  await openMachine(page, MACHINE);
  await newMachineTab(page, "files");
  await openFile(page, "README.txt");
  await expect(page.locator(".file-source-view .cm-content")).toContainText("Machine workspace fixture");
  await openMachine(page, OTHER_MACHINE);
  await expect(page.locator(".file-source-view")).toBeHidden();
  await expect(page.locator(".machine-target-footer")).toContainText("review-node");
  await openWorkspaceControls(page);
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator(".file-source-view")).toHaveCount(0);
  await expect(page.locator(".machine-tab-panel")).toHaveCount(0);
});
