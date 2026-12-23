import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, INPUT_CAPABILITIES } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request, deferred = false) {
  const result = await control(request, "reset", { deferCommands: deferred });
  const session = result.sessions.find(item => item.id === PAYMENTS);
  await control(request, "session", { id: PAYMENTS, patch: { activity: "idle", capabilities: { ...session.capabilities,
    inspection: [...session.capabilities.inspection, "messages"], input: { ...INPUT_CAPABILITIES, messageControls: { queue: true, rewind: true } } } } });
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "messages", historyVersion: "a".repeat(64), truncated: false, total: 1,
    rows: [{ id: "queue-id", messageId: "native-id", text: "Queued original", fingerprint: "b".repeat(64), editable: true }] } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
const dialog = page => page.getByRole("dialog", { name: "Message controls" });
const recovery = page => page.getByRole("region", { name: "Message update" });

for (const touch of [false, true]) test.describe(touch ? "touch" : "desktop", () => {
  test.use({ hasTouch: touch, isMobile: touch, viewport: { width: touch ? 390 : 1440, height: 844 } });
  test("rewind and edit stay beside the timestamp without shifting or fading the message", async ({ page, request }, info) => {
    await login(page, request);
    const message = page.locator(".event.user").first();
    const body = message.locator(":scope > .event-content");
    await expect(body).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const layout = () => message.evaluate(row => {
      const time = row.querySelector("time").getBoundingClientRect();
      const content = row.querySelector(":scope > .event-content").getBoundingClientRect();
      return { time: time.x, top: time.y, left: content.x, body: content.y, height: row.getBoundingClientRect().height,
        band: getComputedStyle(row, "::before").backgroundColor };
    });
    const before = await layout();
    for (const action of ["Rewind from here", "Edit message"]) {
      if (touch) { await body.tap(); await body.tap(); }
      else await body.click({ button: "right" });
      const item = page.getByRole("menuitem", { name: action });
      if (touch) await item.tap();
      else await item.click();
      const edit = action === "Edit message";
      const cancel = message.getByRole("button", { name: edit ? "Cancel edit" : "Cancel rewind" });
      await expect(edit ? message.getByRole("textbox") : cancel).toBeFocused();
      await expect(message.getByRole("form")).toHaveText(edit ? "Save and send" : "Rewind");
      expect(await layout()).toEqual(before);
      const time = await message.locator("time").boundingBox();
      const content = await body.boundingBox();
      for (const button of [cancel, message.getByRole("button", { name: edit ? "Save and send" : "Rewind conversation" })]) {
        const box = await button.boundingBox();
        expect(box.x).toBeGreaterThan(time.x + time.width);
        expect(box.y + box.height / 2).toBeCloseTo(time.y + time.height / 2, 1);
        expect(box.x + box.width).toBeLessThanOrEqual(content.x + content.width);
      }
      await expect(body).toHaveCSS("animation-name", "none");
      await expect(message.getByRole("form")).toHaveCSS("animation-name", "none");
      await page.screenshot({ path: info.outputPath(edit ? "edit.png" : "rewind.png"), fullPage: true });
      if (touch) await cancel.tap();
      else await page.keyboard.press("Escape");
      await expect(message.getByRole("form")).toHaveCount(0);
      expect(await layout()).toEqual(before);
    }
  });
});

