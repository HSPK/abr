import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { writeFile } from "node:fs/promises";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";
import { expectMenuSpacing, openUserIndex } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
}
async function login(page, request, turns = 1500) {
  await control(request, "reset", { smoothHistory: turns });
  await openConversation(page, turns);
}
async function openConversation(page, turns) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText(`Response ${String(turns - 1).padStart(4, "0")}`);
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", String(turns));
}
async function openRange(page, fraction = .5) {
  const track = page.locator("#user-overview");
  const box = await track.boundingBox();
  await track.click({ position: { x: box.width / 2, y: box.height * fraction } });
  await expect(page.locator("#user-index-panel")).toBeVisible();
}

async function expectFixedMarkers(page) {
  await expect.poll(() => page.evaluate(() => {
    const rail = document.getElementById("user-message-rail").getBoundingClientRect();
    const viewport = document.getElementById("conversation-view").getBoundingClientRect();
    const centers = [...document.querySelectorAll(".overview-marker")].map(element => {
      const rect = element.getBoundingClientRect();
      return rect.top + rect.height / 2;
    });
    return centers.length > 0 && centers.length <= Math.min(48, Math.floor((viewport.height - 24) / 12)) &&
      centers.every((center, index) => index === 0 || Math.abs(center - centers[index - 1] - 12) < .1) &&
      Math.abs(rail.top + rail.height / 2 - viewport.top - viewport.height / 2) < 1 &&
      centers[0] >= rail.top && centers.at(-1) <= rail.bottom && rail.height <= 576;
  })).toBe(true);
}

test("desktop overview expands only the preview and its neighbors without moving the current tick", async ({ page, request }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await login(page, request, 100);
  const track = page.locator("#user-overview");
  const markers = track.locator(".overview-marker");
  await expect(markers.first()).toBeVisible();
  await expect(track.locator('[data-current="true"]')).toHaveCount(1);
  const ticks = () => markers.evaluateAll(elements => elements.map(element => {
    const { right, width, top, height } = element.getBoundingClientRect();
    return { right, width, middle: top + height / 2, current: element.dataset.current === "true" };
  }));
  const idle = await ticks();
  const index = Math.floor(idle.length / 2);
  const current = idle.find(tick => tick.current);
  expect(current.width).toBeGreaterThan(idle[index].width);
  const opacity = marker => marker.evaluate(el => Number(getComputedStyle(el).opacity));
  const resting = await opacity(markers.first());
  expect(resting).toBeLessThan(.25);
  expect(await opacity(track.locator('[data-current="true"]'))).toBeGreaterThan(resting);
  await page.screenshot({ path: info.outputPath("desktop-overview.png") });
  const bounds = await track.boundingBox();
  await page.mouse.move(bounds.x + 2, idle[index].middle);
  await expect(markers.nth(index)).toHaveAttribute("data-preview", "true");
  await expect(track).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect(await opacity(markers.first())).toBeGreaterThan(resting);
  expect(await opacity(markers.nth(index))).toBeGreaterThan(await opacity(markers.first()));
  const preview = await ticks();
  for (const [i, tick] of preview.entries()) {
    const distance = Math.abs(i - index);
    if (distance > 1) expect(tick).toEqual(idle[i]);
    else {
      expect(tick.right).toBeCloseTo(idle[i].right);
      expect(tick.middle).toBe(idle[i].middle);
      expect(tick.width).toBeGreaterThan(distance ? idle[i].width : current.width);
    }
  }
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: info.outputPath("desktop-overview-preview.png") });
  await page.mouse.move(bounds.x - 40, idle[index].middle);
  await expect.poll(ticks).toEqual(idle);
  await expect.poll(() => opacity(markers.first())).toBe(resting);
});

