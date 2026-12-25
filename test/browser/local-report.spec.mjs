import { test, expect } from "@playwright/test";
import { expandSessionProjects, CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE, OTHER_MACHINE } from "./fixtures.mjs";
import { openMachine } from "./panels.mjs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { strToU8, zipSync } from "fflate";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true); return response.json();
}
async function setup(page, request, format, machineId = MACHINE) {
  await control(request, "reset");
  const response = await request.post(`/api/machines/${machineId}/workspace`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { operation: "info" },
  });
  const { root } = await response.json(), path = `${root}/reports/interactive.html`;
  const href = format === "relative" ? "./reports/interactive.html" : format === "file" ? pathToFileURL(path).href : path;
  await control(request, "session", { id: PAYMENTS, patch: { cwd: root, machineId } });
  await control(request, "events", { id: PAYMENTS, type: "assistant.message", prefix: `[Open report](${href})`, count: 1 });
  await page.goto("/"); await page.locator("#token").fill(TEST_TOKEN); await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Preserved draft");
  return { root, path };
}
for (const [width, format] of [[1440, "relative"], [390, "file"], [1440, "absolute"]]) {
  test(`${format} file links open the session Files panel at ${width}px`, async ({ page, context, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const { root, path } = await setup(page, request, format);
    const requests = [];
    page.on("request", request => requests.push(request.url()));
    const link = page.getByRole("link", { name: "Open report", exact: true });
    await expect(link).not.toHaveAttribute("target", "_blank");
    await link.click();
    await expect(page.locator("#sessions-page")).toBeVisible();
    await expect(page.locator("#session-tools-panel")).toBeVisible();
    const address = page.getByRole("textbox", { name: "Working folder", exact: true });
    await expect(address).toHaveValue(path);
    await address.focus();
    await expect(address).toHaveCSS("box-shadow", "none");
    await address.fill(`${root}/another-folder`);
    await address.press("Escape");
    await expect(address).toHaveValue(path);
    await expect(address).not.toBeFocused();
    await address.press("Enter");
    await expect(page.locator(".session-files > .file-pane-note")).toHaveCount(0);
    const preview = page.frameLocator(".file-html-preview:visible");
    await expect(preview.getByRole("heading", { name: "Interactive local report" })).toBeVisible();
    await expect(preview.locator("#inline")).toHaveText("Waiting");
    await expect(preview.locator("#chart")).toHaveCSS("color", "rgb(12, 34, 56)");
    await expect(preview.locator("#chart")).toBeVisible();
    await page.emulateMedia({ media: "print" });
    await expect(preview.locator("#chart")).toBeHidden();
    await page.emulateMedia({ media: "screen" });
    await expect.poll(() => preview.locator("#local-image").evaluate(image => image.naturalWidth)).toBe(12);
    await expect(page.locator(".file-html-preview:visible")).toHaveAttribute("sandbox", "allow-same-origin");
    await expect(preview.locator("#count")).toHaveText("0");
    expect(await preview.locator("body").evaluate(() => typeof window.count)).not.toBe("number");
    expect(context.pages()).toHaveLength(1);
    expect(requests.some(url => url.includes("/local-report") || /\/files\/[a-f0-9-]{36}\//.test(url))).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("built-in-file-browser.png"), animations: "disabled" });
    if (width < 820) {
      await page.locator("#session-tools-nav-toggle").click();
      await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
      await expect(page.locator("#session-tools-panel")).toBeHidden();
      await page.locator("#conversation-nav-toggle").click();
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
      await expect(address).toHaveValue(path);
      await page.locator("#session-tools-choice").click();
      await page.getByRole("menuitem", { name: "Messages", exact: true }).click();
    } else await page.getByRole("button", { name: "Close session tools", exact: true }).click();
    await expect(page.locator("#message")).toHaveValue("Preserved draft");
    await page.getByRole("link", { name: "Open report", exact: true }).click();
    await expect(page.getByRole("tab", { name: "interactive.html", exact: true })).toHaveCount(1);
    await expect(preview.getByRole("heading", { name: "Interactive local report" })).toBeVisible();
    await page.getByRole("tab", { name: "interactive.html", exact: true }).press("Delete");
    await expect(page.locator("#session-file-list")).toBeVisible();
    await expect(page.getByRole("tablist", { name: "Open session files" })).toBeHidden();
    await expect(address).toHaveValue(root);
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
}

for (const phone of [false, true]) test.describe(`sandbox links on ${phone ? "phone" : "desktop"}`, () => {
  test.use({ viewport: { width: phone ? 390 : 1440, height: 844 }, isMobile: phone, hasTouch: phone });
  test("assistant HTML, ZIP and image targets survive Markdown rendering", async ({ page, request }, info) => {
    const { root, path } = await setup(page, request, "relative");
    const zip = zipSync({ "chart.txt": strToU8("chart data") });
    const archive = `${root}/charts.zip`;
    await writeFile(archive, zip);
    try {
      const content = `**[打开交互式轨迹图](sandbox:${path})** · [下载全部图表 ZIP](sandbox:${archive})\n\n` +
        `## 轨迹总览\n\n![Copilot 与 CC 轨迹对比](sandbox:${root}/reports/pixel.svg)`;
      await control(request, "events", { id: PAYMENTS, type: "assistant.message", data: { content }, count: 1 });
      const link = name => page.getByRole("link", { name, exact: true });
      const click = locator => phone ? locator.tap() : locator.click();
      const report = link("打开交互式轨迹图"), download = link("下载全部图表 ZIP");
      for (const item of [report, download, link("Copilot 与 CC 轨迹对比")]) {
        await expect(item).toHaveCSS("text-decoration-line", "underline");
        await expect(item).toHaveAttribute("href", "#");
      }
      await expect(report).toHaveAttribute("title", path);
      await expect(download).toHaveAttribute("title", archive);
      await expect(page.locator(".markdown p").filter({ has: link("Copilot 与 CC 轨迹对比") })).toHaveText("Copilot 与 CC 轨迹对比");
      await page.screenshot({ path: info.outputPath("artifact-links.png"), fullPage: true });
      await click(report);
      const preview = page.frameLocator(".file-html-preview:visible");
      await expect(preview.getByRole("heading", { name: "Interactive local report" })).toBeVisible();
      await expect(preview.locator("#inline")).toHaveText("Waiting");
      if (phone) {
        await page.locator("#session-tools-choice").click();
        await page.getByRole("menuitem", { name: "Messages", exact: true }).click();
      } else {
        await click(link("Copilot 与 CC 轨迹对比"));
        await expect(page.getByRole("tab", { name: "pixel.svg", exact: true })).toBeVisible();
      }
      const [file] = await Promise.all([page.waitForEvent("download"), click(download)]);
      expect(file.suggestedFilename()).toBe("charts.zip");
      expect((await readFile(await file.path())).equals(zip)).toBe(true);
      await expect(page.getByRole("tab", { name: "charts.zip", exact: true })).toBeVisible();
    } finally { await unlink(archive); }
  });
});

test("local-only HTML setting persists and reads a complete report with a module", async ({ page, request }) => {
  const { root } = await setup(page, request, "relative");
  await page.locator("#workspace-menu-toggle").click();
  await page.getByRole("switch", { name: "Interactive HTML previews" }).click();
  await page.locator(".settings-back").click();
  await control(request, "events", { id: PAYMENTS, type: "assistant.message", count: 1,
    prefix: `[Large report](${root}/reports/large.html)` });
  await page.reload();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.getByRole("link", { name: "Large report" }).click();
  const report = page.frameLocator(".file-html-preview:visible");
  await expect(report.locator("#large-tail")).toBeVisible();
  await expect(report.locator("#module-result")).toHaveText("Module ready");
  await expect(report.locator("#root-data")).toHaveText("Local report data");
});

for (const phone of [false, true]) test.describe(`interactive HTML on ${phone ? "phone" : "desktop"}`, () => {
  test.use({ viewport: { width: phone ? 390 : 1440, height: 844 }, isMobile: phone, hasTouch: phone });
  test("opt-in runs local reports without granting app access", async ({ page, request }, info) => {
    await setup(page, request, "relative");
    const click = locator => phone ? locator.tap() : locator.click();
    if (phone) await click(page.locator("#conversation-nav-toggle"));
    await click(page.locator("#workspace-menu-toggle"));
    const toggle = page.getByRole("switch", { name: "Interactive HTML previews" });
    await expect(toggle).not.toBeChecked();
    await click(toggle);
    const origins = page.getByLabel("Trusted HTTPS origins");
    await origins.fill("https://*.invalid");
    await origins.press("Enter");
    await expect(origins).toHaveAttribute("aria-invalid", "true");
    await origins.fill("https://reports.invalid");
    await origins.press("Enter");
    await expect(origins).toHaveAttribute("aria-invalid", "false");
    await page.screenshot({ path: info.outputPath("preview-settings.png"), fullPage: true });
    await click(page.locator(".settings-back"));
    const hits = [];
    await page.route("https://*.invalid/**", route => {
      hits.push(route.request().url());
      const path = new URL(route.request().url()).pathname;
      if (path === "/report.js") return route.fulfill({ contentType: "text/javascript", body: "window.remoteScript = true" });
      if (path === "/report.css") return route.fulfill({ contentType: "text/css", body: "#chart{font-size:21px}" });
      if (path === "/logo.svg") return route.fulfill({ contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="31" height="10"></svg>' });
      return route.fulfill({ body: "remote data", headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await click(page.getByRole("link", { name: "Open report" }));
    const frame = page.locator(".file-html-preview:visible");
    const report = page.frameLocator(".file-html-preview:visible");
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(report.locator("#inline")).toHaveText("Inline JavaScript ready");
    await expect(report.locator("#external-script")).toHaveText("Local JavaScript ready");
    await expect(report.locator("#data")).toHaveText("Local report data");
    await expect(report.locator("#chart")).toBeVisible();
    await expect(report.locator("#chart")).toHaveCSS("color", "rgb(12, 34, 56)");
    await expect.poll(() => report.locator("#local-image").evaluate(image => image.naturalWidth)).toBe(12);
    await click(report.locator("#increment"));
    await expect(report.locator("#count")).toHaveText("1");
    await page.screenshot({ path: info.outputPath("interactive-preview.png"), fullPage: true });
    await report.locator("body").evaluate(body => {
      const script = document.createElement("script"), css = document.createElement("link");
      script.src = "https://reports.invalid/report.js";
      css.rel = "stylesheet";
      css.href = "https://reports.invalid/report.css";
      const image = new Image(), blocked = new Image();
      image.src = "https://reports.invalid/logo.svg";
      blocked.src = "https://other.invalid/blocked.svg";
      body.append(script, css, image, blocked);
    });
    await expect.poll(() => report.locator("body").evaluate(() => window.remoteScript)).toBe(true);
    await expect(report.locator("#chart")).toHaveCSS("font-size", "21px");
    await expect.poll(() => report.locator('img[src$="logo.svg"]').evaluate(image => image.naturalWidth)).toBe(31);
    expect(await report.locator("body").evaluate(async () => {
      const denied = read => { try { read(); return false; } catch { return true; } };
      return [window.origin, denied(() => parent.document), denied(() => document.cookie),
        await fetch("https://reports.invalid/data").then(r => r.text()),
        await fetch("https://other.invalid/data").catch(() => "blocked"),
        (await fetch("../README.txt")).status];
    })).toEqual(["null", true, true, "remote data", "blocked", 404]);
    expect(hits.sort()).toEqual(["data", "logo.svg", "report.css", "report.js"].map(path => `https://reports.invalid/${path}`));
    if (phone) await click(page.locator("#session-tools-nav-toggle"));
    await click(page.locator("#workspace-menu-toggle"));
    await click(toggle);
    await click(page.locator(".settings-back"));
    await expect(frame).toHaveAttribute("sandbox", "allow-same-origin");
    await expect(report.locator("#inline")).toHaveText("Waiting");
  });
});

test("Files hover stays centered inside the navigation and footer controls", async ({ page, request }, info) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await setup(page, request, "relative");
  await page.getByRole("link", { name: "Open report" }).click();
  const panel = page.locator(".session-files");
  const background = button => button.evaluate(el => getComputedStyle(el, "::before").backgroundColor);
  const back = panel.getByRole("button", { name: "Back folder" });
  await expect(back).toBeDisabled();
  const clear = await background(back);
  let hover;
  for (const name of ["Hide file sidebar", "Session working folder", "Source"]) {
    const button = panel.getByRole("button", { name, exact: true });
    await expect(button).toBeVisible();
    const before = await button.boundingBox();
    expect(await background(button)).toBe(clear);
    await button.hover();
    hover ??= await background(button);
    expect(hover).not.toBe(clear);
    expect(await background(button)).toBe(hover);
    expect(await button.boundingBox()).toEqual(before);
    const size = await button.evaluate(el => {
      const surface = getComputedStyle(el, "::before");
      return [surface.width, surface.height, surface.top, surface.bottom];
    });
    expect(size[0]).toBe(size[1]);
    expect(size[2]).toBe(size[3]);
  }
  await page.screenshot({ path: info.outputPath("files-hover-dark.png"), animations: "disabled" });
});

test("session changes and open tabs download the right-clicked file", async ({ page, request }) => {
  const { root, path } = await setup(page, request, "relative");
  const other = `${root}/small.txt`;
  await page.route("**/workspace", route => route.request().postDataJSON().operation === "git-status"
    ? route.fulfill({ json: { operation: "git-status", root, branch: "fixture",
      entries: [path, other].map(path => ({ path, status: "M", staged: false, unstaged: true, untracked: false, conflicted: false })) } })
    : route.continue());
  await page.getByRole("link", { name: "Open report" }).click();
  const tab = page.getByRole("tab", { name: "interactive.html", exact: true });
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  const row = page.locator(".session-change-row").filter({ hasText: "small.txt" });
  for (const [target, file] of [[row, other], [tab, path]]) {
    await target.click({ button: "right" });
    const pending = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "Download", exact: true }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe(file.split("/").at(-1));
    expect((await readFile(await download.path())).equals(await readFile(file))).toBe(true);
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: "small.txt", exact: true })).toHaveCount(0);
  }
  await page.route("**/workspace", route => route.request().postDataJSON().operation === "file-serve"
    ? route.fulfill({ status: 404, json: { code: "machine_workspace", error: "File no longer exists" } }) : route.fallback());
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Download", exact: true }).click();
  await expect(page.locator(".session-files").getByRole("alert")).toContainText("File no longer exists");
});

test("session Source supports desktop word selection, dragging and find after an editor upgrade", async ({ page, request }) => {
  const { root } = await setup(page, request, "relative");
  await control(request, "events", { id: PAYMENTS, type: "assistant.message", prefix: `[Open source](${root}/src/search.ts)`, count: 1 });
  const panel = page.getByRole("region", { name: "Session files" });
  const content = "const source_token = 1;\nuse(source_token);\n";
  await page.route("**/workspace", route => {
    const query = route.request().postDataJSON();
    return ["file", "file-document"].includes(query.operation) && query.path.endsWith("/src/search.ts")
      ? route.fulfill({ json: { operation: query.operation, path: query.path, content, size: content.length, binary: false, truncated: false } })
      : route.continue();
  });
  const bundle = page.waitForRequest(request => new URL(request.url()).pathname === "/assets/source-view.js");
  await page.getByRole("link", { name: "Open source", exact: true }).click();
  const source = panel.getByRole("textbox", { name: "File source" });
  const line = source.locator(".cm-line").first();
  await expect(line).toHaveText("const source_token = 1;");
  const point = (token, offset) => line.getByText(token, { exact: true }).evaluate((el, offset) => {
    const range = document.createRange();
    range.setStart(el.firstChild, offset); range.setEnd(el.firstChild, offset + 1);
    const r = range.getBoundingClientRect();
    return { x: r.x + 1, y: r.y + r.height / 2 };
  }, offset);
  const selected = () => page.evaluate(() => getSelection()?.toString());
  const a = await point("const", 0), b = await point("source_token", 6);
  await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x, b.y, { steps: 8 }); await page.mouse.up();
  await expect.poll(selected).toBe("const source");
  await page.mouse.dblclick(b.x, b.y);
  await expect.poll(selected).toBe("source_token");
  expect(await line.getByText("source_token", { exact: true }).evaluate(el => getComputedStyle(el, "::selection").backgroundColor))
    .not.toBe("rgba(0, 0, 0, 0)");
  await expect(source.locator(".cm-selectionMatch")).toContainText("source_token");
  await page.keyboard.press("Control+f");
  const find = panel.getByRole("search", { name: "Find in file" }), input = find.getByRole("textbox");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("source_token");
  await input.press("Escape");
  await page.locator("#session-tools-choice").focus();
  await page.keyboard.press("Control+f");
  await expect(input).toBeFocused();
  await input.press("Enter");
  await expect(find.locator("output")).toHaveText("2 / 2");
  await input.press("Escape");
  await expect(source).toBeFocused();
  await source.press("Escape");
  await expect(panel).toBeVisible();
  await expect(source).toBeFocused();
  await panel.getByRole("button", { name: "Find in file", exact: true }).click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("source_token");
  const entry = await page.locator('script[type="module"][src]').getAttribute("src");
  const build = new URL(entry, page.url()).searchParams.get("build");
  expect(build).toBeTruthy();
  expect(new URL((await bundle).url()).searchParams.get("build")).toBe(build);
  await expect(page.locator("#message")).toHaveValue("Preserved draft");
});

test("sending leaves Session Files untouched and a resumed diff stays visible until its replacement arrives", async ({ page, request }) => {
  await page.clock.install();
  const { root, path } = await setup(page, request, "relative");
  const command = Promise.withResolvers(), refresh = Promise.withResolvers();
  const reads = [];
  let revision = 0;
  await page.route("**/workspace", async route => {
    const { operation } = route.request().postDataJSON();
    reads.push(operation);
    if (operation === "git-status") return route.fulfill({ json: { operation, root, branch: "fixture", entries: [
      { path, status: "M", staged: false, unstaged: true, untracked: false, conflicted: false },
    ] } });
    if (operation === "git-lines") return route.fulfill({ json: { operation, path, lines: [] } });
    if (operation !== "git-diff") return route.continue();
    if (revision) await refresh.promise;
    await route.fulfill({ json: { operation, path, content: `+diff version ${revision}`, truncated: false } });
  });
  await page.route("**/api/commands", async route => { await command.promise; await route.continue(); });
  await page.getByRole("link", { name: "Open report" }).click();
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  await page.getByRole("button", { name: "Source", exact: true }).click();
  await page.getByRole("button", { name: "Diff", exact: true }).click();
  const diff = page.getByRole("textbox", { name: "Git diff" }), row = page.locator(".session-change-row");
  await expect(diff).toHaveText("+diff version 0");
  await expect(row).toContainText("interactive.html");
  reads.length = 0;
  try {
    await page.locator("#message").press("Enter");
    const composer = page.locator("#message-form");
    await expect(composer).toHaveAttribute("aria-busy", "true");
    await expect(diff).toBeVisible();
    await expect(row).toBeVisible();
    command.resolve();
    await expect(composer).toHaveAttribute("aria-busy", "false");
    await page.clock.runFor(100);
    expect(reads).toEqual([]);

    await page.locator("#workspace-menu-toggle").click();
    revision++;
    await page.getByRole("button", { name: "Close settings" }).click();
    await expect.poll(() => reads.includes("git-diff")).toBe(true);
    await expect(diff).toBeVisible();
    await expect(diff).toHaveText("+diff version 0");
    await expect(row).toBeVisible();
    refresh.resolve();
    await expect(diff).toHaveText("+diff version 1");
  } finally { command.resolve(); refresh.resolve(); }
});

test("background report refresh keeps the visible file and the latest scroll position while assets load", async ({ page, request }) => {
  await page.clock.install();
  const { path } = await setup(page, request, "relative");
  let version = 0, pending = false;
  const { promise, resolve } = Promise.withResolvers();
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (["file", "file-document"].includes(query.operation) && query.path === path) {
      const content = `<link rel="stylesheet" href="report.css"><h1>Version ${version}</h1>${"<p>Report row</p>".repeat(100)}`;
      return route.fulfill({ json: { operation: query.operation, path, size: content.length, content, truncated: false, binary: false } });
    }
    if (version && query.operation === "asset" && query.url === "report.css") { pending = true; await promise; }
    return route.continue();
  });
  await page.getByRole("link", { name: "Open report" }).click();
  const iframe = page.locator(".file-html-preview:visible"), preview = iframe.contentFrame();
  await expect(preview.getByRole("heading")).toHaveText("Version 0");
  try {
    version++;
    await page.clock.fastForward(60100);
    await expect.poll(() => pending).toBe(true);
    await expect(iframe).toHaveCSS("opacity", "1");
    await expect(page.locator(".file-document")).toHaveAttribute("data-loading", "false");
    await expect(preview.getByRole("heading")).toHaveText("Version 0");
    await preview.locator("body").evaluate(() => window.scrollTo(0, 420));
  } finally { resolve(); }
  await expect(preview.getByRole("heading")).toHaveText("Version 1");
  expect(await preview.locator("body").evaluate(() => window.scrollY)).toBe(420);
});

async function expectFullFileTab(tab) {
  const geometry = await tab.evaluate(async button => {
    await document.fonts.ready;
    const label = button.querySelector("span"), wrapper = button.closest(".session-file-tab");
    const range = document.createRange();
    range.selectNodeContents(label);
    const name = range.getBoundingClientRect(), close = wrapper.querySelector(".session-file-tab-close").getBoundingClientRect();
    const indicator = getComputedStyle(wrapper, "::after");
    return {
      nameFits: name.left >= button.getBoundingClientRect().left && name.right + 1 <= close.left &&
        (getComputedStyle(label).overflowX === "visible" || name.right + 1 <= label.getBoundingClientRect().right),
      indicatorWidth: parseFloat(indicator.width), tabWidth: wrapper.getBoundingClientRect().width,
    };
  });
  expect(geometry.nameFits).toBe(true);
  expect(Math.abs(geometry.indicatorWidth - geometry.tabWidth)).toBeLessThan(1);
}

test("overflowing file tabs scroll without a visible bar or hover path and double-click pins previews", async ({ page, request }) => {
  const { root } = await setup(page, request, "relative");
  const names = ["q38-rl.md", ...Array.from({ length: 4 }, (_, i) => `long-file-name-for-tab-overflow-${i}.txt`)];
  const reads = new Map();
  await page.route("**/workspace", route => {
    const query = route.request().postDataJSON();
    if (query.operation === "git-status") return route.fulfill({ json: { operation: "git-status", root, branch: "fixture",
      entries: names.map(name => ({ path: `${root}/${name}`, status: "?", untracked: true, staged: false, unstaged: true, conflicted: false })) } });
    const name = query.path?.split("/").at(-1);
    if (query.operation !== "file-document" || !names.includes(name)) return route.continue();
    reads.set(name, (reads.get(name) ?? 0) + 1);
    return route.fulfill({ json: { operation: "file-document", path: query.path, content: name, size: name.length, binary: false, truncated: false } });
  });
  await page.getByRole("link", { name: "Open report" }).click();
  const strip = page.getByRole("tablist", { name: "Open session files" });
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  const row = name => page.locator(".session-change-row").filter({ hasText: name });
  const report = strip.getByRole("tab", { name: "interactive.html" });
  await report.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Keep tab open" }).click();
  await row(names[0]).click();
  await expect(strip.getByRole("tab", { name: names[0] })).toHaveCSS("font-style", "italic");
  await expectFullFileTab(strip.getByRole("tab", { name: names[0] }));
  await row(names[1]).dblclick();
  await expect(strip.getByRole("tab", { name: names[0] })).toHaveCount(0);
  await expect(strip.getByRole("tab", { name: names[1] })).toHaveCSS("font-style", "normal");
  for (const name of names.slice(2)) await row(name).dblclick();
  await expect(strip.getByRole("tab")).toHaveCount(5);
  await expect(strip).toHaveCSS("scrollbar-width", "none");
  await expect.poll(() => strip.evaluate(el => el.scrollWidth > el.clientWidth && el.scrollLeft > 0)).toBe(true);
  const last = strip.getByRole("tab", { name: names.at(-1) });
  await expectFullFileTab(last);
  await last.hover();
  await expect(last).toHaveAccessibleDescription(`${root}/${names.at(-1)}`);
  await expect(strip.locator("[title]")).toHaveCount(0);
  await row(names.at(-1)).hover();
  await expect(page.locator(".session-change-list [title]")).toHaveCount(0);
  await last.press("Home");
  await expect(report).toBeFocused();
  await expect(report).toBeInViewport({ ratio: 1 });
  expect([...reads.values()]).toEqual([1, 1, 1, 1, 1]);
});

test("returning to a file tab shows cached text while its revision is checked", async ({ page, request }) => {
  const { root } = await setup(page, request, "relative");
  await control(request, "events", { id: PAYMENTS, type: "assistant.message",
    prefix: `[Open small](${root}/small.txt) [Open README](${root}/README.txt)`, count: 1 });
  const gate = Promise.withResolvers();
  let reads = 0, checks = 0;
  await page.route("**/workspace", async route => {
    const { operation, path } = route.request().postDataJSON();
    if (path !== `${root}/small.txt`) return route.continue();
    if (operation === "file-stat") {
      checks++;
      await gate.promise;
      return route.fulfill({ json: { operation, path, revision: "second" } });
    }
    if (operation !== "file-document") return route.continue();
    const content = ++reads === 1 ? "Original text" : "Updated text";
    return route.fulfill({ json: { operation, path, content, revision: reads === 1 ? "first" : "second",
      size: content.length, binary: false, truncated: false } });
  });
  const source = page.getByRole("textbox", { name: "File source", exact: true });
  const tab = page.getByRole("tab", { name: "small.txt", exact: true });
  try {
    await page.getByRole("link", { name: "Open report" }).click();
    await expect(page.frameLocator(".file-html-preview:visible").getByRole("heading", { name: "Interactive local report" })).toBeVisible();
    await page.getByRole("link", { name: "Open small" }).click();
    await expect(source).toContainText("Original text");
    await tab.dblclick();
    await page.getByRole("link", { name: "Open README" }).click();
    await expect(source).toContainText("Machine workspace fixture");
    await tab.click();
    await expect.poll(() => checks).toBe(1);
    await expect(source).toContainText("Original text");
    expect(reads).toBe(1);
    gate.resolve();
    await expect(source).toContainText("Updated text");
    expect(reads).toBe(2);
  } finally { gate.resolve(); }
});

test("editor tabs reorder without switching files and close relative to the clicked tab", async ({ page, request }, info) => {
  const { root } = await setup(page, request, "relative");
  await control(request, "events", { id: PAYMENTS, type: "assistant.message",
    prefix: `[Open small](${root}/small.txt) [Open README](${root}/README.txt)`, count: 1 });
  const strip = page.getByRole("tablist", { name: "Open session files" }), tabs = strip.getByRole("tab");
  const tab = name => strip.getByRole("tab", { name, exact: true });
  const names = ["interactive.html", "small.txt", "README.txt"];
  await page.getByRole("link", { name: "Open report" }).click();
  await tab(names[0]).dblclick();
  await page.getByRole("link", { name: "Open small" }).click();
  await tab(names[0]).click();
  await page.getByRole("link", { name: "Open README" }).click();
  await expect(tabs).toHaveText(names);
  await expect(tab(names[1])).toHaveCSS("font-style", "italic");
  await expect(tab(names[2])).toHaveCSS("font-style", "italic");
  const listRect = await page.locator("#session-file-list").boundingBox(), stripRect = await strip.boundingBox();
  expect(stripRect.x).toBeGreaterThanOrEqual(listRect.x + listRect.width - 1);
  expect(Math.abs(stripRect.y - listRect.y)).toBeLessThan(2);
  await page.screenshot({ path: info.outputPath("editor-tabs-desktop.png") });
  await page.getByRole("button", { name: "Hide file sidebar" }).click();
  await tab(names[1]).dragTo(tab(names[0]), { targetPosition: { x: 4, y: 12 } });
  await expect(tabs).toHaveText([names[1], names[0], names[2]]);
  await expect(tab(names[2])).toHaveAttribute("aria-selected", "true");
  await tab(names[2]).press("Alt+Shift+ArrowLeft");
  await expect(tabs).toHaveText([names[1], names[2], names[0]]);
  await expect(tab(names[2])).toBeFocused();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("abr.reading-state.v1"))?.sessionFileStates?.[0]?.[4]?.files?.map(f => f.path.split("/").at(-1))))
    .toEqual([names[1], names[2], names[0]]);
  await page.reload();
  await expect(tabs).toHaveText([names[1], names[2], names[0]]);
  const menu = page.getByRole("menu", { name: "File tab actions" });
  await tab(names[1]).click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Move tab left" })).toHaveAttribute("data-disabled", "");
  await menu.getByRole("menuitem", { name: "Move tab right" }).click();
  await expect(tabs).toHaveText([names[2], names[1], names[0]]);
  await expect(tab(names[2])).toHaveAttribute("aria-selected", "true");
  await tab(names[1]).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Close tabs to the right" }).click();
  await expect(tabs).toHaveText([names[2], names[1]]);
  await expect(tab(names[2])).toHaveAttribute("aria-selected", "true");
  await tab(names[1]).click({ button: "right" });
  await menu.getByRole("menuitem", { name: "Close other tabs" }).click();
  await expect(tabs).toHaveText([names[1]]);
  await expect(tab(names[1])).toHaveAttribute("aria-selected", "true");
  await tab(names[1]).click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Close other tabs" })).toHaveAttribute("data-disabled", "");
  await menu.getByRole("menuitem", { name: "Close all tabs" }).click();
  await expect(strip).toBeHidden();
  await expect(page.locator("#session-file-list")).toBeVisible();
  await expect(page.locator("#session-file-preview")).toContainText("Select a file");
});

