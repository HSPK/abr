import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, MACHINE_HOSTNAME, expandSessionProjects, serverReadMarker } from "./fixtures.mjs";
import { openMachine, openSidebar, showMachineList, sidebarAction } from "./panels.mjs";

const key = "abr.page-state.v1";
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, expected = "Retry strategy") {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText(expected);
}
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  await openSidebar(page);
  await expandSessionProjects(page);
  await card.click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test(`short links follow browser history without mixing drafts at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await expect(page).toHaveURL(/\/s\/[\w-]{8}$/);
  const payments = page.url();
  await page.locator("#message").fill("Payment notes");
  await select(page, DOCS);
  const docs = page.url();
  expect(docs).not.toBe(payments);
  await page.locator("#message").fill("Documentation notes");
  await openSidebar(page);
  await page.locator('#session-list [data-project="/workspace/docs"] .project-open').click();
  await expect(page).toHaveURL(/\/p\/[\w-]{8}$/);
  const project = page.url();
  await openMachine(page, MACHINE);
  await expect(page).toHaveURL(/\/m\/[\w-]{8}$/);
  await page.goBack();
  await expect(page).toHaveTitle("docs");
  await expect(page).toHaveURL(project);
  await page.goBack();
  await expect(page).toHaveURL(docs);
  await expect(page.locator("#message")).toHaveValue("Documentation notes");
  await page.goBack();
  await expect(page).toHaveURL(payments);
  await expect(page.locator("#message")).toHaveValue("Payment notes");
  await page.goBack();
  await expect(page).toHaveURL("/");
  await expect(page.locator("#session-panel")).toBeVisible();
  await page.goForward();
  await expect(page.locator("#message")).toHaveValue("Payment notes");
  await page.goForward();
  await expect(page.locator("#message")).toHaveValue("Documentation notes");
  await page.reload();
  await expect(page).toHaveURL(docs);
  await expect(page.locator("#message")).toHaveValue("Documentation notes");
  await page.goto(payments);
  await expect(page.locator("#message")).toHaveValue("Payment notes");
  await openSidebar(page);
  await page.locator("#workspace-menu-toggle").click();
  await page.reload();
  await expect(page).toHaveTitle("Settings");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(payments);
  await expect(page.locator("#message")).toHaveValue("Payment notes");
});

test("direct short links survive login, reject unavailable targets and keep the shell policy", async ({ page, context }) => {
  await login(page);
  const link = page.url();
  await context.clearCookies();
  const response = await page.goto(link);
  expect(response.headers()["cache-control"]).toBe("no-store");
  const nonce = await page.locator('meta[name="abr-style-nonce"]').getAttribute("content");
  expect(response.headers()["content-security-policy"]).toContain(`'nonce-${nonce}'`);
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page).toHaveTitle("Payments API");
  await expect(page).toHaveURL(link);
  await page.goto("/s/missing0");
  await expect(page.getByText(/This link is no longer available/)).toBeVisible();
  await expect(page.locator(".session-card[aria-pressed=true]")).toHaveCount(0);
  await expect(page).toHaveURL("/");
  for (const path of ["/s/too-short", "/p/12345678/extra", "/api/missing", "/assets/missing.js"]) {
    const result = await page.request.get(path);
    expect(result.ok()).toBe(false);
  }
});

for (const width of [1440, 390]) test(`browser title follows the active workspace and clears on sign-out at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "teams", { accounts: [{ name: "active@example.com", type: "user", current: true }] });
  await login(page);
  await expect(page).toHaveTitle("Payments API");
  await openSidebar(page);
  await page.locator('#session-list [data-project="/workspace/docs"] .project-open').click();
  await expect(page).toHaveTitle("docs");
  const name = page.getByLabel("Project name", { exact: true });
  await name.fill("Docs project");
  await name.press("Enter");
  await expect(page).toHaveTitle("Docs project");
  await page.reload();
  await expect(page).toHaveTitle("Docs project");
  await openMachine(page, MACHINE);
  await expect(page).toHaveTitle(MACHINE_HOSTNAME);
  const alias = page.getByLabel("Machine alias", { exact: true });
  await alias.fill("Main desk");
  await alias.press("Enter");
  await expect(page).toHaveTitle("Main desk");
  await openSidebar(page);
  await page.locator("#connections-tab").click();
  await expect(page).toHaveTitle("Main desk");
  await page.getByRole("button", { name: "Open Teams connection active@example.com" }).click();
  await expect(page).toHaveTitle("Connections");
  await expect(page).toHaveURL(/\/c\/[\w-]{8}$/);
  await page.reload();
  await expect(page.locator("#connection-detail-heading")).toBeVisible();
  await openSidebar(page);
  await page.locator("#workspace-menu-toggle").click();
  await expect(page).toHaveTitle("Settings");
  await expect(page).toHaveURL("/settings");
  await page.goBack();
  await expect(page.locator("#connection-detail-heading")).toBeVisible();
  await page.goForward();
  await expect(page).toHaveTitle("Settings");
  await page.locator("#disconnect").click();
  await expect(page).toHaveTitle("Agent Bridge");
  await expect(page).toHaveURL("/");
});

