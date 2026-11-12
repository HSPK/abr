import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
async function allowNotifications(context) {
  await context.grantPermissions(["notifications"], { origin: "http://127.0.0.1:18789" });
  // Headless Chromium can grant Permissions API access without an OS notification service.
  await context.addInitScript(() => Object.defineProperty(Notification, "permission", { get: () => "granted" }));
}
async function workerFor(context, page) {
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  const worker = context.serviceWorkers().find(worker => worker.url().endsWith("/sw.js")) ??
    await context.waitForEvent("serviceworker");
  await worker.evaluate(() => {
    self.__shown = [];
    self.registration.showNotification = async (title, options) => {
      self.__shown.push({ title, ...options, closed: false, close() { this.closed = true; } });
    };
    self.registration.getNotifications = async ({ tag } = {}) => self.__shown.filter(item => !item.closed && (!tag || item.tag === tag));
  });
  return worker;
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390, 320]) test(`settings is an independent panel and preserves the conversation at ${width}px`, async ({ page, context }, info) => {
  await page.setViewportSize({ width, height: 900 }); await allowNotifications(context);
  await login(page); await page.locator("#message").fill("Preserve my draft");
  await page.locator("#workspace-menu-toggle").click();
  await expect(page.locator("#settings-page")).toBeVisible();
  await expect(page.locator("#sessions-page")).toBeHidden();
  await expect(page.locator("#workspace-controls")).toHaveCount(0);
  await expect(page.locator("#settings-page")).toContainText("Keep abr open");
  await expect(page.locator("#notification-permission")).toContainText("granted");
  await expect(page.locator("#install-app")).toBeVisible();
  await page.locator("#theme-toggle").click();
  await page.screenshot({ path: info.outputPath("settings-panel.png"), animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-page")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Preserve my draft");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await page.screenshot({ path: info.outputPath("workspace-after-settings.png"), animations: "disabled" });
});

test("continuous finish notifications open the exact session without changing another draft", async ({ page, context, request }) => {
  await allowNotifications(context); await login(page);
  const worker = await workerFor(context, page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
  await page.getByRole("menuitemcheckbox", { name: "Notify when finish", exact: true }).click();
  await expect.poll(async () => (await (await page.request.get("/api/sessions")).json()).annotations[PAYMENTS]?.notifyWhenFinish).toBe(true);
  await page.keyboard.press("Escape");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await page.locator("#message").fill("Documentation draft");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect.poll(() => worker.evaluate(() => self.__shown.length)).toBe(1);
  await page.locator("#notifications-tab").click();
  await expect(page.locator(".notification-completed")).toHaveCount(1);
  await page.locator(`.notification-completed [data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#message")).toHaveValue("Documentation draft");
  await page.reload();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await expect(page.locator("#message")).toHaveValue("Documentation draft");
  expect(await worker.evaluate(() => self.__shown.length)).toBe(1);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "working");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect.poll(() => worker.evaluate(() => self.__shown.length)).toBe(2);
  await worker.evaluate(async () => {
    const client = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).find(client => new URL(client.url).pathname === "/");
    client.postMessage({ type: "abr.open-session", target: self.__shown.at(-1).data });
  });
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "working");
  await control(request, "session", { id: PAYMENTS, patch: { connected: false } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "offline");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle", connected: true } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "idle");
  expect(await worker.evaluate(() => self.__shown.length)).toBe(2);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
  const watch = page.getByRole("menuitemcheckbox", { name: "Notify when finish", exact: true });
  await expect(watch).toHaveAttribute("aria-checked", "true");
  await watch.click();
  await expect.poll(async () => (await (await page.request.get("/api/sessions")).json()).annotations[PAYMENTS]?.notifyWhenFinish).toBe(false);
  await page.keyboard.press("Escape");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "working");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", "idle");
  expect(await worker.evaluate(() => self.__shown.length)).toBe(2);
  await page.locator("#workspace-menu-toggle").click(); await page.locator("#disconnect").click();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect.poll(() => worker.evaluate(() => self.__shown.every(item => item.closed))).toBe(true);
});

test("install action uses the browser prompt and denied permissions keep completion notices in app", async ({ page, context, request }) => {
  await context.addInitScript(() => Object.defineProperty(Notification, "permission", { get: () => "denied" }));
  await login(page);
  await page.locator("#workspace-menu-toggle").click();
  await expect(page.locator("#notification-permission")).toContainText("denied");
  await page.evaluate(() => {
    window.__installCalls = 0;
    const event = new Event("beforeinstallprompt", { cancelable: true });
    event.prompt = async () => { window.__installCalls++; };
    event.userChoice = Promise.resolve({ outcome: "accepted" });
    dispatchEvent(event);
  });
  await page.locator("#install-app").click();
  expect(await page.evaluate(() => window.__installCalls)).toBe(1);
  await page.evaluate(() => dispatchEvent(new Event("appinstalled")));
  await expect(page.locator("#install-app")).toHaveText("Installed");
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  await expect(page.locator("#install-app")).toBeDisabled();
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click({ button: "right" });
  await page.getByRole("menuitemcheckbox", { name: "Notify when finish", exact: true }).click();
  await expect(page.locator("#toast")).toContainText("Allow system notifications in Settings");
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
  await page.locator("#notifications-tab").click();
  await expect(page.locator(".notification-completed")).toHaveCount(1);
});

test("notification deep links survive sign-in and the PWA shows a public offline fallback", async ({ page, context, request }) => {
  await page.goto(`/#session=${encodeURIComponent(DOCS)}&generation=generation-1`);
  await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  const manifest = await (await request.get("/manifest.webmanifest")).json();
  expect(manifest.display).toBe("standalone");
  for (const icon of manifest.icons) expect((await request.get(icon.src)).ok()).toBe(true);
  expect(await page.evaluate(() => caches.keys())).toEqual([]);
  await context.setOffline(true);
  try {
    expect(await page.evaluate(() => fetch("/api/sessions").then(() => false, () => true))).toBe(true);
    await page.reload();
    await expect(page.locator("h1")).toHaveText("abr is offline");
    await expect(page.locator("body")).not.toContainText("Documentation build");
  } finally { await context.setOffline(false); }
});