test.describe("touch file tabs", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("the tab strip belongs to the document, not the file tree", async ({ page, request }, info) => {
    await setup(page, request, "relative");
    await page.getByRole("link", { name: "Open report" }).tap();
    const strip = page.getByRole("tablist", { name: "Open session files" });
    await expect(strip).toBeVisible();
    await expect(page.locator("#session-file-list")).toBeHidden();
    await expect(page.frameLocator(".file-html-preview:visible").getByRole("heading")).toBeVisible();
    const center = async icon => {
      const box = await icon.boundingBox();
      return box.x + box.width / 2;
    };
    expect(await center(page.locator(".file-navigation-actions .icon-sidebar")))
      .toBe(await center(page.locator("#session-tools-nav-toggle .icon-sidebar")));
    await page.screenshot({ path: info.outputPath("editor-tabs-mobile.png") });
    await page.getByRole("button", { name: "Show file sidebar" }).tap();
    await expect(page.locator("#session-file-list")).toBeVisible();
    await expect(strip).toBeHidden();
    await page.getByRole("button", { name: "Hide file sidebar" }).tap();
    const tab = strip.getByRole("tab", { name: "interactive.html" });
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(tab).toHaveCSS("font-style", "italic");
    await expectFullFileTab(tab);
    await tab.tap(); await tab.tap();
    await expect(tab).toHaveCSS("font-style", "normal");
    const rect = await tab.boundingBox(), touch = await page.context().newCDPSession(page);
    try {
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }] });
      await expect(page.getByRole("menu", { name: "File tab actions" })).toBeVisible();
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } finally { await touch.detach(); }
    await page.getByRole("menuitem", { name: "Close all tabs" }).tap();
    await expect(strip).toBeHidden();
    await expect(page.locator("#session-file-list")).toBeVisible();
  });
});