for (const width of [1440, 390]) test(`projects start collapsed, filters reveal matches, and only manual expansion persists at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator(".project-toggle")).toHaveCount(3);
  await expect(page.locator('.project-toggle[aria-expanded="false"]')).toHaveCount(3);
  await expect(page.locator(".session-card:visible")).toHaveCount(0);
  await page.locator("#session-search").fill("Documentation");
  const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
  await expect(docs).toBeVisible();
  await expect(page.locator(".project-toggle")).toHaveAttribute("aria-expanded", "true");
  await docs.click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  if (width === 390) await page.locator("#conversation-nav-toggle").click();
  await page.locator("#session-search").fill("");
  await expect(page.locator(".session-card:visible")).toHaveCount(0);
  const docsToggle = page.locator('.project-group[data-project="/workspace/docs"] .project-toggle');
  await docsToggle.click();
  await page.locator("#filter-toggle").click();
  await page.locator("#status-filter").click();
  await page.locator('#status-filters [data-status="working"]').click();
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toBeVisible();
  await page.locator("#clear-status-filter").click();
  await expect(docs).toBeVisible();
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toBeHidden();
  const projectKey = await docsToggle.locator("..").locator("..").getAttribute("data-project-key");
  await expect.poll(() => page.evaluate(key => JSON.parse(sessionStorage.getItem(key))?.expandedProjects, key)).toEqual([projectKey]);
  await page.reload();
  await expect(docsToggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('.project-toggle[aria-expanded="false"]')).toHaveCount(2);
  await control(request, "session", { id: PAYMENTS, patch: { cwd: "/workspace/new-project" } });
  await expect(page.locator('.project-group[data-project="/workspace/new-project"] .project-toggle')).toHaveAttribute("aria-expanded", "false");
  await expect(docsToggle).toHaveAttribute("aria-expanded", "true");
  // Reload immediately after collapsing without waiting for the 100ms debounce timer.
  const newProjectToggle = page.locator('.project-group[data-project="/workspace/new-project"] .project-toggle');
  await newProjectToggle.click();
  await docsToggle.click();
  await page.reload();
  await expect(newProjectToggle).toHaveAttribute("aria-expanded", "true");
  await expect(docsToggle).toHaveAttribute("aria-expanded", "false");
  const newProjectKey = await newProjectToggle.locator("..").locator("..").getAttribute("data-project-key");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("abr.reading-state.v1"))?.expandedProjects)).toEqual([newProjectKey]);
  const reopened = await page.context().newPage();
  await reopened.setViewportSize({ width, height: 900 });
  await reopened.goto("/");
  if (width === 390) await reopened.locator("#conversation-nav-toggle").click();
  await expect(reopened.locator('.project-group[data-project="/workspace/new-project"] .project-toggle')).toHaveAttribute("aria-expanded", "true");
  await expect(reopened.locator('.project-group[data-project="/workspace/docs"] .project-toggle')).toHaveAttribute("aria-expanded", "false");
  await reopened.close();
});

test("legacy collapse-only snapshots restore without warning and use the new collapsed default", async ({ page }) => {
  await login(page);
  await page.locator("#message").fill("Keep legacy draft");
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), key)).toContain("Keep legacy draft");
  const warnings = [];
  page.on("console", message => { if (message.text().startsWith("[abr page state]")) warnings.push(message.text()); });
  await page.addInitScript(key => {
    const value = JSON.parse(sessionStorage.getItem(key));
    delete value.expandedProjects;
    value.collapsedProjects = [];
    sessionStorage.setItem(key, JSON.stringify(value));
  }, key);
  await page.goto("/?legacy-page-state");
  await expect(page.locator("#message")).toHaveValue("Keep legacy draft");
  await expect(page.locator('.project-toggle[aria-expanded="true"]')).toHaveCount(0);
  expect(warnings).toEqual([]);
});

for (const width of [1440, 390]) test(`mobile rubber-band offsets preserve a small page and draft at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.locator("#message").fill("Small draft survives mobile overscroll");
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), key)).toContain("Small draft survives");
  const warnings = [];
  page.on("console", message => { if (message.text().startsWith("[abr page state]")) warnings.push(message.text()); });
  await page.evaluate(() => {
    // Chromium does not rubber-band these lists, so reproduce Safari's transient DOM readings.
    for (const selector of [".registry-scroll", "#machine-tree-scroll"]) {
      Object.defineProperty(document.querySelector(selector), "scrollTop", { configurable: true, get: () => -24.5 });
    }
    document.dispatchEvent(new Event("abr:page-state"));
  });
  await expect.poll(() => page.evaluate(key => {
    const saved = JSON.parse(sessionStorage.getItem(key));
    return saved && { machineScroll: saved.machineScroll, sidebarScroll: saved.sidebarScroll };
  }, key)).toEqual({ machineScroll: 0, sidebarScroll: 0 });
  await page.locator("#message").fill("Newest small draft after overscroll");
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), key)).toContain("Newest small draft after overscroll");
  expect(warnings).toEqual([]);
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("Newest small draft after overscroll");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("mobile-page-state-restored.png"), animations: "disabled" });
});

