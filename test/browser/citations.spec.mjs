import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS } from "./fixtures.mjs";

const cite = (...ids) => `\uE200cite\uE202${ids.join("\uE202")}\uE201`;
async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
}
async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
test.beforeEach(async ({ request }) => { await control(request, "reset"); });

for (const width of [1440, 390]) test(`citations resolve to real sources and preserve literal code at ${width}px`, async ({ page, context, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  let visits = 0;
  await context.route("https://docs.example.invalid/**", route => {
    visits++;
    return route.fulfill({ contentType: "text/html", body: "<h1>Verified source</h1>" });
  });
  await control(request, "events", { data: {
    content: `Citation fixture ${cite("turn0search0", "local-file")}.\n\nRepeated ${cite("turn0search0")}.\n\nLiteral \`${cite("literal")}\`.\n\n\`\`\`text\n${cite("code")}\n\`\`\``,
    citations: {
      sources: [
        { id: "turn0search0", provider: "fixture", title: "Reference documentation", url: "https://docs.example.invalid/reference" },
        { id: "local-file", provider: "fixture", path: "docs/readme.md" },
      ],
      spans: [{ startIndex: 0, endIndex: 16, references: [{ sourceId: "turn0search0" }] }],
    },
  } });
  await login(page);
  const message = page.locator(".event.assistant").filter({ hasText: "Citation fixture" });
  await expect(message.locator(".message-citation")).toHaveText(["[1]", "[2]", "[1]"]);
  await expect(message.getByRole("list", { name: "Sources", exact: true }).getByRole("listitem")).toHaveCount(2);
  await expect(message.locator(".citation-source").last()).toHaveText("[2] docs/readme.md");
  await expect(message.locator(".citation-source").last()).not.toHaveAttribute("href");
  await expect(message.locator("code").first()).toHaveText(cite("literal"));
  await expect(message.locator("pre code")).toContainText(cite("code"));
  expect(visits).toBe(0);
  const link = message.locator("a.message-citation").first();
  await expect(link).toHaveAttribute("href", "https://docs.example.invalid/reference");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await page.screenshot({ path: info.outputPath("citations.png"), fullPage: true, animations: "disabled" });
  const opened = context.waitForEvent("page");
  await link.click();
  const source = await opened;
  await expect(source.getByRole("heading", { name: "Verified source" })).toBeVisible();
  expect(await source.evaluate(() => window.opener)).toBeNull();
  expect(visits).toBe(1);
  await source.close();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("orphaned markers show a concise unavailable source instead of fabricated links", async ({ page, request }) => {
  await control(request, "events", { data: { content: `Missing citation fixture ${cite("turn418633search3", "another-missing-source")}.` } });
  await login(page);
  const message = page.locator(".event.assistant").filter({ hasText: "Missing citation fixture" });
  await expect(message.locator(".citation-unavailable")).toHaveText("Source unavailable");
  await expect(message).not.toContainText("\uE200");
  await expect(message).not.toContainText("turn418633search3");
  await expect(message.locator("a")).toHaveCount(0);
});

test("structured SDK citations survive compact history and full-message hydration", async ({ page, request }) => {
  const content = `Structured citation fixture\n\n${"Expanded public content. ".repeat(110)}A cited conclusion.`;
  await control(request, "events", { data: {
    content,
    citations: {
      sources: [{ id: "source-one", provider: "fixture", title: "Structured source", url: "https://example.org/verified" }],
      spans: [{ startIndex: content.length - 19, endIndex: content.length, references: [{ sourceId: "source-one" }] }],
    },
  } });
  await login(page);
  const message = page.locator(".event.assistant").filter({ hasText: "Structured citation fixture" });
  await expect(message).toContainText("A cited conclusion.");
  await expect(message.getByRole("list", { name: "Sources", exact: true }).getByRole("link")).toHaveAttribute("href", "https://example.org/verified");
});

test("untrusted citation URLs and markup remain non-executable", async ({ page, request }) => {
  await control(request, "events", { data: {
    content: `Restricted citation fixture ${cite("unsafe", "credentials", "missing")}.`,
    citations: {
      sources: [
        { id: "unsafe", provider: "fixture", title: "<b>Plain source title</b>", url: "javascript:void(0)" },
        { id: "credentials", provider: "fixture", title: "Credential URL", url: "https://user:password@example.org/" },
      ],
      spans: [],
    },
  } });
  await login(page);
  const message = page.locator(".event.assistant").filter({ hasText: "Restricted citation fixture" });
  await expect(message.locator("a")).toHaveCount(0);
  await expect(message.locator(".citation-source").first()).toHaveText("[1] <b>Plain source title</b>");
  await expect(message.locator(".citation-source b")).toHaveCount(0);
  await expect(message.locator(".citation-unavailable")).toBeVisible();
});
