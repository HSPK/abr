import { chromium, test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTLS } from "node:tls";
import { connect } from "node:net";
import { once } from "node:events";
import { expandSessionProjects, CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { openMachine, newMachineTab, openSidebar } from "./panels.mjs";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function withPreview(width, request, baseURL, info, run) {
  const key = info.outputPath("temporary.key");
  const cert = execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", key, "-subj", "/CN=*.example.com", "-days", "1"]);
  const tls = createTLS({ key: await readFile(key), cert }, client => {
    const upstream = connect(Number(new URL(baseURL).port), "127.0.0.1");
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  });
  await unlink(key);
  const entry = await listen(tls);
  const website = createServer((req, res) => {
    if (req.url === "/data") return res.end("Loaded");
    res.writeHead(200, { "content-type": "text/html", ...(req.url === "/blocked" ? { "x-frame-options": "DENY" } : {}) });
    res.end(`<h1>${req.url}</h1><input aria-label="Page input"><a href="/next">Next</a><div style="height:2000px"></div>
      <script>fetch("/data").then(r=>r.text()).then(value=>document.title=value)</script>`);
  });
  const port = await listen(website);
  const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP *.example.com 127.0.0.1:${entry}`, "--no-proxy-server"] });
  try {
    const mobile = width < 500;
    const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width, height: 844 }, hasTouch: mobile, isMobile: mobile });
    const hit = locator => mobile ? locator.tap() : locator.click();
    const control = async (action, data = {}) => expect((await request.post(`${CONTROL_URL}/${action}`,
      { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data })).ok()).toBe(true);
    await control("reset");
    await run({ page, port, website, hit, control, mobile });
  } finally {
    await browser.close(); tls.close(); website.close();
  }
}

for (const width of [1440, 390]) test(`machine browser loads local services through isolated HTTPS at ${width}px`, async ({ request, baseURL }, info) => {
  await withPreview(width, request, baseURL, info, async ({ page, port, website, hit, control, mobile }) => {
    const href = `http://localhost:${port}/app?q=1#top`;
    await control("events", { id: PAYMENTS, type: "assistant.message", prefix: `[App](${href})`, count: 1 });
    await page.goto("https://console.example.com/");
    await expect(page.locator('meta[name="erga-preview-domain"]')).toHaveAttribute("content", "example.com");
    await page.locator("#token").fill(TEST_TOKEN);
    await hit(page.locator("#connect"));
    await expandSessionProjects(page);
    await hit(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`));
    if (mobile) await hit(page.locator("#conversation-nav-toggle"));
    await hit(page.locator("#workspace-menu-toggle"));
    const domain = page.getByLabel("Preview domain", { exact: true });
    await expect(domain).toHaveValue("example.com");
    await expect(page.getByText("Automatic", { exact: true })).toBeVisible();
    await domain.fill("https://invalid.test/path");
    await domain.press("Enter");
    await expect(domain).toHaveAttribute("aria-invalid", "true");
    await domain.press("Escape");
    await expect(domain).toHaveValue("example.com");
    await domain.fill("*.Preview.Erga.Test");
    await domain.press("Enter");
    await expect(domain).toHaveValue("preview.erga.test");
    await expect(page.getByText("Reload erga to use the new domain.")).toBeVisible();
    await hit(page.getByRole("button", { name: "Use automatic" }));
    await expect(domain).toHaveValue("example.com");
    await expect(page.getByText("Reload erga to use the new domain.")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("preview-settings.png"), fullPage: true });
    await hit(page.locator(".settings-back"));
    if (mobile && await page.locator("#session-list").isVisible()) await hit(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`));
    await page.locator("#message").fill("Keep draft");
    await hit(page.getByRole("link", { name: "App", exact: true }));
    const address = page.getByRole("textbox", { name: "Local address" });
    const site = page.frameLocator(".browser-page:visible iframe").frameLocator("iframe");
    await expect(address).toHaveValue(href);
    await expect(page.locator(".session-tools-heading").getByRole("tablist", { name: "Browser tabs" })).toBeVisible();
    await expect(page.locator(".local-browser .browser-tabs")).toHaveCount(0);
    const strip = page.getByRole("tablist", { name: "Browser tabs" });
    const selected = strip.locator('[aria-selected="true"]');
    await expect(selected).toHaveText(`${port}/app?q=1#top`);
    const type = await page.locator(".session-tools-heading .session-panel-title").evaluate(element => {
      const style = getComputedStyle(element);
      return { fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight };
    });
    for (const field of [selected, page.locator(".browser-page:visible .file-address-display")]) {
      for (const [key, value] of Object.entries(type)) {
        await expect(field).toHaveCSS(key.replace(/[A-Z]/g, part => `-${part.toLowerCase()}`), value);
      }
    }
    await expect(site.locator("h1")).toHaveText("/app?q=1");
    await expect.poll(() => site.locator("title").textContent()).toBe("Loaded");
    await new Promise(resolve => website.close(resolve));
    const reload = page.getByRole("button", { name: "Reload page", exact: true });
    await hit(reload);
    await expect(page.locator(".local-browser [role=alert]")).toContainText(`Cannot reach localhost:${port}`);
    website.listen(port, "127.0.0.1");
    await once(website, "listening");
    await hit(reload);
    await expect(site.locator("h1")).toHaveText("/app?q=1");
    await hit(site.getByText("Next"));
    await expect(address).toHaveValue(`http://localhost:${port}/next`);
    await hit(page.getByRole("button", { name: "Back", exact: true }));
    await expect(site.locator("h1")).toHaveText("/app?q=1");
    await hit(page.getByRole("button", { name: "Forward", exact: true }));
    await expect(site.locator("h1")).toHaveText("/next");
    await site.getByLabel("Page input").fill("Keep page");
    await hit(page.getByLabel("New browser tab"));
    await address.fill("http://outside.test");
    await address.press("Enter");
    await expect(page.getByText("Enter a local HTTP address", { exact: false })).toBeVisible();
    const longPath = "/reports/a-long-page-name-that-must-remain-readable-on-narrow-screens";
    await address.fill(`${port}${longPath}`);
    await address.press("Enter");
    await expect(site.locator("h1")).toHaveText(longPath);
    await expect(selected).toHaveText(`${port}${longPath}`);
    expect(await selected.locator("span").evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
    expect(await strip.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    if (mobile) {
      const box = await strip.boundingBox();
      const start = await strip.evaluate(el => el.scrollLeft);
      await strip.evaluate(el => el.addEventListener("scrollend", () => { el.dataset.swipeEnded = "true"; }, { once: true }));
      const cdp = await page.context().newCDPSession(page);
      try {
        for (const [type, dx] of [["touchStart", 0], ["touchMove", 30], ["touchMove", 60], ["touchEnd", 60]]) {
          const touchPoints = type === "touchEnd" ? [] : [{ x: box.x + box.width - 10 - dx, y: box.y + box.height / 2 }];
          await cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
        }
      } finally { await cdp.detach(); }
      await expect.poll(() => strip.evaluate(el => el.scrollLeft)).toBeGreaterThan(start);
      await expect(strip).toHaveAttribute("data-swipe-ended", "true");
    } else {
      await strip.hover();
      await page.mouse.wheel(0, 1000);
      await expect(strip.getByRole("button", { name: `Close localhost:${port}${longPath}` })).toBeInViewport({ ratio: 1 });
    }
    await selected.press("Home");
    await expect(selected).toHaveText(`${port}/next`);
    await expect(selected).toBeInViewport({ ratio: 1 });
    await hit(page.getByRole("tab", { name: `localhost:${port}/next` }));
    await expect(site.getByLabel("Page input")).toHaveValue("Keep page");
    await expect(page.locator("#session-tools-panel")).toBeVisible();
    if (mobile) {
      await expect(page.locator("#message-form")).toBeInViewport();
      await expect(page.locator("#events")).toBeInViewport();
      await hit(page.getByRole("button", { name: "Expand browser" }));
      await expect(page.locator("#message-form")).toBeHidden();
      await page.setViewportSize({ width, height: 520 });
      await expect(address).toBeInViewport();
      await page.setViewportSize({ width, height: 844 });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("browser.png"), fullPage: true });
    if (mobile) {
      await hit(page.getByRole("button", { name: "Restore split view" }));
      await expect(page.locator("#message-form")).toBeInViewport();
      await expect(site.getByLabel("Page input")).toHaveValue("Keep page");
      await page.screenshot({ path: info.outputPath("browser-split.png"), fullPage: true });
      await hit(page.locator("#session-tools-choice"));
      await hit(page.getByRole("menuitem", { name: "Messages", exact: true }));
    } else await hit(page.getByLabel("Close session tools"));
    await expect(page.locator("#message")).toHaveValue("Keep draft");
    await hit(page.locator("#message-panel-choice"));
    await hit(page.getByRole("menuitem", { name: "Browser", exact: true }));
    await expect(site.getByLabel("Page input")).toHaveValue("Keep page");
    const switchSession = async id => {
      await openSidebar(page);
      await hit(page.locator(`.session-card[data-session-id="${id}"]`));
    };
    await site.locator("body").evaluate(() => window.scrollTo(0, 310));
    const live = await site.getByLabel("Page input").elementHandle();
    await switchSession(DOCS);
    await expect(address).toHaveCount(0);
    await hit(page.locator("#message-panel-choice"));
    await hit(page.getByRole("menuitem", { name: "Browser", exact: true }));
    await expect(address).toHaveValue("");
    await address.fill(`${port}/docs`);
    await address.press("Enter");
    await expect(site.locator("h1")).toHaveText("/docs");
    await site.getByLabel("Page input").fill("Other session");
    await switchSession(PAYMENTS);
    await expect(address).toHaveValue(`http://localhost:${port}/next`);
    await expect(strip.getByRole("tab")).toHaveCount(2);
    expect(await live.evaluate(el => el.isConnected && el.value)).toBe("Keep page");
    await expect.poll(() => site.locator("body").evaluate(() => scrollY)).toBe(310);
    await expect(page.getByRole("button", { name: "Back", exact: true })).toBeEnabled();
    await openMachine(page, MACHINE);
    await switchSession(PAYMENTS);
    await expect(site.getByLabel("Page input")).toHaveValue("Keep page");
    await page.reload();
    await expect(address).toHaveValue(`http://localhost:${port}/next`);
    await expect(strip.getByRole("tab")).toHaveCount(2);
    await expect(site.locator("h1")).toHaveText("/next");
    await expect(page.locator(".browser-page iframe[src^='https:']")).toHaveCount(1);
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain("erga-preview-");
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(`localhost:${port}`);
    await address.fill(`${port}/blocked`);
    await address.press("Enter");
    await expect(page.getByText("This page cannot be embedded.", { exact: false })).toBeVisible();
    const opened = page.waitForEvent("popup");
    await hit(page.getByRole("button", { name: "Open in new tab", exact: true }));
    const popup = await opened;
    await expect(popup.locator("h1")).toHaveText("/blocked");
    await popup.close();
    if (mobile) await hit(page.locator("#session-tools-nav-toggle"));
    await hit(page.locator(`.session-card[data-session-id="${DOCS}"]`));
    await expect(site.locator("h1")).toHaveText("/docs");
    await control("session", { id: DOCS, patch: { generation: "replacement" } });
    await expect(address).toHaveValue("");
    await expect(page.locator(".browser-page:visible iframe")).not.toHaveAttribute("src", /^https:/);
    if (!mobile) {
      await openMachine(page, MACHINE);
      await newMachineTab(page, "terminal");
      const terminal = page.locator(".machine-terminal");
      await expect(terminal).toHaveAttribute("data-terminal-ready", "true");
      await terminal.frameLocator("iframe").locator("body").evaluate((_, uri) =>
        parent.postMessage({ channel: "abr-terminal", type: "link", uri }, location.origin), href);
      await expect(page.getByRole("tab", { name: "Browser", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByRole("tablist", { name: "Browser tabs" })).toHaveCount(0);
      await expect(site.locator("h1")).toHaveText("/app?q=1");
      await hit(page.getByRole("button", { name: "Reload page" }));
      await expect(site.locator("h1")).toHaveText("/app?q=1");
      await hit(page.getByRole("button", { name: "Close Browser", exact: true }));
      await expect(terminal).toHaveCount(1);
    }
  });
});

