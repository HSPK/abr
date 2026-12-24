import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

const tableText = "| Check | Result |\n| --- | --- |\n| Idempotency key | Preserved |\n| Retry budget | 3 attempts |";
async function expectCopyInset(table, button) {
  const header = await table.locator("thead").boundingBox();
  const copy = await button.boundingBox();
  expect(copy.y - header.y).toBeGreaterThanOrEqual(3);
  expect(header.y + header.height - copy.y - copy.height).toBeGreaterThanOrEqual(3);
  await expect(button).toHaveCSS("box-shadow", "none");
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".markdown-table").first()).toBeVisible();
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
});

test("code copy confirms a successful retry in place and resets", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  const button = page.locator(".code-toolbar button");
  await button.scrollIntoViewIfNeeded();
  const before = await button.boundingBox();
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException("Denied", "NotAllowedError"); };
    document.execCommand = () => false;
  });
  await button.click();
  await expect(button).toHaveText("Copy failed");
  await page.evaluate(() => {
    delete navigator.clipboard.writeText;
    delete document.execCommand;
  });
  await button.press("Enter");
  await expect(button).toHaveText("Copied");
  await expect(button).toHaveAccessibleName("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("const retryBudget = 3;");
  expect(await button.boundingBox()).toEqual(before);
  await page.screenshot({ path: info.outputPath("code-copied.png"), fullPage: true });
  await expect(button).toHaveText("Copy code");
  await expect(button).toBeFocused();
});

test("table copy appears on hover or keyboard focus without moving the message", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  const table = page.locator(".markdown-table"), button = table.getByRole("button", { name: "Copy table", exact: true });
  await page.mouse.move(0, 0);
  await expect(button).toHaveCSS("opacity", "0");
  const before = await table.boundingBox();
  await table.hover();
  await expect(button).toHaveCSS("opacity", "1");
  await expect(button.locator("svg")).toHaveCSS("fill", "none");
  await expectCopyInset(table, button);
  expect(await table.boundingBox()).toEqual(before);
  await page.screenshot({ path: info.outputPath("table-hover.png"), fullPage: true });
  await button.click();
  await expect(page.locator("#toast")).toBeHidden();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(tableText);
  await page.mouse.move(0, 0);
  await page.locator("#message").focus();
  await expect(button).toHaveCSS("opacity", "0");
  await button.focus();
  await expect(button).toHaveCSS("opacity", "1");
  await button.press("Enter");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(tableText);
});

test("copies the exact Markdown of each table, including formatting, links and escaped pipes", async ({ page, context, request }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const first = "| First | Value |\n| :--- | ---: |\n| **Bold** | `a\\|b` |\n| [Runbook](https://example.com/runbook) | line<br>two |";
  const second = "| Second | Value |\n| --- | --- |\n| Different | Entry |";
  const response = await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { prefix: `<table><tr><th>Legacy</th></tr><tr><td>HTML</td></tr></table>\n\n${first}\n\n${second}\n\n` } });
  expect(response.ok()).toBe(true);
  await login(page);
  for (const [heading, expected] of [["First", first], ["Second", second], ["Legacy", "| Legacy |\n| --- |\n| HTML |"]]) {
    const table = page.locator(".markdown-table").filter({ has: page.getByRole("columnheader", { name: heading, exact: true }) });
    await table.hover();
    await table.getByRole("button", { name: "Copy table", exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
  }
  await expect(page.locator(".markdown table[data-abr-table]")).toHaveCount(0);
});

for (const mode of ["missing", "denied"]) test(`native copy fallback works when Clipboard API is ${mode}`, async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await page.evaluate(mode => {
    window.nativeClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: mode === "missing" ? undefined : {
      writeText: async () => { throw new DOMException("Synthetic API denial", "NotAllowedError"); },
    } });
  }, mode);
  const button = page.getByRole("button", { name: "Copy table", exact: true });
  await button.evaluate(element => element.addEventListener("mousedown", event => event.preventDefault()));
  await page.locator("#message").fill("Preserve my draft and selection.");
  await page.locator("#message").evaluate(element => { element.focus(); element.setSelectionRange(2, 9, "backward"); });
  await page.locator(".markdown-table").hover();
  await button.click();
  await expect(page.locator("#toast")).toBeHidden();
  expect(await page.evaluate(() => window.nativeClipboard.readText())).toBe(tableText);
  await expect(page.locator("#message")).toBeFocused();
  await expect(page.locator("#message")).toHaveValue("Preserve my draft and selection.");
  expect(await page.locator("#message").evaluate(element => [element.selectionStart, element.selectionEnd, element.selectionDirection])).toEqual([2, 9, "backward"]);
  await expect(page.locator(".clipboard-copy-buffer")).toHaveCount(0);
  await page.getByRole("button", { name: "Copy code", exact: true }).click();
  expect(await page.evaluate(() => window.nativeClipboard.readText())).toContain("const retryBudget = 3;");
});

