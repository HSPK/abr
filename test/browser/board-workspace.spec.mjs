import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, expandBoardProjects } from "./fixtures.mjs";

const panel = (page, id = PAYMENTS) => page.locator(`.board-panel[data-session-id="${id}"]`);
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function open(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("project groups share a reading grid with quiet chrome and stable live geometry", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page);
  await expect(panel(page).getByRole("log")).toContainText("Retry strategy");
  await expect(panel(page, DOCS).getByRole("log")).toContainText("Documentation build is complete");
  const boxes = await page.locator(".board-panel").evaluateAll(items => items.map(item => {
    const { x, y, width, height } = item.getBoundingClientRect();
    return { x, y, width, height };
  }));
  expect(boxes).toHaveLength(3);
  expect(new Set(boxes.map(box => box.y)).size).toBe(1);
  expect(new Set(boxes.map(box => box.height)).size).toBe(1);
  expect(boxes.every(box => box.width >= 400)).toBe(true);
  for (let index = 1; index < boxes.length; index++) expect(boxes[index].x - boxes[index - 1].x - boxes[index - 1].width).toBeCloseTo(16, 0);
  await expect(page.locator(".board-layout-switch")).toHaveCount(0);
  await expect(panel(page).locator("header")).not.toContainText("Fixture model");
  await expect(panel(page).locator("header time")).toHaveCount(0);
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
  await open(page);
  const card = panel(page), log = card.getByRole("log");
  await card.scrollIntoViewIfNeeded();
  await expect(log).toContainText("Retry strategy");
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
  await form.getByRole("radio", { name: "Keep existing", exact: true }).check();
  await form.getByRole("button", { name: "Expand pending input", exact: true }).click();
  await expect(card.locator(".session-conversation")).toHaveAttribute("data-input-expanded", "true");
  await expect(log).toBeHidden();
  await expect(form.getByRole("radio", { name: "Keep existing", exact: true })).toBeChecked();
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
