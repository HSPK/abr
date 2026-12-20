import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, expandSessionProjects } from "./fixtures.mjs";
import { openSidebar, sidebarAction } from "./panels.mjs";

const inventory = /\/api\/sessions(?:\?version=[^/]+)?$/;
const draft = "Keep this draft during refresh.";
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await page.locator("#message").fill(draft);
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("a second inventory change during an outstanding read reaches the sidebar", async ({ page, request }) => {
  await login(page);
  const { promise, resolve } = Promise.withResolvers();
  let calls = 0;
  await page.route(inventory, async route => {
    const response = await route.fetch();
    if (++calls === 1) await promise;
    await route.fulfill({ response });
  });
  try {
    await control(request, "session", { id: PAYMENTS, patch: { title: "First change" } });
    await expect.poll(() => calls).toBe(1);
    await control(request, "session", { id: PAYMENTS, patch: { title: "Changed during refresh" } });
    resolve();
    await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .card-title`)).toHaveText("Changed during refresh");
    expect(calls).toBeGreaterThanOrEqual(2);
    await expect(page.locator("#message")).toHaveValue(draft);
  } finally { resolve(); }
});

test("live inventory updates complete independently of blocked history work", async ({ page, request }) => {
  await login(page);
  const { promise, resolve } = Promise.withResolvers();
  let historyCalls = 0;
  await page.route("**/sync?**", async route => {
    historyCalls++;
    await promise;
    await route.continue();
  });
  try {
    await control(request, "events", { prefix: "New native event" });
    await expect.poll(() => historyCalls).toBeGreaterThan(0);
    await control(request, "session", { id: PAYMENTS, patch: { title: "Changed during history" } });
    await expect(page.locator(".conversation-identity h1")).toHaveText("Changed during history");
    await expect(page.locator("#message")).toHaveValue(draft);
  } finally { resolve(); }
});

test("a failed inventory read keeps the selected draft while reconnecting", async ({ page, request }) => {
  await login(page);
  await page.route(inventory, route => route.fulfill({ status: 503, json: { error: "Synthetic inventory failure" } }));
  try {
    await control(request, "session", { id: PAYMENTS, patch: { title: "Changed offline" } });
    await expect(page.locator("#connection-status")).toHaveClass(/reconnecting/);
    await expect(page.locator("#message")).toHaveValue(draft);
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
  } finally { await page.unroute(inventory); }
});

for (const width of [1440, 390]) test(`connection reload releases busy state without dropping accounts at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await openSidebar(page);
  await page.locator("#connections-tab").click();
  const panel = page.locator("#connection-list-panel");
  const reload = panel.getByRole("button", { name: "Reload connections", exact: true });
  await expect(panel.locator(".connection-select").first()).toBeVisible();
  await expect(reload).toBeEnabled();
  const accounts = await panel.locator(".connection-select").allTextContents();
  const { promise, resolve } = Promise.withResolvers();
  await page.route("**/api/connections", async route => {
    await promise;
    await route.fulfill({ status: 503, json: { error: "Synthetic account read failure" } });
  });
  try {
    await sidebarAction(page, "connections", "Reload connections");
    await expect(panel).toHaveAttribute("aria-busy", "true");
    await expect(reload).toBeDisabled();
    resolve();
    await expect(panel).toHaveAttribute("aria-busy", "false");
    await expect(reload).toBeEnabled();
    await expect(panel.locator(".connection-error")).toBeVisible();
    expect(await panel.locator(".connection-select").allTextContents()).toEqual(accounts);
    await page.unroute("**/api/connections");
    await sidebarAction(page, "connections", "Reload connections");
    await expect(panel.locator(".connection-error")).toHaveCount(0);
    await expect(panel).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("#message")).toHaveValue(draft);
  } finally { resolve(); }
});

test("expired authentication during an inventory update returns to sign in", async ({ page, request }) => {
  await login(page);
  await page.route(inventory, route => route.fulfill({ status: 401, json: { error: "Synthetic expiry" } }));
  await control(request, "session", { id: PAYMENTS, patch: { title: "Expired" } });
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("");
});
