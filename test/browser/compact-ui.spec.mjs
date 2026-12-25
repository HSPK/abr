import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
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

for (const width of [1440, 390, 320]) {
  test.describe(`conversation redesign ${width}`, () => {
    test.use({ viewport: { width, height: 1000 }, hasTouch: width < 820, isMobile: width < 820 });
    test("text and tool rows remain compact while the composer and project hover stay distinct", async ({ page, request }, info) => {
      const reportedAt = new Date().toISOString();
      await control(request, "session", { id: PAYMENTS, patch: {
        modelName: "GPT-6 Astra", models: [{ id: "gpt-fixture", name: "GPT-6 Astra" }],
        usage: { context: { currentTokens: 32000, tokenLimit: 100000, reportedAt } },
      } });
      await control(request, "events", { type: "user.message", data: { content: "Keep related text and tools close together. Make the composer smaller and keep model controls visible." } });
      for (let turn = 0; turn < 3; turn++) {
        await control(request, "events", { data: { content: [
          "I found the extra space: message padding was being added to both sides of each tool row.",
          "The same reply now reads as one continuous flow.\n\nParagraphs stay close without flattening the boundary between speakers.",
          "The model, context meter and Queue switch remain within reach. There is no extra Send button.",
        ][turn] } });
        if (turn === 2) break;
        for (const [index, toolName] of ["view", "rg", "bash", "apply_patch", "view", "glob", "bash", "view"].entries()) {
          await control(request, "events", { type: "tool.execution_start", data: { toolCallId: `rhythm-${turn}-${index}`, toolName } });
        }
      }
      await login(page);
      await expect(page.locator(".event.assistant").last()).toContainText("no extra Send button");
      await page.evaluate(async () => { await document.fonts.ready; });
      const gaps = await page.locator("#events").evaluate(viewport => {
        const result = [];
        for (const row of viewport.querySelectorAll(".virtual-item")) {
          const message = row.querySelector(".event.assistant");
          if (!message) continue;
          const body = message.querySelector(".markdown");
          const before = row.previousElementSibling?.querySelector(".tool-caption");
          const after = row.nextElementSibling?.querySelector(".tool-caption");
          if (before) result.push(body.getBoundingClientRect().top - before.getBoundingClientRect().bottom);
          if (after) result.push(after.getBoundingClientRect().top - body.getBoundingClientRect().bottom);
        }
        return result;
      });
      expect(gaps.length).toBeGreaterThanOrEqual(4);
      for (const gap of gaps) {
        expect(gap).toBeGreaterThanOrEqual(6);
        expect(gap).toBeLessThanOrEqual(12);
      }
      await expect(page.locator("#send-message")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Queue next prompt" })).toBeVisible();
      await expect(page.locator("#model-settings")).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".composer-footer")).not.toContainText("32%");
      const layout = await page.locator("#message-form").evaluate(form => ({
        height: form.clientHeight,
        overflow: form.scrollWidth > form.clientWidth,
        controls: [...form.querySelectorAll(".composer-footer > *, .queue-control, #interrupt")].filter(element => element.getClientRects().length).map(element => {
          const rect = element.getBoundingClientRect(), bounds = form.getBoundingClientRect();
          return rect.left >= bounds.left && rect.right <= bounds.right;
        }),
      }));
      expect(layout.height).toBeLessThanOrEqual(100);
      expect(layout.overflow).toBe(false);
      expect(layout.controls.every(Boolean)).toBe(true);
      await page.screenshot({ path: info.outputPath("redesign-light.png") });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: info.outputPath("redesign-dark.png") });
      if (width < 820) await page.locator("#conversation-nav-toggle").click();
      const project = page.locator(".project-heading").first();
      await project.hover();
      if (width >= 820) await expect(project).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      else await expect(project).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      const separation = await project.evaluate(element => element.closest(".project-group").querySelector(".session-card").getBoundingClientRect().top - element.getBoundingClientRect().bottom);
      expect(separation).toBeGreaterThanOrEqual(3);
      await page.screenshot({ path: info.outputPath("project-hover.png") });
    });
  });
}

