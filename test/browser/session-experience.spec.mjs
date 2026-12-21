import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";
import { expectDividerCentered, openSidebar } from "./panels.mjs";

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
async function select(page, id) {
  await openSidebar(page);
  await page.locator(`.session-card[data-session-id="${id}"]`).click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("background work uses Waiting until it settles without retaining the foreground running mark", async ({ page, request }) => {
  await login(page);
  await expect(page.getByRole("img", { name: "Copilot is working" })).toHaveCount(1);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "waiting" } });
  await expect(page.locator(".conversation-status [role=status]")).toHaveText("Waiting");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "waiting");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveCSS("background-color", "rgb(37, 99, 235)");
  await expect(page.getByRole("img", { name: "Copilot is working" })).toHaveCount(0);
  await page.getByRole("button", { name: "Session tools", exact: true }).click();
  await page.getByRole("button", { name: "Choose session panel" }).click();
  await page.getByRole("menuitem", { name: "Background", exact: true }).click();
  await expect(page.locator("#session-tools-panel")).toContainText("Build frontend");
  await expect(page.locator('#session-tools-panel [data-tool-status="running"]')).not.toHaveCount(0);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(page.locator(".conversation-status [role=status]")).toHaveText("Idle");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await expect(page.locator(".conversation-status [role=status]")).toHaveText("Working");
  await expect(page.getByRole("img", { name: "Copilot is working" })).toHaveCount(1);
});