test("file links select their owning machine rather than the previous machine selection", async ({ page, request }) => {
  const { path } = await setup(page, request, "relative");
  await openMachine(page, OTHER_MACHINE);
  await expect(page.locator(".machine-target-footer")).toHaveAttribute("data-machine-id", OTHER_MACHINE);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const documentRead = page.waitForRequest(request => request.url().endsWith("/workspace")
    && request.postDataJSON()?.path === path);
  await page.getByRole("link", { name: "Open report", exact: true }).click();
  expect((await documentRead).url()).toContain(`/machines/${MACHINE}/workspace`);
  await expect(page.locator("#sessions-page")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Payments API", level: 1 })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Working folder", exact: true })).toHaveValue(path);
});

test("missing file links show a centered preview error without moving the sidebar", async ({ page, context, request }) => {
  const { root } = await setup(page, request, "relative");
  await control(request, "events", { id: PAYMENTS, type: "assistant.message",
    prefix: `[Missing file](${root}/../missing-folder/missing.txt)`, count: 1 });
  await page.getByRole("link", { name: "Open report", exact: true }).click();
  await expect(page.frameLocator(".file-html-preview:visible").getByRole("heading")).toBeVisible();
  await page.getByRole("tab", { name: "interactive.html" }).dblclick();
  const sidebar = page.locator("#session-file-list"), before = await sidebar.boundingBox();
  await page.getByRole("link", { name: "Missing file", exact: true }).click();
  const error = page.locator("#session-file-preview .file-document-empty").getByRole("alert");
  await expect(error).toHaveText("File or directory no longer exists");
  await expect(page.getByRole("tab", { name: "missing.txt" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("textbox", { name: "Working folder" })).toHaveValue(`${dirname(root)}/missing-folder/missing.txt`);
  expect(await sidebar.boundingBox()).toEqual(before);
  const delta = await error.evaluate(el => {
    const r = el.getBoundingClientRect(), p = el.closest("#session-file-preview").getBoundingClientRect();
    return Math.max(Math.abs(r.x + r.width / 2 - p.x - p.width / 2), Math.abs(r.y + r.height / 2 - p.y - p.height / 2));
  });
  expect(delta).toBeLessThan(1);
  await page.getByRole("tab", { name: "interactive.html" }).click();
  await expect(page.frameLocator(".file-html-preview:visible").getByRole("heading")).toBeVisible();
  await expect(error).toHaveCount(0);
  expect(context.pages()).toHaveLength(1);
});

test("a removed open file stays in the mobile preview and recovers when restored", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  const { root, path } = await setup(page, request, "relative");
  let removed = false;
  await page.route("**/workspace", route => {
    const q = route.request().postDataJSON();
    if (q.operation === "git-status") return route.fulfill({ json: { operation: "git-status", root, branch: "fixture",
      entries: removed ? [{ path, status: "D", staged: false, unstaged: true, untracked: false, conflicted: false }] : [] } });
    if (removed && q.path === path && ["file-stat", "file-document", "file"].includes(q.operation))
      return route.fulfill({ status: 404, json: { code: "machine_workspace", error: "File or directory no longer exists" } });
    return route.continue();
  });
  await page.getByRole("link", { name: "Open report" }).click();
  const rendered = page.frameLocator(".file-html-preview:visible").getByRole("heading");
  await expect(rendered).toBeVisible();
  removed = true;
  await page.clock.fastForward(60100);
  const error = page.locator(".file-document-empty").getByRole("alert");
  await expect(error).toHaveText("File or directory no longer exists");
  await expect(page.locator(".file-html-preview")).toBeHidden();
  const tab = page.getByRole("tab", { name: "interactive.html" });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(error).toBeVisible();
  await expect(page.locator("#session-file-list")).toBeHidden();
  await expect(page.getByRole("button", { name: "Back to files", exact: true })).toBeVisible();
  removed = false;
  await page.clock.fastForward(60100);
  await expect(rendered).toBeVisible();
  await expect(error).toHaveCount(0);
});

test("session file tabs, active file and sidebar preferences survive refresh and a new browser tab", async ({ page, context, request }) => {
  const { root } = await setup(page, request, "relative");
  await control(request, "events", { id: PAYMENTS, type: "assistant.message",
    prefix: `[Open text](${root}/README.txt)`, count: 1 });
  await page.getByRole("link", { name: "Open report", exact: true }).click();
  const report = page.getByRole("tab", { name: "interactive.html", exact: true });
  await expect(report).toHaveCSS("font-style", "italic");
  await expect(report.locator("span")).toHaveCSS("font-synthesis", "style");
  await report.dblclick();
  await expect(report).toHaveCSS("font-style", "normal");
  await page.getByRole("button", { name: "Hide file sidebar", exact: true }).click();
  await expect(page.locator("#session-file-list")).toBeHidden();
  const toggle = page.getByRole("button", { name: "Show file sidebar", exact: true });
  expect(await toggle.evaluate(button => button === button.closest(".file-navigation-actions").firstElementChild)).toBe(true);
  await page.getByRole("link", { name: "Open text", exact: true }).click();
  await expect(page.getByLabel("File source", { exact: true })).toContainText("Machine workspace fixture");
  await expect(page.getByRole("tab", { name: "README.txt", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "interactive.html", exact: true }).click();
  const address = page.getByRole("textbox", { name: "Working folder", exact: true });
  await expect(address).toHaveValue(`${root}/reports/interactive.html`);
  await expect(page.frameLocator(".file-html-preview:visible").getByRole("heading", { name: "Interactive local report" })).toBeVisible();
  await page.getByRole("tab", { name: "README.txt", exact: true }).click();
  await expect(address).toHaveValue(`${root}/README.txt`);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("abr.reading-state.v1"))?.sessionFileStates?.[0]?.[4]?.activeFile))
    .toBe(`${root}/README.txt`);
  await page.reload();
  await expect(address).toHaveValue(`${root}/README.txt`);
  await expect(page.getByRole("tab", { name: "README.txt", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "README.txt", exact: true })).toHaveCSS("font-style", "italic");
  await expect(report).toHaveCSS("font-style", "normal");
  await expect(page.getByLabel("File source", { exact: true })).toContainText("Machine workspace fixture");
  await expect(page.locator("#session-file-list")).toBeHidden();
  await expect(page.getByRole("tablist", { name: "Open session files" }).getByRole("tab")).toHaveCount(2);
  await expect(page.locator("#message")).toHaveValue("Preserved draft");
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.getByRole("tablist", { name: "Open session files" })).toBeHidden();
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.getByRole("tab", { name: "README.txt", exact: true })).toHaveAttribute("aria-selected", "true");
  const reopened = await context.newPage();
  try {
    await reopened.goto("/");
    await expect(reopened.getByRole("tab", { name: "README.txt", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(reopened.locator("#session-file-list")).toBeHidden();
    await reopened.getByRole("tab", { name: "README.txt", exact: true }).press("Delete");
    await expect(reopened.getByRole("tab", { name: "README.txt", exact: true })).toHaveCount(0);
    await expect(reopened.getByRole("tab", { name: "interactive.html", exact: true })).toHaveAttribute("aria-selected", "true");
    await reopened.reload();
    await expect(reopened.getByRole("tablist", { name: "Open session files" }).getByRole("tab")).toHaveCount(1);
    await expect(reopened.getByRole("tab", { name: "interactive.html", exact: true })).toHaveAttribute("aria-selected", "true");
  } finally { await reopened.close(); }
});

for (const width of [1440, 390]) test.describe(`Files title at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width < 820 });
  test("the Files title stays plain and its arrow toggles the menu without changing the open file", async ({ page, request }, info) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await setup(page, request, "relative");
    const arrowGap = async (title, trigger) => {
      const textEnd = await title.evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().right;
      });
      return (await trigger.boundingBox()).x - textEnd;
    };
    const conversationGap = await arrowGap(page.locator(".session-title-size"), page.locator("#message-panel-choice"));
    const typography = title => title.evaluate(el => {
      const { fontFamily, fontSize, fontWeight, lineHeight } = getComputedStyle(el);
      return { fontFamily, fontSize, fontWeight, lineHeight };
    });
    const conversationTypography = await typography(page.locator(".conversation-heading h1"));
    await page.getByRole("link", { name: "Open report", exact: true }).click();
    const title = page.getByRole("heading", { name: "Files", exact: true });
    const trigger = page.locator("#session-tools-choice"), menu = page.getByRole("menu", { name: "Choose session panel", exact: true });
    expect(await arrowGap(title, trigger)).toBeCloseTo(conversationGap, 1);
    expect(await typography(title)).toEqual(conversationTypography);
    const highlight = button => getComputedStyle(button, "::before").backgroundColor;
    if (width === 1440) {
      await title.hover();
      expect(await trigger.evaluate(highlight)).toBe("rgba(0, 0, 0, 0)");
      await title.click();
      await expect(menu).toHaveCount(0);
      await trigger.hover();
      expect(await trigger.evaluate(highlight)).not.toBe("rgba(0, 0, 0, 0)");
    }
    const click = () => width < 820 ? trigger.tap() : trigger.click();
    for (let index = 0; index < 3; index++) {
      await click();
      await expect(menu).toBeVisible();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      if (index === 0) await page.screenshot({ path: info.outputPath("files-arrow-menu.png"), animations: "disabled" });
      await click();
      await expect(menu).toHaveCount(0);
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
    }
    await trigger.press("Enter");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("tab", { name: "interactive.html", exact: true })).toHaveAttribute("aria-selected", "true");
  });
  test("the footer switches views with touch or keyboard", async ({ page, request }) => {
    await setup(page, request, "relative");
    await page.getByRole("link", { name: "Open report", exact: true }).click();
    const source = page.locator(".session-files-status-host").getByRole("button", { name: "Source", exact: true });
    if (width < 820) {
      await expect(source).toBeVisible();
      expect((await source.boundingBox()).height).toBeGreaterThanOrEqual(40);
      await source.tap();
    } else await source.press("Enter");
    await expect(page.locator(".session-files-status-host .icon-brackets")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "File source", exact: true })).toContainText("window.count");
    const preview = page.getByRole("button", { name: "Preview", exact: true });
    if (width < 820) await preview.tap();
    else { await expect(preview).toBeFocused(); await preview.press("Enter"); }
    await expect(source.locator(".icon-preview")).toBeVisible();
  });
});

for (const width of [1440, 390, 320]) test(`Git Diff mode keeps the session file footer to a single row of controls at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.clock.install();
  const { root, path } = await setup(page, request, "relative");
  let reads = 0, revision = 0, empty = false, failed = false;
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "git-status") return route.fulfill({ json: { operation: "git-status", root, branch: "fixture",
      entries: [{ path, status: "M", staged: false, unstaged: true, untracked: false, conflicted: false }] } });
    if (query.operation === "git-lines") return route.fulfill({ json: { operation: "git-lines", path, lines: [] } });
    if (query.operation !== "git-diff") return route.continue();
    reads++;
    return route.fulfill(failed ? { status: 503, json: { code: "machine_workspace", error: "Git diff read temporarily unavailable" } } : { json: {
      operation: "git-diff", path, truncated: false, content: empty ? "" :
        `diff --git a/report.html b/report.html\n--- a/report.html\n+++ b/report.html\n@@ -3 +3 @@\n-<h1>Old report</h1>\n+<h1>New report ${revision}</h1>\n`,
    } });
  });
  await page.getByRole("link", { name: "Open report", exact: true }).click();
  const footer = page.locator(".session-files-status-host footer");
  await expect(footer.locator(".file-view-switch")).toHaveCount(2);
  await expect(footer).toHaveText("");
  await expect(footer.getByRole("button", { name: "Close file preview" })).toHaveCount(0);
  const scope = footer.getByRole("button", { name: "Changes", exact: true });
  const source = footer.getByRole("button", { name: "Source", exact: true });
  await expect(source.locator(".icon-preview")).toBeVisible();
  const left = await scope.boundingBox(), right = await source.boundingBox();
  expect(left.x - (await footer.boundingBox()).x).toBeLessThan(12);
  expect(right.x - left.x - left.width).toBeLessThan(8);
  await source.click();
  const mode = footer.getByRole("button", { name: "Diff", exact: true });
  await expect(mode.locator(".icon-brackets")).toBeVisible();
  expect(reads).toBe(0);
  await mode.click();
  const diff = page.getByRole("textbox", { name: "Git diff", exact: true });
  await expect(diff).toContainText("-<h1>Old report</h1>");
  await expect(diff).toContainText("+<h1>New report 0</h1>");
  await expect(diff).not.toContainText("window.count");
  await expect(diff).toHaveAttribute("aria-readonly", "true");
  const added = diff.locator(".cm-diff-added").filter({ hasText: "New report" });
  const deleted = diff.locator(".cm-diff-deleted").filter({ hasText: "Old report" });
  for (const line of [diff.locator(".cm-diff-hunk"), deleted, added]) {
    const background = await line.evaluate(el => getComputedStyle(el).backgroundColor);
    expect(background).not.toBe("rgba(0, 0, 0, 0)");
    await line.click();
    await expect(line).toHaveClass(/cm-activeLine/);
    await expect(line).toHaveCSS("background-color", background);
  }
  const tag = added.getByText("h1", { exact: true }).first();
  await expect(tag).toBeVisible();
  await expect(tag).not.toHaveCSS("color", await added.evaluate(el => getComputedStyle(el).color));
  await expect(page.locator(".file-html-preview")).toBeHidden();
  await expect(page.locator(".file-diff-view .cm-scroller")).toHaveCSS("overscroll-behavior", "none");
  const preview = footer.getByRole("button", { name: "Preview", exact: true });
  await expect(preview.locator(".icon-diff")).toBeVisible();
  const stroke = await page.locator(".file-navigation-actions .icon-sidebar").evaluate(el => getComputedStyle(el).strokeWidth);
  for (const icon of await footer.locator(".file-view-switch .ui-icon").all()) await expect(icon).toHaveCSS("stroke-width", stroke);
  expect(await footer.evaluate(element => {
    const buttons = [...element.querySelectorAll("button")].filter(button => button.getClientRects().length);
    const centers = buttons.map(button => { const r = button.getBoundingClientRect(); return r.y + r.height / 2; });
    return element.scrollWidth <= element.clientWidth && Math.max(...centers) - Math.min(...centers) <= 1;
  })).toBe(true);
  revision++;
  await page.clock.fastForward(15100);
  await expect(diff).toContainText("New report 1");
  await page.screenshot({ path: info.outputPath("git-diff-mode.png"), animations: "disabled" });
  empty = true;
  await page.clock.fastForward(15100);
  await expect(page.locator(".file-diff-view")).toContainText("No Git changes");
  await expect(diff).toBeHidden();
  failed = true;
  await page.clock.fastForward(15100);
  await expect(page.locator(".file-diff-view [role=alert]")).toContainText("Git diff read temporarily unavailable");
  await preview.click();
  await source.click();
  await expect(page.getByRole("textbox", { name: "File source", exact: true })).toContainText("window.count");
  const before = reads;
  await page.clock.fastForward(6100);
  expect(reads).toBe(before);
});

