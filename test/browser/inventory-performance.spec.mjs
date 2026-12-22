import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

test("local search and selection reuse inventory projections while fresh snapshots and resets republish them", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { RegistryRenderer, SessionInventory, createRuntimeState, view, resetView } = await import("/test-harness.js");
    resetView();
    const state = createRuntimeState(), renderer = new RegistryRenderer();
    const sessions = Array.from({ length: 150 }, (_, index) => ({
      id: `session-${String(index).padStart(3, "0")}`, nativeSessionId: `native-${index}`, machineId: "machine", generation: "g1",
      title: `Title ${index}`, cwd: "/workspace", tags: [], adapter: "extension", pid: index + 1,
      connected: true, activity: index === 149 ? "waiting_permission" : "idle", updatedAt: "2026-01-01T00:00:00Z",
      capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
    }));
    let offscreenReads = 0, activityReads = 0, machineLabelReads = 0;
    Object.defineProperty(sessions[149], "title", { enumerable: true, get: () => { offscreenReads++; return "Offscreen title"; } });
    Object.defineProperty(sessions[149], "activity", { enumerable: true, get: () => { activityReads++; return "waiting_permission"; } });
    sessions[148].machineId = "other-machine";
    const machine = { id: "machine", hostname: "Workstation", connected: true };
    const otherMachine = { id: "other-machine", hostname: "Other workstation", connected: true };
    const ui = { message: document.getElementById("message"), "session-search": document.getElementById("session-search"),
      "session-list": document.getElementById("session-list") };
    const context = { state, ui, safe: String, hasImages: () => false, sort: items => items,
      machineLabel: id => { machineLabelReads++; return state.inventory.machineById.get(id).hostname; }, shortMachineId: id => id };
    state.sessions = sessions;
    state.inventory = new SessionInventory(sessions, [machine, otherMachine]);
    ui["session-search"].value = "";
    activityReads = 0;
    renderer.render(context);
    const publication = { activityReads, machineLabelReads };
    const revision = view.inventoryRevision;
    offscreenReads = 0;
    ui["session-search"].value = "session";
    ui.message.value = "Keep the selected draft";
    state.selection = { id: sessions[2].id, generation: "g1" };
    state.machineFilter = "removed-machine";
    renderer.render(context);
    const firstSearchReads = offscreenReads;
    offscreenReads = 0;
    ui["session-search"].value = "session-";
    renderer.render(context);
    const local = { firstSearchReads, offscreenReads, revision: view.inventoryRevision - revision, matches: view.registry.matches,
      drafts: view.registry.sessions.filter(session => session.draftState === "draft").map(session => session.id),
      machine: state.machineFilter };
    state.sessions = sessions.map((session, index) => index === 149
      ? { ...session, title: "Updated title", generation: "g2", tags: ["updated"], projectAlias: "New alias" } : session);
    state.inventory = new SessionInventory(state.sessions, [{ ...machine, hostname: "Renamed workstation", connected: false }, otherMachine]);
    renderer.render(context);
    const updated = { title: view.inventorySessions.at(-1).title, generation: view.inventorySessions.at(-1).generation,
      machine: view.registry.machines[0].label,
      connected: view.inventorySessions.at(-1).machineConnected,
      tags: [...view.registry.tags], revision: view.inventoryRevision - revision };
    ui["session-search"].value = "New alias";
    renderer.render(context);
    updated.alias = view.registry.sessions[0].projectAlias;
    const { tags, counts, scopes } = view.registry;
    const card = view.registry.sessions[0];
    state.sessions = state.sessions.map(session => ({ ...session, tags: [...session.tags] }));
    state.inventory = new SessionInventory(state.sessions, [{ ...machine, hostname: "Renamed workstation", connected: false }, otherMachine]);
    renderer.render(context);
    const repeated = { tags: tags === view.registry.tags, counts: counts === view.registry.counts,
      scopes: scopes === view.registry.scopes, revision: view.inventoryRevision - revision };
    ui["session-search"].value = "session-149";
    state.sessions = state.sessions.with(-1, { ...state.sessions.at(-1), activity: "running", projectAlias: undefined,
      model: "new-model", tags: [] });
    state.inventory = new SessionInventory(state.sessions, [machine, otherMachine]);
    renderer.render(context);
    const changed = { sameCard: card === view.registry.sessions[0], status: card.status, alias: card.projectAlias ?? "",
      model: card.model, machine: card.machineName, tags: [...card.tags], working: view.registry.counts.working };
    renderer.clear();
    resetView();
    renderer.render(context);
    return { publication, local, updated, repeated, changed, sessionsAfterReset: view.inventorySessions.length };
  });
  expect(result.publication).toEqual({ activityReads: 3, machineLabelReads: 2 });
  expect(result.local).toEqual({ firstSearchReads: 1, offscreenReads: 0, revision: 0, matches: 150, drafts: ["session-002"], machine: "all" });
  expect(result.updated).toEqual({ title: "Updated title", generation: "g2", alias: "New alias", machine: "Renamed workstation",
    connected: false, tags: ["updated"], revision: 1 });
  expect(result.repeated).toEqual({ tags: true, counts: true, scopes: true, revision: 2 });
  expect(result.changed).toEqual({ sameCard: true, status: "Working", alias: "", model: "new-model",
    machine: "Workstation", tags: [], working: 1 });
  expect(result.sessionsAfterReset).toBe(150);
});

