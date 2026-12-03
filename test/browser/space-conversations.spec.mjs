import { test, expect } from "@playwright/test";
import { PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { control, login as authenticate, openSessionSpace, pin as card } from "./spaces.mjs";

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

async function login(page, request, options = {}, ids) {
  await control(request, "reset", options);
  await authenticate(page);
  await openSessionSpace(page, ids);
}
const history = (page, id = PAYMENTS) => card(page, id).getByRole("log");
const input = (page, id = PAYMENTS) => card(page, id).getByRole("textbox");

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
  await expect(page.locator("#spaces-tab")).toHaveAttribute("aria-selected", "true");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  expect(failures).toEqual([]);
});

test("embedded histories sanitize Markdown and preserve existing content when live messages arrive", async ({ page, request }) => {
  const remoteImages = [];
  await page.route("https://example.com/unwanted-image", async route => { remoteImages.push(route.request().url()); await route.abort(); });
  await login(page, request, {}, [PAYMENTS]);
  const log = history(page), link = log.getByRole("link", { name: "Runbook", exact: true });
  await expect(log.getByRole("heading", { name: "Retry strategy", exact: true })).toBeVisible();
  await expect(log.locator("pre code")).toContainText("const retryBudget = 3");
  await expect(link).toHaveAttribute("rel", /noopener/);
  await expect(log.locator('img[src="https://example.com/unwanted-image"], script, [onerror]')).toHaveCount(0);
  await expect(log.getByRole("link", { name: "unsafe", exact: true })).toHaveCount(0);
  const codeBlock = log.locator("pre:has(code)");
  await codeBlock.evaluate(el => { el.dataset.stable = "original"; });
  await control(request, "events", { id: PAYMENTS, prefix: "## Changed reply\n\nUpdated **body**." });
  await expect(log.getByRole("heading", { name: "Changed reply" })).toBeVisible();
  await expect(codeBlock).toHaveAttribute("data-stable", "original");
  expect(remoteImages).toEqual([]);
  expect(await page.evaluate(() => window.__injected)).toBeUndefined();
  expect((await control(request, "commands")).commands).toHaveLength(0);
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
  await page.locator("#spaces-tab").click();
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

for (const width of [1440, 320]) test(`inline tool details keep reads and focus in their own conversation at ${width}px`, async ({ page, request }, info) => {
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
  const opened = [];
  for (const [id, name, output] of [[PAYMENTS, "bash", "Completed output for bash"], [DOCS, "view", "Docs output only"]]) {
    const conversation = card(page, id).locator(".session-conversation");
    const badge = conversation.locator(".tool-badge");
    await card(page, id).scrollIntoViewIfNeeded();
    await expect(badge).toBeVisible();
    expect(reads.filter(url => url.includes(encodeURIComponent(id)))).toHaveLength(0);
    const before = reads.length;
    await badge.press("Enter");
    const detail = conversation.getByRole("region", { name, exact: true });
    const close = detail.getByRole("button", { name: "Close task details", exact: true });
    await expect(close).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(reads.length).toBe(before);
    await detail.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
    await expect(detail.locator('[data-tool-field="output"] pre')).toHaveText(output);
    expect(reads.length).toBeGreaterThan(before);
    expect(reads.slice(before).every(url => url.includes(encodeURIComponent(id)))).toBe(true);
    const find = detail.getByRole("button", { name: "Find in output", exact: true });
    await find.click();
    const search = detail.getByRole("searchbox", { name: "Find in output", exact: true });
    await search.fill("output");
    await expect(detail.locator("mark")).toHaveText("output");
    await expect(detail.getByRole("button", { name: "Close tool search", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(detail.locator('button:not(:has(svg)), [role="tab"]:not(:has(svg))')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`tool-${id === DOCS ? "docs" : "payments"}.png`), animations: "disabled" });
    await search.press("Escape");
    await expect(find).toBeFocused();
    opened.push({ badge, detail, close });
  }
  await expect(opened[0].detail).toBeVisible();
  for (const { badge, detail, close } of opened.reverse()) {
    await close.press("Escape");
    await expect(detail).toHaveCount(0);
    await expect(badge).toBeFocused();
  }
  const ids = await page.locator("[id]").evaluateAll(elements => elements.map(element => element.id));
  expect(new Set(ids).size).toBe(ids.length);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("a Space agent opens its recorded metadata and launch output inside its conversation", async ({ page, request }) => {
  const reads = [];
  page.on("request", item => { if (item.url().includes("/tool-calls/")) reads.push(item.url()); });
  await login(page, request, { subagents: true }, [PAYMENTS]);
  const conversation = card(page).locator(".session-conversation");
  const agent = conversation.locator('[data-agent-id="review-worker"] .subagent-row-button');
  await agent.click();
  const detail = conversation.getByRole("region", { name: "API reviewer", exact: true });
  await expect(detail).toContainText("Review data access and API behavior");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(reads).toHaveLength(0);
  await detail.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(detail.locator('[data-tool-field="output"] pre')).toHaveText("Background agent launched");
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(url => url.includes("/tool-calls/launch-review?"))).toBe(true);
  await detail.getByRole("button", { name: "Close task details", exact: true }).click();
  await expect(agent).toBeFocused();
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
  await expect(page.locator("#spaces-tab")).toHaveAttribute("aria-selected", "true");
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
  await expect(history(page).locator(".local-message-error")).toHaveText("Confirming delivery");
  await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
  await expect(input(page)).toHaveValue("");
  await page.locator("#machines-tab").click();
  await page.locator("#spaces-tab").click();
  await expect(history(page).locator(".local-message-error")).toHaveText("Confirming delivery");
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
    } }, [PAYMENTS]);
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
      const stable = { ...initial, headerHeight: expect.closeTo(initial.headerHeight, 3) };
      await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
      release();
      await expect(status).toHaveText("Pending");
      expect(await geometry()).toEqual(stable);
      await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("inline-panel-status.png"), animations: "disabled" });
      const { commands } = await control(request, "commands");
      expect(commands).toHaveLength(1);
      await control(request, "command-result", { commandId: commands[0].id, status: "accepted", messageId: "panel-native-message" });
      await expect(status).toHaveCount(0);
      await expect(message).toHaveAttribute("data-entry-key", `outgoing:${commands[0].id}`);
      await expect(card(page).locator(".panel-feedback")).toHaveCount(0);
      expect(await geometry()).toEqual(stable);
      await control(request, "events", { id: PAYMENTS, type: "user.message", data: { content: text, messageId: "panel-native-message" } });
      await expect(message).not.toHaveAttribute("data-entry-key", `outgoing:${commands[0].id}`);
      await expect(message).toHaveCount(1);
      await expect(status).toHaveCount(0);
      await card(page).getByRole("button", { name: "Open session", exact: true }).click();
      await expect(page.locator("#events .event.user").filter({ hasText: text })).toHaveCount(1);
      await expect(page.locator("#events .local-message-status, #events .local-message-error")).toHaveCount(0);
      expect((await control(request, "commands")).commands).toHaveLength(1);
    } finally { release(); await page.unrouteAll({ behavior: "wait" }); }
  });
});