for (const touch of [false, true]) test.describe(`message ID on ${touch ? "touch" : "desktop"}`, () => {
  if (touch) test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("Copy ID copies the exact short session and message sequence from the link", async ({ page, request, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await login(page, request, 5);
    const base = page.url();
    const widths = [];
    for (const [role, text] of [["user", "User request 0004"], ["assistant", "Response 0004"]]) {
      const row = page.locator(`#events .event.${role}`).filter({ hasText: text });
      const content = row.locator(".event-content, .markdown");
      await content.scrollIntoViewIfNeeded();
      if (touch) { await content.tap(); await content.tap(); }
      else await content.click({ button: "right" });
      const copy = page.getByRole("menuitem", { name: "Copy ID", exact: true });
      await expect(copy).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Create issue", exact: true })).toBeVisible();
      widths.push((await page.getByRole("menu", { name: "Actions" }).boundingBox()).width);
      await expectMenuSpacing(page.getByRole("menuitem", { name: /^(Copy message|Copy ID)$/ }));
      if (role === "user") await page.screenshot({ path: info.outputPath("copy-id.png"), fullPage: true });
      if (touch) await copy.tap();
      else await copy.click();
      await expect(copy).toBeHidden();
      const id = await page.evaluate(() => navigator.clipboard.readText());
      expect(id).toMatch(/^[\w-]{8}\/[1-9]\d*$/);
      expect(`${new URL(base).origin}/s/${id}`).toBe(`${base}/${await row.getAttribute("data-sequence")}`);
      const sequence = Number(id.split("/")[1]);
      const detail = await page.request.get(`/api/sessions/${encodeURIComponent(PAYMENTS)}/events?after=${sequence - 1}&limit=1`);
      const [entry] = (await detail.json()).events;
      expect(entry.sequence).toBe(sequence);
      expect(entry.event.data.content).toContain(text);
    }
    expect(widths[1]).toBeLessThan(widths[0]);
  });
});

test("message links jump across history windows, reload and copy assistant targets", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page, request, 700);
  const base = page.url();
  const track = page.locator("#user-overview");
  await track.press("Home");
  await expect(page.locator("#user-message-preview")).toContainText("User request 0000");
  await track.press("Enter");
  const active = page.locator(".event.user.user-anchor-active");
  await expect(active).toContainText("User request 0000");
  await expect(page).toHaveURL(`${base}/${await active.getAttribute("data-sequence")}`);
  await page.goBack();
  await expect(page.locator("#events")).toContainText("Response 0699");
  await page.goForward();
  await expect(active).toContainText("User request 0000");
  await page.reload();
  await expect(active).toContainText("User request 0000");
  const reply = page.locator(".event.assistant").filter({ hasText: "Response 0000" }).first();
  const link = `${base}/${await reply.getAttribute("data-sequence")}`;
  await reply.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy ID", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(link.split("/s/")[1]);
  await reply.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy link", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(link);
  await page.goto(link);
  await expect(reply).toBeInViewport();
  await page.locator("#events").press("End");
  await expect(page).toHaveURL(base);
});