test("storage quota failure warns before refresh without blocking the current draft", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await login(page);
  const input = page.locator("#message");
  await input.fill("Saved draft");
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), key)).toContain("Saved draft");
  await page.evaluate(key => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function(name, value) {
      if (this === sessionStorage && name === key) throw new DOMException("Full", "QuotaExceededError");
      save.call(this, name, value);
    };
  }, key);
  await input.fill("Unsaved draft");
  await expect(page.locator("#toast")).toContainText("Keep a copy of your drafts before refreshing");
  await expect(page.locator("#toast")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(key => sessionStorage.getItem(key), key)).toBeNull();
  await input.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Unsaved draft");
});

test("authenticated new tabs initialize both inventory searches empty and preserve real queries on refresh", async ({ page, context }) => {
  await login(page);
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.locator("#app")).toBeVisible();
  await expect(other.locator("#session-search")).toHaveValue("");
  await expect(other.locator(".session-card")).toHaveCount(3);
  await showMachineList(other);
  await expect(other.locator("#machine-search")).toHaveValue("");
  await expect(other.locator(".machine-row")).toHaveCount(2);
  await sidebarAction(other, "machines", "Search machines");
  await other.locator("#machine-search").fill("undefined");
  await other.reload();
  await expect(other.locator("#machine-search")).toHaveValue("undefined");
  await sidebarAction(other, "sessions", "Search sessions");
  await other.locator("#session-search").fill("Documentation");
  await other.reload();
  await expect(other.locator("#session-search")).toHaveValue("Documentation");
  await expect(other.locator(".session-card")).toHaveCount(1);
  await other.close();
});

