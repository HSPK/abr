import { test, expect } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { generateVAPIDKeys } from "web-push";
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
async function finalMessage(request, id, content) {
  await control(request, "events", { id, data: { phase: "final_answer", content } });
  const result = await request.get(`/api/sessions/${encodeURIComponent(id)}/bootstrap?limit=8`, { headers });
  return (await result.json()).events.events.at(-1).event.id;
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

async function install(page) {
  const subscription = { endpoint: "https://web.push.apple.com/fixture",
    keys: { auth: randomBytes(16).toString("base64url"), p256dh: generateVAPIDKeys().publicKey } };
  await page.addInitScript(subscription => {
    Object.defineProperty(navigator, "standalone", { value: true });
    PushManager.prototype.getSubscription = async () => null;
    PushManager.prototype.subscribe = async options => {
      if (!options.userVisibleOnly || options.applicationServerKey.byteLength !== 65) throw new Error("Invalid subscription");
      return { toJSON: () => subscription };
    };
  }, subscription);
}

test("agent-only mode accepts a custom title or the default, not automatic completions or muted sends", async ({ page, request }) => {
  await install(page);
  await login(page);
  const pushes = async () => (await request.get(`${CONTROL_URL}/pushes`, { headers })).json();
  const send = (title, generation = "generation-1") => request.post("/api/notifications/agent", {
    headers, data: { id: randomUUID(), sessionId: DOCS, generation, title, body: "Two tests failed" },
  });
  const mode = async name => {
    await card(page, DOCS).click({ button: "right" });
    const saved = page.waitForResponse(response => response.url().endsWith("/api/notifications/push") &&
      ["PUT", "DELETE"].includes(response.request().method()));
    await page.getByRole("menuitem", { name, exact: true }).click();
    expect((await saved).ok()).toBe(true);
  };
  await mode("Agent notifications only");
  await reply(request, DOCS, "ordinary");
  expect(await pushes()).toHaveLength(0);
  expect((await send("Stale", "wrong")).status()).toBe(409);
  for (const title of ["Build failed", undefined]) {
    expect(await (await send(title)).json()).toMatchObject({ queued: 1 });
    const { key } = (await pushes()).at(-1);
    const details = await page.request.get(`/api/notifications/push?key=${key}`);
    expect(await details.json()).toEqual({ title: title ?? "Documentation build", body: "Two tests failed" });
  }
  await mode("Notify on completion");
  expect(await (await send("Not in agent mode")).json()).toMatchObject({ queued: 0 });
  await reply(request, DOCS, "automatic");
  expect(await pushes()).toHaveLength(3);
  await mode("Mute notifications");
  expect(await (await send("Muted")).json()).toMatchObject({ queued: 0 });
});

test("installed app delivers a completion through the worker without an open erga page", async ({ page, context, request, baseURL }) => {
  const messages = async () => (await request.get(`${CONTROL_URL}/pushes`, { headers })).json();
  await install(page);
  const cdp = await context.newCDPSession(page);
  let registrationId;
  cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
    for (const item of registrations) if (item.scopeURL === `${baseURL}/`) registrationId = item.registrationId;
  });
  await cdp.send("ServiceWorker.enable");
  await login(page);
  await openWorkspaceControls(page);
  await setting(page).click();
  await expect(setting(page)).toBeChecked();
  const worker = context.serviceWorkers()[0];
  await worker.evaluate(() => {
    self.notices = [];
    self.registration.showNotification = async (title, options) => self.notices.push({ title, ...options });
  });
  await page.goto("about:blank");
  const response = await finalMessage(request, DOCS, "Updated the documentation.\nFrom ABR");
  await reply(request, DOCS, response, false);
  expect(await messages()).toHaveLength(0);
  await reply(request, DOCS, response);
  await expect.poll(messages).toHaveLength(1);
  const [payload] = await messages();
  expect(Object.keys(payload).sort()).toEqual(["key", "tag", "token"]);
  await cdp.send("ServiceWorker.deliverPushMessage", { origin: baseURL, registrationId, data: JSON.stringify(payload) });
  await expect.poll(() => worker.evaluate(() => self.notices)).toMatchObject([{
    title: "Documentation build", body: "Updated the documentation.", tag: payload.tag,
  }]);
  await page.goto("/");
  await expandSessionProjects(page);
  await openWorkspaceControls(page);
  await expect(setting(page)).toBeChecked();
  await setting(page).click();
  await expect(setting(page)).not.toBeChecked();
  await reply(request, DOCS, "disabled");
  expect(await messages()).toHaveLength(1);
});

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
    await expectMenuSpacing(page.getByRole("menuitem").filter({ hasText: /^(Star|Notify on completion)$/ }));
    await page.screenshot({ path: info.outputPath("session-menu.png"), fullPage: true });
    await page.getByRole("menuitem", { name: "Notify on completion" }).tap();
    await openWorkspaceControls(page);
    await expect(setting(page)).not.toBeChecked();
    await page.locator("#settings-page").getByRole("button", { name: "Sessions", exact: true }).tap();
    await page.screenshot({ path: info.outputPath("phone-settings.png"), fullPage: true, animations: "disabled" });
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await reply(request, DOCS, "off");
    const response = await finalMessage(request, PAYMENTS, "Retries fixed.\nRefunds verified.");
    await control(request, "events", { id: PAYMENTS, data: { agentId: "child", content: "Child reply" } });
    await reply(request, PAYMENTS, response);
    await expect.poll(() => notices(page)).toMatchObject([{ title: issue.title, body: "Retries fixed. Refunds verified." }]);
  });
});

test("completion is shared across tabs and a delayed preview cannot notify after sign-out", async ({ page, request }) => {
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
  await page.route("**/api/notifications/preview", route => held.resolve(route));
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
