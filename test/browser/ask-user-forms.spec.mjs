import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { createInteractions } from "../../extensions/copilot/interactions.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

const examples = [
  {
    name: "boolean",
    message: "是否使用独立 worktree 添加配置？",
    requestedSchema: { properties: {
      new_worktree: { type: "boolean", title: "使用独立 worktree", default: true },
    } },
    values: { new_worktree: true },
  },
  {
    name: "labeled-choice",
    message: "Claude Code 用预装镜像，还是在任务环境中原生安装？",
    requestedSchema: { properties: {
      installation: { type: "string", title: "Claude Code 安装方式", oneOf: [
        { const: "preinstalled", title: "预装模式：使用已准备好的镜像（仓库默认）" },
        { const: "native", title: "原生安装：在任务环境中安装，需要网络" },
      ], default: "preinstalled" },
      version: { type: "string", title: "Claude Code 精确版本", default: "2.1.198" },
    } },
    values: { installation: "native", version: "2.1.198" },
  },
];

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
  return response.json();
}

for (const width of [1440, 1194, 390]) test.describe(`request forms at ${width}px`, () => {
  test.use({ hasTouch: width !== 1440, isMobile: width !== 1440 });
  for (const example of examples) test(`ask_user ${example.name} without root type renders and submits`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await control(request, "reset");
    const adapter = createInteractions({ session: { rpc: { ui: { handlePendingElicitation: async () => ({ success: true }) } } } });
    let pending;
    try {
      adapter.observe({ type: "elicitation.requested", data: {
        requestId: `ask-user-${example.name}`, message: example.message, requestedSchema: example.requestedSchema,
      } });
      [pending] = (await adapter.snapshot()).requests;
    } finally { adapter.close(); }
    expect(pending.canRespond).toBe(true);
    for (const [toolCallId, toolName, toolDescription] of [
      ["read-config", "view", "View config"], ["ask-config", "ask_user", example.message],
    ]) await control(request, "events", { type: "tool.execution_start", data: { toolCallId, toolName, toolDescription } });
    await control(request, "interactions", { requests: [pending] });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    const panel = page.getByTestId("interaction-panel");
    await expect(panel).toContainText(example.message);
    await expect(panel.locator("form")).toHaveAttribute("autocomplete", "off");
    await expect(page.locator("#message-form")).toHaveAttribute("autocomplete", "off");
    const conversationSize = width === 1440 ? "15px" : "16px";
    const formSize = "13px";
    await expect(page.locator(".conversation-heading h1")).toHaveCSS("font-size", "13px");
    const preview = page.locator("#events .tool-toggle .tool-name").filter({ hasText: example.message });
    await expect(preview).toBeVisible();
    await expect(preview).toHaveCSS("font-size", "13px");
    await expect(page.locator("#message")).toHaveCSS("font-size", conversationSize);
    await expect(page.locator("#events .event.user .event-content, #events .event.user .markdown").first()).toHaveCSS("font-size", conversationSize);
    for (const element of await panel.locator("h2, .interaction-message, legend, .interaction-note, .interaction-choice span, .interaction-actions button").all()) {
      await expect(element).toHaveCSS("font-size", formSize);
    }
    const send = panel.getByRole("button", { name: "Send response", exact: true });
    expect(await send.evaluate(el => parseFloat(getComputedStyle(el).borderRadius) >= el.clientHeight / 2)).toBe(true);
    if (width === 390) {
      await expect(send).toHaveCSS("height", "34px");
      await expect(panel.locator(".interaction-actions .compact")).toHaveCSS("height", "32px");
    }
    if (example.name === "boolean") {
      await expect(panel.getByRole("radiogroup", { name: "使用独立 worktree", exact: true }).getByRole("radio", { name: "Yes", exact: true })).toBeChecked();
    } else {
      const installation = panel.getByRole("button", { name: /^Claude Code 安装方式/ });
      await expect(installation).toContainText("预装模式");
      await expect(installation).toHaveCSS("font-size", formSize);
      const version = panel.getByRole("textbox", { name: "Claude Code 精确版本", exact: true });
      const inputSize = width === 1440 ? formSize : "16px";
      await expect(version).toHaveValue("2.1.198");
      await expect(version).toHaveCSS("font-size", inputSize);
      const field = await version.boundingBox();
      const dropdown = await installation.boundingBox();
      expect(dropdown.width).toBeCloseTo(field.width, 0);
      expect(dropdown.height).toBe(field.height);
      if (width === 390) {
        expect(field.y).toBeGreaterThan(dropdown.y + dropdown.height);
        expect(field.x).toBe(dropdown.x);
      } else {
        expect(field.y).toBe(dropdown.y);
        expect(field.x).toBeGreaterThan(dropdown.x + dropdown.width);
      }
      if (width === 1440) {
        await panel.evaluate(el => { el.style.width = "540px"; });
        const stacked = await version.boundingBox();
        expect(stacked.y).toBeGreaterThan((await installation.boundingBox()).y);
        expect(stacked.width).toBe((await installation.boundingBox()).width);
        await panel.evaluate(el => el.style.removeProperty("width"));
        expect((await version.boundingBox()).y).toBe(field.y);
      }
      await expect(installation).toHaveCSS("border-radius", "8px");
      expect(await installation.evaluate(button => {
        const label = button.firstElementChild;
        return label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight;
      })).toBe(true);
      if (width === 1440) await version.focus();
      else await version.tap();
      await expect(version).toBeFocused();
      await expect(version).toHaveCSS("font-size", inputSize);
      const toggle = () => width === 390 ? installation.tap() : installation.click();
      await toggle();
      await expect(page.getByRole("option").first()).toHaveCSS("font-size", formSize);
      if (width === 390) await expect(page.getByRole("option").first()).toHaveCSS("height", "36px");
      await expect(page.getByRole("listbox")).toBeInViewport({ ratio: 1 });
      expect((await page.locator(".interaction-select-menu").boundingBox()).width).toBeCloseTo(dropdown.width, 0);
      await page.screenshot({ path: info.outputPath("ask-user-menu.png"), animations: "disabled" });
      await expect(version).toHaveCSS("font-size", inputSize);
      await toggle();
      await expect(installation).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("listbox")).toBeHidden();
      await expect(installation).toContainText("预装模式");
      await toggle();
      await page.getByRole("option", { name: "原生安装：在任务环境中安装，需要网络", exact: true }).click();
      await expect(installation).toContainText("原生安装");
      await installation.click();
      await page.getByRole("option", { name: "原生安装：在任务环境中安装，需要网络", exact: true }).click();
      await expect(installation).toContainText("原生安装");
      await installation.click();
      await page.getByRole("option", { name: "原生安装：在任务环境中安装，需要网络", exact: true }).press("Enter");
      await expect(installation).toContainText("原生安装");
    }
    await page.screenshot({ path: info.outputPath("ask-user-form.png"), animations: "disabled" });
    await send.click();
    await expect(panel).toHaveCount(0);
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      sessionId: PAYMENTS, kind: "respond", requestId: pending.requestId, requestFingerprint: pending.fingerprint,
      response: { action: "submit", values: example.values },
    });
  });
});

