import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { control, login } from "./spaces.mjs";
import { expandSessionProjects, PAYMENTS, DOCS } from "./fixtures.mjs";

test.beforeEach(async ({ request }) => { await control(request, "reset", { focusTools: true }); });
test("A coordinator proposes a decision; only the owner's choice resolves it", async ({ page, request }) => {
  await login(page);
  await page.getByRole("tab", { name: "Focus", exact: true }).click();
  await page.getByRole("button", { name: "Focus Coordinator", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Focus Coordinator" });
  const binding = { sessionId: DOCS, generation: "generation-1" };
  await dialog.getByRole("button", { name: "Bind a connected session" }).click();
  await dialog.getByRole("option", { name: /Documentation build/ }).click();
  await dialog.getByRole("button", { name: "Bind session" }).click();
  await expect(dialog).toContainText("Bound to Documentation build");
  await dialog.getByRole("button", { name: "Sync now" }).click();
  await expect(dialog).toContainText("Sync in progress");
  const doc = await (await page.request.get("/api/focus")).json();
  const response = await control(request, "focus-tool", { ...binding, batch: { baseRevision: doc.revision, requestId: randomUUID(),
    completeBatchId: doc.coordinator.batch.id, proposals: [{ id: randomUUID(), kind: "decision", title: "Release timing",
      reason: "Tests passed", patch: { options: ["Release now", "Wait"] }, evidenceRefs: [{ sessionId: PAYMENTS, excerpt: "Test report" }] }] } });
  expect(response.ok, response.text).toBe(true);
  await dialog.getByRole("button", { name: "Close Focus Coordinator" }).click();
  await page.getByRole("button", { name: /pending decision/i }).click();
  const decisions = page.getByRole("dialog", { name: "Focus Decisions" });
  await expect(decisions.getByRole("article").filter({ hasText: "Release timing" })).toContainText("Test report");
  await decisions.getByRole("button", { name: "Release now" }).click();
  await expect(decisions.getByRole("button", { name: "Release now" })).toBeHidden();
  await decisions.getByLabel(/Show resolved/).check();
  await expect(decisions.getByRole("article").filter({ hasText: "Release timing" })).toContainText("Answer: Release now");
});
test("Focus uses a task-centric workbench with top Overview + Session tabs, inline auto-save, and draft protection", async ({ page }, info) => {
  await login(page); await expandSessionProjects(page);
  const expectedPaymentsState = await page.locator(`#session-list [data-session-id="${PAYMENTS}"] .session-indicator`).first().getAttribute("data-state");
  await page.locator(`#session-list [data-session-id="${PAYMENTS}"]`).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to Focus task…" }).click();
  const dialog = page.getByRole("dialog", { name: "Add session to Focus task" });
  await dialog.getByLabel("New task title").fill("Ship release");
  await dialog.getByRole("button", { name: "Attach session" }).click();
  // Focus sidebar swaps into #session-panel while #sessions-page stays mounted on the right.
  await expect(page.locator("#focus-tab")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#sessions-page")).toBeVisible();
  await expect(page.locator("#focus-tree")).toBeVisible();
  // Sidebar lists pure tasks without session subtrees or task status dots; counts appear on hover without shifting title width.
  await expect(page.locator("#focus-tree .focus-session-tree")).toHaveCount(0);
  const taskRow = page.locator("#focus-tree .focus-row").filter({ hasText: "Ship release" }).first();
  await expect(taskRow.locator(".focus-dot-toggle")).toHaveCount(0);
  await expect(taskRow.locator(".focus-task-signals .session-indicator")).toHaveAttribute("data-state", "working");
  const count = taskRow.locator(".focus-task-count");
  await expect(count).toHaveText("1");
  await expect(count).toHaveCSS("opacity", "0");
  const restMetrics = await taskRow.evaluate(row => {
    const task = row.querySelector(".focus-task").getBoundingClientRect();
    const label = row.querySelector(".focus-row-label").getBoundingClientRect();
    return { gap: Math.abs((label.x + label.width) - (task.x + task.width)), labelWidth: label.width };
  });
  expect(restMetrics.gap).toBeLessThan(1);
  await taskRow.hover();
  await expect(count).toHaveCSS("opacity", "1");
  const hoverLabelWidth = await taskRow.evaluate(row => row.querySelector(".focus-row-label").getBoundingClientRect().width);
  expect(Math.abs(hoverLabelWidth - restMetrics.labelWidth)).toBeLessThan(1);
  expect(await page.locator("#focus-tree .focus-tree-list").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  // Clicking the task opens the persistent Task Tab Bar + read-first Overview panel.
  await taskRow.locator(".focus-task").click();
  const taskBar = page.locator("#focus-task-bar");
  const detail = page.locator("#focus-detail-panel");
  await expect(taskBar).toBeVisible();
  await expect(detail).toBeVisible();
  await expect(page.locator("#workspace")).toBeHidden();
  await expect(taskBar.locator("#focus-tab-overview")).toHaveAttribute("aria-selected", "true");
  await expect(detail.locator(".focus-inline-title")).toHaveText("Ship release");
  // Session status dot in both Task Bar tab and Overview matches Session List's exact .session-indicator state.
  await expect(taskBar.locator(`[data-session-id="${PAYMENTS}"] .session-indicator`)).toHaveAttribute("data-state", expectedPaymentsState);
  await expect(detail.locator(".focus-assigned-row .session-indicator").first()).toHaveAttribute("data-state", expectedPaymentsState);
  // Click-to-edit Context with concurrent-edit draft protection.
  await detail.getByRole("button", { name: "Edit", exact: true }).click();
  await detail.getByLabel("Context Markdown").fill("Draft context");
  const { revision, tasks } = await (await page.request.get("/api/focus")).json();
  const r = await page.request.post("/api/focus/operations", { headers: { origin: new URL(page.url()).origin }, data: {
    requestId: randomUUID(), baseRevision: revision, operations: [{ type: "update_task", taskId: tasks[0].id, patch: { context: "Owner update", progressNote: "Verifying rollout metrics" } }],
  } });
  expect(r.ok()).toBe(true);
  await expect(detail.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await expect(detail.getByLabel("Context Markdown")).toHaveValue("Draft context");
  await detail.getByRole("button", { name: "Discard edits" }).click();
  await expect(detail.locator(".focus-context-preview")).toContainText("Owner update");
  await expect(detail.locator(".focus-inline-value").first()).toContainText("Verifying rollout metrics");
  expect(await detail.locator(".focus-detail-scroll").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  // Linking a second session sorts newest-first in both top Session Tabs and Overview list.
  const latestRev = (await (await page.request.get("/api/focus")).json()).revision;
  const linkRes = await page.request.post("/api/focus/operations", { headers: { origin: new URL(page.url()).origin }, data: {
    requestId: randomUUID(), baseRevision: latestRev, operations: [
      { type: "link_session", taskId: tasks[0].id, link: { id: randomUUID(), sessionId: DOCS } },
    ],
  } });
  expect(linkRes.ok()).toBe(true);
  const expectedOrder = await page.evaluate(async () => {
    const res = await fetch("/api/sessions");
    const list = await res.json();
    const sessions = Array.isArray(list) ? list : list.sessions;
    return sessions.filter(s => s.title === "Payments API" || s.title === "Documentation build")
      .sort((a, b) => {
        const l = Date.parse(a.historyUpdatedAt || a.updatedAt), r = Date.parse(b.historyUpdatedAt || b.updatedAt);
        return (l === r ? 0 : r - l) || a.id.localeCompare(b.id);
      })
      .map(s => s.title);
  });
  await expect(taskBar.locator(".focus-task-tab[data-session-id] .focus-task-tab-label")).toHaveText(expectedOrder);
  await expect(detail.locator(".focus-assigned-row .focus-assigned-title")).toHaveText(expectedOrder);
  await page.screenshot({ path: info.outputPath("focus-detail-desktop.png"), animations: "disabled" });
  // Clicking a Session tab keeps the Task Bar pinned and switches to the native #workspace below it.
  const paymentsTab = taskBar.locator(`.focus-task-tab[data-session-id="${PAYMENTS}"]`);
  await paymentsTab.click();
  await expect(page.locator("#focus-tab")).toHaveAttribute("aria-selected", "true");
  await expect(taskBar).toBeVisible();
  await expect(paymentsTab).toHaveAttribute("aria-selected", "true");
  await expect(detail).toBeHidden();
  await expect(page.locator("#workspace")).toBeVisible();
  await expect(page.locator("#workspace h1")).toContainText("Payments API");
  await page.screenshot({ path: info.outputPath("focus-session-tab-desktop.png"), animations: "disabled" });
  // Clicking Overview tab switches smoothly back without losing task context; clicking Session tab returns to #workspace.
  await taskBar.locator("#focus-tab-overview").click();
  await expect(detail).toBeVisible();
  await expect(page.locator("#workspace")).toBeHidden();
  await paymentsTab.click();
  await expect(page.locator("#workspace")).toBeVisible();
  // Shared sidebar resize handle works in Focus mode too.
  const grip = page.locator("#sidebar-resize"), width = Number(await grip.getAttribute("aria-valuenow"));
  await grip.focus(); await grip.press("ArrowRight"); await expect(grip).toHaveAttribute("aria-valuenow", String(width + 10));
});
test("Compact Focus uses the shared drawer, inline auto-save, and bottom task composer", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.getByRole("tab", { name: "Focus", exact: true }).click();
  await expect(page.locator("#workspace-tabs")).toHaveAttribute("aria-orientation", "horizontal");
  await expect(page.locator("#focus-tree")).toBeVisible();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await page.getByLabel("New task title").fill("Phone task");
  await page.getByRole("button", { name: "Create task" }).click();
  await expect(page.locator("#focus-tree").getByText("Phone task")).toBeVisible();
  await page.screenshot({ path: info.outputPath("focus-mobile.png") });
  await page.locator("#focus-tree .focus-task").filter({ hasText: "Phone task" }).click();
  const detail = page.locator("#focus-detail-panel");
  await expect(page.locator("#focus-task-bar")).toBeVisible();
  await expect(detail).toBeVisible();
  await expect(detail.locator(".focus-inline-title")).toHaveText("Phone task");
  // Click-to-edit inline field auto-saves on Enter without a Save button.
  await detail.getByRole("button", { name: "Edit next step" }).click();
  await detail.getByLabel("Next step", { exact: true }).fill("Review");
  await detail.getByLabel("Next step", { exact: true }).press("Enter");
  await expect(detail.getByRole("button", { name: "Edit next step" })).toHaveText("Review");
  // Unified bottom composer posts a task note when no sessions are linked.
  await detail.getByLabel("Task message", { exact: true }).fill("@agent please review");
  await detail.getByRole("button", { name: "Send", exact: true }).click();
  await expect(detail.locator(".focus-comment")).toContainText("@agent please review");
  await page.screenshot({ path: info.outputPath("focus-mobile-detail.png") });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
test("Focus links sessions into top tabs, dispatches from bottom composer, and manages preferences/memory", async ({ page }) => {
  await login(page);
  await page.getByRole("tab", { name: "Focus", exact: true }).click();
  await page.getByRole("button", { name: "New task", exact: true }).click();
  await page.getByLabel("New task title").fill("Q38 eval");
  await page.getByRole("button", { name: "Create task" }).click();
  await page.locator("#focus-tree .focus-task").filter({ hasText: "Q38 eval" }).click();
  const taskBar = page.locator("#focus-task-bar");
  const detail = page.locator("#focus-detail-panel");
  await expect(detail).toBeVisible();
  // Link existing session via modal -> switches directly to the new Session tab under the Task Bar.
  await detail.getByRole("button", { name: "Link", exact: true }).click();
  const linkDialog = page.getByRole("dialog", { name: "Link session — Q38 eval" });
  await linkDialog.getByRole("button", { name: "Show session options" }).click();
  await page.getByRole("option", { name: /Payments API/ }).click();
  await linkDialog.getByRole("button", { name: "Link session", exact: true }).click();
  await expect(taskBar.locator(`.focus-task-tab[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#workspace")).toBeVisible();
  // Return to Overview and dispatch directly from the pinned bottom Task Composer (targets Payments API by default).
  await taskBar.locator("#focus-tab-overview").click();
  await expect(detail).toBeVisible();
  await expect(detail.getByLabel("Task message", { exact: true })).toHaveAttribute("placeholder", /Payments API/);
  await detail.getByLabel("Task message", { exact: true }).fill("Check eval metrics");
  await detail.getByRole("button", { name: "Send", exact: true }).click();
  await expect(taskBar.locator(`.focus-task-tab[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#workspace")).toBeVisible();

  await page.getByRole("button", { name: "Focus settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Focus Settings" });
  await expect(settings.getByText("Auto-apply agent updates")).toBeVisible();
  await settings.getByRole("tab", { name: /Memory/ }).click();
  await settings.getByRole("button", { name: "Add memory" }).click();
  await settings.getByLabel("Memory title").fill("Training goal");
  await settings.getByLabel("Memory detail").fill("Track active Q38 evaluation runs.");
  await settings.getByRole("button", { name: "Save memory" }).click();
  await expect(settings.locator(".focus-memory-card")).toContainText("Training goal");
});

test("Overall Overview and Task Overview render living high-level task lists updated live by the coordinator", async ({ page, request }, info) => {
  await login(page);
  await page.getByRole("tab", { name: "Focus", exact: true }).click();
  const overview = page.locator("#focus-all-overview");
  await expect(overview).toBeVisible();
  await expect(page.locator("#focus-nav-overview")).toHaveAttribute("aria-pressed", "true");

  // Bind coordinator and push auto-applied tasks with planning/doing/done high-level work items.
  await page.getByRole("button", { name: "Focus Coordinator", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Focus Coordinator" });
  const binding = { sessionId: DOCS, generation: "generation-1" };
  await dialog.getByRole("button", { name: "Bind a connected session" }).click();
  await dialog.getByRole("option", { name: /Documentation build/ }).click();
  await dialog.getByRole("button", { name: "Bind session" }).click();
  await expect(dialog).toContainText("Bound to Documentation build");
  await dialog.getByRole("button", { name: "Close Focus Coordinator" }).click();

  const doc = await (await page.request.get("/api/focus")).json();
  const rootId = randomUUID(), taskId = randomUUID(), legacyChildId = randomUUID(), itemPlan = randomUUID(), itemDone = randomUUID();
  const resp = await control(request, "focus-tool", {
    ...binding,
    batch: {
      baseRevision: doc.revision,
      requestId: randomUUID(),
      proposals: [
        {
          id: randomUUID(), kind: "create_task", title: "Create Platform root", reason: "From conversation",
          patch: {
            id: rootId, title: "Core Platform & Reliability", status: "doing",
            progressNote: "Tracking payments retry rollout and API telemetry improvements",
          },
          evidenceRefs: [{ sessionId: PAYMENTS }],
        },
        {
          id: randomUUID(), kind: "create_task", title: "Extract Payments milestones", reason: "From conversation",
          patch: {
            id: taskId, parentId: rootId, title: "Payments Reliability", status: "doing",
            progressNote: "Retry logic implemented, rollout plan under review",
            items: [
              { id: itemPlan, title: "Finalize rollout canary plan", status: "planning", note: "Checking thresholds", sessionId: PAYMENTS },
              { id: itemDone, title: "Fix retry backoff bug", status: "done", note: "Verified in tests", sessionId: PAYMENTS },
            ],
          },
          evidenceRefs: [{ sessionId: PAYMENTS, excerpt: "Retry strategy updated" }],
        },
        {
          id: randomUUID(), kind: "create_task", title: "Add telemetry child", reason: "From conversation",
          patch: {
            id: legacyChildId, parentId: rootId, title: "Telemetry & Alerting Audit", status: "planning",
            progressNote: "Auditing legacy retry metrics across 12 services and checking alert latency budgets before enabling automated paging across staging and production clusters",
            nextStep: "Confirm alert thresholds with on-call team",
          },
          evidenceRefs: [{ sessionId: PAYMENTS }],
        },
        {
          id: randomUUID(), kind: "link_session", taskId, title: "Link Payments", reason: "Active work",
          patch: { id: randomUUID(), sessionId: PAYMENTS },
          evidenceRefs: [{ sessionId: PAYMENTS }],
        },
        {
          id: randomUUID(), kind: "link_session", taskId: legacyChildId, title: "Link Payments to audit", reason: "Active work",
          patch: { id: randomUUID(), sessionId: PAYMENTS },
          evidenceRefs: [{ sessionId: PAYMENTS }],
        },
      ],
    },
  });
  expect(resp.ok, resp.text).toBe(true);

  // Overall Overview renders a left-aligned, icon-only status outline with vertical branch rail and folded done items.
  const taskBlock = overview.locator(".focus-doc-task").filter({ hasText: "Payments Reliability" });
  await expect(taskBlock).toBeVisible();
  await expect(taskBlock.locator(".focus-doc-task-branch")).toBeVisible();
  await expect(taskBlock).toContainText("1/2");
  await expect(taskBlock).toContainText("Finalize rollout canary plan");
  await expect(taskBlock).toContainText("@Payments API");
  // Status indicators are icon-only (no inline status text clutter).
  const itemStatusBtn = taskBlock.getByRole("button", { name: "Status for Finalize rollout canary plan" });
  await expect(itemStatusBtn).toHaveAttribute("data-tone", "planning");
  await expect(itemStatusBtn).toHaveAttribute("title", "Plan");
  await expect(itemStatusBtn).toHaveText("");
  // Single-session task does not repeat @Payments API on its TODO item row, and done items are collapsed.
  await expect(taskBlock.locator(".focus-work-item")).toHaveCount(1);
  await expect(taskBlock.locator(".focus-work-item")).not.toContainText("@Payments API");
  await expect(taskBlock.getByRole("button", { name: "1 done" })).toBeVisible();
  expect(await overview.locator(".focus-detail-scroll").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("focus-all-overview-desktop.png"), animations: "disabled" });

  // Expanding the folded done toggle reveals completed TODOs inline.
  await taskBlock.getByRole("button", { name: "1 done" }).click();
  await expect(taskBlock).toContainText("Fix retry backoff bug");
  await expect(taskBlock.getByRole("button", { name: "Status for Fix retry backoff bug" })).toHaveAttribute("data-tone", "done");

  // Owner updates item status inline inside Overall Overview: Plan -> Doing.
  await itemStatusBtn.click();
  await page.getByRole("menuitemradio", { name: "Doing" }).click();
  await expect(itemStatusBtn).toHaveAttribute("data-tone", "doing");
  await expect(itemStatusBtn).toHaveAttribute("title", "Doing");

  // Clicking the task title opens Task Overview with the same living checklist + inline item creation.
  await taskBlock.locator(".focus-doc-task-title").click();
  const detail = page.locator("#focus-detail-panel");
  await expect(detail).toBeVisible();
  await expect(detail.locator(".focus-work-item")).toHaveCount(2);
  await detail.getByRole("button", { name: "Add item", exact: true }).click();
  await detail.getByLabel("New task item").fill("Verify alert thresholds");
  await detail.getByRole("button", { name: "Add", exact: true }).click();
  await expect(detail.locator(".focus-work-item")).toHaveCount(3);
  await page.screenshot({ path: info.outputPath("focus-task-checklist-desktop.png"), animations: "disabled" });

  // Clicking Overview in sidebar returns to Overall Overview showing the newly added item.
  await page.locator("#focus-nav-overview").click();
  await expect(overview).toBeVisible();
  await expect(overview).toContainText("Verify alert thresholds");
  await expect(taskBlock).toContainText("1/3");
});
