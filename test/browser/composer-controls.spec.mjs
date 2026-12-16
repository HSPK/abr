import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";
import { chooseSessionFilter } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#connection-status")).toHaveClass(/connected/);
}

test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) {
  test(`tool and assistant tails leave a distinct next-user boundary at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await control(request, "events", { data: { content: "Completing the current tool run." } });
    for (let index = 0; index < 8; index++) {
      await control(request, "events", { type: "tool.execution_start", data: {
        toolCallId: `boundary-${index}`, toolName: index % 2 ? "read_workspace_configuration" : "bash",
      } });
    }


    await control(request, "events", { type: "user.message", data: { content: "After the tool run." } });
    await control(request, "events", { data: { content: "Final assistant paragraph before another user message." } });
    await control(request, "events", { type: "user.message", data: { content: "After the assistant tail." } });
    await login(page);
    await expect(page.locator(".event.user").last()).toContainText("After the assistant tail.");
    const boundaries = () => page.locator("#events").evaluate(viewport => {
      const users = [...viewport.querySelectorAll(".event.user")];
      const afterTool = users.find(element => element.textContent.includes("After the tool run."));
      const afterText = users.find(element => element.textContent.includes("After the assistant tail."));
      const tool = viewport.querySelector('[data-tool-call-id="boundary-7"] .tool-badge');
      const text = [...viewport.querySelectorAll(".event.assistant .markdown")].find(element => element.textContent.includes("Final assistant paragraph"));
      return [afterTool.getBoundingClientRect().top - tool.getBoundingClientRect().bottom,
        afterText.getBoundingClientRect().top - text.getBoundingClientRect().bottom];
    });
    expect((await boundaries()).every(gap => gap >= 12)).toBe(true);
    await page.screenshot({ path: info.outputPath("turn-boundaries.png"), animations: "disabled" });
    await control(request, "events", { type: "tool.execution_complete", data: { toolCallId: "boundary-7", success: true } });
    await expect(page.locator('[data-tool-call-id="boundary-7"]')).toHaveAttribute("data-tool-status", "Completed");
    await page.setViewportSize({ width: width === 1440 ? 1024 : 320, height: 1000 });
    await expect.poll(async () => (await boundaries()).every(gap => gap >= 12)).toBe(true);
    await page.screenshot({ path: info.outputPath("turn-boundaries-resized.png"), animations: "disabled" });
  });
}

for (const width of [1440, 390, 320]) {
  test.describe(`inline controls at ${width}px`, () => {
    test.use({ viewport: { width, height: 1000 }, hasTouch: width < 820, isMobile: width < 820 });
    test("session heading keeps status semantic and selector backgrounds unclipped", async ({ page, request }, info) => {
      await login(page);
      const status = page.getByRole("status", { name: "Session status", exact: true });
      const dot = page.locator(".conversation-status .session-indicator");
      await expect(status).toHaveText("Working");
      await expect(status).toHaveClass("visually-hidden");
      await expect(status).toHaveCSS("clip-path", "inset(50%)");
      if (width === 1440) {
        expect((await status.boundingBox()).width).toBeLessThanOrEqual(1);
        await expect(page.locator(".conversation-status")).not.toContainText("|");
        await expect(page.locator(".conversation-status > :not(.visually-hidden)")).toHaveCount(0);
        await expect(dot).toHaveCount(0);
      } else {
        await expect.soft(dot).toHaveCount(1);
        const choice = page.getByRole("button", { name: "Choose session panel", exact: true });
        for (const [title, truncated] of [["ABR", false], ["Long session title ".repeat(15), true]]) {
          await control(request, "session", { id: PAYMENTS, patch: { title } });
          await expect(choice.locator(":scope > span")).toHaveText(title);
          expect(await choice.locator(":scope > span").evaluate(element => element.scrollWidth > element.clientWidth)).toBe(truncated);
          await expect(dot).toBeInViewport();
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          await page.screenshot({ path: info.outputPath(truncated ? "long-heading.png" : "short-heading.png"), animations: "disabled" });
        }
        await control(request, "session", { id: PAYMENTS, patch: { title: "Payments API" } });
        await expect(choice).toHaveText("Payments API");
        await expect(choice).not.toHaveAttribute("title");
        await choice.click();
        await expect(page.getByRole("menuitem", { name: "Messages", exact: true })).toBeVisible();
        expect(await choice.evaluate(button => {
          const bounds = button.getBoundingClientRect(), clipped = [];
          for (let parent = button.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
            const style = getComputedStyle(parent), clip = parent.getBoundingClientRect();
            if (style.overflowX !== "visible" && (bounds.left < clip.left - .5 || bounds.right > clip.right + .5) ||
                style.overflowY !== "visible" && (bounds.top < clip.top - .5 || bounds.bottom > clip.bottom + .5)) {
              clipped.push({ parent: parent.id || parent.className || parent.tagName, overflow: `${style.overflowX}/${style.overflowY}`,
                button: bounds.toJSON(), clip: clip.toJSON() });
            }
          }
          return clipped;
        })).toEqual([]);
        await page.screenshot({ path: info.outputPath("session-heading-menu.png"), animations: "disabled" });
        await page.keyboard.press("Escape");
        await expect(dot).toHaveAttribute("data-state", "working");
        await expect(dot).toHaveCSS("background-color", "rgb(21, 128, 61)");
        expect((await status.boundingBox()).width).toBeLessThanOrEqual(1);
        expect((await page.locator(".conversation-status").boundingBox()).width).toBeLessThanOrEqual(16);
        for (const [activity, state, label] of [["waiting", "waiting", "Waiting"], ["idle", "idle", "Idle"],
          ["waiting_permission", "attention", "Approval required"]]) {
          await control(request, "session", { id: PAYMENTS, patch: { activity } });
          await expect(dot).toHaveAttribute("data-state", state);
          await expect(status).toHaveText(label);
        }
        await control(request, "session", { id: PAYMENTS, patch: { connected: false } });
        await expect(dot).toHaveAttribute("data-state", "offline");
        await expect(status).toHaveText("Offline");
      }
      await page.screenshot({ path: info.outputPath("session-heading-status.png"), animations: "disabled" });
    });
    test("selection, filtering and anchored composer details preserve focus and layout", async ({ page, request }, info) => {
      const reportedAt = new Date().toISOString();
      await control(request, "session", { id: PAYMENTS, patch: {
        models: [{ id: "gpt-fixture", name: "Fixture model" }, { id: "other-model", name: "Other model" }],
        usage: { context: { currentTokens: 32000, tokenLimit: 100000, reportedAt },
          lastCall: { inputTokens: 800, outputTokens: 160, cacheReadTokens: 400, reportedAt } },
      } });
      await login(page);
      if (width < 820) await page.locator("#sessions-tab").click();
      await expect(page.locator("#session-search")).not.toBeFocused();
      const docs = page.locator(`.session-card[data-session-id="${DOCS}"]`);
      const weight = await docs.locator(".card-title").evaluate(element => getComputedStyle(element).fontWeight);
      await docs.click();
      await expect(docs.locator(".card-title")).toHaveCSS("font-weight", weight);
      await expect(page.locator("#session-search")).not.toBeFocused();
      if (width < 820) await page.locator("#sessions-tab").click();
      await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
      await expect(page.locator(".overview-marker").first()).toBeVisible();
      const geometry = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const input = rect("#message"), form = rect("#message-form"), queue = rect(".queue-control"), add = rect(".image-add");
        const rail = rect("#user-message-rail"), viewport = rect("#conversation-view");
        return { inputInset: input.left - form.left, addOffset: add.left - input.left, queueGap: queue.left - add.right,
          centered: rail.top + rail.height / 2 - viewport.top - viewport.height / 2 };
      });
      expect(geometry.inputInset).toBeLessThanOrEqual(13);
      expect(Math.abs(geometry.addOffset)).toBeLessThan(1);
      expect(geometry.queueGap).toBeGreaterThanOrEqual(0);
      expect(Math.abs(geometry.centered)).toBeLessThan(1);
      await expect(page.locator(".composer-actions > button")).toHaveCount(1);
      await expect(page.locator(".composer-actions > button").first()).toHaveAttribute("id", "interrupt");
      expect(await page.locator(".composer-controls").evaluate(element => parseFloat(getComputedStyle(element).gap))).toBeLessThanOrEqual(3);
      if (width < 820) {
        await expect(page.locator("#session-tools-toggle")).toBeHidden();
        await expect(page.getByRole("button", { name: "Choose session panel" })).toBeVisible();
      } else {
        const tools = await page.locator("#session-tools-toggle").boundingBox();
        const usage = await page.locator("#usage-toggle").boundingBox();
        expect(tools.x - (usage.x + usage.width)).toBeGreaterThanOrEqual(0);
        expect(tools.x - (usage.x + usage.width)).toBeLessThanOrEqual(3);
        expect(Math.abs(tools.y + tools.height / 2 - usage.y - usage.height / 2)).toBeLessThan(2);
        await expect(page.locator("#session-tools-toggle .icon-ellipsis")).toHaveCount(1);
        await expect(page.locator("#session-tools-toggle .icon-ellipsis")).toHaveCSS("stroke", "none");
        const metadataStyle = await page.evaluate(() => {
          const usage = document.getElementById("usage-toggle"), tools = document.getElementById("session-tools-toggle");
          const style = element => {
            const value = getComputedStyle(element);
            return [value.color, value.backgroundColor, value.borderTopWidth, value.paddingInlineStart, value.paddingInlineEnd];
          };
          const meter = usage.querySelector(".context-meter").getBoundingClientRect();
          const icon = tools.querySelector(".ui-icon").getBoundingClientRect();
          return { usage: style(usage), tools: style(tools), meter: meter.width, icon: icon.width,
            heightDifference: tools.getBoundingClientRect().height - usage.getBoundingClientRect().height };
        });
        expect(metadataStyle.tools).toEqual(metadataStyle.usage);
        expect(metadataStyle.icon).toBe(16);
        expect(metadataStyle.heightDifference).toBe(0);
      }
      for (const selector of [".history-panel", "#message-form", "#model-settings", "#usage-toggle"]) {
        await expect(page.locator(selector)).toHaveCSS("border-radius", "8px");
      }
      await expect(page.locator("#interrupt")).toHaveCSS("border-radius", "50%");
      await page.screenshot({ path: info.outputPath("composer-inline.png"), animations: "disabled" });

      const composerBefore = await page.locator("#message-form").boundingBox();
      await page.locator("#model-settings").click();
      await expect(page.locator("#composer-details")).toBeVisible();
      await expect(page.locator("#model-dialog, #usage-dialog, .dialog-backdrop")).toHaveCount(0);
      expect(await page.locator("#message-form").boundingBox()).toEqual(composerBefore);
      await page.screenshot({ path: info.outputPath("models-inline.png"), animations: "disabled" });
      await page.getByRole("button", { name: "Other model", exact: true }).click();
      await page.getByRole("button", { name: "Use model", exact: true }).click();
      await expect(page.locator("#message")).toHaveValue("");
      await expect(page.locator("#composer-details")).toHaveCount(0);
      await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
      await page.locator("#message").fill("");
      await page.locator("#usage-toggle").click();
      await expect(page.locator("#composer-details")).toContainText("32,000 / 100,000");
      expect(await page.locator("#composer-details").evaluate(element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && rect.height < innerHeight / 2;
      })).toBe(true);
      expect(await page.locator("#message-form").boundingBox()).toEqual(composerBefore);
      await page.screenshot({ path: info.outputPath("usage-inline.png"), animations: "disabled" });
      await page.keyboard.press("Escape");
      await expect(page.locator("#composer-details")).toHaveCount(0);

      const annotation = await page.request.put(`/api/sessions/${encodeURIComponent(PAYMENTS)}/annotations`, {
        headers: { origin: new URL(page.url()).origin }, data: { name: "", tags: ["work"], revision: 0 },
      });
      expect(annotation.ok()).toBe(true);
      await page.locator("#message").fill("Preserve the active draft while filtering.");
      if (width < 820) await page.locator("#sessions-tab").click();
      await page.locator("#filter-toggle").click();
      await expect(page.getByRole("dialog", { name: "Session filters", exact: true })).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(1);
      await expect(page.locator("#session-search")).not.toBeFocused();
      await expect(page.locator("#tag-filter")).toBeEnabled();
      expect(await page.locator("#registry-options").evaluate(element => {
        const panel = document.querySelector("#session-panel").getBoundingClientRect();
        const filters = element.getBoundingClientRect();
        const toolbar = document.querySelector(".sidebar-toolbar").getBoundingClientRect();
        return getComputedStyle(element).position === "fixed" && filters.left >= panel.left && filters.right <= panel.right &&
          filters.top >= toolbar.bottom && filters.bottom <= innerHeight - 8;
      })).toBe(true);
      await page.screenshot({ path: info.outputPath("filters-anchored.png"), animations: "disabled" });
      await chooseSessionFilter(page, "tag", "work");
      await expect(page.locator(".session-card")).toHaveCount(1);
      await page.locator('[data-status="offline"]').click();
      await expect(page.locator(".session-card")).toHaveCount(0);
      await expect(page.locator("#message")).toHaveValue("Preserve the active draft while filtering.");
      await expect(page.locator("#registry-options")).toBeHidden();
      await page.locator("#filter-toggle").click();
      await page.locator("#reset-filters").click();
      await expect(page.locator(".session-card")).toHaveCount(3);
      await page.locator("#filter-toggle").click();
      await expect(page.locator("#registry-options")).toBeHidden();
      await page.locator("#sessions-tab").focus();
      await page.keyboard.press("/");
      await expect(page.locator("#session-search")).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
    test("circular send button appears only with sendable content without growing the composer", async ({ page, request }) => {
      await login(page);
      const form = page.locator("#message-form");
      const send = page.locator("#send");
      await expect(send).toHaveCount(0);
      const before = await form.boundingBox();
      await page.locator("#message").fill("Hello");
      await expect(send).toBeVisible();
      await expect(send).toHaveCSS("border-radius", "50%");
      const after = await form.boundingBox();
      expect(after.height).toBe(before.height);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await send.click();
      await expect(page.locator("#message")).toHaveValue("");
      await expect(send).toHaveCount(0);
      await expect.poll(async () => (await control(request, "commands")).commands.at(-1)?.text).toBe("Hello");
    });
    test("minimalist agent mode switcher appears only when supported and preserves draft", async ({ page, request }) => {
      await login(page);
      const modeButton = page.locator("#agent-mode-settings");
      await expect(modeButton).toHaveCount(0);
      await control(request, "session", { id: PAYMENTS, patch: {
        agentMode: "interactive",
        capabilities: {
          read: true, prompt: true, interrupt: true, terminal: false,
          input: {
            modes: ["auto", "enqueue", "immediate"], defaultMode: "immediate",
            slashCommands: [
              { name: "help", description: "Show commands", usage: "/help" },
              { name: "model", description: "Change model", usage: "/model [model-id]" },
              { name: "mode", description: "Switch agent mode", usage: "/mode [interactive | plan | autopilot]" },
            ],
          },
        },
      } });
      await expect(modeButton).toBeVisible();
      await expect(modeButton).toHaveAttribute("data-agent-mode", "interactive");
      await expect(modeButton).toContainText("Default");
      await page.locator("#message").fill("Keep this draft");
      const composerBefore = await page.locator("#message-form").boundingBox();
      await modeButton.click();
      await expect(page.locator("#mode-popover")).toBeVisible();
      await page.locator("#mode-popover").getByRole("button", { name: /Plan/ }).click();
      await expect(page.locator("#mode-popover")).toHaveCount(0);
      await expect(page.locator("#message")).toHaveValue("Keep this draft");
      expect(await page.locator("#message-form").boundingBox()).toEqual(composerBefore);
      await expect.poll(async () => (await control(request, "commands")).commands.at(-1)?.text).toBe("/mode plan");
      await control(request, "session", { id: PAYMENTS, patch: { agentMode: "plan" } });
      await expect(modeButton).toHaveAttribute("data-agent-mode", "plan");
      await expect(modeButton).toContainText("Plan");
    });
  });
}
