import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, expandBoardProjects } from "./fixtures.mjs";

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request, options = {}) {
  await control(request, "reset", options);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
}
const card = (page, id = PAYMENTS) => page.locator(`.board-panel[data-session-id="${id}"]`);
const history = (page, id = PAYMENTS) => card(page, id).getByRole("log");
const input = (page, id = PAYMENTS) => card(page, id).getByRole("textbox");
async function refreshHistory(page, id = PAYMENTS) {
  await card(page, id).getByRole("button", { name: "Card actions", exact: true }).click();
  await page.getByRole("dialog", { name: "Card actions", exact: true }).getByRole("button", { name: "Refresh history", exact: true }).click();
}

for (const width of [1440, 320]) test(`clicking an unread panel marks only its reply read and preserves controls at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  const docs = card(page, DOCS);
  await expect(history(page, DOCS)).toContainText("Documentation build is complete");
  for (const [id, reply] of [[DOCS, "docs-unread"], [PAYMENTS, "payments-unread"]]) {
    await control(request, "session", { id, patch: { activity: "idle", lastResponse: { id: reply, completed: true } } });
  }
  await expect(docs).toHaveAttribute("data-state", "unread");
  await docs.hover();
  await expect(docs).toHaveAttribute("data-state", "unread");
  await docs.locator(".board-panel-meta").click();
  await expect(docs).toHaveAttribute("data-state", "idle");
  await expect(card(page)).toHaveAttribute("data-state", "unread");
  await expect(page.locator("#boards-tab")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.readResponses)).toContainEqual([DOCS, "docs-unread"]);
  await page.reload();
  await expect(docs).toHaveAttribute("data-state", "idle");
  await expect(card(page)).toHaveAttribute("data-state", "unread");

  await docs.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mark as unread", exact: true }).click();
  await expect(docs).toHaveAttribute("data-state", "unread");
  await input(page, DOCS).click();
  await expect(docs).toHaveAttribute("data-state", "idle");
  await expect(input(page, DOCS)).toBeFocused();
  await input(page, DOCS).fill("Keep this panel draft");

  await control(request, "session", { id: DOCS, patch: { lastResponse: { id: "docs-next", completed: true } } });
  await expect(docs).toHaveAttribute("data-state", "unread");
  await docs.getByRole("button", { name: "Star session", exact: true }).click();
  await expect(docs.getByRole("button", { name: "Unstar session", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(docs).toHaveAttribute("data-state", "idle");
  await expect(input(page, DOCS)).toHaveValue("Keep this panel draft");

  await control(request, "session", { id: DOCS, patch: { lastResponse: { id: "docs-collapse", completed: true } } });
  await expect(docs).toHaveAttribute("data-state", "unread");
  await docs.getByRole("button", { name: "Collapse card", exact: true }).click();
  await expect(docs).toHaveAttribute("data-collapsed", "true");
  await expect(docs).toHaveAttribute("data-state", "idle");
  await docs.getByRole("button", { name: "Restore card", exact: true }).click();
  await expect(input(page, DOCS)).toHaveValue("Keep this panel draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("panels render the session timeline and receive independent live replies without selecting or sending", async ({ page, request }) => {
  const failures = [];
  page.on("pageerror", error => failures.push(error.message));
  await login(page, request);
  await expect(history(page)).toContainText("Retry strategy");
  await expect(history(page, DOCS)).toContainText("Documentation build is complete");
  await control(request, "events", { id: DOCS, prefix: "Live docs reply" });
  await expect(history(page, DOCS)).toContainText("Live docs reply");
  await expect(history(page)).not.toContainText("Live docs reply");
  await control(request, "events", { id: PAYMENTS, type: "user.message", prefix: "Native user input" });
  await control(request, "events", { id: PAYMENTS, prefix: "Live payments reply" });
  await expect(history(page)).toContainText("Live payments reply");
  await expect(history(page, DOCS)).not.toContainText("Live payments reply");
  await expect(page.locator("#boards-tab")).toHaveAttribute("aria-selected", "true");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  expect(failures).toEqual([]);
});

test("panel scroll reads all older pages, keeps its anchor on live updates and returns to the tail", async ({ page, request }) => {
  await login(page, request, { smoothHistory: 130 });
  await card(page).scrollIntoViewIfNeeded();
  const log = history(page);
  await expect(log).toContainText("User request 0129");
  const earlier = [];
  page.on("request", item => {
    const url = new URL(item.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("before")) earlier.push(url);
  });
  for (let attempt = 0; attempt < 20 && !await log.locator(".event.user").filter({ hasText: "User request 0000" }).count(); attempt++) {
    await log.hover();
    await page.mouse.wheel(0, -1000000);
    await page.waitForTimeout(100);
  }
  await expect(log).toContainText("User request 0000");
  expect(earlier.length).toBeGreaterThan(1);
  expect(earlier.every(url => url.searchParams.get("compact") === "true" && url.searchParams.has("historyEpoch"))).toBe(true);
  await control(request, "events", { prefix: "Newest while reading history" });
  await expect(log).toContainText("User request 0000");
  await expect(log).not.toContainText("Newest while reading history");
  await page.locator("#machines-tab").click();
  await page.locator("#boards-tab").click();
  await expect(log).toContainText("User request 0000");
  await expect(card(page).getByRole("button", { name: "Latest", exact: true })).toHaveCount(0);
  await log.press("End");
  await expect(log).toContainText("Newest while reading history");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("panel composer rejects slash commands and does not send while IME composition is active", async ({ page, request }) => {
  await login(page, request);
  await expect(history(page)).toContainText("Retry strategy");
  await input(page).fill("/exit");
  await input(page).press("Enter");
  await expect(card(page)).toContainText("Open this session to run native slash commands.");
  await expect(input(page)).toHaveValue("/exit");
  await input(page).fill("Composed text");
  await input(page).dispatchEvent("compositionstart");
  await input(page).press("Enter");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await input(page).dispatchEvent("compositionend");
  await input(page).press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
});

for (const width of [1440, 320]) test(`panel tool dialogs stay scoped and restore focus at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const reads = [];
  page.on("request", item => { if (item.url().includes("/tool-calls/")) reads.push(item.url()); });
  await login(page, request, { toolBadges: ["bash"] });
  await control(request, "events", { id: DOCS, type: "tool.execution_start", data: {
    toolCallId: "badge-0", toolName: "view", arguments: { path: "docs.md" },
  } });
  await control(request, "events", { id: DOCS, type: "tool.execution_complete", data: {
    toolCallId: "badge-0", success: true, output: "Docs output only",
  } });
  for (const [id, output] of [[PAYMENTS, "Completed output for bash"], [DOCS, "Docs output only"]]) {
    const badge = card(page, id).locator(".tool-badge");
    await card(page, id).scrollIntoViewIfNeeded();
    await expect(badge).toBeVisible();
    const before = reads.length;
    await badge.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveCount(1);
    expect(reads.length).toBe(before);
    await dialog.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
    await expect(dialog.locator('[data-tool-field="output"] pre')).toHaveText(output);
    expect(reads.slice(before).every(url => url.includes(encodeURIComponent(id)))).toBe(true);
    await dialog.getByRole("button", { name: "Find in output", exact: true }).click();
    await dialog.getByRole("searchbox", { name: "Find in output", exact: true }).fill("output");
    await expect(dialog.getByRole("button", { name: "Close tool search", exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath(`tool-${id === DOCS ? "docs" : "payments"}.png`), animations: "disabled" });
    await dialog.getByRole("button", { name: "Close task details", exact: true }).click();
    await expect(badge).toBeFocused();
  }
  const ids = await page.locator("[id]").evaluateAll(elements => elements.map(element => element.id));
  expect(new Set(ids).size).toBe(ids.length);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("single-line composers keep independent drafts and send exactly one command to the bound generation", async ({ page, request }) => {
  await login(page, request);
  await expect(history(page)).toContainText("Retry strategy");
  await input(page).fill("Payments only");
  await input(page, DOCS).fill("Keep docs draft");
  await input(page).press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const [command] = (await control(request, "commands")).commands;
  expect(command).toMatchObject({ sessionId: PAYMENTS, generation: "generation-1", kind: "prompt", mode: "immediate", text: "Payments only" });
  await expect(input(page)).toHaveValue("");
  await expect(input(page, DOCS)).toHaveValue("Keep docs draft");
  await expect(page.locator("#boards-tab")).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(input(page, DOCS)).toHaveValue("Keep docs draft");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("unconfirmed panel delivery is never resent; rejected input is restored only to its panel", async ({ page, request }) => {
  await login(page, request);
  await expect(history(page)).toContainText("Retry strategy");
  let posts = 0;
  await page.route("**/api/commands", async route => {
    if (route.request().method() !== "POST") return route.continue();
    posts++;
    await route.abort("failed");
  });
  await input(page).fill("Do not replay");
  await input(page).press("Enter");
  await expect(history(page).locator(".local-message-error")).toHaveText("Delivery unconfirmed");
  await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
  await expect(input(page)).toHaveValue("");
  await refreshHistory(page);
  await page.locator("#machines-tab").click();
  await page.locator("#boards-tab").click();
  await expect(history(page).locator(".local-message-error")).toHaveText("Delivery unconfirmed");
  await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
  expect(posts).toBe(1);
  await page.unroute("**/api/commands");
  await page.route("**/api/commands", route => route.fulfill({ status: 409, json: { error: "Generation changed" } }));
  await input(page, DOCS).fill("Restore docs only");
  await input(page, DOCS).press("Enter");
  await expect(input(page, DOCS)).toHaveValue("Restore docs only");
  await expect(card(page, DOCS)).toContainText("Not delivered");
  await expect(input(page)).toHaveValue("");
});

for (const width of [1440, 320]) test.describe(`panel message status and sender alignment at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, isMobile: width === 320, hasTouch: width === 320, serviceWorkers: "block" });
  test("uses shared inline receipt states and keeps long sender names beside the timestamp", async ({ page, request }, info) => {
    await login(page, request, { deferCommands: true, userProfile: {
      login: "fixture-user", displayName: "A deliberately long sender name for a narrow panel",
    } });
    await expect(history(page)).toContainText("Retry strategy");
    await page.evaluate(() => document.fonts.ready);
    let release, entered = false;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route("**/api/commands", async route => {
      if (route.request().method() === "POST") { entered = true; await gate; }
      await route.continue();
    });
    const text = "Keep the panel message state identical to session chat.";
    const message = history(page).locator(".event.user").filter({ hasText: text });
    const status = message.locator(".local-message-status");
    const geometry = () => message.evaluate(element => {
      const row = element.querySelector(".sender-line"), label = row.querySelector(".event-label"), time = row.querySelector("time");
      const baseline = node => {
        const marker = document.createElement("span");
        marker.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
        node.append(marker);
        const y = marker.getBoundingClientRect().top;
        marker.remove();
        return y;
      };
      return { headerHeight: row.getBoundingClientRect().height,
        baselineDifference: Math.abs(baseline(label) - baseline(time)),
        nameBeforeTime: label.getBoundingClientRect().right <= time.getBoundingClientRect().left,
        fits: row.scrollWidth <= row.clientWidth };
    });
    try {
      await input(page).fill(text);
      await input(page).press("Enter");
      await expect.poll(() => entered).toBe(true);
      await expect(status).toHaveText("Sending");
      const initial = await geometry();
      expect(initial).toMatchObject({ baselineDifference: 0, nameBeforeTime: true, fits: true });
      await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
      release();
      await expect(status).toHaveText("Pending");
      expect(await geometry()).toEqual(initial);
      await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("inline-panel-status.png"), animations: "disabled" });
      const { commands } = await control(request, "commands");
      expect(commands).toHaveLength(1);
      await control(request, "command-result", { commandId: commands[0].id, status: "accepted", messageId: "panel-native-message" });
      await expect(status).toHaveCount(0);
      await expect(message).toHaveAttribute("data-entry-key", `outgoing:${commands[0].id}`);
      await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
      expect(await geometry()).toEqual(initial);
      await control(request, "events", { id: PAYMENTS, type: "user.message", data: { content: text, messageId: "panel-native-message" } });
      await expect(message).not.toHaveAttribute("data-entry-key", `outgoing:${commands[0].id}`);
      await expect(message).toHaveCount(1);
      await expect(status).toHaveCount(0);
      await card(page).locator(".board-open").click();
      await expect(page.locator("#events .event.user").filter({ hasText: text })).toHaveCount(1);
      await expect(page.locator("#events .local-message-status, #events .local-message-error")).toHaveCount(0);
      expect((await control(request, "commands")).commands).toHaveLength(1);
    } finally { release(); await page.unrouteAll({ behavior: "wait" }); }
  });
});

test("panel history retries RPC errors and reconnects across generation and source changes without dispatch", async ({ page, request }) => {
  await login(page, request);
  await expect(history(page, DOCS)).toContainText("Documentation build is complete");
  await control(request, "native-history", { id: DOCS, unavailable: true });
  await expect(card(page, DOCS)).toContainText("History unavailable");
  await control(request, "native-history", { id: DOCS, unavailable: false });
  await control(request, "events", { id: DOCS, prefix: "History recovered" });
  await expect(history(page, DOCS)).toContainText("History recovered");
  await control(request, "machine", { id: MACHINE, connected: false });
  await expect(card(page, DOCS)).toContainText("offline");
  await expect(card(page, DOCS).getByRole("button", { name: "Send message" })).toBeDisabled();
  await control(request, "machine", { id: MACHINE, connected: true });
  await control(request, "native-history", { id: DOCS, replace: true });
  await control(request, "session", { id: DOCS, patch: { generation: "generation-2" } });
  await expect(history(page, DOCS)).toContainText("Reply from rewritten native history");
  await expect(history(page, DOCS)).not.toContainText("Documentation build is complete");
  await page.reload();
  await expect(history(page, DOCS)).toContainText("Reply from rewritten native history");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("resize grips and card menu are quiet until hover or keyboard focus", async ({ page, request }) => {
  await login(page, request);
  await expect(history(page, DOCS)).toContainText("Documentation build is complete");
  const panel = card(page, DOCS), menu = panel.getByRole("button", { name: "Card actions", exact: true });
  const grip = panel.getByRole("separator", { name: "Resize card width", exact: true });
  const drag = panel.getByRole("button", { name: "Reorder card", exact: true });
  await page.locator("#boards-tab").hover();
  await expect(menu).toHaveCSS("opacity", "0");
  await expect(drag).toHaveCSS("opacity", "0");
  expect(await grip.evaluate(element => getComputedStyle(element, "::after").backgroundColor)).toBe("rgba(0, 0, 0, 0)");
  await panel.hover();
  await expect(menu).toHaveCSS("opacity", "1");
  await expect(drag).toHaveCSS("opacity", "1");
  await menu.click();
  await expect(page.locator(".board-card-menu .board-options-heading")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await grip.focus();
  expect(await grip.evaluate(element => getComputedStyle(element, "::after").backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
});

for (const width of [1440, 320]) test(`compact panel headings keep star and collapse beside the title at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  const docs = card(page, DOCS), log = history(page, DOCS);
  await expect(log).toContainText("Documentation build is complete");
  await expect(log.locator(".markdown").first()).toHaveCSS("font-size", "12px");
  await expect(log.locator(".event-label").first()).toHaveCSS("font-size", "12px");
  await expect(input(page, DOCS)).toHaveCSS("font-size", "12px");
  await expect(docs.locator(".panel-history button[aria-label='Refresh history'], .panel-latest, .panel-history-tools")).toHaveCount(0);
  await expect(docs).not.toContainText("Live updates reconnecting");
  await expect(docs.locator("header").getByRole("button", { name: "Refresh history" })).toHaveCount(0);
  const geometry = await docs.locator("header").evaluate(element => {
    const title = element.querySelector(".board-open"), star = element.querySelector(".board-star"), collapse = element.querySelector(".board-collapse");
    const titleBox = title.getBoundingClientRect(), starBox = star.getBoundingClientRect(), collapseBox = collapse.getBoundingClientRect();
    return { next: title.nextElementSibling === star && star.nextElementSibling === collapse,
      titleGap: starBox.left - titleBox.right, buttonGap: collapseBox.left - starBox.right,
      baseline: Math.abs(starBox.y - collapseBox.y), overflows: element.scrollWidth > element.clientWidth };
  });
  expect(geometry.next).toBe(true);
  expect(geometry.titleGap).toBeGreaterThanOrEqual(0);
  expect(geometry.titleGap).toBeLessThanOrEqual(4);
  expect(geometry.buttonGap).toBeLessThanOrEqual(4);
  expect(geometry.baseline).toBeLessThan(1);
  expect(geometry.overflows).toBe(false);
  expect(await docs.locator(".board-open").evaluate(element => getComputedStyle(element).flexGrow)).toBe("0");
  const reads = [];
  page.on("request", item => { if (/\/(?:bootstrap|sync)\?/.test(item.url())) reads.push(item); });
  await refreshHistory(page, DOCS);
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  expect(reads.every(item => item.method() === "GET" && item.url().includes(encodeURIComponent(DOCS)))).toBe(true);
  await expect(log).toHaveAttribute("aria-busy", "false");
  await page.screenshot({ path: info.outputPath("compact-panels.png"), animations: "disabled" });
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 320]) test.describe(`minimal panel scrollbars at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, isMobile: width === 320, hasTouch: width === 320 });
  test("vertical history and horizontal content stay compact and scrollable in both themes", async ({ page, request }, info) => {
    await login(page, request);
    const columns = Array.from({ length: 16 }, (_, index) => `Column ${index}`);
    await control(request, "events", { id: DOCS, prefix: [
      `\`\`\`text\n${"horizontal-scroll-".repeat(30)}\n\`\`\``,
      `| ${columns.join(" | ")} |\n| ${columns.map(() => "---").join(" | ")} |\n| ${columns.join(" | ")} |`,
      Array.from({ length: 40 }, (_, index) => `Scrollable reply paragraph ${index}.`).join("\n\n"),
    ].join("\n\n") });
    const panel = card(page, DOCS), log = history(page, DOCS);
    const code = log.locator(".code-block pre"), table = log.locator(".markdown table");
    await expect(log).toContainText("Scrollable reply paragraph 39.");
    const appearance = scroller => scroller.evaluate(element => {
      const bar = getComputedStyle(element, "::-webkit-scrollbar"), thumb = getComputedStyle(element, "::-webkit-scrollbar-thumb");
      return { mode: getComputedStyle(element).scrollbarWidth, width: bar.width, height: bar.height,
        border: thumb.borderTopWidth, color: thumb.backgroundColor, clientWidth: element.clientWidth,
        buttons: getComputedStyle(element, "::-webkit-scrollbar-button").display,
        track: getComputedStyle(element, "::-webkit-scrollbar-track").backgroundColor };
    });
    const colors = [];
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await page.locator("#boards-tab").focus();
      await page.locator("#boards-tab").hover();
      const idle = await appearance(log);
      for (const scroller of [log, code, table]) expect(await appearance(scroller)).toMatchObject({
        mode: "auto", width: "6px", height: "6px", border: "1px", buttons: "none", track: "rgba(0, 0, 0, 0)",
      });
      await log.focus();
      const focused = await appearance(log);
      expect(focused.color).not.toBe(idle.color);
      expect(focused.clientWidth).toBe(idle.clientWidth);
      colors.push(focused.color);
      await code.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`scrollbars-${colorScheme}.png`), animations: "disabled" });
    }
    expect(colors[0]).not.toBe(colors[1]);
    for (const scroller of [code, table]) expect(await scroller.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    if (width === 1440) {
      expect(await code.evaluate(element => element.offsetHeight - element.clientHeight)).toBe(6);
      const box = await code.boundingBox();
      await page.mouse.move(box.x + 10, box.y + box.height - 3);
      await page.mouse.down();
      await page.mouse.move(box.x + 90, box.y + box.height - 3, { steps: 5 });
      await page.mouse.up();
      await expect.poll(() => code.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    }
    await log.press("End");
    const boardScroll = await page.locator("#boards-page").evaluate(element => element.scrollTop);
    await log.hover();
    await page.mouse.wheel(0, -120);
    await expect.poll(() => log.evaluate(element => element.scrollTop)).toBeLessThan(0);
    expect(await page.locator("#boards-page").evaluate(element => element.scrollTop)).toBe(boardScroll);
    await panel.locator(".board-open").click();
    await expect(page.locator("#events")).toHaveCSS("scrollbar-width", "none");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
});