test("message pins survive reload, stay in their session and jump across history windows", async ({ page, request }, info) => {
  await login(page, request, 700);
  const pins = page.getByRole("group", { name: "Pinned messages" });
  const events = page.locator("#events");
  const initial = await events.boundingBox();
  const track = page.locator("#user-overview");
  await track.press("Home");
  await expect(page.locator("#user-message-preview")).toContainText("User request 0000");
  await track.press("Enter");
  const question = events.locator(".event.user").filter({ hasText: "User request 0000" });
  const reply = events.locator(".event.assistant").filter({ hasText: "Response 0000" });
  await expect(question).toBeInViewport();
  for (const row of [question, reply]) {
    await row.click({ button: "right" });
    await expectMenuSpacing(page.getByRole("menuitem", { name: /^(Copy link|Pin message)$/ }));
    await page.getByRole("menuitem", { name: "Pin message", exact: true }).click();
  }
  await expect(pins).toContainText("User request 0000");
  await expect(pins).toContainText("Response 0000");
  expect(await events.boundingBox()).toEqual(initial);
  await events.press("End");
  await expect(events).toContainText("Response 0699");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(pins).toHaveCount(0);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(pins).toBeVisible();
  await page.reload();
  await expect(events).toContainText("Response 0699");
  await expect(pins).toContainText("Response 0000");
  expect(await page.evaluate(() => localStorage.getItem("abr.reading-state.v1"))).not.toContain("Public explanation.");
  const header = await page.locator(".conversation-heading").boundingBox(), bar = await pins.boundingBox();
  expect(bar.y).toBeCloseTo(header.y + header.height);
  expect(await events.boundingBox()).toEqual(initial);
  const jump = pins.getByRole("button", { name: /^Jump to pinned message: Response 0000/ });
  const close = pins.getByRole("button", { name: /^Unpin message: Response 0000/ });
  const fill = () => jump.evaluate(el => getComputedStyle(el, "::before").backgroundColor);
  const idle = await fill();
  await jump.hover();
  await jump.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)));
  const highlighted = await fill();
  expect(highlighted).not.toBe(idle);
  await close.hover();
  await jump.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)));
  expect(await fill()).toBe(highlighted);
  expect(await events.evaluate(el => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.right - 60, box.top + 16));
  })).toBe(true);
  await page.screenshot({ path: info.outputPath("message-pins.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await pins.hover();
  await page.mouse.wheel(0, 120);
  await expect.poll(() => pins.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await jump.press("Enter");
  await expect(reply).toBeInViewport();
  await expect.poll(async () => (await reply.boundingBox())?.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
  await page.reload();
  await expect(reply).toBeInViewport();
  await expect.poll(async () => (await reply.boundingBox())?.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
  await reply.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Unpin message", exact: true }).click();
  await expect(pins).not.toContainText("Response 0000");
  await pins.getByRole("button", { name: /^Jump to pinned message: User request 0000/ }).click();
  await expect(question).toBeInViewport();
  await expect.poll(async () => (await question.boundingBox())?.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
  await pins.getByRole("button", { name: /^Unpin message:/ }).click();
  await expect(pins).toHaveCount(0);
  await expect(events).toBeFocused();
  expect(await events.boundingBox()).toEqual(initial);
});

test("message pins update before confirmation, sync across browsers and roll back rejected changes", async ({ page, browser, request }) => {
  await login(page, request, 5);
  const other = await browser.newContext(), peer = await other.newPage();
  const pins = page.getByRole("group", { name: "Pinned messages" });
  const remote = peer.getByRole("group", { name: "Pinned messages" });
  const question = page.locator("#events .event.user").filter({ hasText: "User request 0004" });
  const pin = async () => {
    await question.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin message", exact: true }).click();
  };
  const { promise: held, resolve: release } = Promise.withResolvers();
  try {
    await openConversation(peer, 5);
    await page.route("**/api/message-pins", async route => { await held; await route.continue(); }, { times: 1 });
    await pin();
    await expect(pins).toContainText("User request 0004");
    await expect(remote).toHaveCount(0);
    await peer.locator("#events .event.assistant").filter({ hasText: "Response 0004" }).click({ button: "right" });
    await peer.getByRole("menuitem", { name: "Pin message", exact: true }).click();
    await expect(pins).toContainText("Response 0004");
    await expect(pins).toContainText("User request 0004");
    release();
    await expect(remote).toContainText("User request 0004");
    await expect(remote).toContainText("Response 0004");
    await page.route("**/api/message-pins", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await pins.getByRole("button", { name: /^Unpin message: User request/ }).click();
    await expect(page.locator("#toast")).toContainText("Could not save message pins");
    await expect(pins).toContainText("User request 0004");
    await remote.getByRole("button", { name: /^Unpin message: User request/ }).click();
    await expect(pins).not.toContainText("User request 0004");
    await expect(pins).toContainText("Response 0004");
  } finally { release(); await other.close(); }
});

test("message pins allow an immediate undo while the first save is pending", async ({ page, request }) => {
  await login(page, request, 5);
  const pins = page.getByRole("group", { name: "Pinned messages" });
  const { promise: held, resolve: release } = Promise.withResolvers();
  const writes = [];
  await page.route("**/api/message-pins", async route => {
    writes.push(route.request().postDataJSON().pinned);
    await held;
    await route.continue();
  });
  try {
    await page.locator("#events .event.user").last().click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin message", exact: true }).click();
    await pins.getByRole("button", { name: /^Unpin message:/ }).click();
    await expect(pins).toHaveCount(0);
    expect(writes).toEqual([true]);
    const removed = page.waitForResponse(response => response.url().endsWith("/api/message-pins") && !response.request().postDataJSON().pinned);
    release();
    expect((await removed).ok()).toBe(true);
    expect(writes).toEqual([true, false]);
    await page.reload();
    await expect(page.locator("#events")).toContainText("Response 0004");
    await expect(pins).toHaveCount(0);
  } finally { release(); }
});

test("the overview contains only ticks and retains exact keyboard jumps", async ({ page, request }) => {
  await login(page, request, 10);
  const events = page.locator("#events");
  const first = events.locator(".event.user").filter({ hasText: "User request 0000" });
  const topGapError = () => first.evaluate(element =>
    Math.abs(element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top - 12));
  await events.evaluate(async element => {
    await document.fonts.ready;
    element.scrollTop = -element.scrollHeight;
  });
  // The bottom-origin scroller rounds both its extent and its native scroll offset.
  await expect.poll(topGapError).toBeLessThan(2);
  await events.evaluate(element => { element.scrollTop = 0; });
  await expect(page.locator(".overview-marker")).toHaveCount(10);
  await expect(page.locator("#user-index-toggle")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Session actions", exact: true })).toBeVisible();
  await expectFixedMarkers(page);
  await expect(page.locator(".overview-track,.navigation-action")).toHaveCount(0);
  const track = page.getByRole("slider", { name: "Conversation overview", exact: true });
  const before = await track.boundingBox();
  await track.press("ArrowRight");
  await expect(page.locator("#user-index-panel")).toBeVisible();
  await expect(page.locator("#user-index-search")).toBeFocused();
  await page.locator("#user-index-search").press("Escape");
  await expect(page.locator("#user-index-panel")).toBeHidden();
  await expect(track).toBeFocused();
  await expect(track).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(track).toHaveCSS("border-width", "0px");
  await track.press("Home");
  await expect(page.locator("#user-message-preview")).toContainText("User request 0000");
  await track.press("Enter");
  await expect(page.locator(".event.user.user-anchor-active")).toContainText("User request 0000");
  await expect.poll(topGapError).toBeLessThan(2);
  await expect(page.locator("#user-index-panel")).toBeHidden();
  await expect(page.getByRole("button", { name: /^(Return to previous reading position|Latest messages)$/ })).toHaveCount(0);
  expect(await track.boundingBox()).toEqual(before);
  await page.locator("#events").press("End");
  await expect(page.locator("#events")).toContainText("Response 0009");
});

for (const width of [1440, 390]) test(`jumping to a short last turn keeps the preceding context and normal bottom gap at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request, 120);
  const events = page.locator("#events");
  const track = page.locator("#user-overview");
  const last = events.locator(".event.user").filter({ hasText: "User request 0119" });
  const position = () => last.evaluate(element =>
    element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top);
  await expect(last).toBeInViewport();
  const initial = await position();
  expect(initial).toBeGreaterThan(40);
  for (const fromHistory of [false, true]) {
    if (fromHistory) {
      await track.press("Home");
      await track.press("Enter");
      await expect(events.locator(".user-anchor-active")).toContainText("User request 0000");
    }
    await track.press("End");
    await track.press("Enter");
    await expect(last).toHaveClass(/user-anchor-active/);
    await expect.poll(async () => Math.abs(await position() - initial)).toBeLessThan(2);
    await expect(events.getByText(/End 0118\./)).toBeInViewport();
    await expect(track.locator(".overview-marker").last()).toHaveAttribute("data-current", "true");
  }
  await page.screenshot({ path: info.outputPath("last-message-jump.png"), fullPage: true });
});

for (const width of [1440, 390]) test(`latest cue restores the live tail and clears unread activity at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request, 300);
  const latest = page.getByRole("button", { name: "Jump to latest messages", exact: true });
  const fade = page.locator("#conversation-view .timeline-fade");
  const startFade = page.locator("#conversation-view .timeline-fade-start");
  const fadeHeight = () => fade.evaluate(element => element.getBoundingClientRect().height);
  await expect(latest).toHaveCount(0);
  await expect.poll(fadeHeight).toBe(0);
  const startEdge = await startFade.boundingBox();
  const history = await page.locator("#events").boundingBox();
  expect(startEdge.y).toBeLessThan(history.y);
  expect(startEdge.y + startEdge.height - history.y).toBeGreaterThan(0);
  const track = page.getByRole("slider", { name: "Conversation overview", exact: true });
  await track.press("Home"); await track.press("Enter");
  await expect(page.locator(".event.user.user-anchor-active")).toContainText("User request 0000");
  await expect.poll(() => startFade.evaluate(el => el.getBoundingClientRect().height)).toBe(0);
  await expect(latest).toBeVisible();
  await expect(fade).toHaveCSS("background-image", /linear-gradient/);
  await expect.poll(fadeHeight).toBeGreaterThan(0);
  const fullHeight = await fadeHeight();
  const lineHeight = await page.locator("#events .markdown").first().evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
  expect(fullHeight).toBeGreaterThan(lineHeight * 2);
  await expect(latest).not.toContainText("New messages");
  await control(request, "events", { type: "assistant.message", prefix: "New while reading" });
  await expect(latest).toContainText("New messages");
  await expect(latest).toHaveCSS("border-top-width", "1px");
  await expect(latest).toHaveCSS("border-radius", "999px");
  await expect(latest).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(latest).not.toHaveCSS("box-shadow", "none");
  await expect(page.locator(".event.user.user-anchor-active")).toContainText("User request 0000");
  const [button, conversation, rail] = await Promise.all([latest.boundingBox(),
    page.locator("#conversation-view").boundingBox(), page.locator("#user-message-rail").boundingBox()]);
  const edge = await fade.boundingBox();
  const composer = await page.locator("#message-form").boundingBox();
  expect(edge.y + edge.height).toBeCloseTo(composer.y, 1);
  expect(conversation.y + conversation.height).toBeCloseTo(composer.y, 1);
  expect(Math.abs(button.x + button.width / 2 - conversation.x - conversation.width / 2)).toBeLessThan(1);
  expect(button.x + button.width).toBeLessThan(rail.x);
  await page.screenshot({ path: info.outputPath("latest-cue.png"), animations: "disabled" });
  await openRange(page, .65);
  await expect(page.locator("#user-message-markers .message-marker").first()).toBeVisible();
  if (width === 390) {
    const hit = await latest.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest(".message-marker")?.dataset.userOrdinal;
    });
    expect(Number(hit)).toBeGreaterThan(1);
    await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    await expect(page.locator(".event.user.user-anchor-active")).toContainText(`User request ${String(Number(hit) - 1).padStart(4, "0")}`);
  } else await page.locator("#user-index-close").click();
  await expect(latest).toContainText("New messages");
  await latest.click();
  await expect(latest).toHaveCount(0);
  await expect.poll(fadeHeight).toBe(0);
  await expect(page.locator("#events")).toContainText("New while reading");
  await expect(page.locator("#events")).toBeFocused();
  let partialHeight = 0;
  for (const distance of [2, 24, 80]) {
    await page.locator("#events").evaluate((element, distance) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -distance, bubbles: true, cancelable: true }));
      element.scrollTop = -distance;
    }, distance);
    await expect(latest).toHaveCount(0);
    if (distance === 80) await expect.poll(fadeHeight).toBe(fullHeight);
    else {
      await expect.poll(fadeHeight).toBeGreaterThan(partialHeight);
      partialHeight = await fadeHeight();
      expect(partialHeight).toBeLessThan(fullHeight / 2);
    }
  }
  await page.screenshot({ path: info.outputPath("near-bottom.png"), animations: "disabled" });
  await page.locator("#events").evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -450, bubbles: true, cancelable: true }));
    element.scrollTop -= 450;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect(latest).toBeVisible();
  await expect(latest).not.toContainText("New messages");
  await page.screenshot({ path: info.outputPath("latest-cue-icon.png"), animations: "disabled" });
  const viewport = page.locator("#events");
  await control(request, "events", { type: "assistant.message", prefix: "Unread while away" });
  await expect(latest).toContainText("New messages");
  for (const top of [-24, 0]) {
    await viewport.evaluate(async (element, { top, touch }) => {
      if (touch) {
        const point = y => new Touch({ identifier: 1, target: element, clientX: 140, clientY: y });
        element.dispatchEvent(new TouchEvent("touchstart", { touches: [point(420)] }));
        element.dispatchEvent(new TouchEvent("touchmove", { touches: [point(240)] }));
        element.dispatchEvent(new TouchEvent("touchend", { touches: [] }));
      } else element.dispatchEvent(new WheelEvent("wheel", { deltaY: 300 }));
      element.scrollTop = top;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, { top, touch: width === 390 });
    expect(await viewport.evaluate(element => element.scrollTop)).toBe(top);
    await expect(latest).toHaveCount(0);
    await expect.poll(fadeHeight).toBe(top === 0 ? 0 : partialHeight);
    await control(request, "events", { type: "assistant.message", prefix: `Following again ${top}` });
    await expect(viewport.getByText(`Following again ${top} 0`, { exact: true })).toBeInViewport();
    await expect.poll(() => viewport.evaluate(el => Math.abs(el.scrollTop))).toBeLessThanOrEqual(1);
  }
  if (width === 390) await page.locator("#conversation-nav-toggle").click();
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(latest).toHaveCount(0);
});

