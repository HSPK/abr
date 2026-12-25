import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openUserIndex } from "./panels.mjs";

async function settleDisclosure(events) {
  await events.evaluate(root => Promise.allSettled(root.getAnimations({ subtree: true })
    .filter(animation => animation.id === "row-disclosure").map(animation => animation.finished)));
}

test.describe("adjacent replies on a phone", () => {
  test.use({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, colorScheme: "dark" });

  test("auto-folding and reopening a long turn keeps both senders with their own replies", async ({ page, request }, info) => {
    const headers = { authorization: `Bearer ${TEST_TOKEN}` };
    await request.post(`${CONTROL_URL}/reset`, { headers, data: { adjacentReplies: true } });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).tap();
    const events = page.locator("#events");
    await expect(events.locator(".running-row")).toBeVisible();
    await request.post(`${CONTROL_URL}/events`, { headers, data: {
      type: "assistant.message", timestamp: "2026-01-01T03:12:12.000Z",
      data: { content: "Second reply. **Create issue** now fits the menu.", phase: "final_answer" },
    } });
    const last = events.getByRole("button", { name: "Thought for 1m 12s" });
    async function checkOrder(stage) {
      await expect(last).toBeVisible();
      await settleDisclosure(events);
      await expect(events.locator(":scope > .virtual-rows")).toHaveCSS("opacity", "1");
      await expect(events.locator(".fold-exit")).toHaveCount(0);
      const layout = await events.evaluate(root => {
        const entries = [...root.querySelectorAll(".event.user, .speaker-row, .tool-call-group, .event.assistant")].slice(-8);
        const boxes = entries.map(row => row.getBoundingClientRect());
        return {
          rows: entries.map(row => row.dataset.userMessage ? "prompt" : row.matches(".speaker-row") ? "sender"
            : row.matches(".tool-call-group") ? row.textContent : row.textContent.split(".")[0]),
          ordered: boxes.every((box, i) => !i || box.top >= boxes[i - 1].bottom - 1),
          aligned: entries.filter(row => row.matches(".speaker-row")).every(row => {
            const avatar = row.querySelector(".message-avatar").getBoundingClientRect();
            const label = row.querySelector(".event-label").getBoundingClientRect();
            return Math.abs(avatar.top - label.top) < 1 && row.contains(document.elementFromPoint(avatar.x + 10, avatar.y + 10));
          }),
        };
      });
      expect(layout).toEqual({ rows: ["prompt", "sender", "Thought for 1m 24s", "First reply",
        "prompt", "sender", "Thought for 1m 12s", "Second reply"], ordered: true, aligned: true });
      const png = await page.screenshot({ path: info.outputPath(`${stage}.png`), scale: "css", fullPage: true });
      // WebKit can report the right DOM boxes while painting a positioned
      // avatar on a different line. Check the rendered symbols, too.
      const painted = await events.evaluate(async (root, data) => {
        const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: "image/png" }));
        const canvas = document.createElement("canvas");
        canvas.width = image.width; canvas.height = image.height;
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        image.close();
        return [...root.querySelectorAll(".speaker-row .event-label")].slice(-2).map(label => {
          const { top } = label.getBoundingClientRect();
          const pixels = context.getImageData(14, Math.round(top), 24, 24).data;
          return pixels.some((value, index) => index % 4 === 0 && value > 140);
        });
      }, png.toString("base64"));
      expect(painted).toEqual([true, true]);
    }
    await checkOrder("auto-folded");
    await last.tap();
    await expect(last).toHaveAttribute("aria-expanded", "true");
    await settleDisclosure(events);
    const interrupted = await last.evaluate(button => {
      const log = button.closest("#events");
      button.click();
      const animations = log.getAnimations({ subtree: true }).filter(animation => animation.id === "row-disclosure");
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = 30;
      }
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      const cleared = !log.querySelector(".fold-exit") && animations.every(animation => animation.playState === "idle");
      delete document.visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
      return { started: animations.length > 0, cleared };
    });
    expect(interrupted).toEqual({ started: true, cleared: true });
    await checkOrder("refolded");
    await page.reload();
    await checkOrder("reloaded");
  });
});