test("one panel update does not reread other panels or a hidden main conversation", async ({ page, request }) => {
  await login(page, request);
  await card(page).locator(".board-open").click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await page.locator("#boards-tab").click();
  await expect(history(page, DOCS)).toContainText("Documentation build is complete");
  await expect(history(page)).toContainText("Retry strategy");
  await expect(history(page)).toHaveAttribute("aria-busy", "false");
  await page.waitForTimeout(150);
  const reads = [];
  page.on("request", item => { if (/\/(?:bootstrap|sync)\?/.test(item.url())) reads.push(item.url()); });
  await control(request, "events", { id: DOCS, prefix: "Targeted docs update" });
  await expect(history(page, DOCS)).toContainText("Targeted docs update");
  await page.waitForTimeout(150);
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(url => url.includes(encodeURIComponent(DOCS)))).toBe(true);
  reads.length = 0;
  await control(request, "session", { id: DOCS, patch: { title: "Renamed docs" } });
  await expect(card(page, DOCS)).toContainText("Renamed docs");
  await page.waitForTimeout(150);
  expect(reads).toEqual([]);
  await page.locator("#machines-tab").click();
  await control(request, "events", { id: PAYMENTS, prefix: "Hidden main catchup" });
  await page.waitForTimeout(150);
  expect(reads).toEqual([]);
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#events")).toContainText("Hidden main catchup");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
