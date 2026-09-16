import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

const message = "Recover this public response. ".repeat(150);
const detailRoute = kind => kind === "message"
  ? `**/api/sessions/${encodeURIComponent(DOCS)}/events/*` : "**/tool-calls/**";
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function seed(request, kind) {
  await control(request, "reset");
  if (kind === "message") await control(request, "events", { id: DOCS, prefix: message });
}
async function login(page, kind) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await page.locator(`.session-card[data-session-id="${kind === "message" ? DOCS : PAYMENTS}"]`).click();
}
async function retryControl(page, kind) {
  if (kind === "tool") {
    await page.locator("#events .tool-badge").first().click();
    return page.getByRole("button", { name: "Retry details", exact: true });
  }
  return page.locator(".message-detail-retry");
}
async function recovered(page, kind) {
  if (kind === "message") await expect(page.locator(".message-load-note")).toHaveCount(0);
  else {
    await expect(page.locator('#tool-dialog [data-tool-field="output"]')).toContainText("24 tests passed");
    await page.locator("#tool-dialog-close").click();
  }
}

for (const width of [1440, 390]) {
  test.describe(`detail read recovery at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width <= 820, hasTouch: width <= 820 });
    for (const kind of ["message", "tool"]) {
      test(`${kind} failures remain local and successful retry leaves no stale composer warning`, async ({ page, request }, info) => {
        await seed(request, kind);
        let attempts = 0;
        await page.route(detailRoute(kind), route => ++attempts === 1
          ? route.fulfill({ status: 500, json: { error: "Synthetic detail failure" } }) : route.continue());
        await login(page, kind);
        await page.locator("#message").fill("Keep the current draft.");
        const retry = await retryControl(page, kind);
        await expect(retry).toBeVisible();
        await expect(page.locator("#action-error")).toBeHidden();
        await retry.click();
        await recovered(page, kind);
        await expect(page.locator("#action-error")).toBeHidden();
        await expect(page.locator("#connection-notice")).toBeHidden();
        await expect(page.locator("#message")).toHaveValue("Keep the current draft.");
        expect(attempts).toBe(2);
        await page.screenshot({ path: info.outputPath("recovered-read.png"), fullPage: true });
        expect((await control(request, "commands")).commands).toHaveLength(0);
      });
    }
  });
}

test("detail recovery does not erase an unrelated command rejection", async ({ page, request }) => {
  await seed(request, "message");
  let reads = 0;
  await page.route(detailRoute("message"), route => ++reads === 1
    ? route.fulfill({ status: 500, json: { error: "Synthetic read failure" } }) : route.continue());
  await page.route("**/api/commands", route => route.fulfill({ status: 403, json: { error: "Synthetic command rejection" } }));
  await login(page, "message");
  await expect(page.locator(".message-detail-retry")).toBeVisible();
  await page.locator("#message").fill("Rejected synthetic instruction");
  await page.locator("#message").press("Enter");
  await expect(page.locator("#action-error")).toBeVisible();
  const warning = await page.locator("#action-error").textContent();
  await page.locator(".message-detail-retry").click();
  await recovered(page, "message");
  await expect(page.locator("#action-error")).toHaveText(warning);
  await expect(page.locator("#action-error")).toBeVisible();
});

for (const kind of ["message", "tool"]) {
  for (const failure of ["auth", "source"]) {
    test(`${kind} detail ${failure} failures still use global lifecycle handling`, async ({ page, request }) => {
      await seed(request, kind);
      await page.route(detailRoute(kind), route => route.fulfill({
        status: failure === "auth" ? 401 : 409,
        json: failure === "auth" ? { error: "Synthetic auth expiry" }
          : { code: "history_unavailable", error: "Native source unavailable." },
      }));
      await login(page, kind);
      if (kind === "tool") await page.locator("#events .tool-badge").first().click();
      if (failure === "auth") {
        await expect(page.locator("#auth-screen")).toBeVisible();
        await expect(page.locator("#app")).toBeHidden();
      } else {
        if (kind === "tool") await page.locator("#tool-dialog-close").click();
        await expect(page.locator("#history-source-notice")).toContainText("Native source unavailable.");
        await expect(page.locator("#app")).toBeVisible();
        await expect(page.locator("#action-error")).toBeHidden();
      }
    });
  }
}