test("a single dropdown wraps long answers and stays the same width after a selection", async ({ page, request }, info) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const label = "保留点击图标折叠，悬停图标或三角时都高亮当前行的折叠按钮";
  await control(request, "reset");
  await control(request, "interactions", { requests: [{
    requestId: "long-choice", fingerprint: "b".repeat(64), kind: "form", canRespond: true,
    title: "Information requested", message: "如何处理项目左侧图标？",
    fields: [{ name: "icon", title: "项目左侧图标", type: "select", required: false, default: "keep",
      options: [{ value: "keep", label }, { value: "remove", label: "只允许点击三角折叠" }] }],
  }] });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const trigger = page.getByTestId("interaction-panel").getByRole("button", { name: /^项目左侧图标/ });
  await expect(trigger).toHaveText(label);
  const wide = await trigger.boundingBox();
  expect(wide.width).toBeLessThan(400);
  await page.screenshot({ path: info.outputPath("single-answer.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await trigger.boundingBox()).width).toBeLessThan(wide.width);
  expect((await trigger.boundingBox()).height).toBeGreaterThan(44);
  expect(await trigger.evaluate(el => el.firstElementChild.scrollHeight <= el.firstElementChild.clientHeight)).toBe(true);
  await trigger.click();
  await expect(page.getByRole("option", { name: label })).toBeInViewport({ ratio: 1 });
  const narrow = await trigger.boundingBox();
  const menu = await page.locator(".interaction-select-menu").boundingBox();
  expect(menu.x).toBeCloseTo(narrow.x, 0);
  expect(menu.width).toBeCloseTo(narrow.width, 0);
  await page.screenshot({ path: info.outputPath("long-answer.png"), animations: "disabled" });
  await page.getByRole("option", { name: "只允许点击三角折叠" }).click();
  await expect(trigger).toHaveText("只允许点击三角折叠");
  expect((await trigger.boundingBox()).width).toBe(narrow.width);
});

for (const width of [1440, 390]) test(`short choices stay inline and custom dropdown/multiselect answers reach the SDK at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset");
  const nativeCalls = [];
  const adapter = createInteractions({ session: { rpc: { ui: {
    handlePendingElicitation: async value => { nativeCalls.push(value); return { success: true }; },
  } } } });
  try {
    adapter.observe({ type: "elicitation.requested", data: {
      requestId: "custom-form", message: "Choose an option or enter your own value.",
      requestedSchema: { properties: {
        mode: { type: "string", title: "Mode", enum: ["Fast", "Safe"], default: "Safe" },
        features: { type: "array", title: "Features", items: { type: "string", enum: ["Logs", "Metrics"] }, default: ["Logs"] },
        enabled: { type: "boolean", title: "Enabled", default: false },
        provider: { type: "string", title: "Provider", oneOf: [
          { const: "managed", title: "Managed provider with the standard deployment configuration" },
          { const: "local", title: "Local provider with a separately maintained installation" },
        ] },
      } },
    } });
    const [pending] = (await adapter.snapshot()).requests;
    await control(request, "interactions", { requests: [pending] });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    const panel = page.getByTestId("interaction-panel");
    const modes = panel.getByRole("radiogroup", { name: "Mode", exact: true });
    await expect(modes.getByRole("radio", { name: "Safe", exact: true })).toBeChecked();
    const fast = await modes.getByText("Fast", { exact: true }).boundingBox();
    const safe = await modes.getByText("Safe", { exact: true }).boundingBox();
    expect(Math.abs(fast.y - safe.y)).toBeLessThan(2);
    expect(safe.x).toBeGreaterThan(fast.x + fast.width);
    await modes.getByRole("radio", { name: "Other…", exact: true }).check();
    await panel.getByRole("textbox", { name: "Custom Mode", exact: true }).fill("Balanced");
    const features = panel.getByRole("group", { name: "Features (optional)", exact: true });
    await features.getByRole("checkbox", { name: "Other…", exact: true }).check();
    await panel.getByRole("textbox", { name: "Custom Features", exact: true }).fill("Tracing");
    await expect(panel.getByRole("radiogroup", { name: "Enabled", exact: true }).getByRole("radio", { name: "No", exact: true })).toBeChecked();
    await page.screenshot({ path: info.outputPath("inline-options.png"), animations: "disabled" });
    await panel.getByRole("button", { name: /^Provider/ }).click();
    await page.getByRole("option", { name: "Other…", exact: true }).click();
    const custom = panel.getByRole("textbox", { name: "Custom Provider", exact: true });
    await custom.fill("Private build");
    await panel.getByRole("button", { name: /^Provider/ }).click();
    await page.getByRole("option", { name: "Other…", exact: true }).click();
    await expect(custom).toHaveValue("Private build");
    await panel.getByRole("button", { name: /^Provider/ }).click();
    await page.getByRole("option", { name: "Choose…", exact: true }).click();
    await expect(custom).toHaveCount(0);
    await panel.getByRole("button", { name: /^Provider/ }).click();
    await page.getByRole("option", { name: "Other…", exact: true }).click();
    await expect(custom).toHaveValue("Private build");
    await custom.focus();
    await custom.evaluate(element => { window.__customInput = element; element.setSelectionRange(2, 6); });
    const refreshed = page.waitForResponse(response => response.url().includes("/interactions?"));
    await control(request, "session", { id: PAYMENTS, patch: { modelName: "Unrelated metadata update" } });
    await refreshed;
    await expect(custom).toBeFocused();
    await expect(custom).toHaveValue("Private build");
    expect(await custom.evaluate(element => element === window.__customInput && element.selectionStart === 2 && element.selectionEnd === 6)).toBe(true);
    await page.screenshot({ path: info.outputPath("custom-dropdown.png"), animations: "disabled" });
    await panel.getByRole("button", { name: "Send response", exact: true }).click();
    await expect(panel).toHaveCount(0);
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(1);
    const response = { action: "submit", values: { mode: "Balanced", features: ["Logs", "Tracing"], enabled: false, provider: "Private build" } };
    expect(commands[0].response).toEqual(response);
    await adapter.respond({ requestId: pending.requestId, requestFingerprint: pending.fingerprint, response });
    expect(nativeCalls).toEqual([{ requestId: pending.requestId, result: { action: "accept", content: response.values } }]);
  } finally { adapter.close(); }
});