for (const width of [1440, 390]) test(`message controls are removed while Queue remains usable at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await expect(page.getByRole("button", { name: "Manage queued messages" })).toHaveCount(0);
  await expect(dialog(page)).toHaveCount(0);
  await expect(recovery(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Queue next prompt", exact: true }).click();
  await page.locator("#message").fill("Queue still works");
  await page.locator("#message").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  expect((await control(request, "commands")).commands[0]).toMatchObject({
    kind: "prompt", mode: "enqueue", text: "Queue still works",
  });
});

for (const width of [1440, 390]) test(`sent messages edit inline and send once without touching the composer at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message").fill("Keep current draft");
  const message = page.locator(".event.user").first();
  await message.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit message", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  const editor = message.getByRole("textbox", { name: "Edit message" });
  await expect(editor).toBeFocused();
  if (width === 390) await expect(editor).toHaveCSS("font-size", "16px");
  await editor.fill("Edited historical prompt");
  await page.screenshot({ path: info.outputPath("inline-edit.png"), animations: "disabled" });
  await message.getByRole("button", { name: "Save and send" }).click();
  await expect(page.locator("#message")).toHaveValue("Keep current draft");
  await expect(page.locator("#events")).toContainText("Edited historical prompt");
  await expect(page.locator("#events")).not.toContainText("Retry strategy");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(2);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(2);
  expect(commands[0].kind).toBe("message");
  expect(commands[0].action).toBe("rewind");
  expect(commands[0].text).toBeUndefined();
  expect(commands[1]).toMatchObject({ kind: "prompt", text: "Edited historical prompt", mode: "immediate",
    generation: "generation-1", sessionId: PAYMENTS });
  expect(commands[1].id).not.toBe(commands[0].id);
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("Keep current draft");
  expect((await control(request, "commands")).commands).toHaveLength(2);
});

test("rewind requires explicit inline confirmation and never sends a prompt", async ({ page, request }) => {
  await login(page, request);
  await page.locator(".event.user").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rewind from here", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel rewind" })).toBeFocused();
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.getByRole("button", { name: "Rewind conversation", exact: true }).click();
  await expect(page.locator("#events")).not.toContainText("Retry strategy");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ kind: "message", action: "rewind", sessionId: PAYMENTS, generation: "generation-1" });
});

