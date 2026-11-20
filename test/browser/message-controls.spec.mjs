import { test, expect } from "@playwright/test";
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
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
}
const dialog = page => page.getByRole("dialog", { name: "Message controls" });

for (const width of [1440, 390]) test(`native queue edits and withdrawal preserve the composer draft at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message").fill("Keep current draft");
  await page.getByRole("button", { name: "Manage queued messages" }).click();
  await expect(dialog(page)).toContainText("Queued original");
  await dialog(page).getByRole("button", { name: "Edit queued message" }).click();
  await page.locator("#message-edit-text").fill("Changed queued text");
  await dialog(page).getByRole("button", { name: "Save edit" }).click();
  await expect(dialog(page)).toContainText("Message updated.");
  await dialog(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#message")).toHaveValue("Keep current draft");
  await page.getByRole("button", { name: "Manage queued messages" }).click();
  await expect(dialog(page)).toContainText("Changed queued text");
  await dialog(page).getByRole("button", { name: "Withdraw queued message" }).click();
  await page.screenshot({ path: info.outputPath("withdraw-message.png"), animations: "disabled" });
  await dialog(page).getByRole("button", { name: "Confirm withdrawal" }).click();
  await expect(dialog(page)).toContainText("Message updated.");
  const { commands } = await control(request, "commands");
  expect(commands.map(command => [command.kind, command.action, command.targetId])).toEqual([
    ["message", "edit", "queue-id"], ["message", "withdraw", "queue-id"],
  ]);
  expect(commands[0].text).toBe("Changed queued text");
  expect(commands[0].expected).toBe("b".repeat(64));
  expect(commands.every(command => command.generation === "generation-1" && command.sessionId === PAYMENTS)).toBe(true);
});

test("editing a sent message rewinds native history and restores a draft without sending", async ({ page, request }) => {
  await login(page, request);
  const message = page.locator(".event.user").first();
  await message.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit message", exact: true }).click();
  await expect(dialog(page)).toContainText("every later turn");
  await page.locator("#message-edit-text").fill("Edited historical prompt");
  await dialog(page).getByRole("button", { name: "Rewind and restore draft" }).click();
  await expect(dialog(page)).toContainText("Message updated.");
  await dialog(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#message")).toHaveValue("Edited historical prompt");
  await expect(page.locator("#events")).not.toContainText("Retry strategy");
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0].kind).toBe("message");
  expect(commands[0].action).toBe("rewind");
  expect(commands[0].text).toBeUndefined();
  await page.reload();
  await expect(page.locator("#message")).toHaveValue("Edited historical prompt");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("an uncertain message edit only checks its receipt and never resends", async ({ page, request }) => {
  await login(page, request, true);
  await page.getByRole("button", { name: "Manage queued messages" }).click();
  await dialog(page).getByRole("button", { name: "Edit queued message" }).click();
  await page.locator("#message-edit-text").fill("Uncertain edit");
  await dialog(page).getByRole("button", { name: "Save edit" }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  await control(request, "command-result", { commandId: commands[0].id, status: "delivery_unknown", error: "Native result unavailable" });
  await expect(dialog(page)).toContainText("Native result unavailable");
  await expect(dialog(page).getByRole("button", { name: "Save edit" })).toBeDisabled();
  await dialog(page).getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Manage queued messages" }).click();
  await expect(page.locator("#message-edit-text")).toHaveValue("Uncertain edit");
  await expect(dialog(page).getByRole("button", { name: "Save edit" })).toBeDisabled();
  await dialog(page).getByRole("button", { name: "Check receipt" }).click();
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("generation changes do not silently retarget message edits", async ({ page, request }) => {
  await login(page, request);
  await page.getByRole("button", { name: "Manage queued messages" }).click();
  await dialog(page).getByRole("button", { name: "Edit queued message" }).click();
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  await expect(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`)).toHaveAttribute("data-generation", "generation-2");
  await dialog(page).getByRole("button", { name: "Save edit" }).click();
  await expect(dialog(page)).toContainText("session disconnected or changed");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("failed native reads are explicit and retryable without sending commands", async ({ page, request }) => {
  await login(page, request);
  let unavailable = true;
  await page.route("**/api/sessions/*/inspect?*", route => {
    if (new URL(route.request().url()).searchParams.get("kind") !== "messages" || !unavailable) return route.continue();
    return route.fulfill({ status: 504, contentType: "application/json", body: JSON.stringify({ error: "RPC timeout" }) });
  });
  await page.getByRole("button", { name: "Manage queued messages" }).click();
  await expect(dialog(page)).toContainText("Could not read native message controls");
  unavailable = false;
  await dialog(page).getByRole("button", { name: "Refresh queue" }).click();
  await expect(dialog(page)).toContainText("Queued original");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});