test("a completed turn transfers its activity once, only after the first expansion", async ({ page, request }, info) => {
  const headers = { authorization: `Bearer ${TEST_TOKEN}` };
  await request.post(`${CONTROL_URL}/reset`, { headers, data: { messageRhythm: true } });
  const path = `/api/sessions/${encodeURIComponent(PAYMENTS)}/bootstrap?limit=80&excludeSubagents=true`;
  const full = await (await request.get(path, { headers })).json();
  const requests = [];
  page.on("request", req => {
    const url = new URL(req.url());
    if (url.pathname.endsWith("/events") && url.searchParams.has("snapshot")) requests.push(url);
  });
  const bootstrap = page.waitForResponse(res => res.url().includes(path));
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  const folded = await (await bootstrap).json();
  const size = data => Buffer.byteLength(JSON.stringify(data));
  await info.attach("bootstrap-bytes", { body: JSON.stringify({ full: size(full), folded: size(folded) }), contentType: "application/json" });
  expect(size(folded)).toBeLessThan(size(full) / 2);
  expect(folded.events.events.map(row => row.event.type)).toEqual(["user.message", "assistant.activity", "assistant.message", "user.message"]);
  expect(folded.events.cursor).toBe(full.events.cursor);
  expect(folded.users).toEqual(full.users);
  expect(JSON.stringify(folded)).not.toContain("I will inspect the changes.");
  const work = page.getByRole("button", { name: /^Thought for / });
  await expect(work).toBeVisible();
  expect(requests).toHaveLength(0);
  for (let i = 0; i < 2; i++) {
    await work.click();
    await expect(page.getByText("I will inspect the changes.", { exact: true })).toBeVisible();
    await work.click();
    await expect(page.getByText("I will inspect the changes.", { exact: true })).toHaveCount(0);
  }
  expect(requests).toHaveLength(1);
  expect(requests[0].searchParams.get("historyEpoch")).toBe(folded.historyEpoch);
});

test("a page cut through a tool burst shows the finished duration even before the prompt page arrives", async ({ page, request }) => {
  await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { denseTools: 90 } });
  const gate = Promise.withResolvers(), pending = Promise.withResolvers();
  await page.route("**/events?before=**", async route => {
    pending.resolve();
    await gate.promise;
    await route.continue();
  });
  try {
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await pending.promise;
    const events = page.locator("#events");
    const summary = events.getByRole("button", { name: /^Thought for / });
    await expect(summary).toBeVisible();
    await expect(events.locator(".tool-toggle")).toHaveCount(1);
    await expect(events.locator(".tool-badge")).toHaveCount(0);
    const first = await summary.elementHandle();
    gate.resolve();
    await expect(events).toContainText("Dense tool workload start");
    expect(await first.evaluate(button => button.isConnected)).toBe(true);
    await expect(events.locator(".tool-toggle")).toHaveCount(1);
    await summary.click();
    await expect(events).toHaveAttribute("data-total-items", "94");
    await expect(events.locator(".tool-badge").first()).toBeVisible();
  } finally { gate.resolve(); }
});

