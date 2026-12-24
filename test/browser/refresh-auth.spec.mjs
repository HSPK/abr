import { test, expect } from "@playwright/test";
import { CONTROL_URL, TEST_TOKEN, TEST_LOGIN_TOKEN, PAYMENTS, MACHINE, expandSessionProjects } from "./fixtures.mjs";
import { openMachine, openWorkspaceControls } from "./panels.mjs";

async function login(page, token = TEST_TOKEN) {
  await page.goto("/");
  await page.locator("#token").fill(token);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Keep this draft while restoring authentication.");
}
async function watchLogin(page) {
  await page.addInitScript(() => {
    window.__loginShown = false;
    window.__connectionLabels = [];
    window.__connectionBackgrounds = [];
    const observer = new MutationObserver(() => {
      const screen = document.getElementById("auth-screen");
      if (screen && !screen.hidden && screen.getClientRects().length) window.__loginShown = true;
      const restore = document.getElementById("auth-restore");
      if (restore && !restore.hidden) {
        const label = restore.querySelector('[role="status"]')?.textContent;
        if (label && window.__connectionLabels.at(-1) !== label) window.__connectionLabels.push(label);
        const background = getComputedStyle(document.body).backgroundColor;
        if (window.__connectionBackgrounds.at(-1) !== background) window.__connectionBackgrounds.push(background);
      }
    });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  });
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect(response.ok()).toBe(true);
});

test("additional file token signs in on mobile and refreshes through a cookie without storing the token", async ({ page, context, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let logins = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/auth/login") logins++; });
  await login(page, TEST_LOGIN_TOKEN);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await expect(page.locator("#token")).toHaveValue("");
  const cookie = (await context.cookies()).find(value => value.name === "abr_session");
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.value).not.toBe(TEST_LOGIN_TOKEN);
  expect((await request.get("/api/sessions", { headers: { authorization: `Bearer ${TEST_LOGIN_TOKEN}` } })).status()).toBe(401);
  await watchLogin(page);
  await page.reload();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
  expect(await page.evaluate(() => window.__loginShown)).toBe(false);
  expect(logins).toBe(1);
  expect(await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]))).not.toContain(TEST_LOGIN_TOKEN);
});

for (const width of [1440, 390]) test(`refresh never exposes the login form while restoring a valid session at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await openWorkspaceControls(page);
  await page.locator("#theme-toggle").click();
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  const background = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await watchLogin(page);
  let releaseAuth, releaseInventory;
  let holdInventory = true;
  await page.route("**/api/auth/session", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { releaseAuth = resolve; });
    await route.fulfill({ response });
  });
  await page.route("**/api/sessions", async route => {
    if (!holdInventory) { await route.continue(); return; }
    holdInventory = false;
    const response = await route.fetch();
    await new Promise(resolve => { releaseInventory = resolve; });
    await route.fulfill({ response });
  });
  try {
    await page.reload();
    await expect.poll(() => typeof releaseAuth).toBe("function");
    await expect(page.locator("#auth-restore")).toBeVisible();
    await expect(page.locator('#auth-restore [role="status"]')).toHaveText("Connecting");
    await expect(page.locator("#auth-screen")).toBeHidden();
    await expect(page.locator("#token")).toBeHidden();
    await expect(page.locator("#app")).toBeHidden();
    await page.screenshot({ path: info.outputPath("restoring-session.png"), animations: "disabled", fullPage: true });
    expect(await page.evaluate(() => window.__connectionBackgrounds)).toEqual([background]);
    releaseAuth(); releaseAuth = undefined;
    await expect.poll(() => typeof releaseInventory).toBe("function");
    await expect(page.locator("#auth-restore")).toBeVisible();
    await expect(page.locator('#auth-restore [role="status"]')).toHaveText("Connecting");
    await expect(page.locator("#auth-screen")).toBeHidden();
    releaseInventory(); releaseInventory = undefined;
    await expect(page.locator("#app")).toBeVisible();
    await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
    await expect(page.locator("#auth-restore")).toBeHidden();
    expect(await page.evaluate(() => window.__loginShown)).toBe(false);
    expect(await page.evaluate(() => window.__connectionLabels)).toEqual(["Connecting"]);
    expect(await page.evaluate(() => window.__connectionBackgrounds)).toEqual([background]);
    await expect(page.locator("body")).toHaveCSS("background-color", background);
  } finally { releaseAuth?.(); releaseInventory?.(); }
});

test("online events share the pending session check instead of starting duplicate requests", async ({ page }) => {
  await login(page);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let checks = 0;
  await page.route("**/api/auth/session", async route => {
    checks++;
    const response = await route.fetch();
    await pending;
    await route.fulfill({ response });
  });
  try {
    await page.reload();
    await expect.poll(() => checks).toBe(1);
    await page.evaluate(() => {
      for (let i = 0; i < 3; i++) window.dispatchEvent(new Event("online"));
    });
    await page.waitForTimeout(150);
    expect(checks).toBe(1);
    release();
    await expect(page.locator("#app")).toBeVisible();
    await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
  } finally { release(); }
});

test("refresh reads inventory beside authentication without publishing before the session is verified", async ({ page }) => {
  await login(page);
  let releaseAuth, inventories = 0;
  await page.route("**/api/auth/session", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { releaseAuth = resolve; });
    await route.fulfill({ response });
  });
  await page.route("**/api/sessions", async route => { inventories++; await route.continue(); });
  try {
    await page.reload();
    await expect.poll(() => typeof releaseAuth).toBe("function");
    await expect.poll(() => inventories, { timeout: 1500 }).toBe(1);
    await expect(page.locator("#app")).toBeHidden();
    await expect(page.locator("#auth-restore")).toBeVisible();
    await expect(page.locator("#token")).toBeHidden();
    releaseAuth(); releaseAuth = undefined;
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
  } finally { releaseAuth?.(); }
});

test("refresh revalidates changes made between prepared inventory and websocket connection", async ({ page, request }) => {
  await login(page);
  let releaseAuth, inventories = 0;
  await page.route("**/api/auth/session", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { releaseAuth = resolve; });
    await route.fulfill({ response });
  });
  await page.route(url => url.pathname === "/api/sessions", async route => {
    const response = await route.fetch();
    inventories++;
    await route.fulfill({ response });
  });
  try {
    await page.reload();
    await expect.poll(() => typeof releaseAuth).toBe("function");
    await expect.poll(() => inventories).toBe(1);
    const response = await request.post(`${CONTROL_URL}/session`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { id: PAYMENTS, patch: { title: "Updated during authentication" } },
    });
    expect(response.ok()).toBe(true);
    // Let the server's coalesced notification finish before the new socket exists.
    await page.waitForTimeout(250);
    releaseAuth(); releaseAuth = undefined;
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(page.locator(".conversation-heading h1")).toHaveText("Updated during authentication");
    expect(inventories).toBeGreaterThanOrEqual(2);
  } finally { releaseAuth?.(); }
});

for (const destination of ["machines", "settings"]) test(`refreshing ${destination} defers hidden conversation reads until opened`, async ({ page, request }) => {
  await login(page);
  await expect(page.locator("#events")).toContainText("Retry strategy");
  if (destination === "settings") await openWorkspaceControls(page);
  else await openMachine(page, MACHINE);
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.page)).toBe(destination);
  const reads = [];
  page.on("request", request => {
    const path = decodeURIComponent(new URL(request.url()).pathname);
    if (path.startsWith(`/api/sessions/${PAYMENTS}/`) && /\/(bootstrap|sync|events|users|navigation)(\/|$)/.test(path)) reads.push(path);
  });
  await page.reload();
  await expect(page.locator(`#${destination}-page`)).toBeVisible();
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await page.waitForTimeout(150);
  expect(reads).toEqual([]);
  if (destination === "settings") await page.getByRole("button", { name: "Close settings" }).click();
  else await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
  expect(reads.filter(path => path.endsWith("/bootstrap"))).toHaveLength(1);
  const response = await request.post(`${CONTROL_URL}/commands`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect(response.ok()).toBe(true);
  expect((await response.json()).commands).toHaveLength(0);
});

