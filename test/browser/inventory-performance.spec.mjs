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
    const local = { offscreenReads, revision: view.inventoryRevision - revision, matches: view.registry.matches,
      selected: view.registry.sessions.find(session => session.selected)?.id,
      draft: view.registry.sessions.find(session => session.selected)?.draftState, machine: state.machineFilter };
    state.sessions = sessions.map((session, index) => index === 149
      ? { ...session, title: "Updated title", generation: "g2", tags: ["updated"], projectAlias: "New alias" } : session);
    state.inventory = new SessionInventory(state.sessions, [{ ...machine, hostname: "Renamed workstation", connected: false }, otherMachine]);
    renderer.render(context);
    const updated = { title: view.spaces.sessions.at(-1).title, generation: view.spaces.sessions.at(-1).generation,
      machine: view.registry.machines[0].label,
      connected: view.spaces.sessions.at(-1).machineConnected, notification: view.notifications.sessions[0].title,
      tags: [...view.registry.tags], revision: view.inventoryRevision - revision };
    ui["session-search"].value = "New alias";
    renderer.render(context);
    updated.alias = view.registry.sessions[0].projectAlias;
    renderer.clear();
    resetView();
    renderer.render(context);
    return { publication, local, updated, reset: { pins: view.spaces.sessions.length, notification: view.notifications.sessions[0].title } };
  });
  expect(result.publication).toEqual({ activityReads: 4, machineLabelReads: 252 });
  expect(result.local).toEqual({ offscreenReads: 0, revision: 0, matches: 150, selected: "session-002", draft: "draft", machine: "all" });
  expect(result.updated).toEqual({ title: "Updated title", generation: "g2", alias: "New alias", machine: "Renamed workstation",
    connected: false, notification: "Updated title", tags: ["updated"], revision: 1 });
  expect(result.reset).toEqual({ pins: 150, notification: "Updated title" });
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
