import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, MACHINE, expandSessionProjects } from "./fixtures.mjs";

test("large issue lists respond to tab switches, folds and detail navigation", async ({ page, request }, info) => {
  const headers = { authorization: `Bearer ${TEST_TOKEN}` };
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: { manySessions: 80, projectGroups: 20 } })).ok()).toBe(true);
  const cwd = "/workspace/services/payments-api";
  const data = await (await request.get(`/api/project?${new URLSearchParams({ machineId: MACHINE, cwd })}`, { headers })).json();
  const issues = Array.from({ length: 400 }, (_, index) => ({
    id: index + 1, title: `Task ${index + 1}`, status: "Todo", priority: "High",
    description: "", labels: ["Planning"], sessionIds: [], relations: [], activity: [],
  }));
  data.plan = { nextIssue: 401, milestones: [], issues, updates: [], resources: [] };
  expect((await request.put("/api/project", { headers, data })).ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`#session-list [data-project="${cwd}"] .project-open`).click();
  await expect(page.locator("#project-status")).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
    let start;
    document.addEventListener("pointerdown", () => { start = performance.now(); window.paint = 0; }, true);
    document.addEventListener("click", () => {
      requestAnimationFrame(() => requestAnimationFrame(() => { window.paint = performance.now() - start; }));
    }, true);
  });
  const project = page.locator("#project-page");
  const tab = name => project.getByRole("tab", { name });
  const rows = project.locator(".issue-row");
  const toggle = project.getByRole("button", { name: "Toggle Todo issues" });
  const times = {};
  async function measure(name, control, ready) {
    await control.click();
    await page.waitForFunction(() => window.paint);
    times[name] = await page.evaluate(() => window.paint);
    await ready();
  }
  await measure("first", tab("Issues"), () => expect(rows).toHaveCount(issues.length));
  const first = await rows.first().elementHandle();
  await expect(project.locator("#issue-status-1")).toBeVisible();
  await expect(project.locator("#issue-status-400")).toHaveCount(0);
  const pane = project.locator(".issue-browser");
  const height = await pane.evaluate(el => el.scrollHeight);
  await rows.last().locator(".issue-open").scrollIntoViewIfNeeded();
  await expect(project.locator("#issue-status-400")).toBeInViewport();
  await expect(project.locator("#issue-priority-400")).toHaveAccessibleName("Priority of Task 400");
  await expect(pane).toHaveJSProperty("scrollHeight", height);
  expect(await project.locator(".issue-row .issue-menus").count()).toBeLessThan(100);
  await pane.evaluate(el => { el.scrollTop = 0; });
  await measure("collapse", toggle, () => expect(rows.first()).toBeHidden());
  await measure("expand", toggle, () => expect(rows.first()).toBeVisible());
  expect(await first.evaluate(el => el.isConnected)).toBe(true);
  await measure("detail", rows.first().locator(".issue-open"), () => expect(page.locator("#issue-detail")).toBeVisible());
  await page.keyboard.press("Escape");
  await expect(rows.first().locator(".issue-open")).toBeFocused();
  await measure("overview", tab("Overview"), () => expect(page.locator("#project-status")).toBeVisible());
  await measure("return", tab("Issues"), () => expect(rows.first()).toBeVisible());
  const tags = await rows.first().locator(".issue-tags").elementHandle();
  const untouched = await rows.nth(1).evaluateHandle(row => {
    const observer = new MutationObserver(records => mutations += records.length);
    let mutations = 0;
    observer.observe(row, { attributes: true, childList: true, characterData: true, subtree: true });
    return () => { observer.disconnect(); return mutations; };
  });
  await project.locator("#issue-priority-1").click();
  await page.getByRole("option", { name: "Low", exact: true }).click();
  await expect(project.locator("#issue-priority-1 [data-priority=Low]")).toBeVisible();
  await expect(project.locator(".project-details")).toHaveAttribute("aria-busy", "false");
  expect(await untouched.evaluate(stop => stop())).toBe(0);
  expect(await tags.evaluate(el => el.isConnected)).toBe(true);
  const display = project.getByRole("button", { name: "Display options", exact: true });
  await display.click();
  const layout = page.getByRole("dialog", { name: "Display options" });
  const retained = await rows.first().evaluateHandle(row => {
    const group = row.closest(".issue-group"), key = row.querySelector(".issue-key"), button = row.querySelector(".issue-open");
    let detached = false;
    const observer = new MutationObserver(records => {
      if (records.some(record => [...record.removedNodes].includes(group))) detached = true;
    });
    observer.observe(group.parentElement, { childList: true });
    const buttonChanges = new MutationObserver(() => { detached = true; });
    buttonChanges.observe(button, { attributes: true, childList: true, subtree: true, attributeFilter: ["class"] });
    return () => {
      observer.disconnect();
      buttonChanges.disconnect();
      return key.isConnected && button.isConnected && !detached;
    };
  });
  await measure("board", layout.getByRole("button", { name: "Board", exact: true }),
    () => expect(project.locator(".issue-board .issue-row")).toHaveCount(issues.length));
  expect(await retained.evaluate(check => check())).toBe(true);
  await display.click();
  const card = project.locator('.issue-board [data-issue-id="200"]');
  await expect(card.locator(".issue-tags")).toHaveText("Planning");
  await expect(card.locator(".issue-menus")).toHaveCount(0);
  const boardHeight = await pane.evaluate(el => el.scrollHeight);
  await card.locator(".issue-open").scrollIntoViewIfNeeded();
  await expect(card.locator("#issue-status-200")).toBeInViewport();
  await expect(card.locator("#issue-priority-200")).toHaveAccessibleName("Priority of Task 200");
  await expect(pane).toHaveJSProperty("scrollHeight", boardHeight);
  await info.attach("issue-performance", { body: JSON.stringify(times), contentType: "application/json" });
  await writeFile(info.outputPath("issue-performance.json"), JSON.stringify(times));
  expect(Math.max(...Object.values(times))).toBeLessThan(250);
});

