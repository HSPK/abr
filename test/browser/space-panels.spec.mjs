import { test, expect } from "@playwright/test";
import { PAYMENTS, DOCS } from "./fixtures.mjs";
import { control, login, openSessionSpace, pin as panel } from "./spaces.mjs";

async function open(page, ids) {
  await login(page);
  await openSessionSpace(page, ids);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("focusing a session pin reads only that session and keeps subsequent focused replies read", async ({ page, request }) => {
  await open(page);
  const complete = (id, reply) => control(request, "session", { id, patch: { activity: "idle", lastResponse: { id: reply, completed: true } } });
  const dot = id => panel(page, id).locator(".session-indicator");
  await complete(PAYMENTS, "payment-one");
  await complete(DOCS, "docs-one");
  await expect(dot(PAYMENTS)).toHaveAttribute("data-state", "unread");
  await expect(dot(DOCS)).toHaveAttribute("data-state", "unread");
  const log = panel(page).getByRole("log");
  await expect(log).toHaveCSS("cursor", "auto");
  await panel(page).locator(".space-card-title").press("Shift+Tab");
  const grip = panel(page).getByRole("button", { name: "Select Payments API" });
  await expect(grip).toBeFocused();
  expect(await grip.evaluate(el => el.matches(":focus-visible"))).toBe(true);
  await expect(grip).toHaveCSS("outline-style", "none");
  await expect(grip).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(dot(PAYMENTS)).toHaveAttribute("data-state", "idle");
  await complete(PAYMENTS, "payment-two");
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.readResponses)).toContainEqual([PAYMENTS, "payment-two"]);
  await expect(dot(DOCS)).toHaveAttribute("data-state", "unread");
  await expect(page.locator("#spaces-tab")).toHaveAttribute("aria-selected", "true");
});