test("cancel and Escape leave native history and drafts unchanged", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").fill("Unrelated draft");
  for (const cancel of ["button", "escape"]) {
    const message = page.locator(".event.user").first();
    await message.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Edit message", exact: true }).click();
    await message.getByRole("textbox", { name: "Edit message" }).fill("Discard this edit");
    if (cancel === "button") await message.getByRole("button", { name: "Cancel edit" }).click();
    else await message.getByRole("textbox", { name: "Edit message" }).press("Escape");
    await expect(message.getByRole("textbox")).toHaveCount(0);
    await expect(page.locator("#events")).toBeFocused();
    await expect(page.locator("#events")).toContainText("Retry strategy");
  }
  await expect(page.locator("#message")).toHaveValue("Unrelated draft");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("rewind cancellation and Escape preserve the conversation and composer draft", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").fill("Keep this draft");
  for (const action of ["cancel", "escape"]) {
    await page.locator(".event.user").first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rewind from here", exact: true }).click();
    const cancel = page.getByRole("button", { name: "Cancel rewind", exact: true });
    await expect(cancel).toBeFocused();
    if (action === "cancel") await cancel.click();
    else await page.keyboard.press("Escape");
    await expect(page.getByRole("form", { name: "Rewind message", exact: true })).toHaveCount(0);
    await expect(page.locator("#events")).toBeFocused();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await expect(page.locator("#message")).toHaveValue("Keep this draft");
  }
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("editing a message leaves copy available but prevents competing history actions", async ({ page, request }) => {
  await login(page, request);
  await control(request, "events", { type: "user.message", data: { content: "Later message" } });
  const other = page.locator(".event.user").filter({ hasText: "Later message" });
  await expect(other).toBeVisible();
  const message = await editHistory(page, "Keep editing");
  await other.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy message" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Edit message|Rewind from here/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(message.getByRole("textbox")).toHaveValue("Keep editing");
  await message.getByRole("button", { name: "Cancel edit" }).click();
  await other.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Rewind from here" })).toBeEnabled();
  await expect(page.getByRole("menuitem", { name: "Edit message" })).toBeEnabled();
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

async function editHistory(page, text) {
  const message = page.locator(".event.user").first();
  await message.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit message", exact: true }).click();
  await message.getByRole("textbox", { name: "Edit message" }).fill(text);
  return message;
}

test("invalid edited slash commands never rewind the conversation", async ({ page, request }) => {
  await login(page, request);
  const message = await editHistory(page, "/exit --all-sessions");
  await message.getByRole("button", { name: "Save and send" }).click();
  await expect(message).toContainText("Use the composer to run native slash commands");
  await expect(page.locator("#events")).toContainText("Retry strategy");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

for (const status of ["rejected", "delivery_unknown"]) test(`${status} rewind never sends the inline edit`, async ({ page, request }) => {
  await login(page, request, true);
  const message = await editHistory(page, "Do not send before rewind completes");
  await message.getByRole("button", { name: "Save and send" }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  await control(request, "command-result", { commandId: commands[0].id, status, error: "Native rewind not confirmed" });
  if (status === "delivery_unknown") {
    await expect(recovery(page)).toContainText("Native rewind not confirmed");
    await expect(message.getByRole("button", { name: "Save and send" })).toHaveCount(0);
    await recovery(page).getByRole("button", { name: "Check receipt" }).click();
    await expect(recovery(page).getByRole("button", { name: "Check receipt" })).toBeEnabled();
    await expect(recovery(page).getByRole("textbox", { name: "Edited message" })).toHaveValue("Do not send before rewind completes");
    await expect(dialog(page)).toHaveCount(0);
  } else {
    await expect(message).toContainText("Native rewind not confirmed");
    await expect(message.getByRole("textbox", { name: "Edit message" })).toHaveValue("Do not send before rewind completes");
  }
  expect((await control(request, "commands")).commands).toHaveLength(1);
  if (status === "rejected") {
    await message.getByRole("textbox", { name: "Edit message" }).fill("/exit");
    await message.getByRole("button", { name: "Save and send" }).click();
    await expect(message).toContainText("Use the composer to run native slash commands");
    await expect(message.getByRole("button", { name: "Check receipt" })).toHaveCount(0);
    expect((await control(request, "commands")).commands).toHaveLength(1);
  }
});

test("confirmed rewind receipt resumes the edited submission only once", async ({ page, request }) => {
  await login(page, request, true);
  const message = await editHistory(page, "Explicitly edited content");
  await message.getByRole("button", { name: "Save and send" }).dblclick();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  await control(request, "command-result", { commandId: commands[0].id, status: "delivery_unknown", error: "Read receipt again" });
  await expect(recovery(page)).toContainText("Read receipt again");
  await control(request, "command-result", { commandId: commands[0].id, status: "completed" });
  await recovery(page).getByRole("button", { name: "Check receipt" }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(2);
  expect((await control(request, "commands")).commands[1]).toMatchObject({ kind: "prompt", text: "Explicitly edited content" });
  await expect(message.getByRole("textbox")).toHaveCount(0);
  await page.reload();
  await expect(page.locator("#events")).toBeVisible();
  expect((await control(request, "commands")).commands).toHaveLength(2);
});

test("generation changes while rewind is pending cannot send into the replacement session", async ({ page, request }) => {
  await login(page, request, true);
  const message = await editHistory(page, "Keep this edit available");
  await message.getByRole("button", { name: "Save and send" }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "generation-2");
  await control(request, "command-result", { commandId: commands[0].id, status: "completed" });
  await expect(recovery(page)).toContainText("edit was not sent");
  await expect(recovery(page).getByRole("textbox", { name: "Edited message" })).toHaveValue("Keep this edit available");
  await expect(dialog(page)).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("a failed native read can be retried after explicit confirmation with no duplicate command", async ({ page, request }) => {
  await login(page, request);
  let unavailable = true;
  await page.route("**/api/sessions/*/inspect?*", route => {
    if (new URL(route.request().url()).searchParams.get("kind") !== "messages" || !unavailable) return route.continue();
    return route.fulfill({ status: 504, contentType: "application/json", body: JSON.stringify({ error: "RPC timeout" }) });
  });
  const message = page.locator(".event.user").first();
  await message.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rewind from here", exact: true }).click();
  await message.getByRole("button", { name: "Rewind conversation", exact: true }).click();
  await expect(message).toContainText("Could not read native message controls");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  unavailable = false;
  await message.getByRole("button", { name: "Rewind conversation", exact: true }).click();
  await expect(page.locator("#events")).not.toContainText("Retry strategy");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("a rejected follow-up send keeps the edited text and does not retry rewind or send", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").fill("Separate draft");
  let prompts = 0;
  await page.route("**/api/commands", route => {
    if (route.request().method() !== "POST" || route.request().postDataJSON().kind !== "prompt") return route.continue();
    prompts++;
    return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Target changed" }) });
  });
  const message = await editHistory(page, "Recover this edited text");
  await message.getByRole("button", { name: "Save and send" }).click();
  await expect(recovery(page)).toContainText("edit was not delivered");
  await expect(recovery(page).getByRole("textbox", { name: "Edited message" })).toHaveValue("Recover this edited text");
  await expect(page.locator("#message")).toHaveValue("Separate draft");
  await expect(recovery(page).getByRole("button", { name: "Save and send" })).toHaveCount(0);
  await expect(dialog(page)).toHaveCount(0);
  expect(prompts).toBe(1);
  expect((await control(request, "commands")).commands).toHaveLength(1);
  await recovery(page).getByRole("button", { name: "Dismiss" }).click();
  await expect(recovery(page)).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Separate draft");
});

test("generation changes do not silently retarget message edits", async ({ page, request }) => {
  await login(page, request);
  const message = await editHistory(page, "Do not retarget");
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "generation-2");
  await message.getByRole("button", { name: "Save and send" }).click();
  await expect(message).toContainText("session disconnected or changed");
  await expect(dialog(page)).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("lost rewind responses remain checkable without a dialog after the original message disappears", async ({ page, request }) => {
  await login(page, request);
  let receiptsAvailable = false;
  await page.route("**/api/commands/*", route => receiptsAvailable ? route.continue()
    : route.fulfill({ status: 503, json: { error: "Receipt temporarily unavailable" } }));
  await page.route("**/api/commands", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fetch();
    await route.abort("failed");
  });
  await page.locator(".event.user").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rewind from here", exact: true }).click();
  await page.getByRole("button", { name: "Rewind conversation", exact: true }).click();
  await expect(recovery(page)).toContainText("Outcome unconfirmed");
  await expect(page.locator("#events")).not.toContainText("Retry strategy");
  await expect(dialog(page)).toHaveCount(0);
  receiptsAvailable = true;
  await recovery(page).getByRole("button", { name: "Check receipt" }).click();
  await expect(recovery(page)).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("lost rewind responses recover their exact receipt and send the edit only once", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").fill("Separate composer draft");
  let submissions = 0, receipts = 0;
  await page.route("**/api/commands", async route => {
    submissions++;
    if (route.request().postDataJSON().kind !== "message") return route.continue();
    await route.fetch();
    await route.abort("failed");
  });
  await page.route("**/api/commands/*", route => { receipts++; return route.continue(); });
  const message = await editHistory(page, "Recovered edit after a lost response");
  await message.getByRole("button", { name: "Save and send" }).click();
  await expect(page.locator("#events")).toContainText("Recovered edit after a lost response");
  await expect(recovery(page)).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Separate composer draft");
  expect(receipts).toBeGreaterThan(0);
  expect(submissions).toBe(2);
  const { commands } = await control(request, "commands");
  expect(commands.map(command => command.kind)).toEqual(["message", "prompt"]);
});

test("rewind receipt metadata must match before sending the edited input", async ({ page, request }) => {
  await login(page, request, true);
  await page.route("**/api/commands/*", async route => {
    const response = await route.fetch(), data = await response.json();
    data.command.kind = "slash";
    data.result.status = "completed";
    await route.fulfill({ json: data });
  });
  const message = await editHistory(page, "Keep the edit when receipt metadata differs");
  await message.getByRole("button", { name: "Save and send" }).click();
  await expect(recovery(page)).toContainText("Receipt unavailable");
  await expect(recovery(page).getByRole("textbox", { name: "Edited message" })).toHaveValue("Keep the edit when receipt metadata differs");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});
