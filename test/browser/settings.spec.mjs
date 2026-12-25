import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import manifest from "../../package.json" with { type: "json" };
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, OTHER_MACHINE_HOSTNAME } from "./fixtures.mjs";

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
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

test("desktop Settings keeps the resized sidebar and switches layout without rebuilding the editor", async ({ page }, info) => {
  await login(page);
  const sidebar = page.locator("#session-panel");
  const grip = page.locator("#sidebar-resize");
  await grip.press("Shift+ArrowRight");
  const width = (await sidebar.boundingBox()).width;
  await page.locator("#workspace-menu-toggle").click();
  const panel = page.locator("#settings-page");
  const navigation = panel.locator(".settings-sidebar");
  await expect(panel).toHaveAttribute("aria-modal", "true");
  await expect(sidebar).toHaveCSS("width", `${width}px`);
  await expect(navigation).toHaveCSS("width", `${width}px`);
  await expect(sidebar).toHaveAttribute("aria-hidden", "true");
  await panel.locator(".settings-back").press("Shift+Tab");
  await expect(panel.locator("#disconnect")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(panel.locator(".settings-back")).toBeFocused();
  await page.keyboard.press("/");
  await expect(panel.getByRole("searchbox", { name: "Search settings" })).toBeFocused();
  await page.keyboard.press("Escape");
  await panel.getByRole("button", { name: "Codex", exact: true }).click();
  const model = panel.locator("#agent-model");
  await model.fill("draft");
  await page.setViewportSize({ width: 1000, height: 790 });
  await expect(panel).toHaveAttribute("role", "region");
  await expect(sidebar).toBeHidden();
  await expect(navigation).toHaveCSS("width", `${width}px`);
  await expect(model).toBeFocused();
  await page.screenshot({ path: info.outputPath("settings-sidebar.png"), animations: "disabled", fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(panel).toHaveAttribute("role", "dialog");
  await expect(model).toHaveValue("draft");
  await expect(model).toBeFocused();
  await expect(navigation).toHaveCSS("width", `${width}px`);
  await page.mouse.click(12, 300);
  await expect(panel).toBeHidden();
  await expect(sidebar).toHaveCSS("width", `${width}px`);
  await expect(page.locator("#workspace-menu-toggle")).toBeFocused();
});

for (const width of [1440, 360]) test.describe(`Agent settings at ${width}px`, () => {
  test.use({ viewport: { width, height: 820 }, hasTouch: width === 360 });
  test("isolates credentials, models and the login terminal by machine and agent", async ({ page }, info) => {
    const activate = locator => width === 360 ? locator.tap() : locator.click();
    await login(page);
    if (width === 360) await activate(page.locator("#conversation-nav-toggle"));
    await activate(page.locator("#workspace-menu-toggle"));
    const nav = page.getByRole("navigation", { name: "Settings navigation" });
    const configure = name => activate(nav.getByRole("button", { name, exact: true }));
    const panel = page.locator(".agent-settings");
    const model = panel.locator("#agent-model"), key = panel.locator("#agent-key");
    await activate(page.getByRole("button", { name: "Search settings" }));
    const search = page.getByRole("searchbox", { name: "Search settings" });
    await expect(search).toBeFocused();
    await search.fill("no matches");
    await expect(nav.getByRole("status")).toBeVisible();
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await search.fill("openai key");
    await expect(nav.getByRole("button")).toHaveCount(1);
    await search.press("Enter");
    await expect(nav.getByRole("button", { name: "Codex" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("dialog")).toHaveCount(width === 1440 ? 1 : 0);
    const opened = page.waitForRequest(req => req.url().endsWith("/workspace") && req.postDataJSON()?.loginAgent === "codex");
    await activate(panel.getByRole("button", { name: "Sign in" }));
    const id = (await opened).postDataJSON().id;
    await expect(panel.locator(".machine-terminal")).toHaveAttribute("data-terminal-ready", "true");
    await page.screenshot({ path: info.outputPath("agent-login.png"), fullPage: true });
    const closed = page.waitForRequest(req => req.url().endsWith("/workspace") && req.postDataJSON()?.operation === "terminal-close");
    await activate(panel.getByRole("button", { name: "Back to settings" }));
    expect((await closed).postDataJSON().id).toBe(id);
    await activate(panel.locator("#agent-access"));
    await activate(page.getByRole("option", { name: "Custom API" }));
    await panel.locator("#agent-url").fill("https://example.org/v1");
    await key.fill("fixture-only");
    const testApi = panel.getByRole("button", { name: "Test API", exact: true });
    const save = panel.getByRole("button", { name: "Save", exact: true });
    await expect(save).toBeDisabled();
    await expect(model).toBeDisabled();
    await activate(testApi);
    await activate(model);
    await activate(page.getByRole("option", { name: "fixture-model" }));
    await expect(save).toBeEnabled();
    await configure("Claude Code");
    await expect(model).toHaveValue("");
    await configure("Codex");
    await expect(model).toContainText("fixture-model");
    await expect(key).toHaveValue("");
    await key.fill("fixture-only");
    await expect(save).toBeDisabled();
    await activate(testApi);
    await activate(model);
    await activate(page.getByRole("option", { name: "fixture-model" }));
    await activate(save);
    await expect(key).toHaveAttribute("placeholder", /Saved/);
    await configure("General");
    await configure("Codex");
    await expect(model).toContainText("fixture-model");
    await expect(key).toHaveValue("");
    await expect(key).toHaveAttribute("placeholder", /Saved/);
    await page.screenshot({ path: info.outputPath("agent-api.png"), fullPage: true, animations: "disabled" });
    await activate(testApi);
    await expect(model).toBeEnabled();
    await panel.locator("#agent-url").fill("https://other.example/v1");
    await expect(save).toBeDisabled();
    await activate(testApi);
    await expect(panel.getByRole("alert")).toContainText("new API key");
    await activate(panel.getByLabel("Remove saved key"));
    await activate(testApi);
    await activate(model);
    await activate(page.getByRole("option", { name: "second-model" }));
    await activate(save);
    await expect(panel.getByLabel("Remove saved key")).toHaveCount(0);
    await configure("Claude Code");
    await expect(panel.getByRole("button", { name: "Switch account" })).toBeVisible();
    await expect(model).toHaveValue("");
    await model.fill("sonnet");
    await activate(save);
    await configure("GitHub Copilot");
    await expect(model).toHaveValue("");
    await model.fill("discard");
    await activate(panel.getByRole("button", { name: "Cancel" }));
    await expect(model).toHaveValue("");
    await activate(page.locator("#settings-launch-machine"));
    await activate(page.getByRole("option", { name: OTHER_MACHINE_HOSTNAME }));
    await configure("Codex");
    await expect(page.locator("#settings-launch-machine")).toContainText(OTHER_MACHINE_HOSTNAME);
    await expect(model).toHaveValue("");
    await expect(key).toHaveCount(0);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (width === 360) {
      await page.setViewportSize({ width, height: 450 });
      await model.fill("mobile-draft");
      await expect(model).toBeInViewport();
      await page.setViewportSize({ width: 930, height: 530 });
      await expect(model).toHaveValue("mobile-draft");
      await expect(page.locator("#session-panel")).toBeHidden();
      await page.setViewportSize({ width, height: 820 });
      await expect(model).toHaveValue("mobile-draft");
    }
    await configure("Connection");
    await expect(page.locator("#disconnect")).toBeVisible();
    await expect(panel).toHaveCount(0);
    await configure("Application");
    await expect(page.locator("#install-app")).toBeVisible();
    await expect(page.locator("#disconnect")).toBeHidden();
    await configure("Sessions");
    await expect(page.locator("#settings-launcher")).toBeVisible();
    await expect(page.locator("#theme-toggle")).toBeHidden();
  });
});

for (const width of [1440, 320]) test(`Settings updates connected machines and recovers after restart at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 850 });
  const target = "9.12.0";
  const status = { current: manifest.version, latest: target, phase: "idle", error: null,
    daemons: ["one", "two"].map(id => ({ id, hostname: id, version: manifest.version })) };
  const requests = [];
  await page.route("**/api/updates", async route => {
    if (route.request().method() === "POST") {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) return route.fulfill({ json: { ...status, phase: "failed", error: "two: Close active workspace terminals before updating." } });
      status.current = target;
      for (const daemon of status.daemons) daemon.version = target;
      return route.fulfill({ json: { ...status, current: manifest.version, phase: "server" } });
    }
    return route.fulfill({ json: status });
  });
  await login(page);
  if (width <= 820) await page.locator("#conversation-nav-toggle").click();
  await expect(page.locator("#workspace-menu-toggle")).toContainText("Update");
  await page.locator("#workspace-menu-toggle").click();
  const row = page.locator(".settings-update");
  await expect(row).toContainText("2 connected daemons");
  const button = row.getByRole("button", { name: `Update to v${target}` });
  await button.click();
  await expect(row).toContainText("two: Close active");
  await expect(page.locator("#toast")).toBeHidden();
  await button.click();
  await expect(row.getByRole("button")).toBeDisabled();
  await expect(row.getByRole("button", { name: "Reload Web" })).toBeVisible();
  await expect(page.locator("#workspace-menu-toggle")).not.toContainText("Update");
  expect(requests).toEqual(Array(2).fill({ action: "install", version: target }));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

async function openUpdates(page, status, respond) {
  const actions = [];
  await page.route("**/api/updates", route => {
    const action = route.request().postDataJSON();
    if (action) actions.push(action);
    return route.fulfill({ json: actions.length ? respond(action, actions.length) : status });
  });
  await login(page);
  await page.locator("#workspace-menu-toggle").click();
  const row = page.locator(".settings-update");
  const button = row.getByRole("button");
  await expect(button).toHaveText(`Update to v${status.latest}`);
  await button.click();
  return { actions, row, button };
}

test("a superseded release requires a new check and confirmation, not a repeat install", async ({ page }) => {
  const status = { current: manifest.version, latest: "9.12.0", phase: "idle", error: null, daemons: [] };
  const { actions, row, button } = await openUpdates(page, status, action => {
    if (action?.action === "check") return { ...status, latest: "9.13.0" };
    if (action) return { ...status, phase: "preparing" };
    return { ...status, phase: "failed", error: "desk: The latest release changed. Check again." };
  });
  await expect(row).toContainText("release changed");
  await expect(button).toHaveText("Check for updates");
  await button.click();
  await expect(button).toHaveText("Update to v9.13.0");
  expect(actions).toEqual([{ action: "install", version: status.latest }, { action: "check" }]);
});

test("updates distinguish skipped daemons from successful upgrades without a retry loop", async ({ page }) => {
  const status = { current: manifest.version, latest: manifest.version, phase: "idle", error: null,
    daemons: ["desk", "laptop"].map(id => ({ id, hostname: id, version: "0.1.1" })) };
  const { row, button, actions } = await openUpdates(page, status, () => ({ ...status,
    daemons: status.daemons.map(peer => ({ ...peer, version: peer.id === "desk" ? null : status.latest })) }));
  await expect(row).toContainText("Updated: laptop");
  await expect(row).toContainText("Skipped (manual update required): desk");
  await expect(row).not.toContainText("Up to date");
  await expect(button).toHaveText("Check for updates");
  expect(actions).toEqual([{ action: "install", version: status.latest }]);
});

test("after a server restart, an unchanged daemon cannot hide Reload Web", async ({ page }) => {
  const status = { current: manifest.version, latest: "9.12.0", phase: "idle", error: null,
    daemons: [{ id: "desk", hostname: "desk", version: manifest.version }] };
  const { row, button } = await openUpdates(page, status, action => action
    ? { ...status, phase: "server" }
    : { ...status, current: status.latest });
  await expect(button).toHaveText("Reload Web");
  await expect(row).toContainText("Skipped (manual update required): desk");
});

test("a lost install response keeps polling without a second install", async ({ page }) => {
  const status = { current: manifest.version, latest: "9.12.0", phase: "idle", error: null, daemons: [] };
  let installs = 0, polls = 0;
  await page.route("**/api/updates", route => {
    if (route.request().method() === "POST") {
      installs++;
      return route.abort("connectionreset");
    }
    if (!installs) return route.fulfill({ json: status });
    return route.fulfill({ json: ++polls === 1 ? { ...status, phase: "preparing" } : { ...status, current: status.latest } });
  });
  await login(page);
  await page.locator("#workspace-menu-toggle").click();
  const row = page.locator(".settings-update");
  await row.getByRole("button", { name: `Update to v${status.latest}` }).click();
  await expect(row).toContainText("Reconnecting");
  await expect(row.getByRole("button")).toBeDisabled();
  await expect(row).toContainText("Preparing");
  await expect(row.getByRole("button")).toHaveText("Reload Web");
  expect(installs).toBe(1);
});

test("checking after a timeout restarts polling without repeating the install", async ({ page }) => {
  const now = Date.now();
  await page.clock.setFixedTime(now);
  const status = { current: manifest.version, latest: "9.12.0", phase: "idle", error: null, daemons: [] };
  const { actions, row, button } = await openUpdates(page, status, (action, count) =>
    action || count === 1 ? { ...status, phase: "preparing" } : { ...status, current: status.latest });
  await expect(row).toContainText("Preparing");
  await page.clock.setFixedTime(now + 11 * 60 * 1000);
  await expect(row).toContainText("Update not confirmed");
  await button.click();
  await expect(button).toHaveText("Reload Web");
  expect(actions.map(action => action.action)).toEqual(["install", "check"]);
});

test("catching up multiple daemons does not expect a newer server to downgrade", async ({ page }) => {
  const latest = "0.1.1";
  const daemons = ["0.1.0", "0.1.0", latest, manifest.version].map((version, i) => ({ id: `${i}`, hostname: `host-${i}`, version }));
  const status = { current: manifest.version, latest, phase: "idle", error: null, daemons };
  const { actions, row, button } = await openUpdates(page, status, action => action
    ? { ...status, phase: "daemons" }
    : { ...status, daemons: daemons.map(peer => peer.version === "0.1.0" ? { ...peer, version: latest } : peer) });
  await expect(row).toContainText("Waiting for daemons");
  await expect(row).toContainText(`Server v${manifest.version} · 4 connected daemons · Up to date`);
  await expect(button).toHaveText("Check for updates");
  expect(actions).toEqual([{ action: "install", version: latest }]);
});

for (const width of [1440, 390, 320]) test(`settings is an independent panel and preserves the conversation at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page); await page.locator("#message").fill("Preserve my draft");
  if (width <= 820) await page.locator("#conversation-nav-toggle").click();
  await page.locator("#workspace-menu-toggle").click();
  await expect(page.locator("#settings-page")).toBeVisible();
  if (width === 1440) {
    await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
    await expect(page.locator("#session-panel")).toBeVisible();
    await expect(page.locator("#sessions-page")).toHaveAttribute("inert", "");
  } else {
    await expect(page.locator("#session-panel")).toBeHidden();
    await expect(page.locator("#sessions-page")).toBeHidden();
  }
  const close = await page.getByRole("button", { name: "Close settings" }).boundingBox();
  expect(close.x - (await page.locator("#settings-page").boundingBox()).x).toBeLessThan(70);
  if (width < 821) {
    const trigger = await page.locator("#sidebar-trigger").boundingBox();
    expect(close.x).toBeGreaterThanOrEqual(trigger.x + trigger.width);
  }
  await expect(page.locator("#workspace-controls")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Notifications" })).toHaveCount(0);
  await expect(page.locator("#install-app")).toBeVisible();
  const versionRow = page.getByRole("region", { name: "Application", exact: true }).locator(".preference-row").filter({ hasText: "Web version" });
  const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" });
  const dirty = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" }).stdout;
  const suffix = commit.status === 0 ? ` · ${commit.stdout.trim()}${dirty ? "-dirty" : ""}` : "";
  await expect(versionRow.locator("code")).toHaveText(`v${manifest.version}${suffix}`);
  const builtAt = await versionRow.locator("time").getAttribute("datetime");
  expect(new Date(builtAt).toISOString()).toBe(builtAt);
  await expect(versionRow.locator("time")).toHaveText(`${builtAt.slice(0, 19).replace("T", " ")} UTC`);
  await expect(page.getByRole("switch", { name: "Hide tool calls" })).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Running indicator style" })).toHaveCount(0);
  const sessions = page.getByRole("region", { name: "Sessions", exact: true });
  const machine = sessions.locator("#settings-launch-machine");
  const launcher = sessions.locator("#settings-launcher");
  const model = sessions.locator("#settings-launch-model");
  await expect(model).toBeEnabled();
  const pairs = [
    [sessions.locator('label[for="settings-launch-machine"]'), machine],
    [sessions.getByText("Default launcher", { exact: true }), launcher],
    [sessions.locator('label[for="settings-launch-model"]'), model],
    [page.locator('label[for="search-time-zone"]'), page.locator("#search-time-zone")],
  ];
  const rightEdge = await machine.boundingBox();
  const column = rightEdge.x + rightEdge.width;
  for (const [label, control] of pairs) {
    const text = await label.boundingBox(), field = await control.boundingBox();
    expect(text.x + text.width).toBeLessThan(field.x);
    expect(text.y + text.height / 2).toBeCloseTo(field.y + field.height / 2, 0);
    expect(field.x + field.width).toBeCloseTo(column, 0);
    await expect(control).toHaveCSS("font-size", "13px");
    await expect(control).toHaveCSS("border-radius", "8px");
  }
  if (width === 1440) {
    await launcher.hover();
    await expect.poll(() => launcher.evaluate(el => {
      const style = getComputedStyle(el);
      const probe = document.createElement("div");
      probe.style.cssText = "color:var(--field-edge);background:var(--raised)";
      el.append(probe);
      const matches = style.borderColor === getComputedStyle(probe).color &&
        style.backgroundColor === getComputedStyle(probe).backgroundColor;
      probe.remove();
      return matches;
    })).toBe(true);
  }
  await launcher.press("Enter");
  await expect(page.getByRole("option", { name: "Herdr" })).toBeVisible();
  expect((await page.locator(".form-select-menu").boundingBox()).width).toBeCloseTo((await launcher.boundingBox()).width, 0);
  await page.keyboard.press("Escape");
  await expect(launcher).toBeFocused();
  await model.press("Enter");
  const picker = page.getByRole("dialog", { name: "Default model selection" });
  await expect(picker.getByRole("button", { name: "Copilot default", exact: true })).toBeVisible();
  await expect(picker).toBeInViewport({ ratio: 1 });
  if (width <= 390) await page.screenshot({ path: info.outputPath("settings-model-picker.png"), animations: "disabled", fullPage: true });
  await page.keyboard.press("Escape");
  await expect(model).toBeFocused();
  if (width === 1440) {
    await page.screenshot({ path: info.outputPath("settings-panel-light.png"), animations: "disabled", fullPage: true });
  }
  await page.locator("#theme-toggle").click();
  await page.screenshot({ path: info.outputPath("settings-panel.png"), animations: "disabled", fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(page.locator("#settings-page")).toBeHidden();
  await expect(page.locator("#message")).toHaveValue("Preserve my draft");
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await page.screenshot({ path: info.outputPath("workspace-after-settings.png"), animations: "disabled" });
});

test("preference storage failures stay in their own rows and clear after saving", async ({ page }) => {
  await login(page);
  await page.locator("#workspace-menu-toggle").click();
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "abr.confirm-session-close.v1" || key === "abr.search-time-zone.v1") throw new DOMException("Storage unavailable");
      return write.call(this, key, value);
    };
  });
  const toggle = page.getByRole("switch", { name: "Confirm before closing a session" });
  await toggle.click();
  const error = page.locator(".preference-row").filter({ has: toggle }).getByRole("alert");
  await expect(error).toContainText("this tab only");
  await page.locator("#search-time-zone").click();
  await page.getByRole("option", { name: "Device time zone" }).click();
  await expect(page.locator(".preference-row").filter({ has: page.locator("#search-time-zone") }).getByRole("alert")).toContainText("this tab only");
  await expect(page.locator("#toast")).toBeHidden();
  await toggle.click();
  await expect(error).toBeHidden();
});

test("install action uses the browser prompt", async ({ page }) => {
  await login(page);
  await page.locator("#workspace-menu-toggle").click();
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
});

test("dark mode uses a white home-screen mark and composer controls stay muted in both themes", async ({ page }) => {
  await page.setViewportSize({ width: 402, height: 874 });
  await page.emulateMedia({ colorScheme: "dark" });
  await login(page);
  const checkChrome = async () => {
    const header = await page.locator(".history-panel").evaluate(el => getComputedStyle(el).backgroundColor);
    await expect(page.locator("html")).toHaveCSS("background-color", header);
    await expect(page.locator("body")).toHaveCSS("background-color", header);
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", header);
  };
  await checkChrome();
  const icon = page.locator('link[rel="apple-touch-icon"]');
  const dark = await icon.getAttribute("href");
  const pixels = await icon.evaluate(async link => {
    const image = new Image();
    image.src = link.href;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = image.naturalWidth;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const pixel = coordinate => [...ctx.getImageData(coordinate, coordinate, 1, 1).data];
    return { corner: pixel(0), mark: pixel(canvas.width / 2) };
  });
  expect(pixels.corner).toEqual([23, 23, 23, 255]);
  expect(pixels.mark).toEqual([255, 255, 255, 255]);
  const checkToolbar = async () => {
    const muted = await page.locator("#message").evaluate(el => getComputedStyle(el, "::placeholder").color);
    await expect(page.locator("#composer-model")).toHaveCSS("color", muted);
    await expect(page.locator("#composer-model")).toHaveCSS("font-weight", "450");
    for (const selector of [".icon-plus", ".icon-camera", ".icon-queue", ".icon-chevron"]) {
      const icon = page.locator(`.composer-controls ${selector}`);
      await expect(icon).toHaveCSS("stroke", muted);
      await expect(icon).toHaveCSS("width", "16px");
    }
  };
  await checkToolbar();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(icon).not.toHaveAttribute("href", dark);
  await checkChrome();
  await checkToolbar();
});

test("the installed app shows a public offline fallback without conversation content", async ({ page, context, request }) => {
  await login(page);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  const manifestHref = await page.locator('link[rel="manifest"]').getAttribute("href");
  expect(manifestHref).toBe("/manifest.webmanifest");
  const manifestResponse = await request.get(manifestHref);
  expect(manifestResponse.status()).toBe(200);
  expect(manifestResponse.headers()["content-type"]).toContain("application/manifest+json");
  const manifest = await manifestResponse.json();
  expect(manifest.name).toBe("erga");
  expect(manifest.short_name).toBe("erga");
  expect(manifest.display).toBe("standalone");
  expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(true);
  for (const icon of manifest.icons) expect((await request.get(icon.src)).ok()).toBe(true);
  await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute("content", "yes");
  await expect(page.locator('meta[name="mobile-web-app-capable"]')).toHaveAttribute("content", "yes");
  await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute("content", "erga");
  const touchIconHref = await page.locator('link[rel="apple-touch-icon"]').getAttribute("href");
  expect(touchIconHref).toBe("/assets/erga-app-512.png");
  expect((await request.get(touchIconHref)).ok()).toBe(true);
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
    await expect(page.getByRole("status")).toHaveText("Server unavailable. Retrying automatically.");
    await expect(page.locator("body")).toContainText("Conversations are not cached offline.");
    await expect(page.locator("body")).not.toContainText("Payments API");
  } finally { await context.setOffline(false); }
});

test("a saved hide-tools preference no longer suppresses tool calls or running metrics after reload", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem("abr.hide-tool-calls.v1", "true"));
  const historyRequests = [];
  page.on("request", (req) => {
    const url = req.url();
    if (/\/api\/sessions\/[^/]+\/(bootstrap|sync|events)\?/.test(url)) historyRequests.push(url);
  });

  await login(page);
  await expect(page.locator("#events .tool-call").first()).toBeVisible();
  const startedAt = new Date().toISOString();
  await control(request, "events", { type: "user.message", prefix: "Run the checks", timestamp: startedAt });
  await control(request, "session", {
    id: PAYMENTS,
    patch: {
      activity: "running",
      usage: {
        turn: {
          startedAt,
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
  await control(request, "events", { type: "tool.execution_start", data: {
    toolCallId: "run-checks", toolName: "bash", toolDescription: "Check retry behavior",
    turnInputTokens: 14000, turnOutputTokens: 1200, usageInputTokens: 1000, usageOutputTokens: 100,
  } });
  const tokens = runningRow.locator(".activity-marker + .running-elapsed + .running-sep + .running-tokens");
  const description = page.locator('#events [data-tool-call-id="run-checks"] .tool-name');
  await expect(tokens).toHaveText("\u219114k \u21931.8k");
  await expect(tokens).toHaveAccessibleName("This reply: 14k input tokens, 1.8k output tokens");
  await expect(description).toHaveText("Check retry behavior");
  await expect(runningRow).not.toContainText("Check retry behavior");
  await page.screenshot({ path: info.outputPath("running-row-with-tools-desktop.png"), animations: "disabled" });

  // Finishing a tool never replaces its description with a counter.
  await control(request, "events", { type: "tool.execution_complete", data: { toolCallId: "run-checks", success: true } });
  await control(request, "session", {
    id: PAYMENTS,
    patch: {
      activity: "running",
      usage: {
        turn: {
          startedAt,
          toolCount: 5,
          activeToolCount: 0,
          inputTokens: 24800,
          outputTokens: 3100,
          reportedAt: new Date().toISOString(),
        },
      },
    },
  });
  await expect(runningRow).not.toContainText(/\d+ tools?/);
  await expect(runningRow.locator(".running-tokens")).toHaveText("\u219124.8k \u21933.1k");

  // Persists across reload and fits cleanly on 390px mobile viewport without horizontal overflow.
  historyRequests.length = 0;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.locator("#events article").first()).toBeVisible();
  await expect(description).toHaveText("Check retry behavior");
  expect(historyRequests.length).toBeGreaterThan(0);
  expect(historyRequests.some(url => new URL(url).searchParams.has("excludeTools"))).toBe(false);
  await expect(runningRow.locator(".running-tokens")).toHaveText("\u219124.8k \u21933.1k");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("running-row-with-tools-mobile.png"), animations: "disabled" });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(runningRow).toHaveText(/↑24\.8k ↓3\.1k·Reconnecting$/);
  expect(await runningRow.evaluate(row => row.scrollWidth <= row.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("running-row-reconnecting.png"), animations: "disabled" });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(runningRow).not.toContainText("Reconnecting");
  await control(request, "events", { type: "user.message", prefix: "Begin a new reply" });
  await expect(page.locator("#events")).toContainText("Begin a new reply");
  await expect(runningRow).toBeVisible();
  await expect(runningRow.locator(".running-tokens")).toHaveCount(0);
});