for (const width of [1440, 390]) {
  test(`message rhythm and independent composer share the available width at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const text = "Use the same available width for user and assistant messages, without wrapping halfway across the conversation. Keep messages airy and paragraphs compact.";
    await control(request, "events", { type: "user.message", data: { content: text } });
    await control(request, "events", { type: "assistant.message", data: { content: `${text}\n\nRelated paragraphs stay close together.\n\nThe composer stays separate from the conversation.` } });
    await login(page);
    const user = page.locator(".event.user").last();
    const assistant = page.locator(".event.assistant").last();
    await expect(assistant).toContainText("separate from the conversation");
    await page.evaluate(async () => { await document.fonts.ready; });
    const userBody = await user.locator(".event-content").boundingBox();
    const paragraph = await assistant.locator(".markdown > p").first().boundingBox();
    expect(paragraph.x).toBeCloseTo(userBody.x, 0);
    expect(paragraph.width).toBeCloseTo(userBody.width, 0);
    const rhythm = await assistant.evaluate(element => {
      const paragraphs = [...element.querySelectorAll(".markdown > p")].map(item => item.getBoundingClientRect());
      const user = [...document.querySelectorAll(".event.user")].at(-1);
      return {
        paragraphGap: paragraphs[1].top - paragraphs[0].bottom,
        messageGap: element.querySelector(".event-header").getBoundingClientRect().top - user.querySelector(".event-content").getBoundingClientRect().bottom,
      };
    });
    expect(rhythm.paragraphGap).toBeGreaterThanOrEqual(4);
    expect(rhythm.paragraphGap).toBeLessThanOrEqual(8);
    expect(rhythm.messageGap).toBeCloseTo(24, 1);
    const form = page.locator("#message-form");
    await expect(form).toHaveCSS("border-radius", "18px");
    await expect(form).toHaveCSS("border-left-width", "1px");
    const input = page.locator("#message");
    await input.fill("Refine the conversation layout");
    await expect(page.locator("#send-message")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("conversation-light.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: info.outputPath("conversation-dark.png") });
    await input.fill("First line\nSecond line\nThird line\nFourth line\nFifth line\nSixth line");
    await expect.poll(async () => (await input.boundingBox()).height).toBeGreaterThan(70);
    await input.fill("Refine the conversation layout");
    await expect.poll(async () => (await input.boundingBox()).height).toBeLessThan(60);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  });
}

for (const width of [1440, 390, 320]) {
  test(`minimal sign-in and compact session rows fit at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(page.locator("#auth-screen .brand-mark")).toBeVisible();
    await expect(page.locator(".auth-brand")).toHaveText("erga");
    await expect(page).toHaveTitle("erga");
    await page.screenshot({ path: info.outputPath("sign-in.png"), fullPage: true });
    await expect(page.locator("#auth-screen h1")).not.toBeInViewport();
    await expect(page.locator("#token-help")).toHaveCount(0);
    const icon = await page.request.get("/assets/erga.svg");
    expect(icon.ok()).toBe(true);
    expect(icon.headers()["content-type"]).toContain("image/svg+xml");
    await expect(page.locator('link[rel="icon"][type="image/png"]')).toHaveAttribute("href", "/assets/erga-favicon.png");
    const token = page.getByLabel("Server access token", { exact: true });
    const entry = page.locator(".auth-entry");
    const before = await entry.boundingBox();
    await token.fill("incorrect-token");
    await token.press("Enter");
    await expect(token).toHaveAccessibleDescription("Invalid access token. Try again.");
    await expect(token).toHaveValue("");
    expect(await entry.boundingBox()).toEqual(before);
    await token.fill(TEST_TOKEN);
    await expect(page.locator("#auth-error")).toBeHidden();
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expandSessionProjects(page);
    await expect(page.locator("#session-list .session-card")).toHaveCount(3);
    const heights = await page.locator(".session-card").evaluateAll(cards => cards.map(card => card.getBoundingClientRect().height));
    expect([...new Set(heights)]).toEqual([width === 1440 ? 28 : 32]);
    await expect(page.locator(".sidebar-heading, .auth-heading, .machines-heading")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test("folding preserves sidebar width, filters, draft, target and reading position", async ({ page, request }) => {
  await control(request, "reset", { smoothHistory: 500 });
  await login(page);
  await expect(page.locator("#events")).toContainText("End 0499.");
  await page.locator("#session-search").fill("Payments");
  await page.locator("#sidebar-resize").press("ArrowRight");
  const width = await page.locator("#session-panel").evaluate(element => element.getBoundingClientRect().width);
  await page.locator("#message").fill("Keep this exact draft.");
  await page.locator("#input-mode").click();
  await page.locator("#events").hover();
  await page.mouse.wheel(0, -600);
  await page.waitForTimeout(100);
  const anchor = await page.locator("#events").evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll(".event[data-entry-key]")].find(item => item.getBoundingClientRect().bottom > top + 1);
    return { key: row.dataset.entryKey, offset: row.getBoundingClientRect().top - top };
  });
  const workspaceLeft = await page.locator("#workspace").evaluate(element => element.getBoundingClientRect().left);
  await page.locator("#session-pin").click();
  await expect(page.locator("#session-panel")).toBeHidden();
  await expect(page.locator("#session-panel")).toHaveAttribute("inert", "");
  await expect(page.locator("#sidebar-trigger")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-expanded", "true");
  expect(await page.locator("#workspace").evaluate(element => element.getBoundingClientRect().left)).toBeLessThan(workspaceLeft);
  await page.locator("#sidebar-trigger").hover();
  await page.locator("#session-pin").click();
  await expect(page.locator("#session-panel")).toBeVisible();
  expect(await page.locator("#session-panel").evaluate(element => element.getBoundingClientRect().width)).toBe(width);
  await expect(page.locator("#message")).toHaveValue("Keep this exact draft.");
  await expect(page.locator("#input-mode")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#session-search")).toHaveValue("Payments");
  await expect(page.locator(".session-card[aria-pressed=true]")).toHaveAttribute("data-session-id", PAYMENTS);
  await expect.poll(() => page.locator(`[data-entry-key="${anchor.key}"]`).evaluate(element =>
    element.getBoundingClientRect().top - document.querySelector("#events").getBoundingClientRect().top)).toBeCloseTo(anchor.offset, 0);
  await page.locator("#sessions-tab").click();
  await page.locator("#session-pin").click();
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.keyboard.press("/");
  await expect(page.locator("#session-search")).toBeFocused();
  await expect(page.locator("#sessions-tab")).toHaveAttribute("aria-expanded", "true");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("desktop folding and the mobile drawer remain independent and never leave the workspace inert", async ({ page }) => {
  await login(page);
  await page.locator("#session-pin").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("#workspace-pages")).not.toHaveAttribute("inert");
  await page.locator("#conversation-nav-toggle").click();
  await expect(page.locator("#session-panel")).toBeVisible();
  await expect(page.locator("#workspace-pages")).toHaveAttribute("inert", "");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#session-panel")).not.toBeVisible();
  await expect(page.locator("#workspace-pages")).not.toHaveAttribute("inert");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.locator("#session-panel")).toBeHidden();
  await page.locator("#message").fill("Still editable after resizing.");
  await expect(page.locator("#message")).toHaveValue("Still editable after resizing.");
});

test("messages and capsules have no hover tips and successful sends stay in the conversation without a separate outgoing log", async ({ page, request }) => {
  await login(page);
  const details = [];
  page.on("request", request => { if (request.url().includes("/tool-calls/")) details.push(request.url()); });
  await expect(page.locator(".event[title], .event time[title], .speaker-row time[title]")).toHaveCount(0);
  await page.locator(".event.user").hover();
  await page.locator(".tool-badge").hover();
  await expect(page.locator("#tool-preview")).toHaveCount(0);
  expect(details).toHaveLength(0);
  await page.locator(".tool-badge").click();
  await expect(page.locator("#tool-dialog .tool-status")).toHaveText("Completed");
  expect(details).toHaveLength(0);
  await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
  await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toBeVisible();
  expect(details).toHaveLength(1);
  await page.locator("#tool-dialog-close").click();
  await page.locator("#message").fill("Do not retain this in an outgoing log.");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#message")).toHaveValue("");
  await expect(page.locator("#command-list, #delivery-dialog, #delivery-toggle")).toHaveCount(0);
  await expect(page.locator(".event.user").filter({ hasText: "Do not retain this in an outgoing log." })).toHaveCount(1);
  await expect(page.locator(".local-message-status")).toHaveCount(0);
  await expect(page.locator("#composer-feedback")).toBeHidden();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});