test("Files dividers drag to available space and restore wide preferences", async ({ page, request }) => {
  await page.setViewportSize({ width: 1680, height: 900 });
  await setup(page, request, "relative");
  await page.getByRole("link", { name: "Open report", exact: true }).click();
  const panel = page.locator("#session-tools-panel"), list = page.locator("#session-file-list");
  const outer = page.getByRole("separator", { name: "Resize session tools" });
  const inner = page.getByRole("separator", { name: "Resize session file list" });
  const width = async element => (await element.boundingBox()).width;
  async function drag(handle, dx) {
    const box = await handle.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 10 }); await page.mouse.up();
  }
  const grid = await page.locator(".operation-grid").boundingBox();
  await drag(outer, -grid.width);
  const wide = await width(panel);
  expect(wide).toBeGreaterThan(grid.width - 20);
  await expect(page.locator("#conversation-column")).toBeHidden();
  const pin = await page.locator("#session-pin").boundingBox();
  expect((await page.locator("#session-tools-choice").boundingBox()).x).toBeGreaterThanOrEqual(pin.x + pin.width);
  await drag(inner, 560 - await width(list));
  await expect.poll(() => width(list)).toBe(560);
  await page.reload();
  await expect.poll(() => width(panel)).toBe(wide);
  await expect.poll(() => width(list)).toBe(560);
  await page.setViewportSize({ width: 1024, height: 820 });
  const narrowGrid = page.locator(".operation-grid");
  await expect(narrowGrid).toHaveAttribute("data-single-panel", "false");
  await expect.poll(async () => Math.abs(await width(narrowGrid) - await width(panel))).toBeLessThan(20);
  const sidebar = page.locator("#session-panel"), sidebarWidth = await width(sidebar);
  await drag(outer, 280);
  expect(await width(sidebar)).toBe(sidebarWidth);
  await expect(page.locator("#message")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("Preserved draft");
  await expect.poll(async () => await width(narrowGrid) - await width(panel)).toBeGreaterThan(270);
});