for (const width of [1440, 390]) test(`refresh restores selection, per-session drafts, Queue and project collapse at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.locator("#message").fill("Payments draft\nSecond line");
  await page.locator("#input-mode").click();
  await select(page, DOCS);
  await page.locator("#message").fill("Docs draft");
  await select(page, PAYMENTS);
  if (width === 390) await page.locator("#conversation-nav-toggle").click();
  await page.locator('.project-group[data-project="/workspace/docs"] .project-toggle').click();
  if (width === 390) await page.locator("#session-pin").click();
  await page.locator("#message").fill("Newest input before immediate refresh");
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("Newest input before immediate refresh");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  if (width === 390) await page.locator("#conversation-nav-toggle").click();
  const project = page.locator('.project-group[data-project="/workspace/docs"] .project-toggle');
  await expect(project).toHaveAttribute("aria-expanded", "false");
  await project.click();
  await select(page, DOCS);
  await expect(page.locator("#message")).toHaveValue("Docs draft");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#events")).toContainText("Documentation build is complete");
  const stored = await page.evaluate(key => sessionStorage.getItem(key), key);
  expect(stored).not.toContain(TEST_TOKEN);
  expect(stored).not.toContain("Transient failures");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("restored-draft.png"), animations: "disabled" });
});

test("panel sizes, sidebar, filters and active page survive refresh", async ({ page, request }, info) => {
  await login(page);
  await page.locator("#sidebar-resize").press("ArrowRight");
  const sidebar = await page.locator("#sidebar-resize").getAttribute("aria-valuenow");
  await page.locator("#composer-resize").press("End");
  const composer = await page.locator("#composer-resize").getAttribute("aria-valuenow");
  await page.locator("#message").fill("Keep size and view.");
  await page.locator("#session-pin").click();
  await page.reload();
  await expect(page.locator("#session-panel")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Keep size and view.");
  await expect(page.locator("#composer-resize")).toHaveAttribute("aria-valuenow", composer);
  await page.locator("#sidebar-trigger").hover();
  await page.locator("#session-pin").click();
  await expect(page.locator("#sidebar-resize")).toHaveAttribute("aria-valuenow", sidebar);
  await page.locator("#filter-toggle").click();
  await page.locator("#session-search").fill("Payments");
  await page.reload();
  await expect(page.locator("#registry-options")).toBeVisible();
  await expect(page.locator("#session-search")).toHaveValue("Payments");
  await page.locator("#filter-toggle").click();
  await showMachineList(page);
  await sidebarAction(page, "machines", "Search machines");
  await page.locator("#machine-search").fill("dev-workstation");
  await openMachine(page, MACHINE);
  await page.reload();
  await expect(page.locator("#machines-tab")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#machines-page")).toBeVisible();
  await expect(page.locator("#machine-search")).toHaveValue("dev-workstation");
  await page.screenshot({ path: info.outputPath("restored-panels.png"), animations: "disabled" });
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#composer-resize")).toHaveAttribute("aria-valuenow", composer);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("refresh restores the draft on the current generation without confirmation or automatic submission", async ({ page, request }) => {
  await login(page);
  await page.locator("#message").fill("Draft belongs to generation one");
  await page.locator("#input-mode").click();
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("Draft belongs to generation one");
  await expect(page.locator("#generation-notice,#confirm-generation")).toHaveCount(0);
  await expect(page.locator("#message")).not.toHaveAttribute("readonly");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#message").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({ generation: "generation-2", text: "Draft belongs to generation one", mode: "enqueue" });
});

test("sign-out removes saved private state and another login cannot restore it", async ({ page }) => {
  await login(page);
  await page.locator("#message").fill("Private saved draft");
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), key)).toContain("Private saved draft");
  const old = await page.evaluate(key => sessionStorage.getItem(key), key);
  const progress = await page.evaluate(() => localStorage.getItem("abr.reading-state.v1"));
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  expect(await page.evaluate(key => sessionStorage.getItem(key), key)).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem("abr.reading-state.v1"))).toBeNull();
  await page.evaluate(({ key, old, progress }) => {
    sessionStorage.setItem(key, old);
    localStorage.setItem("abr.reading-state.v1", progress);
  }, { key, old, progress });
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator('.project-toggle[aria-expanded="true"]')).toHaveCount(0);
  await expandSessionProjects(page);
  await select(page, PAYMENTS);
  await expect(page.locator("#message")).toHaveValue("");
  expect(await page.evaluate(key => sessionStorage.getItem(key) ?? "", key)).not.toContain("Private saved draft");
});

test("retyping the same prompt during delivery saves it as a new draft", async ({ page }) => {
  await login(page);
  const message = page.locator("#message");
  const text = "Repeat this";
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/commands", async route => { await held; await route.continue(); });
  try {
    await message.fill(text);
    await message.press("Enter");
    await expect(message).toHaveValue("");
    await message.fill(text);
    await expect.poll(() => page.evaluate(key => JSON.parse(sessionStorage.getItem(key))?.drafts?.[0]?.text, key)).toBe(text);
  } finally { release(); }
  await expect(page.locator("#message-form")).toHaveAttribute("aria-busy", "false");
  await expect(message).toHaveValue(text);
});

test("a submitted prompt is not restored or replayed as a draft on refresh", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await login(page);
  await page.locator("#message").fill("Submit exactly once");
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), key)).toContain("Submit exactly once");
  await page.locator("#message").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await page.reload();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator("#message")).toHaveValue("");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("composer actions have transparent idle surfaces and retain their pointer targets", async ({ page, request }, info) => {
  await control(request, "session", { id: PAYMENTS, patch: {
    modelName: "GPT-6.3 Astra", reasoningEffort: "high",
    usage: { context: { currentTokens: 272000, tokenLimit: 272000, reportedAt: new Date().toISOString() } },
  } });
  await login(page);
  const shape = element => {
    const circle = getComputedStyle(element, "::before");
    return { width: circle.width, height: circle.height, radius: circle.borderRadius, border: circle.borderTopWidth,
      fill: circle.backgroundColor, hit: element.offsetWidth };
  };
  const add = page.locator(".image-add");
  for (const width of [1440, 402]) {
    await page.setViewportSize({ width, height: 900 });
    const secondary = await add.evaluate(shape);
    const stop = await page.locator("#interrupt").evaluate(shape);
    const other = await page.locator(width === 402 ? "#camera-capture" : "#model-settings").evaluate(shape);
    await expect(page.locator("#model-settings")).toHaveText("GPT-6.3 Astra");
    await page.locator("#model-settings").click();
    await expect(page.locator("#usage-toggle .usage-label")).toHaveText("100%");
    await page.locator("#usage-toggle").click();
    await expect(page.locator("#composer-details .composer-context-size")).toHaveText("272K");
    await page.keyboard.press("Escape");
    const queue = page.locator("#input-mode");
    const idle = await queue.evaluate(shape);
    expect(idle).toMatchObject({ width: secondary.width, height: secondary.height, fill: secondary.fill });
    await queue.click();
    await page.mouse.move(0, 0);
    await expect.poll(async () => (await queue.evaluate(shape)).fill).not.toBe(idle.fill);
    await queue.click();
    await page.mouse.move(0, 0);
    await expect.poll(() => queue.evaluate(shape)).toEqual(idle);
    expect(await page.locator("#composer-model").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    for (const action of [secondary, idle, stop, other]) expect(action.hit).toBeGreaterThan(30);
    for (const action of [secondary, idle, other]) expect(action.fill).toBe("rgba(0, 0, 0, 0)");
    expect(stop).toMatchObject({ width: "30px", height: "30px", radius: "50%", border: "0px" });
    expect(stop.fill).not.toBe(secondary.fill);
    await page.screenshot({ path: info.outputPath(`composer-actions-${width}.png`), animations: "disabled" });
    const before = await add.boundingBox();
    await add.hover();
    await expect.poll(async () => (await add.evaluate(shape)).fill).not.toBe(secondary.fill);
    expect(await add.boundingBox()).toEqual(before);
    await page.mouse.move(0, 0);
    await expect.poll(() => add.evaluate(shape)).toEqual(secondary);
  }
});

for (const width of [1440, 390]) for (const reopen of ["refresh", "cold"]) test(`${reopen} restores an older reading anchor without saving conversation bodies at ${width}px`, async ({ page, context, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { smoothHistory: 250 });
  await login(page, "Response 0249");
  const events = page.locator("#events");
  const oldest = Number(await events.getAttribute("data-oldest-sequence"));
  await events.evaluate(element => { element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 })); element.scrollTop = -element.scrollHeight; });
  await expect.poll(async () => Number(await events.getAttribute("data-oldest-sequence"))).toBeLessThan(oldest);
  await expect(events).toHaveAttribute("aria-busy", "false");
  await events.evaluate(element => { element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 })); element.scrollTop = 1000 - (element.scrollHeight - element.clientHeight); });
  await expect(events).not.toContainText("Response 0249");
  const anchor = await events.evaluate(async element => {
    // Let the virtual list replace the previous window before measuring the new top row.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const top = element.getBoundingClientRect().top;
    const node = [...element.querySelectorAll(".event[data-sequence]")].find(item => item.getBoundingClientRect().bottom > top + 2);
    return { sequence: node.dataset.sequence, offset: node.querySelector(":scope > .event-content, :scope > .markdown").getBoundingClientRect().top - top };
  });
  await page.locator("#message").fill("This draft belongs only to the original tab");
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("abr.reading-state.v1"))?.reading?.sequence)).toBe(Number(anchor.sequence));
  let resumed = page;
  if (reopen === "cold") {
    await page.close();
    resumed = await context.newPage();
    await resumed.setViewportSize({ width, height: 900 });
    await resumed.addInitScript(key => { window.__initialPageState = sessionStorage.getItem(key); }, key);
    await resumed.goto("/");
    expect(await resumed.evaluate(() => window.__initialPageState)).toBeNull();
  } else await page.reload();
  const restored = resumed.locator(`.event[data-sequence="${anchor.sequence}"]`);
  await expect(restored).toBeVisible();
  await expect.poll(() => restored.evaluate((element, offset) =>
    Math.abs(element.querySelector(":scope > .event-content, :scope > .markdown").getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top - offset), anchor.offset)).toBeLessThan(2);
  await expect.poll(() => resumed.evaluate(key => sessionStorage.getItem(key), key)).not.toBeNull();
  expect(await resumed.evaluate(key => sessionStorage.getItem(key), key)).not.toContain("Public explanation.");
  const durable = await resumed.evaluate(() => localStorage.getItem("abr.reading-state.v1"));
  expect(durable).not.toContain("Public explanation.");
  expect(durable).not.toContain("This draft belongs only");
  expect(durable).not.toContain(TEST_TOKEN);
  await expect(resumed.locator("#message")).toHaveValue(reopen === "cold" ? "" : "This draft belongs only to the original tab");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await resumed.screenshot({ path: info.outputPath("reading-position-restored.png"), animations: "disabled" });
});

for (const width of [1440, 390]) for (const marker of ["read", "unread"]) test(`cold reopen preserves another session's ${marker} marker without sharing tab drafts at ${width}px`, async ({ page, context, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "session", { id: DOCS, patch: { lastResponse: { id: "docs-cold-read", completed: true } } });
  await login(page);
  await select(page, DOCS);
  if (marker === "unread") {
    await openSidebar(page);
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Mark as unread", exact: true }).click();
  }
  await select(page, PAYMENTS);
  await page.locator("#message").fill("Original tab private draft");
  await expect.poll(() => serverReadMarker(page, DOCS)).toMatchObject({ responseId: "docs-cold-read", manualUnread: marker === "unread" });
  await page.close();
  const resumed = await context.newPage();
  await resumed.setViewportSize({ width, height: 900 });
  await resumed.goto("/");
  await expect(resumed.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(resumed.locator("#message")).toHaveValue("");
  await expect(resumed.locator(`.session-card[data-session-id="${DOCS}"] .session-indicator`)).toHaveAttribute("data-state", marker === "unread" ? "unread" : "idle");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await resumed.screenshot({ path: info.outputPath("cold-read-marker-restored.png"), animations: "disabled" });
});

