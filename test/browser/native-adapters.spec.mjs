import { test, expect } from "@playwright/test";
import { CONTROL_URL, expandSessionProjects, MACHINE, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}

for (const [adapter, width] of [["claude", 1440], ["codex", 390]]) {
  test.describe(`${adapter} native session`, () => {
    test.use({ viewport: { width, height: 900 }, isMobile: width === 390, hasTouch: width === 390 });
    test("opens its native tail, follows updates and queues to the exact generation", async ({ page, request }, info) => {
      await control(request, "reset");
      const id = `${MACHINE}:${adapter}:payments`, generation = `gen-${adapter}`;
      for (const source of ["claude", "codex"]) await control(request, "session", { id: PAYMENTS, patch: {
        id: `${MACHINE}:${source}:payments`, generation: `gen-${source}`, adapter: source, title: `${source} fixture`, capabilities: {
          read: true, prompt: true, interrupt: true, terminal: false, interactions: true,
          input: { modes: ["immediate", "enqueue"], defaultMode: "immediate", slashCommands: [] },
        },
      } });
      await control(request, "events", { id, type: "user.message", prefix: "Native history" });
      let preview = adapter === "claude";
      let previewText = "Partial reply";
      if (preview) await page.route(/\/bootstrap\?|\/sync\?/, async route => {
        const response = await route.fetch();
        if (!preview || !response.ok() || !decodeURIComponent(route.request().url()).includes(id)) return route.fulfill({ response });
        const data = await response.json();
        await route.fulfill({ response, json: { ...data, preview: { generation, revision: previewText.length, timestamp: new Date().toISOString(),
          id: "11111111-1111-4111-8111-111111111112", text: previewText } } });
      });
      await page.goto("/");
      await page.locator("#token").fill(TEST_TOKEN);
      await page.locator("#connect").click();
      await expandSessionProjects(page);
      for (const source of ["extension", "claude", "codex"]) {
        await expect(page.locator(`.session-card[data-session-id="${MACHINE}:${source}:payments"]`)).toHaveCount(1);
      }
      const press = locator => width === 390 ? locator.tap() : locator.click();
      await press(page.locator(`.session-card[data-session-id="${id}"]`));
      await expect(page.locator("#events")).toContainText("Native history");
      if (preview) {
        const body = page.locator('#events [data-entry-key^="preview:"] .markdown');
        await expect(body).toContainText(previewText);
        await page.evaluate(() => {
          window.streamFades = [];
          const animate = Element.prototype.animate;
          Element.prototype.animate = function(frames, options) {
            if (options?.id === "message-arrival") window.streamFades.push(this.textContent);
            return animate.call(this, frames, options);
          };
        });
        previewText += " continues";
        await control(request, "session", { id, patch: { title: "Preview extended" } });
        await expect(body).toContainText(previewText);
        await expect.poll(() => page.evaluate(() => window.streamFades)).toEqual([" continues"]);
        await expect(body.locator("p > span")).toHaveCount(0);
        await expect(body).toContainText(previewText);
      }
      preview = false;
      await control(request, "events", { id, prefix: "Native append" });
      await expect(page.locator("#events")).toContainText("Native append");
      await expect(page.locator("#events")).not.toContainText("Partial reply");
      await expect(page.locator("#events")).toContainText(adapter === "claude" ? "Claude Code" : "Codex");
      if (adapter === "codex") {
        const row = page.locator("#events .event.assistant");
        const sequence = Number(await row.getAttribute("data-sequence"));
        const originalKey = await row.getAttribute("data-entry-key");
        const cursor = Number(await page.locator("#events").getAttribute("data-synced-through"));
        // Codex deltas advance the sync cursor but replace the same timeline slot.
        await page.route(/\/sync\?/, async route => {
          const response = await route.fetch();
          if (!response.ok() || !decodeURIComponent(route.request().url()).includes(id)) return route.fulfill({ response });
          const data = await response.json();
          for (const entry of data.events.events) {
            if (entry.event.data.content !== "Revised answer 0") continue;
            entry.sequence = sequence;
            data.events.oldestCursor = sequence;
          }
          await route.fulfill({ response, json: data });
        });
        await control(request, "events", { id, prefix: "Revised answer" });
        await expect(row).toContainText("Revised answer");
        await expect(row).toHaveCount(1);
        await expect(row).toHaveAttribute("data-sequence", String(sequence));
        await expect(row).not.toHaveAttribute("data-entry-key", originalKey);
        await expect(page.locator("#events")).not.toContainText("Native append");
        expect(Number(await page.locator("#events").getAttribute("data-synced-through"))).toBeGreaterThan(cursor);
      }
      const message = page.locator("#message");
      await message.fill("/model /tmp/file");
      await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
      await expect(page.locator("#input-help")).toContainText("not available remotely");
      await message.fill("/my folder/file");
      await expect(page.locator("#input-help")).toContainText("\\/");
      await message.fill("  \\/my folder/file");
      await press(page.locator("#send"));
      await expect(message).toHaveValue("");
      await message.fill("!important in @src/app.css");
      await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
      const text = "/tmp/example compare with @src/app.css";
      await message.fill(text);
      await press(page.getByRole("button", { name: "Queue next prompt", exact: true }));
      await press(page.locator("#send"));
      await expect.poll(async () => (await control(request, "commands")).commands).toMatchObject([
        { sessionId: id, generation, kind: "prompt", text: "  /my folder/file", literal: true },
        { sessionId: id, generation, kind: "prompt", text, mode: "enqueue" },
      ]);
      await page.screenshot({ path: info.outputPath(`${adapter}.png`), fullPage: true });
      const requestId = `${adapter}-permission`, fingerprint = "a".repeat(64);
      await control(request, "interactions", { id, requests: [{
        requestId, fingerprint, kind: "permission", title: "Read a fixture", message: "Read fixture.txt", canRespond: true,
      }] });
      const panel = page.locator("#interaction-slot");
      await press(panel.getByRole("button", { name: "Deny", exact: true }));
      await expect(panel).toBeHidden();
      expect((await control(request, "commands")).commands.filter(command => command.kind === "respond")).toMatchObject([
        { sessionId: id, generation, requestId, requestFingerprint: fingerprint, response: { action: "deny" } },
      ]);
    });
  });
}
