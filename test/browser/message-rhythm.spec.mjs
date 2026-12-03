import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS } from "./fixtures.mjs";
import { openUserIndex } from "./panels.mjs";

for (const width of [1440, 390]) {
  test(`flat message sections and row spacing remain aligned at ${width}px`, async ({ page, request }, info) => {
    await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { messageRhythm: true } });
    await page.setViewportSize({ width, height: 1100 });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(page.locator(".event.user")).toHaveCount(2);
    await expect(page.locator(".tool-toggle")).toHaveAccessibleName(/6 file reads · 6 commands, 12 tool calls/);
    await expect(page.locator(".message-phase")).toHaveCount(0);
    await expect(page.locator(".event.assistant .markdown")).toHaveText([
      "I will inspect the changes.", "The inspection is complete.", "Here is the final response.",
    ]);
    await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
    const spacing = await page.locator("#events").evaluate((viewport) => {
      const users = [...viewport.querySelectorAll(".event.user")], replies = [...viewport.querySelectorAll(".event.assistant")];
      const tools = [...viewport.querySelectorAll(".tool-toggle")];
      const rect = (element) => element.getBoundingClientRect();
      const firstRow = rect(tools[0]).top;
      const lastRow = Math.max(...tools.map((tool) => rect(tool).bottom));
      const backgroundAt = (y) => {
        let element = document.elementFromPoint(rect(viewport).left + 8, y);
        while (element) {
          const color = getComputedStyle(element).backgroundColor;
          if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") return color;
          element = element.parentElement;
        }
      };
      return {
        viewportPadding: getComputedStyle(viewport).padding,
        sectionsFill: [...users, ...replies].every((item) => rect(item).left === rect(viewport).left && rect(item).right === rect(viewport).right),
        textInset: rect(users[0].querySelector(".event-content")).left - rect(viewport).left,
        headerBodyGap: rect(replies[0].querySelector(".markdown")).top - rect(replies[0].querySelector(".event-header")).bottom,
        toolInset: rect(tools[0]).left - rect(viewport).left,
        rowBackground: getComputedStyle(users[1].parentElement).backgroundColor,
        toolGapBackground: backgroundAt(firstRow + 1),
        turnGapBackground: backgroundAt(rect(users[1]).top + 1),
        userReply: rect(replies[0]).top - rect(users[0]).bottom,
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
    const expectedInset = width <= 820 ? 16 : 24;
    expect(spacing.viewportPadding).toBe("0px");
    expect(spacing.sectionsFill).toBe(true);
    expect(spacing.textInset).toBe(expectedInset);
    expect(spacing.headerBodyGap).toBe(8);
    expect(spacing.toolInset).toBe(spacing.textInset + 3);
    expect(spacing.rowBackground).toBe(spacing.userStyle.background);
    expect(spacing.toolGapBackground).toBe(spacing.replyStyle.background);
    expect(spacing.turnGapBackground).toBe(spacing.userStyle.background);
    for (const [key, expected] of Object.entries({ userReply: 0, replyTools: 0, toolsReply: 4, visibleAboveTools: 8, visibleBelowTools: 4, continuation: 0, nextTurn: 12 })) {
      expect(Math.abs(spacing[key] - expected), key).toBeLessThan(1);
    }
    expect(spacing.userStyle.margin).toBe("0px");
    expect(spacing.userStyle.radius).toBe("0px");
    expect(spacing.replyStyle.radius).toBe("0px");
    expect(spacing.userStyle.background).not.toBe(spacing.replyStyle.background);
    const user = page.locator(".event.user").first();
    const geometry = () => user.evaluate((element) => {
      const rect = element.getBoundingClientRect(), content = element.querySelector(".event-content").getBoundingClientRect();
      return { width: rect.width, height: rect.height, x: content.left - rect.left, y: content.top - rect.top, margin: getComputedStyle(element).margin };
    });
    const before = await geometry();
    await openUserIndex(page);
    await page.getByRole("button", { name: /Jump to user message: First user request/ }).click();
    await expect(user).toHaveClass(/user-anchor-active/);
    expect(await geometry()).toEqual(before);
    expect(await user.evaluate((element) => getComputedStyle(element, "::before").content)).toBe("none");
    await page.screenshot({ path: info.outputPath("flat-message-rhythm.png") });
  });
}
