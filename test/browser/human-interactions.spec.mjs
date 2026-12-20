import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";
import { createInteractions } from "../../extensions/copilot/interactions.mjs";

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
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
const permission = { requestId: "permission-fixture", kind: "permission", fingerprint: "a".repeat(64),
  title: "Read a project file", message: "Review src/retry.ts before continuing.", details: "src/retry.ts", canRespond: true };
const question = { requestId: "question-fixture", kind: "question", fingerprint: "b".repeat(64),
  title: "Choose an approach", message: "Which implementation should I use?", choices: ["Keep existing", "Replace"],
  allowFreeform: true, canRespond: true };
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test(`questions retain the real form while sending and disappear on completion at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset", { deferCommands: true });
  const pending = { ...question, title: "Information Requested" };
  await control(request, "interactions", { requests: [pending] });
  await login(page);
  const panel = page.getByTestId("interaction-panel");
  await expect(panel.getByRole("heading", { name: pending.title, exact: true })).toHaveCount(1);
  await expect(panel.locator("h3,.interaction-count")).toHaveCount(0);
  await expect(panel).not.toContainText("Needs your input");
  const send = panel.getByRole("button", { name: "Send response", exact: true });
  await expect(send).toHaveText("Send");
  await expect(send).not.toHaveClass(/primary/);
  await panel.getByRole("radio", { name: "Keep existing", exact: true }).check();
  await page.screenshot({ path: info.outputPath("question-compact.png"), animations: "disabled" });

  let release;
  await page.route("**/api/commands", async route => {
    const response = await route.fetch();
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await send.click();
    await expect(panel).toHaveAttribute("aria-busy", "true");
    const submitting = panel.getByRole("button", { name: "Submitting…", exact: true });
    await expect(submitting).toHaveText("Submitting…");
    await expect(submitting).toBeDisabled();
    await expect(panel.locator(".interaction-feedback")).toHaveCount(0);
    await expect(panel.locator(".interaction-progress")).toHaveCount(0);
    await expect(panel.getByRole("radio", { name: "Keep existing", exact: true })).toBeChecked();
    await page.screenshot({ path: info.outputPath("question-submitting.png"), animations: "disabled" });
    await expect.poll(() => typeof release).toBe("function");
    release(); release = undefined;
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(1);
    await control(request, "command-result", { commandId: commands[0].id, status: "completed" });
    await expect(panel).toHaveCount(0);
    await expect(page.locator("#interaction-slot")).toBeHidden();
    await page.screenshot({ path: info.outputPath("question-submitted.png"), animations: "disabled" });
    await control(request, "interactions", { requests: [pending] });
    await expect(panel).toHaveCount(0);

    await page.route("**/api/sessions/**/interactions?**", async route => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, requests: [], incomplete: false } });
    });
    await control(request, "session", { id: PAYMENTS, patch: { title: "Still waiting for activity update" } });
    await expect(panel).toHaveCount(0);
    expect((await control(request, "commands")).commands).toHaveLength(1);
  } finally { release?.(); }
});

test("loading pending requests does not add a placeholder panel", async ({ page, request }) => {
  await control(request, "interactions", { requests: [question] });
  let release, started = false;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/interactions?**", async route => {
    const response = await route.fetch();
    started = true;
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect.poll(() => started).toBe(true);
    await expect(page.getByTestId("interaction-panel")).toHaveCount(0);
    await expect(page.locator("#interaction-slot")).toBeHidden();
    release();
    await expect(page.getByTestId("interaction-panel")).toContainText(question.message);
  } finally { release(); }
});

test("full, oversized, and redacted permission requests can all be allowed once without Review in Copilot notices", async ({ page, request }, info) => {
  const nativeCalls = [];
  let items = [{ requestId: "full-permission", request: { kind: "shell", fullCommandText: "reviewed content ".repeat(650) } }];
  const adapter = createInteractions({ session: { rpc: { permissions: {
    pendingRequests: async () => ({ items }),
    handlePendingPermissionRequest: async value => { nativeCalls.push(value); return { success: true }; },
  } } }, secrets: ["secret-token"] });
  try {
    const [pending] = (await adapter.snapshot()).requests;
    expect(pending.details.length).toBeGreaterThan(8192);
    expect(pending.canRespond).toBe(true);
    await control(request, "interactions", { requests: [pending] });
    await login(page);
    const panel = page.getByTestId("interaction-panel");
    const allow = panel.getByRole("button", { name: "Allow once", exact: true });
    await expect(allow).toBeEnabled();
    await allow.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("permission-allow-once.png"), fullPage: true, animations: "disabled" });
    await allow.click();
    await expect(panel).toHaveCount(0);
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(1);
    await adapter.respond({ requestId: pending.requestId, requestFingerprint: pending.fingerprint, response: commands[0].response });
    expect(nativeCalls).toEqual([{ requestId: pending.requestId, result: { kind: "approve-once" } }]);

    items = [{ requestId: "oversized-permission", request: { kind: "shell", fullCommandText: "x".repeat(40000) } }];
    const [oversized] = (await adapter.snapshot()).requests;
    expect(oversized.truncated).toBe(true);
    expect(oversized.canRespond).toBe(true);
    await control(request, "interactions", { requests: [oversized] });
    await expect(panel.locator(".interaction-warning")).toHaveCount(0);
    await expect(panel).not.toContainText("Review in Copilot");
    await expect(allow).toBeEnabled();
    await allow.click();
    await expect(panel).toHaveCount(0);

    items = [{ requestId: "redacted-permission", request: { kind: "shell", fullCommandText: "curl -H 'Authorization: Bearer secret-token'" } }];
    const [redacted] = (await adapter.snapshot()).requests;
    expect(redacted.redacted).toBe(true);
    expect(redacted.canRespond).toBe(true);
    await control(request, "interactions", { requests: [redacted] });
    await expect(panel.locator(".interaction-warning")).toHaveCount(0);
    await expect(panel).not.toContainText("Redacted request");
    await expect(panel).not.toContainText("Review in Copilot");
    await expect(allow).toBeEnabled();
    await allow.click();
    await expect(panel).toHaveCount(0);
    expect((await control(request, "commands")).commands).toHaveLength(3);
  } finally { adapter.close(); }
});

test("switching long requests starts at the top and submission reveals the first invalid field", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const fields = Array.from({ length: 10 }, (_, i) => ({ name: `field${i}`, title: `Field ${i}`, type: "string", required: true }));
  await control(request, "interactions", { requests: [
    { ...permission, details: "Review file\n".repeat(80) },
    { requestId: "form", fingerprint: "c".repeat(64), title: "Settings", message: "Configure settings", kind: "form", canRespond: true, fields },
  ] });
  await login(page);
  const panel = page.getByTestId("interaction-panel"), body = panel.locator(".interaction-body");
  const end = () => body.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
  expect(await end()).toBeGreaterThan(0);
  await panel.getByRole("button", { name: "Settings" }).click();
  expect(await body.evaluate(el => el.scrollTop)).toBe(0);
  expect(await end()).toBeGreaterThan(0);
  await panel.getByRole("button", { name: "Send response" }).click();
  const first = panel.getByRole("textbox").first();
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport({ ratio: 1 });
});

test("completed requests disappear without dropping another pending answer", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  const second = { ...question, requestId: "second-question", fingerprint: "e".repeat(64), title: "Another question" };
  await control(request, "interactions", { requests: [question, second] });
  await login(page);
  const panel = page.getByTestId("interaction-panel");
  await panel.getByRole("button", { name: second.title, exact: true }).click();
  await panel.getByRole("radio", { name: /Other/ }).check();
  await panel.getByLabel("Your response", { exact: true }).fill("Keep this other answer.");
  await panel.getByRole("button", { name: question.title, exact: true }).click();
  await panel.getByRole("radio", { name: "Keep existing", exact: true }).check();
  await panel.getByRole("button", { name: "Send response", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  await control(request, "command-result", { commandId: commands[0].id, status: "completed" });
  await expect(panel.getByRole("heading")).toHaveText(second.title);
  await expect(panel.getByLabel("Your response", { exact: true })).toHaveValue("Keep this other answer.");
  await expect(panel.locator(".interaction-picker,.interaction-progress")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Send response", exact: true })).toBeEnabled();
});

for (const width of [1440, 390]) {
  test(`permission requests occupy their own panel without covering history or input at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await control(request, "interactions", { requests: [permission] });
    await login(page);
    const panel = page.locator("#interaction-slot");
    await expect(panel).toContainText(permission.message);
    const history = await page.locator("#conversation-view").boundingBox();
    const box = await panel.boundingBox();
    const composer = await page.locator("#message-form").boundingBox();
    expect(box.y).toBeGreaterThanOrEqual(history.y + history.height - 1);
    expect(box.y + box.height).toBeLessThanOrEqual(composer.y);
    await page.screenshot({ path: info.outputPath("human-permission.png"), animations: "disabled" });
    await panel.getByRole("button", { name: /Allow once/i }).click();
    await expect(panel).toBeHidden();
    const { commands } = await control(request, "commands");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ kind: "respond", requestId: permission.requestId, requestFingerprint: permission.fingerprint,
      response: { action: "allow_once" } });
  });
}

