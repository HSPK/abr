import { expect, test } from "@playwright/test";
import { CONTROL_URL, expandSessionProjects, MACHINE, OTHER_MACHINE_HOSTNAME, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";

async function control(request, action) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
  return response.json();
}

for (const width of [1440, 360]) test.describe(`Machine accounts at ${width}px`, () => {
  test.use({ viewport: { width, height: 820 }, hasTouch: width === 360 });
  test("shows all CLI users, switches through native login, and never targets a conversation", async ({ page, request }, info) => {
    await control(request, "reset");
    const activate = locator => width === 360 ? locator.tap() : locator.click();
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await activate(page.locator("#connect"));
    await expandSessionProjects(page);
    await activate(page.locator(`.session-card[data-session-id="${PAYMENTS}"]`));
    await activate(page.locator("#session-actions-toggle"));
    await expect(page.getByRole("menuitem", { name: "Info", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Switch user" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    if (width === 360) await activate(page.locator("#conversation-nav-toggle"));
    await activate(page.locator("#workspace-menu-toggle"));
    await activate(page.getByRole("button", { name: "GitHub Copilot", exact: true }));
    const accounts = page.getByRole("region", { name: "Accounts" });
    await expect(accounts.getByRole("listitem")).toHaveCount(2);
    await expect(accounts.getByRole("listitem").first()).toContainText("fixture-user");
    await expect(accounts.getByRole("listitem").first()).toContainText("Current");
    await expect(accounts.getByRole("listitem").last()).toContainText("github.example.org");
    await expect(accounts.getByRole("button", { name: "Sign in" })).toHaveCount(0);
    await expect(page.locator("#agent-session")).toHaveCount(0);
    await expect(page.locator(".agent-actions")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("accounts.png"), fullPage: true, animations: "disabled" });
    const login = page.waitForRequest(req => req.url().endsWith(`/machines/${MACHINE}/workspace`) &&
      req.postDataJSON()?.operation === "terminal-open");
    await activate(accounts.getByRole("button", { name: "Switch account" }));
    expect((await login).postDataJSON().loginAgent).toBe("copilot");
    await activate(page.getByRole("button", { name: "Back to settings" }));
    await expect(accounts.getByRole("listitem")).toHaveCount(2);
    await activate(page.locator("#settings-launch-machine"));
    await activate(page.getByRole("option", { name: OTHER_MACHINE_HOSTNAME }));
    await expect(accounts).toContainText("Not signed in");
    await expect(accounts.getByRole("listitem")).toHaveCount(0);
    await expect(accounts.getByRole("button", { name: "Sign in" })).toBeVisible();
    await activate(page.getByRole("button", { name: "Claude Code", exact: true }));
    await expect(accounts).toContainText("claude@example.org");
    expect((await control(request, "commands")).commands).toEqual([]);
  });
});