for (const width of [1440, 390]) test(`large conversation navigation is bounded, searchable and exact at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const reads = [];
  page.on("request", request => {
    if (/\/(?:user-overview|user-window|user-messages)\?/.test(request.url()) || request.url().includes("/user-overview")) reads.push(request.url());
  });
  await login(page, request);
  await expectFixedMarkers(page);
  expect(await page.locator(".overview-marker").count()).toBeLessThanOrEqual(48);
  expect(reads.filter(url => url.includes("/user-messages?before="))).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("overview-rail.png"), animations: "disabled" });
  const heading = await page.locator(".conversation-heading h1").boundingBox();
  await openRange(page);
  await expect(page.locator("#user-index-panel")).toBeInViewport({ ratio: 1 });
  const search = page.getByRole("searchbox", { name: "Find a question", exact: true });
  await expect(search).toBeFocused();
  await search.fill("User request 0420");
  const match = page.getByRole("button", { name: /Jump to user message: User request 0420/ });
  await expect(match).toBeVisible();
  await expect(page.locator(".navigation-summary")).toHaveText("1 result");
  await search.fill("");
  expect(await search.evaluate(input => {
    input.value = "User request 0420";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return document.querySelector(".navigation-summary").textContent;
  })).toBe("1 result");
  expect((await page.locator("#user-index-panel").boundingBox()).height).toBeLessThan(300);
  expect(await page.locator(".message-marker").count()).toBeLessThanOrEqual(60);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator("#events").evaluate(element => element.scrollLeft)).toBe(0);
  expect((await page.locator(".conversation-heading h1").boundingBox()).x).toBe(heading.x);
  await page.screenshot({ path: info.outputPath("precise-message-search.png"), animations: "disabled" });
  await match.click();
  await expect(page.locator(".event.user.user-anchor-active")).toContainText("User request 0420");
  await expect(page.locator("#user-index-panel")).toBeHidden();
  await openUserIndex(page);
  await expect(page.locator('.message-marker[aria-current="location"]')).toContainText("User request 0420");
  await page.locator("#user-index-close").click();
  await expect(page.locator(".overview-track,.navigation-action")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("simplified-overview.png"), animations: "disabled" });
  await page.locator("#events").press("End");
  await expect(page.locator("#events")).toContainText("Response 1499");
});

for (const width of [1440, 390]) test(`overview resizes by skipping markers instead of squeezing their spacing at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request, 100);
  await expectFixedMarkers(page);
  const expandedCount = await page.locator(".overview-marker").count();
  await page.setViewportSize({ width, height: 480 });
  await expectFixedMarkers(page);
  expect(await page.locator(".overview-marker").count()).toBeLessThan(expandedCount);
  const markers = page.locator(".overview-marker");
  await expect(markers.first()).toHaveAttribute("data-start", "1");
  await expect(markers.last()).toHaveAttribute("data-start", "100");
  const ordinals = await markers.evaluateAll(nodes => nodes.map(node => Number(node.dataset.start)));
  for (let index = 2; index < ordinals.length - 1; index++) expect(ordinals[index] - ordinals[index - 1]).toBe(ordinals[1] - ordinals[0]);
  const middle = markers.nth(Math.floor(ordinals.length / 2)), ordinal = Number(await middle.getAttribute("data-start"));
  const box = await middle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator("#user-overview")).toHaveAttribute("aria-valuenow", String(ordinal));
  await expect(page.locator("#user-message-preview")).toContainText(`User request ${String(ordinal - 1).padStart(4, "0")}`);
  await page.setViewportSize({ width, height: 900 });
  await expectFixedMarkers(page);
  await expect(markers).toHaveCount(expandedCount);
});