test("session actions open Files and resize handles occupy the gutters", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  const sidebar = page.locator("#session-panel"), sidebarResize = page.locator("#sidebar-resize");
  await expectDividerCentered(sidebarResize, sidebar, page.locator("#workspace"));
  await expectDividerCentered(page.locator("#composer-resize"), page.locator(".history-panel"), page.locator("#message-form"), "horizontal");
  await expect(sidebar).toBeVisible();
  await expect(sidebarResize).toBeVisible();

  await page.getByRole("button", { name: "Session actions" }).click();
  await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  await expect(page.locator('[role="menu"][aria-label="Actions"]')).toHaveCount(0);
  await expect(page.locator("#session-tools-panel")).toBeVisible();
  await expect(page.getByRole("button", { name: "Changes", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Repository", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".session-files > .file-pane-note")).toHaveCount(0);
  await expect(page.locator(".session-files-status-host").getByRole("button", { name: "Refresh files", exact: true })).toHaveCount(0);
  const toolResize = page.getByRole("separator", { name: "Resize session tools" });
  expect(Number(await toolResize.getAttribute("aria-valuemax"))).toBeGreaterThan(480);
  await expectDividerCentered(toolResize, page.locator("#conversation-column"), page.locator("#session-tools-panel"));
  const viewport = await page.locator("#events").boundingBox();
  const rows = await page.locator("#events > .virtual-rows").boundingBox();
  const composer = await page.locator("#message-form").boundingBox();
  expect(viewport.width).toBeLessThan(1040);
  expect(rows.x).toBe(composer.x);
  expect(rows.width).toBe(composer.width);
  expect(rows.width).toBe(viewport.width - 24);
  await toolResize.press("End");
  await expect(toolResize).toHaveAttribute("aria-valuenow", await toolResize.getAttribute("aria-valuemax"));
  const fileResize = page.getByRole("separator", { name: "Resize session file list" });
  await expect(fileResize).toBeVisible();
  await expect.poll(async () => Number(await fileResize.getAttribute("aria-valuemax")))
    .toBeGreaterThan(Number(await fileResize.getAttribute("aria-valuemin")));
  await expectDividerCentered(fileResize, page.locator("#session-file-list"), page.locator("#session-file-preview"));
  const before = Number(await fileResize.getAttribute("aria-valuenow"));
  await fileResize.focus();
  await page.keyboard.press("ArrowRight");
  await expect(fileResize).toHaveAttribute("aria-valuenow", String(before + 10));
  await fileResize.press("End");
  await expect.poll(() => page.locator("#session-file-list").evaluate(el => el.offsetWidth === el.parentElement.clientWidth)).toBe(true);
  await fileResize.press("Home");
  await expect.poll(() => page.locator("#session-file-list").evaluate(el => el.offsetWidth)).toBe(1);
  await fileResize.press("Enter");
});

test("untracked files, including hidden files, show green U badges in both views", async ({ page }) => {
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON(), root = query.path;
    if (query.operation === "git-status") {
      return route.fulfill({ json: { operation: "git-status", root, branch: "main", entries: [
        { path: `${root}/.new.ts`, status: "?", staged: false, unstaged: true, untracked: true, conflicted: false },
        { path: `${root}/edited.py`, status: "M", staged: false, unstaged: true, untracked: false, conflicted: false },
        { path: `${root}/src/new.ts`, status: "?", staged: false, unstaged: true, untracked: true, conflicted: false },
      ] } });
    }
    if (query.operation === "directory") {
      return route.fulfill({ json: { operation: "directory", root, path: root, parent: null, revision: "git-badges",
        total: 3, sort: "name", order: "asc", offset: 0, nextOffset: null,
        entries: ["src", "edited.py", ".new.ts"].filter(name => query.hidden || !name.startsWith("."))
          .map(name => ({ name, path: `${root}/${name}`, kind: name === "src" ? "directory" : "file", size: 10, modified: null })),
      } });
    }
    return route.continue();
  });
  await login(page);
  await page.getByRole("button", { name: "Session actions" }).click();
  await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  const repository = page.getByRole("button", { name: "Repository", exact: true });
  const changes = page.getByRole("button", { name: "Changes", exact: true });
  await expect(repository).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("tree", { name: "Files", exact: true })).toBeVisible();
  await expect.poll(() => repository.evaluate(el => getComputedStyle(el, "::before").width)).toBe("22px");
  await changes.hover();
  expect(await changes.evaluate(el => getComputedStyle(el, "::before").backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  await changes.click();
  const change = page.locator(".session-change-row").filter({ hasText: ".new.ts" });
  await expect(change.locator("abbr")).toHaveText("U");
  await expect(change.locator("abbr")).toHaveAccessibleName("Untracked");
  await expect(change.locator(".file-type-icon")).toHaveText("TS");
  await expect(change.locator("strong")).toHaveCSS("color", "rgb(37, 122, 62)");
  await page.getByRole("button", { name: "Repository", exact: true }).click();
  const file = page.getByRole("treeitem", { name: /^\.new\.ts\b/ });
  await expect(file.locator(".file-tree-status")).toHaveText("U");
  await expect(file.locator(".file-tree-status")).toHaveCSS("color", "rgb(37, 122, 62)");
  await expect(file.locator(".file-tree-name")).toHaveCSS("color", "rgb(37, 122, 62)");
  const edited = page.getByRole("treeitem", { name: /^edited\.py\b/ });
  await expect(edited.locator(".file-tree-status")).toHaveText("M");
  await expect(edited.locator(".file-type-icon")).toHaveText("Py");
  const folder = page.getByRole("treeitem", { name: "src U", exact: true });
  await expect(folder.locator(".icon-chevron")).toBeVisible();
  await expect(folder.locator(".file-type-icon,.icon-folder")).toHaveCount(0);
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  await expect(change.locator("abbr")).toHaveText("U");
});

for (const width of [1440, 390]) test(`Git refresh preserves unchanged rows and focus and recovers after failure at ${width}px`, async ({ page }, info) => {
  await page.clock.install();
  await page.setViewportSize({ width, height: 900 });
  const names = Array.from({ length: 128 }, (_, index) => `file-${String(index).padStart(3, "0")}.ts`);
  let conflicted = false, failed = false, reads = 0, commands = 0;
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/commands") commands++; });
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON(), root = query.path;
    if (query.operation === "git-status") {
      reads++;
      return route.fulfill(failed ? { status: 502, json: { error: "Fixture status unavailable" } } : {
        json: { operation: "git-status", root, branch: "main", entries: names.map((name, index) => ({
          path: `${root}/${name}`, status: "M", staged: false, unstaged: true, untracked: false, conflicted: index === 0 && conflicted,
        })) },
      });
    }
    if (query.operation === "directory") return route.fulfill({ json: {
      operation: "directory", root, path: root, parent: null, revision: "stable-git-refresh", total: names.length,
      sort: "name", order: "asc", offset: 0, nextOffset: null,
      entries: names.map(name => ({ name, path: `${root}/${name}`, kind: "file", size: 10, modified: null })),
    } });
    return route.continue();
  });
  await login(page);
  await page.locator("#message").fill("Keep this draft through Git refreshes");
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  const rows = page.locator(".session-change-row");
  await expect(rows).toHaveCount(names.length);
  await expect(page.locator(".session-files-status-host").getByRole("button", { name: "Refresh files", exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    const sample = window.__gitRefresh = { added: 0, removed: 0 };
    sample.observer = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) if (node.nodeType === 1 && node.matches(".session-change-row")) sample.added++;
        for (const node of record.removedNodes) if (node.nodeType === 1 && node.matches(".session-change-row")) sample.removed++;
      }
    });
    sample.observer.observe(document.querySelector(".session-change-list"), { childList: true });
  });
  const samples = [];
  for (const stage of ["unchanged", "metadata", "append", "failure", "recovery"]) {
    conflicted = stage !== "unchanged"; failed = stage === "failure";
    if (stage === "append") names.push("new-file.ts");
    await page.evaluate(() => {
      const sample = window.__gitRefresh;
      sample.added = 0; sample.removed = 0;
      sample.row = document.querySelector(".session-change-row");
      sample.row?.focus();
    });
    const previousReads = reads;
    const completed = page.waitForResponse(response => response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/workspace") && response.request().postDataJSON().operation === "git-status");
    await page.clock.fastForward(60100);
    await completed;
    if (stage === "failure") {
      await expect(page.getByRole("button", { name: "Changes", exact: true })).toHaveAttribute("aria-pressed", "true");
    }
    await expect(rows).toHaveCount(names.length);
    if (conflicted) await expect(rows.first().locator("abbr")).toHaveAccessibleName("Conflict");
    samples.push({ stage, reads: reads - previousReads, ...await page.evaluate(() => {
      const sample = window.__gitRefresh;
      return { added: sample.added, removed: sample.removed, retained: sample.row.isConnected, focused: document.activeElement === sample.row };
    }) });
    if (stage === "append") await page.screenshot({ path: info.outputPath("stable-git-refresh.png"), animations: "disabled" });
  }
  await info.attach("git-refresh-work", { body: JSON.stringify({ width, rows: 128, samples }), contentType: "application/json" });
  await expect(page.locator("#message")).toHaveValue("Keep this draft through Git refreshes");
  expect(commands).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(samples).toEqual(["unchanged", "metadata", "append", "failure", "recovery"].map(stage => ({
    stage, reads: 1, added: stage === "append" ? 1 : 0, removed: 0, retained: true, focused: true,
  })));
});