test("workspace and project interactions stay responsive with a populated workspace", async ({ page, request }, info) => {
  test.setTimeout(90000);
  const reset = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { large: 100000, manySessions: 80, projectGroups: 20 },
    timeout: 30000,
  });
  expect(reset.ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toHaveAttribute("data-total-items", /[1-9]/);
  await expect(page.locator("#user-message-rail")).toHaveAttribute("data-total-users", "1000");
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.locator("#message").fill("Preserve the draft while switching tabs");
  await page.locator("#machines-tab").click();
  await page.locator("#connections-tab").click();
  await expect(page.locator(".connection-select")).toBeVisible();
  await page.evaluate(() => {
    window.__navigationMetrics = [];
    window.__navigationProjections = 0;
    new MutationObserver(records => { window.__navigationProjections += records.length; })
      .observe(document.querySelector("#events"), { attributes: true, attributeFilter: ["data-buffered-events"] });
    const pending = new WeakMap();
    document.addEventListener("click", event => {
      const target = event.target instanceof Element && event.target.closest(".project-toggle,.machine-select,.connection-select,.session-card");
      if (!target) return;
      const start = performance.now();
      const metric = { kind: target.closest(".navigation-group").querySelector(".group-toggle").id, handlerMs: 0, paintMs: 0 };
      if (target.matches(".project-toggle")) metric.kind = "project";
      pending.set(event, { metric, start });
      requestAnimationFrame(() => requestAnimationFrame(() => {
        metric.paintMs = performance.now() - start;
        window.__navigationMetrics.push(metric);
      }));
    }, true);
    document.addEventListener("click", event => {
      const sample = pending.get(event);
      if (sample) sample.metric.handlerMs = performance.now() - sample.start;
    });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const before = await cdp.send("Performance.getMetrics");
  for (let cycle = 0; cycle < 6; cycle++) {
    await page.locator(`.machine-row[data-machine-id="${MACHINE}"] .machine-select`).click();
    await expect(page.locator("#machines-page")).toBeVisible();
    await page.locator(".connection-select").click();
    await expect(page.locator("#connections-page")).toBeVisible();
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toBeVisible();
    await expect(page.locator("#message")).toHaveValue("Preserve the draft while switching tabs");
    const project = page.locator('.project-group[data-project="/workspace/project-0"] .project-toggle');
    await project.click();
    await expect(project).toHaveAttribute("aria-expanded", "false");
    await project.click();
    await expect(project).toHaveAttribute("aria-expanded", "true");
  }
  await expect.poll(() => page.evaluate(() => window.__navigationMetrics.length)).toBe(30);
  const projections = await page.evaluate(() => window.__navigationProjections);
  const after = await cdp.send("Performance.getMetrics");
  const events = await page.evaluate(() => window.__navigationMetrics);
  const metrics = Object.fromEntries(["LayoutDuration", "RecalcStyleDuration", "ScriptDuration"].map(name => [
    name, (after.metrics.find(item => item.name === name).value - before.metrics.find(item => item.name === name).value) * 1000,
  ]));
  const summary = Object.fromEntries([...new Set(events.map(event => event.kind))].map(kind => {
    const samples = events.filter(event => event.kind === kind);
    return [kind, { handlerMaxMs: Math.max(...samples.map(event => event.handlerMs)),
      paintMaxMs: Math.max(...samples.map(event => event.paintMs)) }];
  }));
  await info.attach("navigation-performance", { body: JSON.stringify({ metrics, summary, projections, events }, null, 2), contentType: "application/json" });
  await writeFile(info.outputPath("navigation-performance.json"), JSON.stringify({ metrics, summary, projections, events }, null, 2));
  expect(projections).toBe(0);
  expect(Math.max(...events.map(event => event.handlerMs))).toBeLessThan(150);
  expect(Math.max(...events.map(event => event.paintMs))).toBeLessThan(250);
});
