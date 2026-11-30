import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, setCompletionWatch } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
async function allowNotifications(context) {
  await context.grantPermissions(["notifications"]);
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
  await expect(page.locator(".running-style-option")).toHaveCount(4);
  if (width === 1440) {
    await page.screenshot({ path: info.outputPath("settings-panel-light.png"), animations: "disabled" });
  }
  await page.locator('.running-style-option[data-running-option="arc"]').click();
  await expect(page.locator('.running-style-option[data-running-option="arc"]')).toHaveAttribute("aria-pressed", "true");
  await page.locator("#theme-toggle").click();
  await page.screenshot({ path: info.outputPath("settings-panel.png"), animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-page")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Preserve my draft");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator(".running-row")).toHaveAttribute("data-running-style", "arc");
  if (width === 1440) {
    await page.reload();
    await expect(page.locator(".running-row")).toHaveAttribute("data-running-style", "arc");
  }
  await page.screenshot({ path: info.outputPath("workspace-after-settings.png"), animations: "disabled" });
});

test("continuous finish notifications open the exact session without changing another draft", async ({ page, context, request }) => {
  await allowNotifications(context); await login(page);
  const worker = await workerFor(context, page);
  await setCompletionWatch(page, true);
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
  await setCompletionWatch(page, false);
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
  await setCompletionWatch(page, true);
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
  const cachedUrls = await page.evaluate(async () => {
    const names = await caches.keys();
    if (names.length === 0) return { names, urls: [] };
    const urls = [];
    for (const name of names) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) urls.push(new URL(req.url).pathname);
    }
    return { names, urls };
  });
  expect(cachedUrls.names.every((name) => name === "abr-static-v1")).toBe(true);
  for (const pathname of cachedUrls.urls) {
    expect(pathname).toMatch(/^(\/assets\/|\/fonts\/|\/favicon\.ico$|\/manifest\.webmanifest$)/);
  }
  expect(cachedUrls.urls.some((pathname) => pathname === "/" || pathname === "/sw.js" || pathname.startsWith("/api/"))).toBe(false);
  await context.setOffline(true);
  try {
    expect(await page.evaluate(() => fetch("/api/sessions").then(() => false, () => true))).toBe(true);
    await page.reload();
    await expect(page.locator("h1")).toHaveText("abr is offline");
    await expect(page.locator("body")).not.toContainText("Documentation build");
  } finally { await context.setOffline(false); }
});

test("hide tool calls toggle skips loading tool events and running marker shows live turn tool and token progress", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const historyRequests = [];
  page.on("request", (req) => {
    const url = req.url();
    if (/\/api\/sessions\/[^/]+\/(bootstrap|sync|events)\?/.test(url)) historyRequests.push(url);
  });

  await login(page);
  await expect(page.locator("#events .tool-call").first()).toBeVisible();

  await control(request, "session", {
    id: PAYMENTS,
    patch: {
      activity: "running",
      usage: {
        turn: {
          startedAt: new Date(Date.now() - 83_000).toISOString(),
          toolCount: 5,
          activeToolCount: 1,
          currentToolIndex: 5,
          currentToolName: "bash",
          inputTokens: 12400,
          outputTokens: 1800,
          reportedAt: new Date().toISOString(),
        },
      },
    },
  });

  const runningRow = page.locator("#events .running-row");
  await expect(runningRow).toBeVisible();
  await expect(runningRow.locator(".running-tool")).toHaveText("#5 bash");
  await expect(runningRow.locator(".running-tool + .running-sep + .running-tokens")).toHaveText("\u219112.4k \u21931.8k");
  await expect(runningRow.locator(".running-tokens + .running-sep + .running-elapsed:last-child")).toBeVisible();
  await page.screenshot({ path: info.outputPath("running-row-with-tools-desktop.png"), animations: "disabled" });

  // Open Settings -> Appearance and enable Hide tool calls.
  await page.locator("#workspace-menu-toggle").click();
  await expect(page.locator("#settings-page")).toBeVisible();
  const toggle = page.locator("#hide-tool-calls-toggle");
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  historyRequests.length = 0;
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-page")).toBeHidden();

  // Timeline reloads with excludeTools=true, renders zero tool capsules, and pins settled tool groups in place.
  await expect.poll(() => historyRequests.some((url) => url.includes("excludeTools=true"))).toBe(true);
  await expect(page.locator("#events .tool-call")).toHaveCount(0);
  await expect(page.locator("#events article").first()).toBeVisible();
  const pinnedGroup = page.locator("#events .tool-group-row").first();
  await expect(pinnedGroup).toBeVisible();
  await expect(pinnedGroup.locator(".running-elapsed:last-child")).toHaveText(/^(?:\d+h \d+m )?(?:\d+m )?\d+s$/);
  await expect(pinnedGroup.locator(".running-tool")).toHaveText(/\d+ tools?$/);
  await expect(runningRow.locator(".running-tool")).toHaveText("#5 bash");
  await expect(runningRow.locator(".running-tokens")).toHaveText("\u219112.4k \u21931.8k");

  // When tools finish and tokens increase, running marker updates reactively to "5 tools · ↑24.8k ↓3.1k".
  await control(request, "session", {
    id: PAYMENTS,
    patch: {
      activity: "running",
      usage: {
        turn: {
          startedAt: new Date(Date.now() - 95_000).toISOString(),
          toolCount: 5,
          activeToolCount: 0,
          inputTokens: 24800,
          outputTokens: 3100,
          reportedAt: new Date().toISOString(),
        },
      },
    },
  });
  await expect(runningRow.locator(".running-tool")).toHaveText("5 tools");
  await expect(runningRow.locator(".running-tokens")).toHaveText("\u219124.8k \u21933.1k");
  await page.screenshot({ path: info.outputPath("running-row-hidden-tools-desktop.png"), animations: "disabled" });

  // Persists across reload and fits cleanly on 390px mobile viewport without horizontal overflow.
  historyRequests.length = 0;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.locator("#events article").first()).toBeVisible();
  await expect(page.locator("#events .tool-call")).toHaveCount(0);
  await expect(page.locator("#events .tool-group-row").first()).toBeVisible();
  expect(historyRequests.length).toBeGreaterThan(0);
  expect(historyRequests.every((url) => url.includes("excludeTools=true"))).toBe(true);
  await expect(runningRow.locator(".running-tool")).toHaveText("5 tools");
  await expect(runningRow.locator(".running-tokens")).toHaveText("\u219124.8k \u21933.1k");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("running-row-hidden-tools-mobile.png"), animations: "disabled" });
});