for (const firstFailure of [false, true]) test(`dragging keeps one index request in flight and reads only the final target, stale failure=${firstFailure}`, async ({ page, request }, info) => {
  await login(page, request);
  let release, windowReads = 0;
  const bodyReads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("after")) bodyReads.push(url);
  });
  await page.route("**/user-window?**", async route => {
    windowReads++;
    const response = await route.fetch();
    const first = windowReads === 1;
    if (first) await new Promise(resolve => { release = resolve; });
    if (first && firstFailure) await route.fulfill({ status: 503, json: { error: "Stale preview failed" } });
    else await route.fulfill({ response });
  });
  const box = await page.locator("#user-overview").boundingBox();
  try {
    await page.evaluate(() => {
      window.__navigationFrames = []; window.__captureNavigationFrames = true;
      let previous = performance.now();
      const sample = now => {
        if (!window.__captureNavigationFrames) return;
        if (window.__navigationFrames.length < 600) window.__navigationFrames.push(now - previous);
        previous = now;
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.mouse.move(box.x + 15, box.y + box.height * .25);
    await page.mouse.down();
    await page.mouse.move(box.x + 15, box.y + box.height * .3, { steps: 4 });
    await expect.poll(() => typeof release).toBe("function");
    await page.mouse.move(box.x + 15, box.y + box.height * .75, { steps: 30 });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const target = Number(await page.locator("#user-overview").getAttribute("aria-valuenow"));
    expect(bodyReads).toHaveLength(0);
    expect(windowReads).toBe(1);
    await page.mouse.up();
    expect(bodyReads).toHaveLength(0);
    const frames = await page.evaluate(() => { window.__captureNavigationFrames = false; return window.__navigationFrames.sort((a, b) => a - b); });
    release(); release = undefined;
    await expect(page.locator(".event.user.user-anchor-active")).toContainText(`User request ${String(target - 1).padStart(4, "0")}`);
    expect(windowReads).toBeLessThanOrEqual(2);
    expect(bodyReads).toHaveLength(1);
    const metrics = {
      userMessages: 1500, overviewNodes: await page.locator(".overview-marker").count(),
      windowRequests: windowReads, bodyRequestsDuringDrag: 0,
      frameP95Ms: frames[Math.floor(frames.length * .95)] ?? 0,
    };
    expect(metrics.frameP95Ms).toBeLessThan(100);
    await writeFile(info.outputPath("navigation-performance.json"), JSON.stringify(metrics, null, 2));
  } finally { release?.(); await page.mouse.up(); }
});

test("new questions do not move the overview under a held pointer", async ({ page, request }) => {
  await login(page, request, 100);
  const track = page.locator("#user-overview"), box = await track.boundingBox();
  await page.mouse.move(box.x + 15, box.y + box.height * .4);
  await page.mouse.down();
  const positions = await page.locator(".overview-marker").evaluateAll(nodes => nodes.map(node => node.style.top));
  let reads = 0;
  page.on("request", request => { if (request.url().includes("/user-overview")) reads++; });
  const updated = page.waitForResponse(response => response.url().includes("/user-overview"));
  await control(request, "events", { type: "user.message", prefix: "New while dragging" });
  await expect(page.locator("#events")).toContainText("New while dragging");
  await (await updated).finished();
  // Hold through two live overview refresh intervals. The deferred result covers the new question.
  await page.waitForTimeout(260);
  expect(reads).toBe(1);
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "100");
  expect(await page.locator(".overview-marker").evaluateAll(nodes => nodes.map(node => node.style.top))).toEqual(positions);
  await track.dispatchEvent("pointercancel", { pointerId: 1 });
  await page.mouse.up();
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "101");
});