for (const width of [1440, 390]) test.describe(`reply activity at ${width}px`, () => {
  const touch = width === 390;
  test.use({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch });
  test("a final answer replaces live progress with a stable duration and reversible disclosure", async ({ page, request }, info) => {
    async function control(action, data) {
      const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
      expect(response.ok()).toBe(true);
    }
    const append = (type, data, timestamp) => control("events", { type, data, timestamp });
    await control("reset", { history: 1 });
    await append("user.message", { content: "Check the build" }, "2026-01-01T10:00:00Z");
    await append("assistant.message", { content: "Checking the build.", phase: "commentary" }, "2026-01-01T10:00:02Z");
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    const events = page.locator("#events");
    const work = events.getByRole("button", { name: "Thought for 1m 7s", exact: true });
    const progress = events.getByText("Checking the build.", { exact: true });
    const answer = events.getByText("Build passed.", { exact: true });
    await expect(progress).toBeVisible();
    await expect(events.locator(".running-row")).toBeVisible();
    await expect(events.locator(".tool-toggle")).toHaveCount(0);
    await append("assistant.message", { content: "Build passed.", phase: "final_answer" }, "2026-01-01T10:01:07Z");
    await expect(work).toHaveAttribute("aria-expanded", "false");
    await expect(progress).toHaveCount(0);
    await expect(answer).toBeInViewport();
    await expect(events.locator(".running-row")).toHaveCount(0);
    await control("session", { id: PAYMENTS, patch: { activity: "idle" } });
    await page.screenshot({ path: info.outputPath("completed-reply.png"), fullPage: true });
    if (touch) await work.tap();
    else await work.press("Enter");
    await expect(progress).toBeInViewport();
    await expect(answer).toBeInViewport();
    await settleDisclosure(events);
    await page.screenshot({ path: info.outputPath("expanded-reply.png"), fullPage: true });
    if (!touch) {
      await progress.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Pin message", exact: true }).click();
    }
    await append("user.message", { content: "Next question" });
    await expect(events).toContainText("Next question");
    await expect(work).toHaveAttribute("aria-expanded", "true");
    if (touch) await work.tap();
    else await work.press("Space");
    await expect(progress).toHaveCount(0);
    await expect(answer).toBeInViewport();
    await expect(events).toContainText("Next question");
    if (!touch) {
      await page.getByRole("button", { name: /^Jump to pinned message: Checking the build/ }).click();
      await expect(work).toHaveAttribute("aria-expanded", "true");
      await expect(progress).toBeInViewport();
    }
  });
});

