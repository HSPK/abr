import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function open(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect(page.locator("#history-syncing")).toBeHidden();
}
const arrivals = page => page.evaluate(() => window.__arrivals.map(({ key, text }) => ({ key, text })));

test.beforeEach(async ({ request, page }) => {
  await control(request, "reset", { deferCommands: true });
  await page.addInitScript(() => {
    window.__arrivals = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function(frames, options) {
      const animation = animate.call(this, frames, options);
      if (options?.id === "message-arrival" && this.classList.contains("virtual-item")) {
        window.__arrivals.push({ animation, key: this.dataset.virtualKey, text: this.textContent });
        if (window.__holdArrivals) { animation.pause(); animation.currentTime = 0; }
      }
      return animation;
    };
  });
});

for (const width of [1440, 390]) test.describe(`new message entrance at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width === 390, isMobile: width === 390 });

  test("reload, local send and live reply visibly fade over successive frames", async ({ page, request }, info) => {
    await open(page);
    await page.addInitScript(() => {
      window.opacitySamples = { history: [], sent: [], reply: [] };
      function sample(time) {
        const rows = document.querySelector("#events > .virtual-rows");
        for (const [key, text] of [["history", "Retry strategy"], ["sent", "Local fade check"], ["reply", "Reply fade check"]]) {
          const frames = window.opacitySamples[key];
          if (!rows || frames.at(-1)?.opacity === 1) continue;
          const target = key === "history" ? rows : [...rows.children].find(el => el.textContent.includes(text));
          if (!target?.textContent.includes(text)) continue;
          const style = getComputedStyle(target);
          frames.push({ time, opacity: Number(style.opacity), translate: style.translate, clip: style.clipPath });
        }
        if (window.opacitySamples.reply.at(-1)?.opacity !== 1) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
    await page.reload();
    async function expectFade(key) {
      await expect.poll(() => page.evaluate(key => window.opacitySamples[key].at(-1)?.opacity, key)).toBe(1);
      const frames = await page.evaluate(key => window.opacitySamples[key], key);
      expect(frames[0].opacity).toBeGreaterThanOrEqual(key === "history" ? .75 : .55);
      expect(frames[0].opacity).toBeLessThan(.95);
      expect(frames.every((frame, i) => frame.opacity >= (frames[i - 1]?.opacity ?? 0) &&
        frame.translate === "none" && frame.clip === "none")).toBe(true);
      expect(frames.at(-1).time - frames[0].time).toBeGreaterThan(100);
    }
    await expectFade("history");
    await page.locator("#message").fill("Local fade check");
    if (width === 390) await page.locator("#send").tap();
    else await page.locator("#message").press("Enter");
    await expectFade("sent");
    const [command] = (await control(request, "commands")).commands;
    await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "fade-native" });
    await control(request, "events", { type: "user.message", data: { content: "Local fade check", messageId: "fade-native" } });
    await control(request, "events", { data: { content: "Checking progress", phase: "commentary" } });
    await expect(page.locator("#events")).toContainText("Checking progress");
    const content = "Reply fade check\n\n" + "A long response covering the viewport.\n\n".repeat(35);
    await control(request, "events", { data: { content, phase: "final_answer" } });
    await expectFade("reply");
    await expect(page.locator("#events .tool-toggle").last()).toHaveAttribute("aria-expanded", "false");
    await page.screenshot({ path: info.outputPath("after-arrival.png"), fullPage: true });
  });

  test("a draft uses the same first message entrance and position through registration", async ({ page, request }, info) => {
    await control(request, "reset", { history: 1, deferCommands: true });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect(page.locator(".history-first-message")).toBeVisible();
    const text = "Keep my first message above the composer";
    const send = async () => {
      await page.locator("#message").fill(text);
      if (width === 390) await page.locator("#send").tap();
      else await page.locator("#message").press("Enter");
    };
    const row = page.locator("#events .virtual-item .event.user");
    const position = () => row.evaluate(element => {
      const { x, y, width, bottom } = element.getBoundingClientRect();
      return { x, y, width, gap: document.querySelector("#message-form").getBoundingClientRect().top - bottom };
    });
    await send();
    await expect(row.locator(".event-content")).toHaveText(text);
    await expect.poll(async () => (await arrivals(page)).length).toBe(1);
    const first = await position();
    await openSidebar(page);
    await page.locator("#session-add").click();
    await page.locator("#draft-project").click();
    await page.getByRole("option", { name: "Home", exact: true }).click();
    const launch = Promise.withResolvers();
    await page.route("**/api/machines/*/workspace", async route => {
      if (route.request().postDataJSON().operation === "session-open") await launch.promise;
      await route.continue();
    });
    try {
      await send();
      await expect(row.locator(".event-content")).toHaveText(text);
      await expect(row.locator(".local-message-status")).toHaveText("Sending");
      await expect.poll(position).toEqual(first);
      await expect.poll(async () => (await arrivals(page)).length).toBe(2);
      await page.screenshot({ path: info.outputPath("draft-arrival.png"), fullPage: true });
      await page.setViewportSize({ width, height: 640 });
      await expect.poll(async () => (await position()).gap).toBe(first.gap);
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(position).toEqual(first);
    } finally { launch.resolve(); }
    await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(2);
    await expect(row.locator(".event-label")).toHaveText("Fixture User");
    await expect.poll(position).toEqual(first);
    expect(await arrivals(page)).toHaveLength(2);
  });

  test("new replies fade in place while the conversation follows downward", async ({ page, request }, info) => {
    await open(page);
    expect(await arrivals(page)).toEqual([]);
    const before = await page.locator("#events").evaluate(element => element.scrollHeight - element.clientHeight + element.scrollTop);
    await page.evaluate(() => { window.__holdArrivals = true; });
    const content = "A quieter arrival\n\n" + Array.from({ length: 8 }, (_, index) =>
      `Paragraph ${index + 1}: New replies appear without shifting the text during reading.`).join("\n\n");
    await control(request, "events", { data: { content } });
    await expect.poll(async () => (await arrivals(page)).length).toBe(1);
    const samples = await page.evaluate(async () => {
      const animation = window.__arrivals[0].animation, wrapper = animation.effect.target;
      const viewport = document.getElementById("events"), composer = document.getElementById("message-form");
      const samples = [];
      const duration = animation.effect.getComputedTiming().duration;
      for (const time of [0, 100, duration]) {
        animation.currentTime = time;
        await new Promise(requestAnimationFrame);
        const style = getComputedStyle(wrapper);
        samples.push({ opacity: Number(style.opacity), transform: style.transform,
          messageTop: wrapper.getBoundingClientRect().top,
          top: viewport.scrollHeight - viewport.clientHeight + viewport.scrollTop, height: viewport.scrollHeight, rowHeight: wrapper.offsetHeight,
          composer: composer.getBoundingClientRect().top });
      }
      animation.currentTime = duration / 2;
      return samples;
    });
    expect(samples[0].opacity).toBeCloseTo(.55, 2);
    expect(samples[0].top).toBeGreaterThan(before);
    expect(samples[1].opacity).toBeGreaterThan(samples[0].opacity);
    expect(samples[1].opacity).toBeLessThan(.75);
    expect(samples[2].opacity).toBe(1);
    expect(samples.map(sample => sample.transform)).toEqual(["none", "none", "none"]);
    expect(samples.map(({ opacity, transform, ...geometry }) => geometry)).toEqual(Array(3).fill({
      messageTop: samples[0].messageTop,
      top: samples[0].top, height: samples[0].height, rowHeight: samples[0].rowHeight, composer: samples[0].composer,
    }));
    await page.screenshot({ path: info.outputPath("gentle-message-arrival.png") });
    await page.evaluate(async () => {
      window.__holdArrivals = false;
      for (const { animation } of window.__arrivals) animation.play();
      await Promise.all(window.__arrivals.map(({ animation }) => animation.finished));
    });
    await control(request, "session", { id: PAYMENTS, patch: { activity: "idle" } });
    await expect(page.getByRole("status", { name: "Session status", exact: true })).toHaveText("Idle");
    expect((await arrivals(page)).length).toBe(1);
    expect(await page.locator("#events").evaluate(element => Math.abs(element.scrollTop))).toBeLessThan(2);
  });
});

test("each incoming user message and batched reply fades once without a header spinner", async ({ page, request }) => {
  await open(page);
  await control(request, "events", { type: "user.message", data: { content: "Incoming question" } });
  await expect.poll(async () => (await arrivals(page)).length).toBe(1);
  await control(request, "events", { count: 3, prefix: "Batched answer" });
  await expect.poll(async () => (await arrivals(page)).map(row => row.text)).toEqual([
    expect.stringContaining("Incoming question"), ...[0, 1, 2].map(i => expect.stringContaining(`Batched answer ${i}`)),
  ]);
  await expect(page.locator(".conversation-heading :is(#history-loading, #history-syncing)")).toHaveCount(0);
});

test("sending animates once, not again when its receipt becomes native history", async ({ page, request }) => {
  await open(page);
  const text = "Keep the sent message steady through its native handoff";
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  await expect.poll(async () => (await arrivals(page)).length).toBe(1);
  let command;
  await expect.poll(async () => {
    const data = await control(request, "commands");
    command = data.commands[0];
    return data.commands.length;
  }).toBe(1);
  await control(request, "command-result", { commandId: command.id, status: "accepted", messageId: "arrival-native" });
  await control(request, "events", { type: "user.message", data: { content: text, messageId: "arrival-native" } });
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"]')).toHaveCount(0);
  await expect(page.locator(".event.user").filter({ hasText: text })).toHaveCount(1);
  expect((await arrivals(page)).length).toBe(1);
  await control(request, "events", { data: { content: "Reply after the exact native handoff" } });
  await expect.poll(async () => (await arrivals(page)).length).toBe(2);
});

test("body hydration and session reopening do not replay the entrance", async ({ page, request }) => {
  await open(page);
  const text = "Full native reply after delayed hydration";
  await page.route("**/api/sessions/**/sync?**", async route => {
    const response = await route.fetch(), body = await response.json();
    for (const entry of body.events.events) if (entry.event.data.content === text) {
      entry.event.data.content = "Full native reply";
      entry.event.data.contentTruncated = true;
    }
    await route.fulfill({ response, json: body });
  });
  let release, entered = false;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/events/*", async route => {
    const response = await route.fetch(), body = await response.json();
    if (body.event?.data.content === text) { entered = true; await gate; }
    await route.fulfill({ response });
  });
  try {
    await control(request, "events", { data: { content: text } });
    await expect.poll(() => entered).toBe(true);
    await expect.poll(async () => (await arrivals(page)).length).toBe(1);
    release();
    await expect(page.locator("#events")).toContainText(text);
    await expect(page.locator("#history-syncing")).toBeHidden();
    expect((await arrivals(page)).length).toBe(1);
    await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
    await expect(page.locator("#events")).toContainText("Documentation build is complete");
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator("#events")).toContainText(text);
    await expect(page.locator("#history-syncing")).toBeHidden();
    expect((await arrivals(page)).length).toBe(1);
  } finally { release(); }
});

test("reducing motion cancels the current fade and shows new messages immediately", async ({ page, request }) => {
  await open(page);
  await page.evaluate(() => { window.__holdArrivals = true; });
  await control(request, "events", { data: { content: "First reply" } });
  await expect.poll(async () => (await arrivals(page)).length).toBe(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => page.evaluate(() => window.__arrivals[0].animation.playState)).toBe("idle");
  await control(request, "events", { data: { content: "New reply" } });
  const message = page.locator(".event.assistant").filter({ hasText: "New reply" });
  await expect(message).toBeInViewport();
  expect(await arrivals(page)).toHaveLength(1);
  await expect(message.locator("..")).toHaveCSS("opacity", "1");
});

test("entrance motion skips invalid shared tokens without losing messages", async ({ page, request }) => {
  await open(page);
  const warnings = [];
  page.on("console", message => { if (message.type() === "warning") warnings.push(message.text()); });
  await page.evaluate(() => document.documentElement.style.setProperty("--motion-message", "invalid"));
  await control(request, "events", { data: { content: "Motion is optional; this reply still arrives" } });
  await expect(page.locator("#events")).toContainText("Motion is optional; this reply still arrives");
  expect(await arrivals(page)).toEqual([]);
  expect(warnings).toContain("Message entrance skipped: shared motion tokens are unavailable.");
});