test("Ctrl+K searches recent sessions and opens matching messages", async ({ page }) => {
  await login(page);
  await page.keyboard.press("Control+k");
  await expect(page.locator("#global-search-dialog")).toBeVisible();
  const results = page.locator(".global-search-result");
  await expect(results.first().locator(".global-search-result-title")).toHaveText("Payments API");
  await expect(results.first().locator(".global-search-project")).toHaveText("payments-api");
  await expect(results.first()).toHaveAccessibleDescription(/payments-api/);
  await expect(results.first().getByRole("img", { name: "Working" })).toHaveAttribute("data-state", "working");

  const input = page.locator("#global-search-input");
  await input.fill("Documentation");
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText("Documentation build");

  await page.getByRole("tab", { name: "Messages" }).click();
  await input.fill("payment retry");
  await expect(results.first().locator(".global-search-result-title")).toContainText("Review the payment retry implementation");
  await expect(results.first().locator("svg, .session-indicator")).toHaveCount(0);
  await results.first().click();
  await expect(page.locator("#global-search-dialog")).toBeHidden();

});

test("switching restores cached messages immediately and validates rewritten history", async ({ page, request }) => {
  await login(page);
  await select(page, DOCS);
  await expect(page.locator("#events")).toContainText("Documentation build");
  let release, blocked = false;
  await page.route("**/api/sessions/**/sync?**", async route => {
    if (blocked || !route.request().url().includes("payments")) return route.continue();
    blocked = true;
    await new Promise(resolve => { release = resolve; });
    await route.continue();
  });
  try {
    await control(request, "native-history", { id: PAYMENTS, replace: true, notify: false });
    await select(page, PAYMENTS);
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "restored");
    release(); release = undefined;
    await expect(page.locator("#events")).toContainText("Reply from rewritten native history");
    await expect(page.locator("#events")).not.toContainText("Retry strategy");
    await expect(page.locator("#events")).toHaveAttribute("data-cache-state", "fresh");
  } finally { release?.(); }
});