for (const width of [1440, 390]) {
  test(`message sections and consecutive user turns remain separated at ${width}px`, async ({ page, request }, info) => {
    await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { messageRhythm: true } });
    await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
      data: { type: "user.message", data: { content: "Follow-up request" } } });
    await page.setViewportSize({ width, height: 1100 });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator(".event.user")).toHaveCount(3);
    const work = page.getByRole("button", { name: /^Thought for / });
    await expect(work).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".event.assistant .markdown")).toHaveText(["Here is the final response."]);
    await work.evaluate(button => {
      const observer = new MutationObserver(() => {
        if (button.getAttribute("aria-expanded") !== "true") return;
        observer.disconnect();
        for (const animation of button.closest("#events").getAnimations({ subtree: true })) {
          if (animation.id !== "row-disclosure") continue;
          animation.pause();
          animation.currentTime = animation.effect.getTiming().duration * .15;
        }
      });
      observer.observe(button, { attributes: true, attributeFilter: ["aria-expanded"] });
    });
    await work.click();
    await expect(work).toHaveAttribute("aria-expanded", "true");
    const member = page.locator(".event.assistant").first();
    const opacity = await member.evaluate(row => Number(getComputedStyle(row.closest(".virtual-item")).opacity));
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);
    await page.screenshot({ path: info.outputPath("reply-unfolding.png"), fullPage: true });
    await page.locator("#events").evaluate(root => {
      for (const animation of root.getAnimations({ subtree: true })) if (animation.id === "row-disclosure") animation.play();
    });
    await expect(page.locator(".tool-toggle").last()).toHaveAccessibleName(/6 file reads · 6 commands, 12 tool calls/);
    await expect(page.locator(".message-phase")).toHaveCount(0);
    await expect(page.locator(".event.assistant .markdown")).toHaveText([
      "I will inspect the changes.", "The inspection is complete.", "Here is the final response.",
    ]);
    await settleDisclosure(page.locator("#events"));
    await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
    const spacing = await page.locator("#events").evaluate((viewport) => {
      const users = [...viewport.querySelectorAll(".event.user")], replies = [...viewport.querySelectorAll(".event.assistant")];
      const rows = viewport.querySelector(".virtual-rows");
      const [work, ...tools] = viewport.querySelectorAll(".tool-toggle");
      const speaker = viewport.querySelector(".speaker-row");
      const rect = (element) => element.getBoundingClientRect();
      const firstRow = rect(tools[0]).top;
      const lastRow = Math.max(...tools.map((tool) => rect(tool).bottom));
      const backgroundAt = (y) => {
        let element = document.elementFromPoint(rect(rows).left + 24, y);
        while (element) {
          const color = getComputedStyle(element).backgroundColor;
          if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") return color;
          element = element.parentElement;
        }
      };
      return {
        viewportPadding: getComputedStyle(viewport).padding,
        sectionsFill: [...users, ...replies].every((item) => rect(item).left === rect(rows).left && rect(item).right === rect(rows).right),
        textInset: rect(users[0].querySelector(".event-content")).left - rect(rows).left,
        headerBodyGap: rect(work).top - rect(speaker.querySelector(".event-header")).bottom,
        workBodyGap: rect(replies[0].querySelector(".markdown")).top - rect(work).bottom,
        toolInset: rect(tools[0]).left - rect(rows).left,
        consecutiveGap: rect(users[2]).top - rect(users[1]).bottom,
        canvas: getComputedStyle(viewport).backgroundColor,
        consecutiveBackground: backgroundAt(rect(users[1]).bottom + 6),
        toolGapBackground: backgroundAt(firstRow + 1),
        turnGapBackground: backgroundAt(rect(users[1]).top + 1),
        userReply: rect(speaker).top - rect(users[0]).bottom,
        userToAssistant: rect(speaker.querySelector(".event-header")).top - rect(users[0].querySelector(".event-content")).bottom,
        assistantToUser: rect(users[1].querySelector(".event-header")).top - rect(replies[2].querySelector(".markdown")).bottom,
        replyTools: firstRow - rect(replies[0]).bottom,
        toolsReply: rect(replies[1]).top - lastRow,
        visibleAboveTools: firstRow - rect(replies[0].querySelector(".markdown")).bottom,
        visibleBelowTools: rect(replies[1].querySelector(".markdown")).top - lastRow,
        continuation: rect(replies[2]).top - rect(replies[1]).bottom,
        nextTurn: rect(users[1]).top - rect(replies[2]).bottom,
        userStyle: { margin: getComputedStyle(users[0]).margin, radius: getComputedStyle(users[0]).borderRadius, background: getComputedStyle(users[0]).backgroundColor },
        replyStyle: { radius: getComputedStyle(replies[0]).borderRadius, background: getComputedStyle(replies[0]).backgroundColor },
      };
    });
    const expectedInset = width <= 820 ? 16 : 19;
    expect(spacing.viewportPadding).toBe("0px");
    expect(spacing.sectionsFill).toBe(true);
    expect(spacing.textInset).toBe(expectedInset);
    expect(spacing.headerBodyGap).toBe(8);
    expect(spacing.workBodyGap).toBe(8);
    expect(spacing.toolInset).toBe(spacing.textInset + 3);
    expect(spacing.consecutiveGap).toBeCloseTo(12, 1);
    expect(spacing.consecutiveBackground).toBe(spacing.canvas);
    expect(spacing.toolGapBackground).toBe(spacing.canvas);
    expect(spacing.turnGapBackground).toBe(spacing.canvas);
    for (const [key, expected] of Object.entries({
      userReply: 0, userToAssistant: 24, assistantToUser: 24, replyTools: 0, toolsReply: 8,
      visibleAboveTools: 8, visibleBelowTools: 8, continuation: 0, nextTurn: 12,
    })) {
      expect(Math.abs(spacing[key] - expected), key).toBeLessThan(1);
    }
    expect(spacing.userStyle.margin).toBe("0px");
    expect(spacing.userStyle.radius).toBe("0px");
    expect(spacing.replyStyle.radius).toBe("0px");
    expect(spacing.userStyle.background).toBe(spacing.replyStyle.background);
    const user = page.locator(".event.user").first();
    const geometry = () => user.evaluate((element) => {
      const rect = element.getBoundingClientRect(), content = element.querySelector(".event-content").getBoundingClientRect();
      return { width: rect.width, height: rect.height, x: content.left - rect.left, y: content.top - rect.top, margin: getComputedStyle(element).margin };
    });
    const before = await geometry();
    const bandColor = () => user.evaluate(element => getComputedStyle(element, "::before").backgroundColor);
    const normal = await bandColor();
    expect(normal).not.toBe(spacing.canvas);
    expect(normal).not.toBe("rgba(0, 0, 0, 0)");
    await openUserIndex(page);
    await page.getByRole("button", { name: /Jump to user message: First user request/ }).click();
    await expect(user).toHaveClass(/user-anchor-active/);
    expect(await bandColor()).not.toBe(normal);
    expect(await geometry()).toEqual(before);
    await page.screenshot({ path: info.outputPath("flat-message-rhythm.png") });
  });
}
