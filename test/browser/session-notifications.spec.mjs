import { test, expect } from "@playwright/test";
import { CONTROL_URL, DOCS, expandSessionProjects, MACHINE, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";
import { expectMenuSpacing, openWorkspaceControls } from "./panels.mjs";

const headers = { authorization: `Bearer ${TEST_TOKEN}` };
const card = (page, id) => page.locator(`.session-card[data-session-id="${id}"]`);
const setting = page => page.getByRole("switch", { name: "Session completion notifications" });
const notices = page => page.evaluate(() => window.notices);
async function control(request, action, data = {}) {
  expect((await request.post(`${CONTROL_URL}/${action}`, { headers, data })).ok()).toBe(true);
}
async function reply(request, id, response, completed = true) {
  await control(request, "session", { id, patch: { activity: completed ? "idle" : "running", lastResponse: { id: response, completed } } });
}
async function login(page) {
  await page.context().addInitScript(() => {
    window.notices = [];
    window.prompts = 0;
    Object.defineProperty(Notification, "permission", { get: () => localStorage.permission ?? "default" });
    Notification.requestPermission = async () => {
      window.prompts++;
      return localStorage.permission = window.deny ? "denied" : "granted";
    };
    window.trayChecks = 0;
    ServiceWorkerRegistration.prototype.getNotifications = async ({ tag } = {}) => {
      if (tag) window.trayChecks++;
      return localStorage.getItem(tag) ? [{ tag }] : [];
    };
    ServiceWorkerRegistration.prototype.showNotification = async (title, options) => {
      localStorage.setItem(options.tag, "displayed");
      window.notices.push({ title, ...options });
    };
  });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
}
test.beforeEach(async ({ request }) => control(request, "reset"));

test("session notifications use the browser default, respect muting and never replay existing replies", async ({ page, request }, info) => {
  await login(page);
  await reply(request, DOCS, "history");
  await expect(card(page, DOCS).locator(".session-indicator")).toHaveAttribute("data-state", "unread");
  await openWorkspaceControls(page);
  await expect(setting(page)).not.toBeChecked();
  expect(await page.evaluate(() => window.prompts)).toBe(0);
  await setting(page).click();
  await expect(setting(page)).toBeChecked();
  expect(await page.evaluate(() => window.prompts)).toBe(1);
  await page.screenshot({ path: info.outputPath("settings.png"), fullPage: true, animations: "disabled" });
  await page.keyboard.press("Escape");
  await card(page, PAYMENTS).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mute notifications" }).click();
  await page.reload();
  await expandSessionProjects(page);
  await openWorkspaceControls(page);
  await expect(setting(page)).toBeChecked();
  await page.keyboard.press("Escape");
  await reply(request, PAYMENTS, "muted");
  await expect(card(page, PAYMENTS).locator(".session-indicator")).toHaveAttribute("data-state", "unread");
  await reply(request, DOCS, "new", false);
  await expect(card(page, DOCS).locator(".session-indicator")).toHaveAttribute("data-state", "working");
  await reply(request, DOCS, "new");
  await expect.poll(() => notices(page)).toMatchObject([{ title: "Documentation build" }]);
  await reply(request, DOCS, "new");
  await reply(request, DOCS, "next");
  await expect.poll(() => notices(page)).toHaveLength(2);
  const [first, second] = await notices(page);
  expect(first.tag).not.toBe(second.tag);
  expect(first.body).toBeUndefined();
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("a single session can notify for its linked issue with the default off", async ({ page, request }, info) => {
    const cwd = "/workspace/services/payments-api";
    const url = `/api/project?${new URLSearchParams({ machineId: MACHINE, cwd })}`;
    const data = await (await request.get(url, { headers })).json();
    const issue = { id: 1, title: "Review billing", description: "Check retries.\nKeep refunds intact.", priority: "High",
      status: "In progress", labels: [], sessionIds: [PAYMENTS], relations: [], activity: [] };
    data.plan = { nextIssue: 2, issues: [issue], milestones: [], updates: [], resources: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    await login(page);
    await card(page, PAYMENTS).tap();
    const menu = page.getByRole("button", { name: "Session actions", exact: true });
    await menu.tap();
    await expectMenuSpacing(page.getByRole("menuitem").filter({ hasText: /^(Star|Enable notifications)$/ }));
    await page.screenshot({ path: info.outputPath("session-menu.png"), fullPage: true });
    await page.getByRole("menuitem", { name: "Enable notifications" }).tap();
    await openWorkspaceControls(page);
    await expect(setting(page)).not.toBeChecked();
    await page.locator("#settings-page").getByRole("button", { name: "Sessions", exact: true }).tap();
    await page.screenshot({ path: info.outputPath("phone-settings.png"), fullPage: true, animations: "disabled" });
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await reply(request, DOCS, "off");
    await reply(request, PAYMENTS, "finished");
    await expect.poll(() => notices(page)).toMatchObject([{ title: issue.title, body: "Check retries. Keep refunds intact." }]);
  });
});

test("completion is shared across tabs and a delayed issue lookup cannot notify after sign-out", async ({ page, request }) => {
  await login(page);
  const other = await page.context().newPage();
  await other.goto("/");
  await expandSessionProjects(other);
  await openWorkspaceControls(page);
  await setting(page).click();
  await openWorkspaceControls(other);
  await expect(setting(other)).toBeChecked();
  await reply(request, DOCS, "shared");
  for (const tab of [page, other]) await expect.poll(() => tab.evaluate(() => window.trayChecks)).toBe(1);
  const initial = await notices(page);
  expect(initial.length + (await notices(other)).length).toBe(1);
  await other.close();
  const held = Promise.withResolvers();
  await page.route("**/api/project?*payments-api", route => held.resolve(route));
  await reply(request, PAYMENTS, "late");
  const route = await held.promise;
  await page.locator("#disconnect").click();
  await expect(page.locator("#token")).toBeVisible();
  await route.abort();
  expect(await notices(page)).toEqual(initial);
});

test("denied permission leaves notifications off and explains how to recover", async ({ page }) => {
  await login(page);
  await page.evaluate(() => { window.deny = true; });
  await openWorkspaceControls(page);
  await setting(page).click();
  await expect(page.locator("#settings-page").getByRole("alert")).toContainText("site settings");
  await expect(setting(page)).not.toBeChecked();
});