test("question choices submit one native response and clear on session changes", async ({ page, request }) => {
  await control(request, "interactions", { requests: [question] });
  await login(page);
  const panel = page.locator("#interaction-slot");
  await expect(panel).toContainText(question.message);
  await panel.getByRole("radio", { name: "Keep existing", exact: true }).check();
  await panel.getByRole("button", { name: "Send response", exact: true }).click();
  await expect(panel).toBeHidden();
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0].response).toEqual({ action: "answer", answer: "Keep existing", wasFreeform: false });
  await control(request, "interactions", { requests: [{ ...question, requestId: "next-question", fingerprint: "c".repeat(64) }] });
  await expect(panel).toContainText(question.message);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(panel).toBeHidden();
  await expect(page.locator("body")).not.toContainText(question.message);
});

test("forms validate their fields and submit typed values without a prompt", async ({ page, request }, info) => {
  await control(request, "interactions", { requests: [{ requestId: "form-fixture", kind: "form",
    fingerprint: "d".repeat(64), title: "Configure the rollout", message: "Choose the reviewed rollout settings.",
    canRespond: true, fields: [
      { name: "release", title: "Release name", type: "string", required: true, minLength: 2 },
      { name: "replicas", title: "Replica count", type: "integer", required: true, minimum: 1, maximum: 10, default: 2 },
    ] }] });
  await login(page);
  const panel = page.locator("#interaction-slot");
  await panel.getByLabel("Release name", { exact: false }).fill("canary");
  await panel.getByLabel("Replica count", { exact: false }).fill("3");
  await page.screenshot({ path: info.outputPath("human-form.png"), animations: "disabled" });
  await panel.getByRole("button", { name: /Submit|Send response/i }).click();
  await expect(panel).toBeHidden();
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0].response).toEqual({ action: "submit", values: { release: "canary", replicas: 3 } });
});

