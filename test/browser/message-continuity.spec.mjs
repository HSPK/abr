import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function open(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
const message = (page, text) => page.locator(".event.user").filter({ hasText: text });
async function send(page, request, text, count = 1) {
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  await expect(message(page, text)).toHaveCount(1);
  let command;
  await expect.poll(async () => {
    const data = await control(request, "commands");
    command = data.commands.at(-1);
    return data.commands.length;
  }).toBe(count);
  return command;
}
async function watch(page, texts) {
  await page.evaluate(texts => {
    const events = document.getElementById("events");
    const sample = () => texts.map(text => [...events.querySelectorAll(".event.user")].filter(node => node.textContent.includes(text)).length);
    window.__continuity = [sample()];
    window.__continuityObserver = new MutationObserver(() => window.__continuity.push(sample()));
    window.__continuityObserver.observe(events, { childList: true, subtree: true, characterData: true });
  }, texts);
}
async function stable(page, texts) {
  for (const text of texts) await expect(message(page, text)).toHaveCount(1);
  expect(await page.evaluate(() => window.__continuity.filter(sample => sample.some(count => count !== 1)))).toEqual([]);
}
async function frames(page, count = 30) {
  await page.evaluate(count => new Promise(resolve => {
    const frame = () => --count > 0 ? requestAnimationFrame(frame) : resolve();
    requestAnimationFrame(frame);
  }), count);
}

test.beforeEach(async ({ request }) => { await control(request, "reset", { deferCommands: true }); });
test.afterEach(async ({ page }) => { await page.evaluate(() => window.__continuityObserver?.disconnect()); });

for (const width of [1440, 390]) test(`a second sent message stays visible behind delayed hydration at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await open(page);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  const texts = ["First outgoing message awaiting full identity", "Second outgoing message already confirmed"];
  const first = await send(page, request, texts[0]), second = await send(page, request, texts[1], 2);
  await control(request, "command-result", { commandId: first.id, status: "accepted", messageId: "first-native" });
  await control(request, "command-result", { commandId: second.id, status: "accepted", messageId: "second-native" });
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(2);
  await watch(page, texts);
  let release, entered = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), body = await response.json();
    for (const item of body.events?.events ?? []) if (item.event.data.messageId === "first-native") {
      delete item.event.data.messageId;
      item.event.data.content = "First outgoing";
      item.event.data.contentTruncated = true;
      item.event.data.fullContentLength = texts[0].length;
    }
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/sessions/**/events/*", async route => {
    const response = await route.fetch(), body = await response.json();
    if (body.event?.data.messageId === "first-native") { entered = true; await gate; }
    await route.fulfill({ response });
  });
  try {
    await control(request, "events", { type: "user.message", data: { content: texts[0], messageId: "first-native" } });
    await expect.poll(() => entered).toBe(true);
    await control(request, "events", { type: "user.message", data: { content: texts[1], messageId: "second-native" } });
    await expect(page.locator(".overview-marker")).toHaveCount(3);
    await stable(page, texts);
    release();
    await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
    await stable(page, texts);
    expect((await control(request, "commands")).commands).toHaveLength(2);
  } finally { release(); }
});

for (const width of [1440, 390]) test(`scrolling slightly after sending does not remove the message on receipt at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 700 });
  await control(request, "reset", { deferCommands: true, smoothHistory: 8 });
  await open(page);
  await expect(page.locator("#events")).toContainText("Response 0007");
  const text = "Keep this submitted message while I read nearby";
  const command = await send(page, request, text);
  await frames(page);
  await watch(page, [text]);
  await page.locator("#events").evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -36 }));
    element.scrollTop -= 36;
  });
  await frames(page);
  await expect(message(page, text)).toBeInViewport();
  await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "scrolled-native" });
  await expect(message(page, text).locator(".local-message-status")).toHaveCount(0);
  await stable(page, [text]);
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "scrolled-native" } });
  await expect(page.locator(".overview-marker")).toHaveCount(9);
  await stable(page, [text]);
  await page.locator("#events").evaluate(element => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
    element.scrollTop = 0;
  });
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
  await stable(page, [text]);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("an old reply read finishing after submission cannot replace the new outgoing view", async ({ page, request }) => {
  const data = await control(request, "reply-recovery", { trailing: 3000 });
  const replyId = data.sessions.find(session => session.id === PAYMENTS).lastResponse.id;
  let release, entered = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(`**/events/${replyId}*`, async route => {
    const response = await route.fetch();
    entered = true;
    await gate;
    await route.fulfill({ response });
  });
  try {
    await open(page);
    await expect.poll(() => entered).toBe(true);
    const text = "New input must survive the old reply finishing";
    await send(page, request, text);
    const outgoing = message(page, text);
    await expect(outgoing).toBeInViewport();
    const before = await outgoing.boundingBox();
    await watch(page, [text]);
    release();
    await expect(page.locator("#events")).toContainText("Recovered worktree reply end.");
    await frames(page, 60);
    await stable(page, [text]);
    await expect(outgoing).toBeInViewport();
    expect(Math.abs((await outgoing.boundingBox()).y - before.y)).toBeLessThan(2);
    expect(await outgoing.evaluate(node => [...document.querySelectorAll("#events .event.assistant")].some(reply =>
      reply.textContent.includes("Recovered worktree reply end.") && Boolean(reply.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)))).toBe(true);
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release(); }
});

for (const receiptFirst of [false, true]) test(`reconnecting the same native session preserves submitted messages, receipt first=${receiptFirst}`, async ({ page, request }) => {
  await open(page);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  const text = "Keep my message across the extension reconnect";
  const command = await send(page, request, text);
  const receipt = () => control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "reconnected-native" });
  if (receiptFirst) {
    await receipt();
    await expect(page.locator(".local-message-status")).toHaveCount(0);
  }
  await watch(page, [text]);
  await control(request, "session", { id: PAYMENTS, patch: { generation: "reconnected-extension", title: "Reconnected session" } });
  await expect(page.locator(".conversation-heading h1")).toHaveText("Reconnected session");
  await frames(page);
  await stable(page, [text]);
  if (!receiptFirst) await receipt();
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "reconnected-native" } });
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
  await stable(page, [text]);
  expect((await control(request, "commands")).commands).toEqual([command]);
});