test("a first scroll through many expanded projects keeps the same scroll range", async ({ page, request }) => {
  const reset = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { manySessions: 500, projectGroups: 100 },
  });
  expect(reset.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#session-search").fill("Build worker");
  const viewport = page.locator("#session-browser .registry-scroll");
  await expect(viewport.locator(".session-card").first()).toBeVisible();
  while (await page.locator("#more-sessions").isVisible()) await page.locator("#more-sessions").click();
  await expect(viewport.locator(".session-card")).toHaveCount(500);
  const drift = await viewport.evaluate(async el => {
    await document.fonts.ready;
    const height = el.scrollHeight;
    let drift = 0;
    for (let y = 0; y < height; y += el.clientHeight) {
      el.scrollTop = y;
      await new Promise(requestAnimationFrame);
      drift = Math.max(drift, Math.abs(height - el.scrollHeight));
    }
    return drift;
  });
  expect(drift).toBe(0);
  await expect(viewport.locator(".session-card").last()).toBeInViewport();
});

test("working dots stay static across long lists and activity changes", async ({ page, request }) => {
  const reset = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { manySessions: 100 },
  });
  expect(reset.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#session-search").fill("Build worker");
  const viewport = page.locator("#session-browser .registry-scroll");
  const running = viewport.locator('.session-indicator[data-state="working"]');
  await expect(running).toHaveCount(100);
  const pulsing = () => running.evaluateAll(dots => dots.some(dot =>
    dot.getAnimations({ subtree: true }).some(animation => animation.effect.getTiming().iterations === Infinity)));
  await expect(running.first()).toBeInViewport();
  expect(await pulsing()).toBe(false);
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(running.last()).toBeInViewport();
  const last = viewport.locator(".session-card").last();
  const id = await last.getAttribute("data-session-id");
  for (const activity of ["idle", "running"]) {
    const response = await request.post(`${CONTROL_URL}/session`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { id, patch: { activity } },
    });
    expect(response.ok()).toBe(true);
    await expect(last).toHaveAttribute("data-state", activity === "running" ? "active" : "idle");
    await expect(last).toBeInViewport();
    expect(await pulsing()).toBe(false);
  }
});

test("distant projects keep their scroll positions when the drawer closes and reopens", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const reset = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { manySessions: 150, projectGroups: 20 },
  });
  expect(reset.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  const search = page.locator("#session-search");
  await search.fill("payments");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#conversation-nav-toggle").click();
  await search.fill("Build worker");
  const viewport = page.locator("#session-browser .registry-scroll");
  await expect(page.locator("#connections-tab")).toBeInViewport({ ratio: 1 });
  const [first, second] = await viewport.locator(".project-group").first().locator(".session-card")
    .evaluateAll(rows => rows.slice(0, 2).map(row => row.getBoundingClientRect()));
  const step = second.top - first.top;
  expect(((await viewport.boundingBox()).height + step - first.height) % step).toBe(0);
  await page.locator("#more-sessions").click();
  await expect(viewport.locator(".session-card")).toHaveCount(150);
  const last = viewport.locator(".session-card").last();
  await expect(viewport.locator(".project-group")).toHaveCount(20);
  const extent = await viewport.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollHeight;
  });
  await expect(last).toBeInViewport();
  await page.locator("#sessions-tab").click();
  await expect(page.locator("#sessions-group")).toBeHidden();
  await page.locator("#sessions-tab").click();
  await expect(last).toBeInViewport();
  await page.locator("#session-pin").click();
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#conversation-nav-toggle").click();
  await expect(page.locator("#session-panel")).toHaveCSS("transform", "none");
  await expect(last).toBeInViewport();
  expect(await viewport.evaluate(el => el.scrollHeight)).toBe(extent);
  await page.locator("#machines-tab").click();
  await expect(page.locator(".machine-select").first()).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-expanded", "true");
});

test("large inventories keep filtering and composer input responsive", async ({ page, request }, info) => {
  const reset = await request.post(`${CONTROL_URL}/reset`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { manySessions: 1000, projectGroups: 100 },
  });
  expect(reset.ok()).toBe(true);
  const models = Array.from({ length: 100 }, (_, index) => ({
    id: `model-${index}`, name: `Model ${index}`, supportedReasoningEfforts: ["low", "medium", "high"],
    contextWindowTokens: 1000000, contextTiers: [{ id: "default", contextWindowTokens: 256000 },
      { id: "long_context", contextWindowTokens: 1000000 }],
  }));
  const metadata = await request.post(`${CONTROL_URL}/session`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { id: PAYMENTS, patch: { models } },
  });
  expect(metadata.ok()).toBe(true);
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator("#session-search").fill("payments");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
  const metrics = await page.evaluate(async () => {
    const sample = async (id, values) => {
      const element = document.getElementById(id), samples = [];
      for (const value of values) {
        const start = performance.now();
        element.value = value;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        samples.push(performance.now() - start);
        await new Promise(requestAnimationFrame);
      }
      samples.sort((a, b) => a - b);
      return { medianMs: samples[Math.floor(samples.length / 2)], p95Ms: samples[Math.floor(samples.length * .95)] };
    };
    const filter = await sample("session-search", Array.from({ length: 20 }, (_, i) => i % 2 ? "worker" : "project"));
    const composer = await sample("message", Array.from({ length: 20 }, (_, i) => "Typing without sending ".repeat(i + 1)));
    return { sessions: 1000, filter, composer };
  });
  await writeFile(info.outputPath("inventory-performance.json"), JSON.stringify(metrics, null, 2));
  await info.attach("inventory-performance", { body: JSON.stringify(metrics), contentType: "application/json" });
  await expect(page.locator(".conversation-heading h1")).toHaveText("Payments API");
  await expect(page.locator("#message")).toHaveValue("Typing without sending ".repeat(20));
  const commands = await request.post(`${CONTROL_URL}/commands`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
  expect((await commands.json()).commands).toHaveLength(0);
});