test("old table state is ignored while drafts and the mobile drawer still restore", async ({ page }) => {
  await login(page);
  await page.locator("#message").fill("Draft from the previous layout");
  await expect.poll(() => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) || "{}").drafts?.[0]?.text, key)).toBe("Draft from the previous layout");
  await page.evaluate(key => {
    const saved = JSON.parse(sessionStorage.getItem(key));
    sessionStorage.setItem(key, JSON.stringify({ ...saved, sessionTable: true }));
  }, key);
  await page.reload();
  await expect(page.locator("#session-table,#session-layout-toggle")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Draft from the previous layout");
  await page.setViewportSize({ width: 390, height: 900 });
  await page.locator("#conversation-nav-toggle").click();
  await expect(page.locator("#session-panel")).toBeVisible();
  await page.reload();
  await expect(page.locator("#session-panel")).toBeVisible();
  await expect(page.locator("#session-table")).toHaveCount(0);
});

test("separate tabs keep independent selections and drafts", async ({ page, context }) => {
  await login(page);
  await page.locator("#message").fill("First tab draft");
  const other = await context.newPage();
  await other.goto("/");
  await expandSessionProjects(other);
  await other.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await other.locator("#message").fill("Second tab draft");
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("First tab draft");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await other.reload();
  await expect(other.locator("#message")).toHaveValue("Second tab draft");
  await expect(other.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await other.close();
});

test("a slash request awaiting its HTTP receipt is not restored as unsent input", async ({ page, request }) => {
  await login(page);
  await page.locator("#input-mode").click();
  let release;
  await page.route("**/api/commands", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await page.locator("#message").fill("/status");
    await page.locator("#message").press("Enter");
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator("#message")).toHaveValue("/status");
    await page.reload();
    await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
    await expect(page.locator("#message")).toHaveValue("");
    await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release?.(); }
});