test("fallback also copies within the focus-trapped session dialog", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await page.getByRole("button", { name: "Session actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Info", exact: true }).click();
  await page.evaluate(() => {
    window.nativeClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  });
  await page.locator("#copy-session").click();
  await expect(page.locator("#session-copy-feedback")).toBeHidden();
  expect(await page.evaluate(() => window.nativeClipboard.readText())).toBe(new URL(page.url()).pathname.split("/")[2]);
  await expect(page.locator("#copy-session")).toBeFocused();
  await expect(page.locator("#inspector-dialog")).toBeVisible();
  await expect(page.locator(".clipboard-copy-buffer")).toHaveCount(0);
});

test("tables copy on an actual insecure HTTP origin without Clipboard API access", async ({ page, context, baseURL }) => {
  const fixtureOrigin = new URL(baseURL).origin;
  await page.route("http://clipboard.test/**", async route => {
    const request = route.request();
    const response = await route.fetch({
      url: request.url().replace("http://clipboard.test", fixtureOrigin),
      headers: { ...request.headers(), host: "clipboard.test" },
    });
    await route.fulfill({ response });
  });
  await page.routeWebSocket("ws://clipboard.test/**", socket => socket.close());
  await page.goto("http://clipboard.test/");
  expect(await page.evaluate(() => isSecureContext)).toBe(false);
  expect(await page.evaluate(() => typeof navigator.clipboard)).toBe("undefined");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator(".markdown-table").hover();
  await page.getByRole("button", { name: "Copy table", exact: true }).click();
  await expect(page.locator("#toast")).toBeHidden();
  await context.grantPermissions(["clipboard-read"], { origin: fixtureOrigin });
  const reader = await context.newPage();
  await reader.goto(`${fixtureOrigin}/health`);
  expect(await reader.evaluate(() => navigator.clipboard.readText())).toBe(tableText);
  await reader.close();
});

test.describe("touch tables", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("table copy stays hidden until tapped and taps do not open the message context menu", async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await login(page);
    const table = page.locator(".markdown-table");
    const button = table.getByRole("button", { name: "Copy table", exact: true });
    await expect(button).toHaveCSS("opacity", "0");
    await expect(button).toHaveCSS("pointer-events", "none");
    await table.locator("td").first().tap();
    await expect(button).toHaveCSS("opacity", "1");
    await expect(button).toHaveCSS("pointer-events", "auto");
    await expectCopyInset(table, button);
    await expect(page.getByRole("menu", { name: "Actions", exact: true })).toBeHidden();
    await button.tap();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(tableText);
    await expect(page.getByRole("menu", { name: "Actions", exact: true })).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("table-touch.png"), fullPage: true });
    await page.locator(".event.user").first().tap();
    await expect(button).toHaveCSS("opacity", "0");
  });
});

for (const width of [1440, 390, 320]) test.describe(`wide tables at ${width}px`, () => {
  test.use({ viewport: { width, height: 844 }, isMobile: width < 820, hasTouch: width < 820 });
  test("wide cells scroll horizontally without wrapping, widening the page or losing copy", async ({ page, context, request }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const headings = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"].map(value => `Heading ${value} stays on one line`);
    const values = headings.map(value => `${value} value`);
    const source = `| ${headings.join(" | ")} |\n| ${headings.map(() => "---").join(" | ")} |\n| ${values.join(" | ")} |\n| ${["first<br>second", ...values.slice(1)].join(" | ")} |`;
    const response = await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { prefix: `${source}\n\n` } });
    expect(response.ok()).toBe(true);
    await login(page);
    const wrapper = page.locator(".markdown-table").filter({ has: page.getByRole("columnheader", { name: headings[0], exact: true }) });
    const table = wrapper.locator("table");
    await table.scrollIntoViewIfNeeded();
    const geometry = await table.evaluate(element => {
      const cell = element.tBodies[0].rows[0].cells[0], style = getComputedStyle(cell);
      return { overflow: element.scrollWidth > element.clientWidth, cellHeight: cell.clientHeight,
        lineHeight: parseFloat(style.lineHeight), padding: parseFloat(style.paddingTop) + parseFloat(style.paddingBottom),
        explicitBreakHeight: element.tBodies[0].rows[1].cells[0].clientHeight };
    });
    expect(geometry.overflow).toBe(true);
    expect(geometry.cellHeight).toBeLessThanOrEqual(geometry.lineHeight + geometry.padding + 1);
    expect(geometry.explicitBreakHeight).toBeGreaterThanOrEqual(geometry.lineHeight * 2 + geometry.padding - 1);
    if (width < 820) {
      const box = await table.boundingBox(), touch = await context.newCDPSession(page);
      const x = box.x + box.width * .8, y = box.y + box.height / 2;
      try {
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (let step = 1; step <= 8; step++) {
          await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - box.width * .6 * step / 8, y }] });
          await page.waitForTimeout(16);
        }
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } finally { await touch.detach(); }
    } else {
      await table.hover();
      await page.mouse.wheel(400, 0);
    }
    await expect.poll(() => table.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
    await table.evaluate(element => { element.scrollLeft = element.scrollWidth; });
    await expect(table.getByRole("columnheader").last()).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const copy = wrapper.getByRole("button", { name: "Copy table", exact: true });
    if (width < 820) {
      await expect(copy).toHaveCSS("opacity", "0");
      await table.locator("td").first().tap();
      await expect(copy).toHaveCSS("opacity", "1");
      await copy.tap();
    } else {
      await wrapper.hover();
      await copy.click();
    }
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source);
    await expect(page.getByRole("menu", { name: "Actions", exact: true })).toBeHidden();
    await page.screenshot({ path: info.outputPath("wide-table-scrolled.png"), fullPage: true });
  });
});

