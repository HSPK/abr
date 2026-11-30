import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

const form = {
  requestId: "focus-form", fingerprint: "a".repeat(64), kind: "form",
  title: "Information Requested", message: "Configure the request", canRespond: true,
  fields: [
    { name: "note", title: "Note", type: "string", required: false },
    { name: "mode", title: "Mode", type: "select", required: false, default: "one",
      options: [{ value: "one", label: "First option with a detailed explanation" }, { value: "two", label: "Second option with a detailed explanation" }] },
  ],
};
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` }, data,
  });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request) {
  await control(request, "reset");
  await control(request, "interactions", { requests: [form] });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.getByTestId("interaction-panel")).toContainText(form.message);
}
async function sync(page, request, label) {
  const response = page.waitForResponse(response => response.url().includes("/interactions?"));
  await control(request, "session", { id: PAYMENTS, patch: { modelName: label } });
  await response;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

for (const width of [1440, 390]) test(`automatic request refresh preserves fields, caret and open menus at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  const panel = page.getByTestId("interaction-panel");
  await expect(panel.getByRole("button", { name: /Refresh|Retry/ })).toHaveCount(0);
  const input = panel.getByRole("textbox", { name: "Note", exact: true });
  await input.fill("Keep typing here");
  await input.evaluate(element => {
    window.__focusedRequestField = element;
    element.setSelectionRange(5, 11);
  });
  for (let index = 0; index < 3; index++) {
    await sync(page, request, `Refresh ${index}`);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("Keep typing here");
    expect(await input.evaluate(element => element === window.__focusedRequestField)).toBe(true);
    expect(await input.evaluate(element => [element.selectionStart, element.selectionEnd])).toEqual([5, 11]);
  }
  await panel.getByRole("button", { name: /^Mode/ }).click();
  await expect(page.getByRole("listbox", { name: "Mode", exact: true })).toBeVisible();
  await page.evaluate(() => { window.__focusedRequestOption = document.activeElement; });
  await sync(page, request, "Refresh with open menu");
  await expect(page.getByRole("listbox", { name: "Mode", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.activeElement === window.__focusedRequestOption)).toBe(true);
  await page.getByRole("option", { name: "Second option with a detailed explanation", exact: true }).click();
  await expect(panel.getByRole("button", { name: /^Mode/ })).toContainText("Second");
  await page.screenshot({ path: info.outputPath("request-focus-retained.png"), animations: "disabled" });
  await panel.getByRole("button", { name: "Send response", exact: true }).click();
  await expect(panel).toHaveCount(0);
  const { commands } = await control(request, "commands");
  expect(commands).toHaveLength(1);
  expect(commands[0].response).toEqual({ action: "submit", values: { note: "Keep typing here", mode: "two" } });
});

test("manual retry appears only after a failed automatic request read", async ({ page, request }) => {
  await login(page, request);
  const panel = page.getByTestId("interaction-panel");
  await page.route("**/api/sessions/**/interactions?**", async route =>
    await page.evaluate(() => window.__retryStarted) ? route.continue() :
      route.fulfill({ status: 503, json: { error: "Unavailable" } }));
  await sync(page, request, "Failed request refresh");
  const retry = panel.getByRole("button", { name: "Retry pending requests", exact: true });
  await expect(retry).toBeVisible();
  await retry.evaluate(element => element.addEventListener("click", () => { window.__retryStarted = true; }, { once: true }));
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(panel.getByRole("textbox", { name: "Note", exact: true })).toBeEnabled();
});