for (const width of [1440, 390]) test(`issue browsers keep separate live pages across navigation at ${width}px`, async ({ request, baseURL }, info) => {
  await withPreview(width, request, baseURL, info, async ({ page, port, hit, control }) => {
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    const cwd = "/workspace/services/payments-api";
    await control("session", { id: DOCS, patch: { cwd } });
    const data = await (await request.get(`/api/project?${new URLSearchParams({ machineId: MACHINE, cwd })}`, { headers })).json();
    const issues = [PAYMENTS, DOCS, PAYMENTS].map((id, index) => ({
      id: index + 1, title: `Preview ${index + 1}`, priority: "None", status: "Todo",
      sessionIds: [id], description: "", labels: [], relations: [], activity: [],
    }));
    data.plan = { nextIssue: 4, issues, milestones: [], resources: [], updates: [] };
    expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
    await page.goto("https://console.example.com/");
    await page.locator("#token").fill(TEST_TOKEN);
    await hit(page.locator("#connect"));
    await expandSessionProjects(page);
    await hit(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`));
    await openSidebar(page);
    await hit(page.locator("#filter-toggle"));
    await hit(page.locator("#registry-options").getByRole("button", { name: "Issues", exact: true }));
    await hit(page.locator("#filter-toggle"));
    const issue = async id => {
      await openSidebar(page);
      await hit(page.locator(`#sidebar-issues [data-issue-key$="-${id}"]`));
      await expect(page).toHaveURL(new RegExp(`/i/${id}$`));
    };
    const input = page.getByRole("textbox", { name: "Local address" });
    const site = page.frameLocator(".browser-page:visible iframe").frameLocator("iframe");
    const open = async id => {
      await hit(page.getByRole("button", { name: "Choose session panel", exact: true }));
      await hit(page.getByRole("menuitem", { name: "Browser", exact: true }));
      await expect(input).toHaveValue("");
      await input.fill(`${port}/issue-${id}`);
      await input.press("Enter");
      await expect(site.locator("h1")).toHaveText(`/issue-${id}`);
      await site.getByLabel("Page input").fill(`Unsaved ${id}`);
    };
    await issue(1);
    await hit(page.getByRole("button", { name: "Open session Payments API" }));
    await hit(page.getByLabel("Maximize session window"));
    await open(1);
    await issue(2);
    await open(2);
    await issue(3);
    await open(3);
    for (const id of [1, 3, 2, 1]) {
      await issue(id);
      await expect(input).toHaveValue(`http://localhost:${port}/issue-${id}`);
      await expect(site.getByLabel("Page input")).toHaveValue(`Unsaved ${id}`);
    }
    if (width === 390) await expect(page.locator("#session-panel")).toHaveAttribute("inert", "");
    await page.screenshot({ path: info.outputPath("restored-issue-browser.png"), fullPage: true });
    await page.reload();
    await expect(site.locator("h1")).toHaveText("/issue-1");
    await issue(3);
    await expect(site.locator("h1")).toHaveText("/issue-3");
    await hit(page.getByLabel("Restore session window"));
    await site.getByLabel("Page input").fill("Floating page");
    await hit(page.locator("#project-issue-dialog-title button"));
    await expect(page.locator("#sessions-page")).toBeHidden();
    await hit(page.getByRole("button", { name: "Open issue Preview 3", exact: true }));
    await expect(site.getByLabel("Page input")).toHaveValue("Floating page");
    await openSidebar(page);
    await hit(page.locator("#workspace-menu-toggle"));
    await hit(page.locator("#disconnect"));
    await expect(page.locator("#auth-screen")).toBeVisible();
    await expect(page.locator(".browser-page iframe")).toHaveCount(0);
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(`localhost:${port}`);
  });
});