test("late navigation metadata cannot retarget another session", async ({ page, request }) => {
  await login(page, request);
  let release;
  await page.route("**/user-window?**", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });

  try {
    await openRange(page);
    await expect.poll(() => typeof release).toBe("function");
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    release(); release = undefined;
    await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
    await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "0");
    await expect(page.locator("#user-index-panel")).toBeHidden();
    await expect(page.locator("#user-message-preview")).toBeHidden();
  } finally { release?.(); }
});

test.describe("touch overview navigation", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("message pins scroll in one row without opening the sidebar or moving history", async ({ page, request }, info) => {
    await login(page, request, 10);
    const pins = page.getByRole("group", { name: "Pinned messages" });
    const initial = await page.locator("#events").boundingBox();
    for (const text of ["User request 0009", "Response 0009", "User request 0008"]) {
      const content = page.locator("#events :is(.event-content, .markdown)").filter({ hasText: text });
      await content.scrollIntoViewIfNeeded();
      await content.tap();
      await content.tap();
      await page.getByRole("menuitem", { name: "Pin message", exact: true }).tap();
      await expect(pins).toContainText(text);
    }
    const box = await pins.boundingBox();
    expect(box.height).toBeLessThanOrEqual(44);
    expect(await page.locator("#events").boundingBox()).toEqual(initial);
    const top = await page.locator("#events").evaluate(el => el.scrollTop);
    const cdp = await page.context().newCDPSession(page);
    async function swipe(from, to) {
      const point = x => [{ x, y: box.y + box.height / 2 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(from) });
      for (let step = 1; step <= 8; step++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(from + (to - from) * step / 8) });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    try {
      await swipe(345, 25);
      await expect.poll(() => pins.evaluate(el => el.scrollLeft)).toBeGreaterThan(180);
      await page.screenshot({ path: info.outputPath("message-pins-touch.png"), fullPage: true });
      await swipe(18, 350);
      await expect.poll(() => pins.evaluate(el => el.scrollLeft)).toBeLessThan(100);
      await expect(page.locator("#session-panel")).toBeHidden();
      expect(await page.locator("#events").evaluate(el => el.scrollTop)).toBeCloseTo(top, 0);
      await pins.getByRole("button", { name: /^Unpin message: User request 0008/ }).tap();
      await expect(pins).not.toContainText("User request 0008");
    } finally { await cdp.detach(); }
  });
  test("a captured touch drag previews without scrolling the page and commits one exact target", async ({ page, request }, info) => {
    await login(page, request, 300);
    const track = page.locator("#user-overview"), box = await track.boundingBox();
    const tickOpacity = () => track.locator(".overview-marker").first().evaluate(el => Number(getComputedStyle(el).opacity));
    const resting = await tickOpacity();
    expect(resting).toBeLessThan(.25);
    const original = await page.locator("#events").evaluate(element => element.scrollTop);
    const cdp = await page.context().newCDPSession(page);
    let jumps = 0;
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/events") && url.searchParams.has("after")) jumps++;
    });
    try {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 15, y: box.y + box.height * .2 }] });
      for (let step = 1; step <= 8; step++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x + 15, y: box.y + box.height * (.2 + step * .0625) }] });
      }
      await page.evaluate(() => new Promise(requestAnimationFrame));
      const ordinal = Number(await track.getAttribute("aria-valuenow"));
      expect(jumps).toBe(0);
      expect(await page.evaluate(() => scrollY)).toBe(0);
      expect(await page.locator("#events").evaluate(element => element.scrollTop)).toBe(original);
      await expect.poll(tickOpacity).toBeGreaterThan(resting);
      await page.screenshot({ path: info.outputPath("touch-overview-preview.png"), animations: "disabled" });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(page.locator(".event.user.user-anchor-active")).toContainText(`User request ${String(ordinal - 1).padStart(4, "0")}`);
      expect(jumps).toBe(1);
    } finally { await cdp.detach(); }
  });
});