test("a prompt appears as Sending before HTTP completes and merges only its native identity", async ({ page, request }, info) => {
  await login(page);
  let release;
  await page.route("**/api/commands", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await new Promise(resolve => { release = resolve; });
    await route.continue();
  });
  try {
    await page.locator("#message").fill("Render immediately while running");
    await page.locator("#message").press("Enter");
    await expect.poll(() => typeof release).toBe("function");
    await expect(page.locator("#events")).toContainText("Render immediately while running");
    await expect(page.locator(".local-message-status")).toHaveText("Sending");
    await expect(page.locator(".running-mark")).toHaveCount(0);
    await expect(page.locator("#message")).toHaveValue("");
    await page.screenshot({ path: info.outputPath("pending-message.png"), animations: "disabled" });
    release(); release = undefined;
    let command;
    await expect.poll(async () => { const data = await control(request, "commands"); command = data.commands[0]; return data.commands.length; }).toBe(1);
    await control(request, "events", { type: "user.message", data: { content: command.text, messageId: `native-${command.id}` } });
    await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
    await expect(page.locator(".event.user").filter({ hasText: command.text })).toHaveCount(1);
    await expect(page.locator("#history-loading")).toBeHidden();
  } finally { release?.(); }
});

for (const width of [1440, 390]) test(`accepted idle prompts stay visible until native history replaces them at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await login(page);
  const text = "One new user message, not two";
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route("**/api/commands", async route => {
    if (route.request().method() === "POST") await pending;
    await route.continue();
  });
  try {
    await page.locator("#message").fill(text);
    await page.locator("#message").press("Enter");
    await expect(page.locator(".local-message-status")).toHaveText("Sending");
    await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
    await page.evaluate(text => {
      const events = document.getElementById("events");
      window.__sentCounts = [1];
      window.__sentObserver = new MutationObserver(() => window.__sentCounts.push(
        [...events.querySelectorAll(".event.user")].filter(element => element.textContent.includes(text)).length));
      window.__sentObserver.observe(events, { childList: true, subtree: true, characterData: true });
    }, text);
    release();
    let command;
    await expect.poll(async () => { const data = await control(request, "commands"); command = data.commands[0]; return data.commands.length; }).toBe(1);
    await expect(page.locator(".local-message-status")).toHaveCount(0);
    await expect(page.locator("#history-syncing")).toBeHidden();
    await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
    await expect(page.locator("#events")).not.toContainText("Accepted");
    await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
    await expect(page.locator("#interrupt")).toBeVisible();
    await expect(page.locator(".running-mark")).toHaveCount(0);
    await expect(page.locator(".local-message-status")).toHaveCount(0);
    await control(request, "events", { type: "user.message", data: { content: text, messageId: `native-${command.id}` } });
    await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
    await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
    await expect(page.locator(".running-row .running-mark")).toHaveCount(1);
    await expect(page.locator(".event.assistant .running-mark")).toHaveCount(0);
    await control(request, "events", { type: "assistant.message", data: { content: "This is the new reply.", phase: "commentary" } });
    await expect(page.locator(".running-row .running-mark")).toHaveCount(1);
    await expect(page.locator(".event.assistant").filter({ hasText: "This is the new reply." }).locator(".running-mark")).toHaveCount(1);
    await expect(page.locator(".event.assistant").filter({ hasText: "Retry strategy" }).locator(".running-mark")).toHaveCount(0);
    await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
    expect(await page.evaluate(() => window.__sentCounts.every(count => count === 1))).toBe(true);
    expect((await control(request, "commands")).commands).toHaveLength(1);
    await page.screenshot({ path: info.outputPath("one-message-current-turn.png"), animations: "disabled" });
  } finally {
    release();
    await page.evaluate(() => window.__sentObserver?.disconnect());
  }
});

test("project order stays alphabetical when session activity and drafts change", async ({ page, request }) => {
  await login(page);
  const names = page.locator(".project-name");
  await expect(names).toHaveText(["archive", "docs", "payments-api"]);
  await control(request, "session", { id: DOCS, patch: { activity: "waiting_input" } });
  await expect(page.locator(`.session-card[data-session-id="${DOCS}"] .session-indicator`)).toHaveAttribute("data-state", "attention");
  await expect(names).toHaveText(["archive", "docs", "payments-api"]);
  await page.locator("#message").fill("Keep a draft.");
  await expect(names).toHaveText(["archive", "docs", "payments-api"]);
});

for (const width of [1440, 390]) test(`sessions within a project keep ID order through live updates at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "session", { id: DOCS, patch: { cwd: "/workspace/services/payments-api" } });
  await login(page);
  const cards = page.locator('.project-group[data-project="/workspace/services/payments-api"] .session-card');
  const order = () => cards.evaluateAll(elements => elements.map(element => element.dataset.sessionId));
  await expect.poll(order).toEqual([DOCS, PAYMENTS]);
  await page.locator("#message").fill("Keep my selected session draft");
  await control(request, "session", { id: DOCS, patch: { title: "ZZZ docs", connected: false, activity: "unknown" } });
  await control(request, "session", { id: PAYMENTS, patch: { title: "AAA payments", activity: "waiting_input" } });
  await expect(page.locator(".conversation-heading h1")).toHaveText("AAA payments");
  await expect.poll(order).toEqual([DOCS, PAYMENTS]);
  await expect(page.locator("#message")).toHaveValue("Keep my selected session draft");
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("aria-pressed", "true");
  await openSidebar(page);
  await expect(cards.first()).toBeVisible();
  await expect(page.locator("#session-panel")).toHaveCSS("opacity", "1");
  await page.screenshot({ path: info.outputPath("stable-session-id-order.png"), animations: "disabled" });
});