test("pin history recovers after reconnect and does not display a replacement generation", async ({ page, request }) => {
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
  await expect(history(page, DOCS)).toContainText("Reply from rewritten native history");
  await control(request, "session", { id: DOCS, patch: { generation: "generation-2" } });
  await expect(card(page, DOCS)).toContainText("Bound generation unavailable");
  await expect(history(page, DOCS)).toHaveCount(0);
  await page.reload();
  await expect(card(page, DOCS)).toContainText("Bound generation unavailable");
  await expect(history(page, DOCS)).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 320]) test.describe(`minimal panel scrollbars at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, isMobile: width === 320, hasTouch: width === 320 });
  test("vertical history and horizontal content stay compact and scrollable in both themes", async ({ page, request }, info) => {
    await login(page, request, {}, [DOCS]);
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
      await page.locator("#spaces-tab").focus();
      await page.locator("#spaces-tab").hover();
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
    const camera = await page.locator(".space-world").getAttribute("style");
    await log.hover();
    await page.mouse.wheel(0, -120);
    await expect.poll(() => log.evaluate(element => element.scrollTop)).toBeLessThan(0);
    expect(await page.locator(".space-world").getAttribute("style")).toBe(camera);
    await panel.getByRole("button", { name: "Open session", exact: true }).click();
    await expect(page.locator("#events")).toHaveCSS("scrollbar-width", "none");
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
});

test("one panel update does not reread other panels or a hidden main conversation", async ({ page, request }) => {
  await login(page, request);
  await card(page).getByRole("button", { name: "Open session", exact: true }).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await page.locator("#spaces-tab").click();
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
  const updated = page.waitForResponse(async response => new URL(response.url()).pathname === "/api/sessions" &&
    (await response.json()).sessions?.some(s => s.id === DOCS && s.title === "Renamed docs"));
  await control(request, "session", { id: DOCS, patch: { title: "Renamed docs" } });
  await updated;
  await expect(card(page, DOCS).getByRole("button", { name: "Select Documentation build", exact: true })).toBeVisible();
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