test("Files panel reorders live, cancels cleanly, resizes from its new edge and restores its position", async ({ page, request }, info) => {
  await setup(page, request, "relative");
  await page.getByRole("link", { name: "Open report", exact: true }).click();
  const grid = page.locator(".operation-grid"), panel = page.locator("#session-tools-panel"), handle = panel.getByRole("group", { name: "Session panel header", exact: true });
  async function expectUnclipped() {
    expect(await panel.evaluate(element => {
      const bounds = element.getBoundingClientRect(), clipped = [];
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent), clip = parent.getBoundingClientRect();
        if (style.overflowX !== "visible" && (bounds.left < clip.left - 0.5 || bounds.right > clip.right + 0.5))
          clipped.push(`${parent.id || parent.className}: horizontal`);
        if (style.overflowY !== "visible" && (bounds.top < clip.top - 0.5 || bounds.bottom > clip.bottom + 0.5))
          clipped.push(`${parent.id || parent.className}: vertical`);
      }
      return clipped;
    })).toEqual([]);
  }
  await expect(page.locator(".icon-grip")).toHaveCount(0);
  await panel.getByRole("button", { name: "Choose session panel", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Files", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(grid).toHaveAttribute("data-panel-side", "right");
  const bounds = await grid.boundingBox(), grip = await handle.boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 30, grip.y + grip.height / 2, { steps: 12 });
  await expect(grid).toHaveAttribute("data-panel-side", "left");
  await expect(panel).toHaveAttribute("data-dragging", "true");
  await expectUnclipped();
  await page.screenshot({ path: info.outputPath("files-drag-left.png"), animations: "disabled" });
  await page.mouse.up();
  await expect(panel).not.toHaveAttribute("data-dragging", "true");
  await expect.poll(async () => {
    const [files, conversation] = await Promise.all([panel.boundingBox(), page.locator("#conversation-column").boundingBox()]);
    return files.x + files.width <= conversation.x + 1;
  }).toBe(true);
  const before = await panel.boundingBox(), separator = page.getByRole("separator", { name: "Resize session tools", exact: true });
  await separator.press("ArrowLeft");
  await expect.poll(async () => (await panel.boundingBox()).width).toBeLessThan(before.width);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const movedGrip = await handle.boundingBox();
  await page.mouse.move(movedGrip.x + movedGrip.width / 2, movedGrip.y + movedGrip.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 30, movedGrip.y + 10, { steps: 12 });
  await expect(grid).toHaveAttribute("data-panel-side", "right");
  await expectUnclipped();
  await page.keyboard.press("Escape"); await page.mouse.up();
  await expect(grid).toHaveAttribute("data-panel-side", "left");
  expect(await grid.evaluate(element => [...element.querySelectorAll("#session-tools-panel, #conversation-column")]
    .flatMap(panel => panel.getAnimations()).filter(animation => animation.constructor === Animation).length)).toBe(0);
  await handle.press("ArrowRight");
  await expect(grid).toHaveAttribute("data-panel-side", "right");
  await handle.press("ArrowLeft");
  await expect(grid).toHaveAttribute("data-panel-side", "left");
  await page.screenshot({ path: info.outputPath("files-left-of-messages.png"), animations: "disabled" });
  await page.reload();
  await expect(grid).toHaveAttribute("data-panel-side", "left");
  await expect(page.getByRole("tab", { name: "interactive.html", exact: true })).toHaveAttribute("aria-selected", "true");
  const divider = await separator.boundingBox();
  await page.mouse.move(divider.x + divider.width / 2, divider.y + divider.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width, divider.y + divider.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(page.locator("#conversation-column")).toBeHidden();
  const wideGrip = await handle.boundingBox();
  await page.mouse.move(wideGrip.x + wideGrip.width / 2, wideGrip.y + wideGrip.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x, wideGrip.y + wideGrip.height / 2, { steps: 10 });
  await expect(panel).toHaveAttribute("data-dragging", "true");
  await expectUnclipped();
  await page.mouse.move(bounds.x + bounds.width, wideGrip.y + wideGrip.height / 2, { steps: 10 });
  await expectUnclipped();
  await page.screenshot({ path: info.outputPath("files-drag-wide.png"), animations: "disabled" });
  await page.keyboard.press("Escape"); await page.mouse.up();
});

test("file links retain line positions and code scrolling stays inside the file panel", async ({ page, request }) => {
  const { root } = await setup(page, request, "relative");
  await page.getByRole("link", { name: "Open report", exact: true }).click();
  await control(request, "events", { id: PAYMENTS, type: "assistant.message",
    prefix: `[Open source](${root}/src/search.ts#L1234)`, count: 1 });
  await page.getByRole("link", { name: "Open source", exact: true }).click();
  await expect(page.getByRole("tab", { name: "search.ts", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tablist", { name: "Open session files" }).getByRole("tab")).toHaveText(["search.ts"]);
  await expect(page.locator(".session-files .cm-activeLine")).toContainText("rg-target-needle");
  const scroller = page.locator(".session-files .cm-scroller");
  await expect(scroller).toHaveCSS("overscroll-behavior", "none");
  const before = await page.locator("#conversation-view").evaluate(element => element.scrollTop);
  await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await scroller.hover(); await page.mouse.wheel(0, 1000);
  expect(await page.locator("#conversation-view").evaluate(element => element.scrollTop)).toBe(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