test("uncertain responses remain locked and never resend on refresh", async ({ page, request }) => {
  await control(request, "reset", { deferCommands: true });
  await control(request, "interactions", { requests: [permission] });
  await login(page);
  const button = page.locator("#interaction-slot").getByRole("button", { name: /Allow once/i });
  await button.click();
  let command;
  await expect.poll(async () => {
    const { commands } = await control(request, "commands");
    command = commands[0];
    return commands.length;
  }).toBe(1);
  await control(request, "command-result", { commandId: command.id, status: "delivery_unknown", error: "Connection lost after dispatch." });
  await expect(page.locator("#interaction-slot")).toContainText(/unknown|uncertain|confirm/i);
  await expect(button).toBeDisabled();
  await control(request, "interactions", { requests: [permission] });
  await expect(button).toBeDisabled();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("model and reasoning selections submit one explicitly applied atomic command", async ({ page, request }, info) => {
  await control(request, "session", { id: PAYMENTS, patch: { reasoningEffort: "high", models: [
    { id: "gpt-fixture", name: "Fixture model", supportedReasoningEfforts: ["low", "high"], defaultReasoningEffort: "low" },
  ] } });
  await login(page);
  await page.locator("#model-settings").click();
  await page.getByRole("radio", { name: "low", exact: true }).check();
  await page.screenshot({ path: info.outputPath("model-reasoning-tip.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect(page.locator("#message")).toHaveValue("");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({ kind: "slash", text: "/model gpt-fixture --reasoning low" });
});