for (const width of [1440, 390]) test.describe(`horizontal table scroll stability at ${width}px`, () => {
  test.use({ viewport: { width, height: 844 }, isMobile: width < 820, hasTouch: width < 820 });
  test("horizontal table scrolling with slight vertical drift does not scroll messages upward", async ({ page, context, request }) => {
    const reset = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { smoothHistory: 40 } });
    expect(reset.ok()).toBe(true);
    const headings = ["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"].map(value => `Column ${value} wide header`);
    const values = headings.map(value => `${value} cell value`);
    const tableMd = `| ${headings.join(" | ")} |\n| ${headings.map(() => "---").join(" | ")} |\n| ${values.join(" | ")} |\n| ${values.join(" | ")} |`;
    const append = await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { prefix: `Summary\n\n${tableMd}\n\n` } });
    expect(append.ok()).toBe(true);
    await login(page);
    const table = page.locator(".markdown-table table").last();
    await expect(table).toBeVisible();
    await expect.poll(() => page.locator("#events").evaluate(element => Math.abs(element.scrollTop))).toBeLessThan(1);
    const before = await page.evaluate(() => {
      const events = document.getElementById("events");
      const spacer = events.firstElementChild;
      const tbl = [...document.querySelectorAll(".markdown-table table")].at(-1);
      return {
        scrollTop: events.scrollTop,
        scrollHeight: events.scrollHeight,
        bottomSpacer: parseFloat(getComputedStyle(spacer).height),
        tableY: tbl.getBoundingClientRect().y,
        overflowY: tbl.scrollHeight - tbl.clientHeight,
      };
    });
    expect(before.overflowY).toBeLessThanOrEqual(1);
    if (width < 820) {
      const box = await table.boundingBox(), touch = await context.newCDPSession(page);
      const x = box.x + box.width * 0.85, y = box.y + box.height / 2;
      try {
        for (let swipe = 0; swipe < 3; swipe++) {
          await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          for (let step = 1; step <= 8; step++) {
            await touch.send("Input.dispatchTouchEvent", {
              type: "touchMove",
              touchPoints: [{ x: x - box.width * 0.5 * step / 8, y: y + step * 1.5 }],
            });
            await page.waitForTimeout(16);
          }
          await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
          await page.waitForTimeout(80);
        }
      } finally { await touch.detach(); }
    } else {
      const box = await table.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      for (let i = 0; i < 20; i++) {
        await page.mouse.wheel(40, -4);
        await page.waitForTimeout(20);
      }
      await page.waitForTimeout(120);
    }
    const after = await page.evaluate(() => {
      const events = document.getElementById("events");
      const spacer = events.firstElementChild;
      const tbl = [...document.querySelectorAll(".markdown-table table")].at(-1);
      return {
        scrollLeft: tbl.scrollLeft,
        scrollTop: events.scrollTop,
        scrollHeight: events.scrollHeight,
        bottomSpacer: parseFloat(getComputedStyle(spacer).height),
        tableY: tbl.getBoundingClientRect().y,
      };
    });
    expect(after.scrollLeft).toBeGreaterThan(0);
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThan(1);
    expect(after.bottomSpacer).toBe(before.bottomSpacer);
    expect(after.scrollHeight).toBe(before.scrollHeight);
    expect(Math.abs(after.tableY - before.tableY)).toBeLessThan(1);
  });
});