test("hydrated native message identity also reconciles a pending row when its compact record omitted the ID", async ({ page, request }) => {
  const text = "Identity comes from the hydrated native record";
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), body = await response.json();
    for (const item of body.events?.events ?? []) {
      if (item.event.type === "user.message" && item.event.data.content === text) {
        delete item.event.data.messageId;
        item.event.data.content = text.slice(0, 12);
        item.event.data.contentTruncated = true;
        item.event.data.fullContentLength = text.length;
      }
    }
    await route.fulfill({ response, json: body });
  });
  await login(page);
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  let command;
  await expect.poll(async () => { const data = await control(request, "commands"); command = data.commands[0]; return data.commands.length; }).toBe(1);
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await control(request, "events", { type: "user.message", data: { content: text, messageId: `native-${command.id}` } });
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
});

for (const width of [1440, 390]) test(`cached reading anchors survive session switches at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { smoothHistory: 100 });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Response 0099");
  await page.evaluate(() => document.fonts.ready);
  await page.locator("#events").evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    element.scrollTop = element.scrollHeight * .4 - (element.scrollHeight - element.clientHeight);
  });
  await expect(page.locator("#events")).not.toContainText("Response 0099");
  const anchor = await page.locator("#events").evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const entry = [...element.querySelectorAll(".event[data-sequence]")].find(node => node.getBoundingClientRect().bottom > top + 2);
    return { sequence: entry.dataset.sequence, offset: entry.getBoundingClientRect().top - top };
  });
  await select(page, DOCS);
  await expect(page.locator("#events")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("#history-empty")).toHaveText("");
  await select(page, PAYMENTS);
  const restored = page.locator(`.event[data-sequence="${anchor.sequence}"]`);
  await expect(restored).toBeVisible();
  await expect.poll(async () => restored.evaluate((element, offset) =>
    Math.abs(element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top - offset), anchor.offset)).toBeLessThan(2);
});

test("cached windows and pending prompts are private to the signed-in tab", async ({ page, request }) => {
  await login(page);
  await page.locator("#message").fill("Private pending text");
  await page.locator("#message").press("Enter");
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toBeVisible();
  await select(page, DOCS);
  await expect(page.locator("#events")).not.toContainText("Private pending text");
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#events")).not.toContainText("Private pending text");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await select(page, PAYMENTS);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#events")).not.toContainText("Private pending text");
});

for (const width of [1440, 390]) test(`tabs, hover bounds and model effort layout at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "session", { id: PAYMENTS, patch: { reasoningEffort: "high", models: [
    { id: "gpt-fixture", name: "Fixture model with reasoning", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "other", name: "Other model", supportedReasoningEfforts: ["low", "high"] },
  ], usage: { context: { currentTokens: 20000, tokenLimit: 100000, reportedAt: new Date().toISOString() } } } });
  await login(page);
  await page.locator(".tool-badge").click();
  await expect(page.getByRole("tab", { name: "Details", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".tool-overview")).toContainText("tool-1");
  await expect(page.locator('[data-tool-field="output"]')).toBeHidden();
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('[data-tool-field="arguments"]')).toContainText("npm test");
  await expect(page.locator('[data-tool-field="output"]')).toBeVisible();
  await page.screenshot({ path: info.outputPath("tool-arguments.png"), animations: "disabled" });
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).press("ArrowLeft");
  await expect(page.locator('[data-tool-field="output"]')).toBeHidden();
  await page.locator("#tool-dialog-close").click();
  await page.locator("#model-settings").hover();
  expect(await page.locator("#model-settings").evaluate(element => {
    const box = element.getBoundingClientRect(), text = element.querySelector("#composer-model").getBoundingClientRect();
    const highlight = getComputedStyle(element, "::before");
    return box.left + 6 <= text.left && box.right >= text.right + 6 && highlight.backgroundColor !== "rgba(0, 0, 0, 0)";
  })).toBe(true);
  await page.locator("#model-settings").click();
  await expect(page.locator(".composer-popover")).toHaveCSS("opacity", "1");
  const tip = await page.locator(".composer-popover").boundingBox(), button = await page.locator("#model-settings").boundingBox();
  expect(button.y - tip.y - tip.height).toBeGreaterThanOrEqual(0);
  expect(button.y - tip.y - tip.height).toBeLessThanOrEqual(32);
  const models = await page.locator(".model-options").boundingBox(), efforts = await page.locator(".reasoning-options").boundingBox();
  expect(efforts.x).toBeGreaterThan(models.x + models.width);
  for (const selector of [".model-option", ".effort-option"]) {
    const choices = page.locator(selector);
    await choices.nth(1).hover();
    const gaps = await choices.evaluateAll(items => items.slice(0, 2).map(item => {
      const style = getComputedStyle(item);
      return style.backgroundClip === "padding-box" ? parseFloat(style.borderBlockStartWidth) : 0;
    }));
    expect(gaps).toEqual([1, 1]);
  }
  await page.getByRole("radio", { name: "medium", exact: true }).hover();
  await expect(page.getByRole("button", { name: "Use model", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await page.getByRole("button", { name: "Use model", exact: true }).evaluate(element => {
    const box = element.getBoundingClientRect(), panel = element.closest(".composer-popover").getBoundingClientRect();
    return box.bottom <= panel.bottom;
  })).toBe(true);
  await page.screenshot({ path: info.outputPath("model-effort.png"), animations: "disabled" });
  await page.locator("#usage-toggle").click();
  await expect(page.locator(".composer-popover")).not.toContainText("Latest reported values");
  await page.screenshot({ path: info.outputPath("context.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(page.locator("#interrupt")).toBeVisible();
  expect(await page.locator("#interrupt").evaluate(element => getComputedStyle(element).color === getComputedStyle(element).borderTopColor)).toBe(true);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(page.locator("#interrupt")).toBeHidden();
});
