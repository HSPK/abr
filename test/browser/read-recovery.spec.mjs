import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openSessionSpace, pin } from "./spaces.mjs";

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
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${kind === "message" ? DOCS : PAYMENTS}"]`).click();
}
async function retryControl(page, kind) {
  if (kind === "tool") {
    await page.locator("#events .tool-badge").first().click();
    await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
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

for (const width of [1440, 390]) test(`a missing first journal invites a first message and recovers without Reload at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await control(request, "reset");
  let missing = true;
  await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/**`, route =>
    missing && /\/(?:sync|bootstrap|events|user-messages|user-overview|user-window)$/.test(new URL(route.request().url()).pathname)
      ? route.fulfill({ status: 502, json: { code: "history_missing", error: "Native history journal is missing" } })
      : route.continue());
  await login(page, "message");
  await expect(page.locator(".history-first-message")).toHaveText("Send a message to start");
  await expect(page.locator(".history-first-message .icon-messages")).toBeVisible();
  await expect(page.locator("#history-source-notice")).toBeHidden();
  await expect(page.getByRole("button", { name: "Reload", exact: true })).toBeHidden();
  const prompt = await page.locator(".history-first-message").boundingBox(), chat = await page.locator("#conversation-view").boundingBox();
  expect(Math.abs(prompt.x + prompt.width / 2 - chat.x - chat.width / 2)).toBeLessThan(2);
  expect(Math.abs(prompt.y + prompt.height / 2 - chat.y - chat.height / 2)).toBeLessThan(2);
  await page.screenshot({ path: info.outputPath("first-message.png"), animations: "disabled" });
  await expect(page.locator("#events")).not.toContainText("Documentation build is complete");
  await page.locator("#message").fill("First message for a new session");
  await page.locator("#message").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  await expect(page.locator(".history-first-message")).toBeHidden();
  await expect(page.locator("#events")).toContainText("First message for a new session");
  await expect(page.getByRole("button", { name: "Reload", exact: true })).toBeHidden();
  const command = (await control(request, "commands")).commands[0];
  missing = false;
  await control(request, "events", { id: DOCS, type: "user.message", data: {
    content: command.text, messageId: `native-${command.id}`,
  } });
  await control(request, "events", { id: DOCS, type: "assistant.message", data: { content: "First journal reply", phase: "final_answer" } });
  await expect(page.locator("#history-source-notice")).toBeHidden();
  await expect(page.locator("#events")).toContainText("First journal reply");
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("blank new session invites a first message on proxy-rewritten 502 and in an expanded session pin", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await control(request, "reset");
  await page.route(`**/api/sessions/${encodeURIComponent(DOCS)}/**`, route =>
    /\/(?:sync|bootstrap|events|user-messages|user-overview|user-window)$/.test(new URL(route.request().url()).pathname)
      ? route.fulfill({ status: 502, contentType: "text/html", body: "<html><body>502 Bad Gateway</body></html>" })
      : route.continue());
  await login(page, "message");
  await expect(page.locator(".history-first-message")).toHaveText("Send a message to start");
  await expect(page.locator("#history-source-notice")).toBeHidden();
  await expect(page.locator("#history-state")).not.toContainText("History unavailable");
  await expect(page.locator("#history-state")).not.toContainText("The server could not complete the request");

  await openSessionSpace(page, [DOCS]);
  const docsCard = pin(page, DOCS);
  await expect(docsCard.locator(".panel-empty")).toHaveText("Send a message to start");
  await expect(docsCard.locator(".panel-empty")).not.toContainText("History unavailable");
  await expect(docsCard.getByRole("button", { name: "Retry history" })).toBeHidden();
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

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
      if (kind === "tool") {
        await page.locator("#events .tool-badge").first().click();
        await page.getByRole("tab", { name: "Arguments & Output", exact: true }).click();
      }
      if (failure === "auth") {
        await expect(page.locator("#auth-screen")).toBeVisible();
        await expect(page.locator("#app")).toBeHidden();
      } else {
        if (kind === "tool") await page.locator("#tool-dialog-close").click();
        await expect(page.locator("#history-source-notice")).toContainText("Loaded messages are preserved; native history reads will retry automatically.");
        await expect(page.locator("#events")).toContainText(kind === "message" ? "Recover this public response." : "Retry strategy");
        await expect(page.locator("#app")).toBeVisible();
        await expect(page.locator("#action-error")).toBeHidden();
      }
    });
  }
}
