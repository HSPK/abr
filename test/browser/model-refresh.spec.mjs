import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const reply = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(reply.ok()).toBe(true); return reply.json();
}
async function login(page) {
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
async function models(request, id, rows) {
  await control(request, "inspection", { id, snapshot: { kind: "models", rows, total: rows.length, truncated: false } });
}
async function reopen(page) {
  await page.keyboard.press("Escape");
  await expect(page.locator("#composer-details")).toHaveCount(0);
  await page.locator("#model-settings").click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("unchanged model settings cannot send a redundant model command", async ({ page, request }) => {
  await login(page);
  await page.locator("#model-settings").click();
  await expect(page.locator(".model-option[aria-pressed=true]")).toBeVisible();
  await expect(page.getByRole("button", { name: "Use model", exact: true })).toBeDisabled();
  await page.locator(".model-option[aria-pressed=true]").click();
  await expect(page.getByRole("button", { name: "Use model", exact: true })).toBeDisabled();
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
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
    await reopen(page);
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
test("opening with cached models keeps the picker interactive and stable until the new catalog arrives", async ({ page, request }) => {
  const rows = Array.from({ length: 12 }, (_, i) => ({
    id: i ? `model-${i}` : "gpt-fixture", name: `Model ${i}`, supportedReasoningEfforts: ["low", "high"],
    contextTiers: [{ id: "default", contextWindowTokens: 400000 }, { id: "long_context", contextWindowTokens: 1050000 }],
  }));
  await control(request, "session", { id: PAYMENTS, patch: { models: rows } });
  await models(request, PAYMENTS, [...rows, { id: "added", name: "Model added" }]);
  await login(page);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/inspect?**", async route => {
    if (new URL(route.request().url()).searchParams.get("kind") === "models") await gate;
    await route.continue();
  });
  try {
    await page.locator("#model-settings").click();
    const panel = page.locator("#composer-details"), list = panel.locator(".model-options");
    await expect(list).toHaveAttribute("aria-busy", "true");
    await expect(panel.getByRole("button", { name: "Refresh models" })).toHaveCount(0);
    await expect(panel.locator(".list-loading")).toHaveCount(0);
    const search = panel.getByRole("searchbox");
    await search.fill("Model");
    const row = panel.getByRole("button", { name: "Model 9", exact: true });
    await row.click();
    await panel.getByRole("radio", { name: "high", exact: true }).check();
    await panel.getByRole("radio", { name: "1.05M", exact: true }).check();
    await row.focus();
    const apply = panel.getByRole("button", { name: "Use model" });
    await expect(apply).toBeDisabled();
    const before = await panel.boundingBox(), scroll = await list.evaluate(el => el.scrollTop);
    expect(scroll).toBeGreaterThan(0);
    release();
    await expect(list).toHaveAttribute("aria-busy", "false");
    await expect(list).toContainText("Model added");
    await expect(row).toBeFocused();
    await expect(row).toHaveAttribute("aria-pressed", "true");
    await expect(search).toHaveValue("Model");
    await expect(panel.getByRole("radio", { name: "high", exact: true })).toBeChecked();
    await expect(panel.getByRole("radio", { name: "1.05M", exact: true })).toBeChecked();
    await expect(apply).toBeEnabled();
    expect(await panel.boundingBox()).toEqual(before);
    expect(await list.evaluate(el => el.scrollTop)).toBe(scroll);
  } finally { release(); }
});
test("empty or failed catalogs stay explicit and reopening recovers", async ({ page, request }) => {
  await models(request, PAYMENTS, []); await login(page);
  await page.locator("#model-settings").click();
  await expect(page.locator("#composer-details")).toContainText("No models returned");
  await expect(page.locator("#model-id")).toHaveCount(0);
  await page.route("**/inspect?**", route => new URL(route.request().url()).searchParams.get("kind") === "models"
    ? route.fulfill({ status: 502, json: { error: "Unavailable" } }) : route.continue());
  await reopen(page);
  await expect(page.locator("#composer-details")).toContainText("Could not load models");
  await expect(page.locator("#composer-details")).toContainText("Reopen the picker");
  await page.unroute("**/inspect?**");
  await models(request, PAYMENTS, [{ id: "recovered", name: "Recovered model" }]);
  await reopen(page);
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

test("models remain on-demand while session tools poll, and reopening reads again", async ({ page, request }) => {
  await page.clock.install();
  await login(page);
  await page.getByRole("button", { name: "Session tools", exact: true }).click();
  await page.getByRole("button", { name: "Choose session panel", exact: true }).click();
  await page.getByRole("menuitem", { name: "Plan", exact: true }).click();
  await expect(page.locator("#session-tools-panel")).toContainText("Review payments");
  await page.locator("#model-settings").click();
  await expect(page.getByRole("button", { name: "Fixture model", exact: true })).toBeVisible();
  await page.clock.fastForward(6000);
  await expect.poll(async () => (await control(request, "commands")).inspectionReads.filter(read => read.kind === "todos").length).toBeGreaterThan(1);
  expect((await control(request, "commands")).inspectionReads.filter(read => read.kind === "models")).toHaveLength(1);
  await page.keyboard.press("Escape");
  await models(request, PAYMENTS, [{ id: "reopened", name: "Reopened model" }]);
  await page.locator("#model-settings").click();
  await expect(page.getByRole("button", { name: "Reopened model", exact: true })).toBeVisible();
  expect((await control(request, "commands")).inspectionReads.filter(read => read.kind === "models")).toHaveLength(2);
});

test("losing model inspection cancels a pending refresh and restoring it reloads the catalog", async ({ page, request }) => {
  await login(page);
  await page.locator("#model-settings").click();
  await expect(page.getByRole("button", { name: "Fixture model", exact: true })).toBeVisible();
  const session = (await control(request, "commands")).sessions.find(item => item.id === PAYMENTS);
  let release;
  await models(request, PAYMENTS, [{ id: "stale", name: "Stale model" }]);
  await page.route("**/inspect?**", async route => {
    if (new URL(route.request().url()).searchParams.get("kind") !== "models") return route.continue();
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await reopen(page);
    await expect.poll(() => typeof release).toBe("function");
    await control(request, "session", { id: PAYMENTS, patch: { capabilities: { ...session.capabilities,
      inspection: session.capabilities.inspection.filter(kind => kind !== "models") } } });
    await expect(page.locator("#composer-details")).toContainText("Reload the updated abr extension");
    await expect(page.locator(".model-options")).toHaveAttribute("aria-busy", "false");
    release(); release = undefined;
    await page.unrouteAll({ behavior: "wait" });
    await expect(page.getByRole("button", { name: "Fixture model", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Stale model", exact: true })).toHaveCount(0);
    await models(request, PAYMENTS, [{ id: "restored", name: "Restored model" }]);
    await control(request, "session", { id: PAYMENTS, patch: { capabilities: session.capabilities } });
    await expect(page.getByRole("button", { name: "Restored model", exact: true })).toBeVisible();
  } finally { release?.(); }
});

test("duplicate model IDs are rejected without replacing the last valid catalog", async ({ page, request }) => {
  await login(page);
  await page.locator("#model-settings").click();
  await expect(page.getByRole("button", { name: "Fixture model", exact: true })).toBeVisible();
  await page.route("**/inspect?**", async route => {
    if (new URL(route.request().url()).searchParams.get("kind") !== "models") return route.continue();
    const response = await route.fetch(), data = await response.json();
    data.snapshot.rows = [{ id: "duplicate", name: "Duplicate one" }, { id: "duplicate", name: "Duplicate two" }];
    data.snapshot.total = 2;
    await route.fulfill({ json: data });
  });
  await reopen(page);
  await expect(page.locator("#composer-details")).toContainText("Could not load models");
  await expect(page.getByRole("button", { name: "Fixture model", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Duplicate / })).toHaveCount(0);
  await expect(page.locator(".model-options")).toHaveAttribute("aria-busy", "false");
});
