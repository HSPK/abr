import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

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
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText(expected);
}
async function select(page, id) {
  const card = page.locator(`.session-card[data-session-id="${id}"]`);
  if (!await card.isVisible() || await card.evaluate(element => Boolean(element.closest("[inert]")))) await page.locator("#sessions-tab").click();
  await card.click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("authenticated new tabs initialize both inventory searches empty and preserve real queries on refresh", async ({ page, context }) => {
  await login(page);
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.locator("#app")).toBeVisible();
  await expect(other.locator("#session-search")).toHaveValue("");
  await expect(other.locator(".session-card")).toHaveCount(3);
  await other.locator("#machines-tab").click();
  await expect(other.locator("#machine-search")).toHaveValue("");
  await expect(other.locator(".machine-row")).toHaveCount(2);
  await other.locator("#machine-search").fill("undefined");
  await other.reload();
  await expect(other.locator("#machine-search")).toHaveValue("undefined");
  await other.locator("#sessions-tab").click();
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
  if (width === 390) await page.locator("#sessions-tab").click();
  await page.locator('.project-group[data-project="/workspace/docs"] .project-toggle').click();
  if (width === 390) await page.locator("#sessions-tab").click();
  await page.locator("#message").fill("Newest input before immediate refresh");
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("Newest input before immediate refresh");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  if (width === 390) await page.locator("#sessions-tab").click();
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
  await page.locator("#sessions-tab").click();
  await page.reload();
  await expect(page.locator("#session-panel")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Keep size and view.");
  await expect(page.locator("#composer-resize")).toHaveAttribute("aria-valuenow", composer);
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#sidebar-resize")).toHaveAttribute("aria-valuenow", sidebar);
  await page.locator("#filter-toggle").click();
  await page.locator("#session-search").fill("Payments");
  await page.reload();
  await expect(page.locator("#registry-options")).toBeVisible();
  await expect(page.locator("#session-search")).toHaveValue("Payments");
  await page.locator("#machines-tab").click();
  await page.locator("#machine-search").fill("dev-workstation");
  await page.reload();
  await expect(page.locator("#machines-tab")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#machine-search")).toHaveValue("dev-workstation");
  await page.screenshot({ path: info.outputPath("restored-panels.png"), animations: "disabled" });
  await page.locator("#sessions-tab").click();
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
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  expect(await page.evaluate(key => sessionStorage.getItem(key), key)).toBeNull();
  await page.evaluate(({ key, old }) => sessionStorage.setItem(key, old), { key, old });
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await select(page, PAYMENTS);
  await expect(page.locator("#message")).toHaveValue("");
  expect(await page.evaluate(key => sessionStorage.getItem(key) ?? "", key)).not.toContain("Private saved draft");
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

test("the stop ring shrinks without shrinking its pointer target", async ({ page }, info) => {
  await login(page);
  const shape = await page.locator("#interrupt").evaluate(element => ({
    hit: element.getBoundingClientRect().width, circle: parseFloat(getComputedStyle(element, "::before").width),
    border: getComputedStyle(element, "::before").borderTopWidth,
  }));
  expect(shape).toEqual({ hit: 34, circle: 28, border: "1px" });
  await page.screenshot({ path: info.outputPath("smaller-stop-ring.png"), animations: "disabled" });
});

test("refresh restores an older reading anchor without saving conversation bodies", async ({ page, request }) => {
  await control(request, "reset", { smoothHistory: 250 });
  await login(page, "Response 0249");
  const events = page.locator("#events");
  const oldest = Number(await events.getAttribute("data-oldest-sequence"));
  await events.evaluate(element => { element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 })); element.scrollTop = -element.scrollHeight; });
  await expect.poll(async () => Number(await events.getAttribute("data-oldest-sequence"))).toBeLessThan(oldest);
  await expect(events).toHaveAttribute("aria-busy", "false");
  await events.evaluate(element => { element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 })); element.scrollTop = 1000 - (element.scrollHeight - element.clientHeight); });
  await expect(events).not.toContainText("Response 0249");
  const anchor = await events.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const node = [...element.querySelectorAll(".event[data-sequence]")].find(item => item.getBoundingClientRect().bottom > top + 2);
    return { sequence: node.dataset.sequence, offset: node.querySelector(":scope > .event-content, :scope > .markdown").getBoundingClientRect().top - top };
  });
  await page.reload();
  const restored = page.locator(`.event[data-sequence="${anchor.sequence}"]`);
  await expect(restored).toBeVisible();
  await expect.poll(() => restored.evaluate((element, offset) =>
    Math.abs(element.querySelector(":scope > .event-content, :scope > .markdown").getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top - offset), anchor.offset)).toBeLessThan(2);
  expect(await page.evaluate(key => sessionStorage.getItem(key), key)).not.toContain("Public explanation.");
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
  await page.locator("#sessions-tab").click();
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
