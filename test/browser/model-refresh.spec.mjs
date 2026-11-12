import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const reply = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(reply.ok()).toBe(true); return reply.json();
}
async function login(page) {
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
async function models(request, id, rows) {
  await control(request, "inspection", { id, snapshot: { kind: "models", rows, total: rows.length, truncated: false } });
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });
for (const width of [1440, 390, 320]) test(`missing catalogs load on opening and refresh without manual IDs at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await models(request, PAYMENTS, [{ id: "fresh-model", name: "Fresh model", supportedReasoningEfforts: ["low", "high"] }]);
  await login(page); await page.locator("#message").fill("Preserve draft");
  let release, entered = false;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/inspect?**", async route => {
    if (new URL(route.request().url()).searchParams.get("kind") !== "models") return route.continue();
    if (!entered) { entered = true; await held; }
    await route.continue();
  });
  try {
    await page.locator("#model-settings").click();
    await expect.poll(() => entered).toBe(true);
    await expect(page.locator("#model-id")).toHaveCount(0);
    await expect(page.locator("#composer-details")).toContainText("Loading models");
    await expect(page.getByRole("button", { name: "Use model", exact: true })).toBeDisabled();
    release();
    await page.getByRole("button", { name: "Fresh model", exact: true }).click();
    await page.getByRole("radio", { name: "high", exact: true }).check();
    await models(request, PAYMENTS, [{ id: "next-model", name: "Next model" }]);
    await page.getByRole("button", { name: "Refresh models", exact: true }).click();
    await expect(page.getByRole("button", { name: "Next model", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Fresh model", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Use model", exact: true })).toBeDisabled();
    await expect(page.locator("#message")).toHaveValue("Preserve draft");
    await page.screenshot({ path: info.outputPath("model-refresh.png"), animations: "disabled" });
    expect((await control(request, "commands")).commands).toHaveLength(0);
    await page.getByRole("button", { name: "Next model", exact: true }).click();
    await page.getByRole("button", { name: "Use model", exact: true }).click();
    await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
    expect((await control(request, "commands")).commands[0].text).toBe("/model next-model");
  } finally { release(); }
});
test("empty or failed catalogs stay explicit and manual refresh recovers", async ({ page, request }) => {
  await models(request, PAYMENTS, []); await login(page);
  await page.locator("#model-settings").click();
  await expect(page.locator("#composer-details")).toContainText("No models returned");
  await expect(page.locator("#model-id")).toHaveCount(0);
  await page.route("**/inspect?**", route => new URL(route.request().url()).searchParams.get("kind") === "models"
    ? route.fulfill({ status: 502, json: { error: "Unavailable" } }) : route.continue());
  await page.getByRole("button", { name: "Refresh models", exact: true }).click();
  await expect(page.locator("#composer-details")).toContainText("Could not load models");
  await expect(page.getByRole("button", { name: "Refresh models", exact: true })).toBeEnabled();
  await page.unroute("**/inspect?**");
  await models(request, PAYMENTS, [{ id: "recovered", name: "Recovered model" }]);
  await page.getByRole("button", { name: "Refresh models", exact: true }).click();
  await expect(page.getByRole("button", { name: "Recovered model", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await models(request, PAYMENTS, [{ id: "reopened", name: "Reopened model" }]);
  await page.locator("#model-settings").click();
  await expect(page.getByRole("button", { name: "Reopened model", exact: true })).toBeVisible();
});
test("late model reads cannot overwrite another session's list", async ({ page, request }) => {
  await models(request, PAYMENTS, [{ id: "stale", name: "Stale model" }]);
  await models(request, DOCS, [{ id: "docs", name: "Docs model" }]); await login(page);
  let release, entered = false;
  await page.route("**/inspect?**", async route => {
    const url = new URL(route.request().url());
    if (!url.pathname.includes("payments") || url.searchParams.get("kind") !== "models") return route.continue();
    entered = true; await new Promise(resolve => { release = resolve; }); await route.continue();
  });
  try {
    await page.locator("#model-settings").click(); await expect.poll(() => entered).toBe(true);
    await page.keyboard.press("Escape");
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await page.locator("#model-settings").click();
    await expect(page.getByRole("button", { name: "Docs model", exact: true })).toBeVisible();
    release(); release = undefined;
    await expect(page.getByRole("button", { name: "Stale model", exact: true })).toHaveCount(0);
  } finally { release?.(); }
});
test("old extensions show an update instruction instead of a Model ID input", async ({ page, request }) => {
  const data = await control(request, "commands"), session = data.sessions.find(session => session.id === PAYMENTS);
  await control(request, "session", { id: PAYMENTS, patch: { models: [], capabilities: { ...session.capabilities,
    inspection: session.capabilities.inspection.filter(kind => kind !== "models") } } });
  await login(page); await page.locator("#model-settings").click();
  await expect(page.locator("#composer-details")).toContainText("reload this session's extension");
  await expect(page.locator("#model-id")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Use model", exact: true })).toBeDisabled();
});