test("a temporary session-check failure retries without asking for the token again", async ({ page }) => {
  await login(page);
  await watchLogin(page);
  let attempts = 0;
  await page.route("**/api/auth/session", route => ++attempts === 1
    ? route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }) : route.continue());
  await page.reload();
  await expect(page.locator("#auth-restore .auth-restore-error")).toBeVisible();
  await expect(page.locator("#auth-screen")).toBeHidden();
  await expect(page.locator("#app")).toBeVisible({ timeout: 12000 });
  await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
  expect(await page.evaluate(() => window.__loginShown)).toBe(false);
});

test("mobile PWA loads the current web build on the first navigation with old assets cached", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await page.evaluate(async () => {
    const cache = await caches.open("abr-static-v1");
    for (const path of ["/assets/app.js", "/assets/index.css"]) {
      for (const suffix of ["", "?build=previous"]) await cache.put(path + suffix, new Response("/* Older build */"));
    }
  });
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
  await openWorkspaceControls(page);
  const build = await page.locator("#settings-page time[datetime]").getAttribute("datetime");
  const assets = await page.evaluate(() => [...document.querySelectorAll('script[type="module"][src], link[rel="stylesheet"]')]
    .map(el => new URL(el.src || el.href)).filter(url => ["/assets/app.js", "/assets/index.css"].includes(url.pathname))
    .map(url => [url.pathname, url.searchParams.get("build")]));
  const id = String(Date.parse(build));
  expect(Object.fromEntries(assets)).toEqual({ "/assets/app.js": id, "/assets/index.css": id });
});

test("mobile PWA retries a failed navigation without an offline interstitial or manual Retry", async ({ page, context, request }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  let attempts = 0;
  await context.route("**/*", async route => {
    const incoming = route.request(), url = new URL(incoming.url());
    if (incoming.serviceWorker() && url.pathname === "/" && incoming.method() === "GET") {
      if (++attempts === 1) { await route.abort("internetdisconnected"); return; }
    }
    await route.continue();
  });
  await page.reload();
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("Keep this draft while restoring authentication.");
  expect(attempts).toBe(2);
  await expect(page.locator("body")).not.toContainText("Retrying automatically");
  await expect(page.locator("#auth-screen")).toBeHidden();
  const response = await request.post(`${CONTROL_URL}/commands`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect((await response.json()).commands).toHaveLength(0);
  await page.screenshot({ path: info.outputPath("mobile-navigation-recovered.png"), animations: "disabled" });
});

test("a missing login still shows authentication without Get Token", async ({ page, context }, info) => {
  await login(page);
  await context.clearCookies();
  await page.reload();
  await expect(page.locator("#auth-screen")).toBeVisible();
  await expect(page.locator("#auth-restore")).toBeHidden();
  await expect(page.locator("#token")).toBeEnabled();
  await expect(page.locator("#token-help, .auth-help")).toHaveCount(0);
  await expect(page.locator("#auth-screen")).not.toContainText("Get a token");
  await expect(page.locator("#app")).toBeHidden();
  expect(await page.evaluate(() => sessionStorage.getItem("abr.page-state.v1"))).toBeNull();
  await page.screenshot({ path: info.outputPath("sign-in-without-help.png"), animations: "disabled" });
});