test("independently positioned session pins keep their geometry on live timeline updates", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await expect(panel(page).getByRole("log")).toContainText("Retry strategy");
  await expect(panel(page, DOCS).getByRole("log")).toContainText("Documentation build is complete");
  await expect(page.locator("#spaces-page .icon-grip")).toHaveCount(0);
  const head = panel(page).locator(".space-node-head");
  const dot = await head.locator(".session-indicator").boundingBox(), title = await head.locator(".space-card-title").boundingBox();
  expect(dot.x + dot.width).toBeLessThan(title.x);
  expect(Math.abs(dot.y + dot.height / 2 - title.y - title.height / 2)).toBeLessThan(1);
  await expect(head.getByRole("button", { name: "Select Payments API" })).toHaveAccessibleDescription(/\S/);
  for (const name of ["Open session", "Collapse conversation"]) {
    const action = head.getByRole("button", { name, exact: true });
    await expect(action).toHaveText("");
    await expect(action.locator("svg")).toBeVisible();
  }
  const boxes = await page.locator("[data-space-node]").evaluateAll(items => items.map(item => {
    const { x, y, width, height } = item.getBoundingClientRect();
    return { x, y, width, height };
  }));
  expect(boxes).toHaveLength(2);
  expect(boxes[1].x).toBeGreaterThan(boxes[0].x + boxes[0].width);
  await panel(page).evaluate(element => { element.dataset.stable = "original"; });
  await control(request, "events", { id: PAYMENTS, prefix: "Live content stays inside its panel" });
  await expect(panel(page).getByRole("log")).toContainText("Live content stays inside its panel");
  await expect(panel(page)).toHaveAttribute("data-stable", "original");
  const current = await panel(page).boundingBox();
  expect(current).toEqual(boxes.find(box => box.x === current.x));
  await page.screenshot({ path: info.outputPath("workspace-desktop.png"), animations: "disabled" });
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const width of [1440, 320]) test(`pending input uses a bounded region and expands without losing drafts or resizing panels at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await open(page, [PAYMENTS]);
  const card = panel(page), log = card.getByRole("log");
  await card.scrollIntoViewIfNeeded();
  await expect(log).toContainText("Retry strategy");
  const head = card.locator(".space-node-head");
  const [title, machine, controls] = await Promise.all([".space-card-title", ".space-session-machine", ".space-session-controls"]
    .map(selector => head.locator(selector).boundingBox()));
  expect(machine.x).toBeGreaterThan(title.x + title.width);
  expect(machine.x + machine.width).toBeLessThan(controls.x);
  for (const box of [machine, controls]) expect(Math.abs(box.y + box.height / 2 - title.y - title.height / 2)).toBeLessThan(1);
  const input = card.getByRole("textbox", { name: "Message Payments API", exact: true });
  await input.fill("Keep ordinary draft");
  const before = await card.boundingBox();
  const question = { requestId: "workspace-question", fingerprint: "a".repeat(64), kind: "question",
    title: "Choose an approach", message: "Review the plan, then answer here.", choices: ["Keep existing", "Replace"],
    allowFreeform: true, canRespond: true };
  await control(request, "interactions", { id: PAYMENTS, requests: [question] });
  const form = card.getByTestId("interaction-panel");
  await expect(form).toContainText(question.message);
  expect((await card.boundingBox()).height).toBe(before.height);
  const choice = form.getByRole("radio", { name: "Keep existing", exact: true });
  if (width > 320) await choice.check();
  await form.getByRole("button", { name: "Expand pending input", exact: true }).click();
  await expect(card.locator(".session-conversation")).toHaveAttribute("data-input-expanded", "true");
  await expect(log).toBeHidden();
  if (width === 320) await choice.check();
  await expect(choice).toBeChecked();
  await expect(input).toHaveValue("Keep ordinary draft");
  const bounds = await form.boundingBox(), composer = await card.locator(".panel-composer").boundingBox(), outer = await card.boundingBox();
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(composer.y + 1);
  expect(composer.y + composer.height).toBeLessThanOrEqual(outer.y + outer.height);
  expect(outer.height).toBe(before.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`workspace-input-${width}.png`), animations: "disabled" });
  await form.getByRole("button", { name: "Restore conversation history", exact: true }).click();
  await expect(log).toBeVisible();
  await expect(form.getByRole("radio", { name: "Keep existing", exact: true })).toBeChecked();
  await form.getByRole("button", { name: "Send response", exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(log).toBeVisible();
  await expect(input).toHaveValue("Keep ordinary draft");
  expect((await card.boundingBox()).height).toBe(before.height);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "respond", sessionId: PAYMENTS, generation: "generation-1",
    requestFingerprint: question.fingerprint, response: { action: "answer", answer: "Keep existing", wasFreeform: false } });
});

test.describe("touch canvas", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  const point = (id, x, y) => ({ id, x: Math.round(x), y: Math.round(y) });
  const shifted = (p, x, y) => point(p.id, p.x + x, p.y + y);
  const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  async function fixture(page) {
    await login(page);
    const id = await openSessionSpace(page, [PAYMENTS], { collapsed: true });
    const writes = [];
    page.on("request", r => {
      if (r.method() === "POST" && new URL(r.url()).pathname === `/api/spaces/${id}/operations`) writes.push(r.postDataJSON());
    });
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, ...touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    return { card: panel(page), writes, touch, cdp };
  }

  test("a second finger over a card control converts a drag into anchored pinch and pan without saving", async ({ page }) => {
    const { card, writes, touch, cdp } = await fixture(page);
    const expand = card.getByRole("button", { name: "Expand conversation", exact: true });
    const original = await card.boundingBox(), grip = await card.locator(".space-node-pick").boundingBox();
    const start = point(1, grip.x + grip.width * .62, grip.y + grip.height / 2);
    try {
      await touch("touchStart", start);
      const a = shifted(start, 22, 9);
      await touch("touchMove", a);
      await expect.poll(async () => (await card.boundingBox()).x - original.x).toBeCloseTo(22, 0);
      const control = await expand.boundingBox(), b = point(2, control.x + control.width / 2, control.y + control.height / 2);
      await touch("touchStart", a, b);
      await expect.poll(async () => (await card.boundingBox()).x).toBeCloseTo(original.x, 0);
      const anchor = midpoint(a, b);
      const spread = p => point(p.id, anchor.x + (p.x - anchor.x) * 1.3, anchor.y + (p.y - anchor.y) * 1.3);
      const left = spread(a), right = spread(b);
      await touch("touchMove", left, right);
      const ratio = Math.hypot(left.x - right.x, left.y - right.y) / Math.hypot(a.x - b.x, a.y - b.y);
      await expect.poll(async () => (await card.boundingBox()).width / original.width).toBeCloseTo(ratio, 2);
      await touch("touchMove", shifted(left, 12, 24), shifted(right, 12, 24));
      await touch("touchEnd");
      const final = await card.boundingBox(), destination = midpoint(shifted(left, 12, 24), shifted(right, 12, 24));
      for (const axis of ["x", "y"]) {
        expect(Math.abs(final[axis] - (destination[axis] + (original[axis] - anchor[axis]) * ratio))).toBeLessThan(1);
      }
      expect(final.width / original.width).toBeCloseTo(ratio, 2);
      expect(writes).toEqual([]);
      await expect(page.getByRole("menu")).toHaveCount(0);
      await page.getByRole("button", { name: "Fit canvas", exact: true }).tap();
      await expand.tap();
      await expect(card.getByRole("log")).toContainText("Retry strategy");
      expect(writes).toHaveLength(1);
    } finally { await cdp.detach(); }
  });

  test("cancelling a card drag rolls back its preview and releases the next single-finger drag", async ({ page }) => {
    const { card, writes, touch, cdp } = await fixture(page);
    const original = await card.boundingBox(), grip = await card.locator(".space-node-pick").boundingBox();
    const start = point(1, grip.x + grip.width / 2, grip.y + grip.height / 2);
    try {
      await touch("touchStart", start);
      await touch("touchMove", shifted(start, 30, 20));
      await expect.poll(async () => (await card.boundingBox()).x - original.x).toBeCloseTo(30, 0);
      await touch("touchCancel");
      await expect.poll(async () => (await card.boundingBox()).x).toBeCloseTo(original.x, 0);
      expect(writes).toEqual([]);
      await touch("touchStart", start);
      await touch("touchMove", shifted(start, 16, -24));
      await touch("touchEnd");
      await expect.poll(() => writes.length).toBe(1);
      const final = await card.boundingBox();
      expect(Math.abs(final.x - original.x - 16)).toBeLessThan(1);
      expect(Math.abs(final.y - original.y + 24)).toBeLessThan(1);
    } finally { await cdp.detach(); }
  });
});
