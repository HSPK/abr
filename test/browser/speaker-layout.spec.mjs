import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS, expandSessionProjects } from "./fixtures.mjs";
import { control, login, openSessionSpace, pin } from "./spaces.mjs";

async function start(page, request, extra = {}) {
  await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { speakerLayout: true, ...extra } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events .event.user").first()).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(requestAnimationFrame); });
}
async function avatarAvailable(page, source) {
  return page.evaluate(async url => {
    const image = new Image();
    image.src = url;
    try { await image.decode(); return true; }
    catch { return false; }
  }, source);
}

async function expectAvatarCentersAligned(timeline) {
  const offsets = await timeline.evaluate(root => {
    const center = element => { const { left, width } = element.getBoundingClientRect(); return left + width / 2; };
    const user = root.querySelector(".user-avatar img") ?? root.querySelector(".user-avatar .avatar-initial");
    return [...root.querySelectorAll(".copilot-avatar-icon")].map(icon => center(icon) - center(user));
  });
  expect(offsets.length).toBeGreaterThan(0);
  for (const offset of offsets) expect(Math.abs(offset)).toBeLessThan(0.1);
}

for (const width of [1440, 390]) {
  test(`the running indicator uses the activity inset in main and embedded space timelines at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript(() => localStorage.setItem("abr.running-mark-style.v1", "arc"));
    await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    async function checkInset(root, expectedBase) {
      const row = root.locator(".running-row");
      await expect(row).toHaveAttribute("data-running-style", "shimmer");
      await expect(row).toBeVisible();
      const inset = await row.evaluate(element => {
        const events = element.closest(".events");
        const marker = element.querySelector(".activity-marker").getBoundingClientRect();
        const rows = events.querySelector(".virtual-rows");
        const bounds = rows.getBoundingClientRect(), scale = bounds.width / rows.offsetWidth;
        return { base: Math.round((events.querySelector(".event-content, .markdown").getBoundingClientRect().left - bounds.left) / scale),
          markerStart: Math.round((marker.left - bounds.left) / scale),
          labelGap: Math.round((element.querySelector(".running-elapsed").getBoundingClientRect().left - marker.right) / scale) };
      });
      expect(inset.base).toBe(expectedBase);
      expect(inset.markerStart - inset.base).toBe(3);
      expect(inset.labelGap).toBe(6);
    }
    await checkInset(page.locator("#events"), width === 390 ? 16 : 19);
    if (width === 390) await page.locator("#conversation-nav-toggle").click();
    await openSessionSpace(page, [PAYMENTS]);
    await checkInset(pin(page), 12);
  });
}

test("main and Space tool rows hover without a fill and scale their text to the timeline", async ({ page, request }) => {
  await start(page, request, { denseTools: 2, toolTail: true });
  async function checkRows(log, labelSize, progressSize) {
    const group = log.locator(".tool-toggle");
    async function checkRow(row) {
      await row.hover();
      await expect(row.locator(".tool-name")).toHaveCSS("text-decoration-line", "underline");
      await expect(row.locator(".tool-name")).toHaveCSS("font-size", labelSize);
      await expect(row).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }
    await expect(log.locator(".running-elapsed")).toHaveCSS("font-size", progressSize);
    await checkRow(group);
    await group.click();
    await checkRow(log.locator(".tool-badge").first());
  }
  await checkRows(page.locator("#events"), "13px", "12px");
  await openSessionSpace(page, [PAYMENTS]);
  await checkRows(pin(page).getByRole("log"), "11px", "10px");
});

test("a zoomed Space card keeps activity labels aligned and fits short tool runs without blank scrolling", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await control(request, "reset", { denseTools: 2, toolTail: true });
  await login(page);
  await openSessionSpace(page, [PAYMENTS], { collapsed: true });
  await page.getByRole("button", { name: "Zoom out", exact: true }).click();
  await pin(page).getByRole("button", { name: "Expand conversation" }).click();
  const log = pin(page).getByRole("log");
  await expect(log.locator(".tool-call-group .running-row")).toBeVisible();
  const measure = () => log.evaluate(root => {
    const box = selector => root.querySelector(selector).getBoundingClientRect();
    const bounds = root.getBoundingClientRect(), scale = bounds.width / root.offsetWidth;
    const px = distance => Math.round(distance / scale);
    const toggle = box(".tool-toggle"), runner = box(".running-row");
    const label = box(".tool-toggle .tool-name").left;
    const members = [...root.querySelectorAll(".tool-group-member")];
    return {
      zoomedOut: scale < 1,
      overflow: root.scrollHeight - root.clientHeight,
      headerGap: px(toggle.top - box(".speaker-row").bottom),
      labelOffsets: [box(".speaker-row .event-label").left, box(".running-elapsed").left].map(x => px(Math.abs(x - label))),
      heights: [toggle, ...members.map(el => el.getBoundingClientRect())].map(rect => px(rect.height)),
      memberIndents: members.map(el => px(el.querySelector(".tool-name").getBoundingClientRect().left - label)),
      footerGap: px(runner.top - (members.at(-1)?.getBoundingClientRect() ?? toggle).bottom),
      endPadding: px(bounds.bottom - runner.bottom),
    };
  });
  await expect.poll(measure).toMatchObject({
    zoomedOut: true, overflow: 0, headerGap: 4, labelOffsets: [0, 0], heights: [28], footerGap: 4, endPadding: 8,
  });
  await log.locator(".tool-toggle").click();
  await expect.poll(measure).toMatchObject({ labelOffsets: [0, 0], heights: [28, 28, 28], memberIndents: [12, 12], footerGap: 4 });
});

for (const width of [1440, 390]) {
  test(`sender avatars, adjacent timestamps and tool boundaries are aligned at ${width}px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height: 1200 });
    await start(page, request);
    await expect(page.locator(".event.user .event-label")).toHaveText(["Fixture User", "Fixture User"]);
    await expect(page.locator(".speaker-row .event-label")).toHaveText("Fixture model");
    await expect(page.locator(".event.assistant .event-header")).toHaveCount(1);
    await expect(page.locator(".event.assistant .event-label")).toHaveText("Fixture model");
    await expect(page.locator("#composer-model")).toHaveText("Fixture model");
    await expect(page.locator('.copilot-avatar-icon[data-model-provider="openai"]')).toHaveCount(2);
    await expect(page.locator(".message-avatar img")).toHaveCount(0);
    await expectAvatarCentersAligned(page.locator("#events"));
    const geometry = await page.locator("#events").evaluate((viewport) => {
      const user = viewport.querySelector(".event.user"), header = viewport.querySelector(".speaker-row");
      const avatar = user.querySelector(".message-avatar"), userCircle = user.querySelector(".user-avatar .avatar-initial"), name = user.querySelector(".event-label"), time = user.querySelector("time"), content = user.querySelector(".event-content");
      const tools = [...viewport.querySelectorAll(".tool-call-group button")];
      const reply = [...viewport.querySelectorAll(".event.assistant")][0];
      const rect = (element) => element.getBoundingClientRect();
      return {
        firstKind: [...viewport.querySelector(".virtual-rows").children].slice(0, 3).map((row) => row.firstElementChild.className),
        avatarColumn: rect(avatar).right < rect(name).left,
        avatarBodyAligned: Math.abs(rect(avatar).left - rect(content).left) < 0.5 && Math.abs(rect(userCircle).left - rect(content).left) < 0.5,
        belowName: rect(content).top >= rect(user.querySelector(".event-header")).bottom,
        adjacentTime: time.previousElementSibling === name && rect(time).left >= rect(name).right,
        nameSize: parseFloat(getComputedStyle(name).fontSize),
        senderCenters: [...viewport.querySelectorAll(".event-header")].map((heading) => {
          const center = (element) => { const box = rect(element); return box.top + box.height / 2; };
          const avatar = heading.parentElement.querySelector(".message-avatar");
          return [center(heading.querySelector(".event-label")) - center(avatar), center(heading.querySelector("time")) - center(avatar)];
        }),
        avatars: [...viewport.querySelectorAll(".message-avatar")].map((avatar) => [rect(avatar).width, rect(avatar).height]),
        upperGap: rect(tools[0]).top - rect(header).bottom,
        lowerGap: rect(reply).top - Math.max(...tools.map((tool) => rect(tool).bottom)),
        fullBackground: rect(user).left === rect(header).left && rect(user).right === rect(header).right,
        inputOffset: rect(content).left - rect(document.querySelector("#message")).left,
      };
    });
    expect(geometry.firstKind[0]).toContain("user");
    expect(geometry.firstKind[1]).toBe("speaker-row");
    expect(geometry.firstKind[2]).toContain("tool-call");
    expect(geometry.avatarColumn).toBe(true);
    expect(geometry.avatarBodyAligned).toBe(true);
    expect(geometry.belowName).toBe(true);
    expect(geometry.adjacentTime).toBe(true);
    expect(geometry.nameSize).toBeGreaterThanOrEqual(15);
    expect(geometry.avatars.every(([width, height]) => width === 24 && height === 24)).toBe(true);
    expect(geometry.senderCenters.flat().every((difference) => Math.abs(difference) < .5)).toBe(true);
    expect(geometry.upperGap).toBeCloseTo(8, 0);
    expect(geometry.lowerGap).toBeCloseTo(4, 0);
    expect(geometry.fullBackground).toBe(true);
    if (width === 1440) expect(geometry.inputOffset).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.mouse.move(0, 0);
    await expect(page.locator("#tool-preview")).toBeHidden();
    await page.screenshot({ path: info.outputPath("sender-message-stream.png") });
  });
}

for (const width of [1440, 390]) test(`live turn shows its speaker before text at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await start(page, request);
  const control = async (action, data) => {
    const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
    expect(response.ok()).toBe(true);
  };
  await control("session", { id: PAYMENTS, patch: { activity: "idle", model: "claude-live", modelName: "Live assistant" } });
  await expect(page.locator("#composer-model")).toHaveText("Live assistant");
  await control("events", { type: "user.message", data: { content: "Inspect this new turn" } });
  const speaker = page.locator("#events .speaker-row").filter({ has: page.getByRole("heading", { name: "Live assistant", exact: true }) });
  await expect(speaker.locator('.copilot-avatar-icon[data-model-provider="claude"]')).toBeVisible();
  await expect(speaker).not.toContainText("Agent input");
  await expect(speaker.locator(".reply-waiting")).toBeVisible();
  await control("session", { id: PAYMENTS, patch: { activity: "running" } });
  await expect(speaker.locator(".running-row")).toBeVisible();
  await control("events", { type: "tool.execution_start", data: { toolCallId: "early-bash", toolName: "bash", toolDescription: "Inspect this new turn" } });
  await expect(page.locator("#events .running-row")).not.toContainText("Inspect this new turn");
  await expect(page.locator('#events [data-tool-call-id="early-bash"] .tool-name')).toHaveText("Inspect this new turn");
  await expect(speaker).toBeVisible();
  await control("events", { type: "assistant.message", data: { content: "Inspection complete." } });
  await expect(page.locator("#events .event.assistant").last()).toContainText("Inspection complete.");
  await expect(page.locator("#events").getByRole("heading", { name: "Live assistant", exact: true })).toHaveCount(1);
  await expect(page.locator("#events .event.assistant").last().locator(".running-row")).toBeVisible();
  await control("session", { id: PAYMENTS, patch: { activity: "idle" } });
  await expect(page.locator("#events .running-row, #events .tool-group-row")).toHaveCount(0);
});

for (const width of [1440, 390]) test(`tool activity at ${width}px uses all available width for the latest call and folds to a summary`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 1100 });
  const reads = [];
  page.on("request", r => { if (r.url().includes("/tool-calls/")) reads.push(r.url()); });
  await start(page, request);
  const append = async (type, data) => {
    const res = await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { type, data } });
    expect(res.ok()).toBe(true);
  };
  await append("user.message", { content: "Check source and tests" });
  await append("tool.execution_start", { toolName: "view", toolCallId: "source", toolDescription: "view the file at /private/project/source.ts." });
  const label = "Run unit tests for history restoration across mobile viewports";
  await append("tool.execution_start", { toolName: "bash", toolCallId: "checks", toolDescription: `${label} and verify the rendering of long mobile tool descriptions` });
  const timeline = page.locator("#events");
  const rows = timeline.locator('[data-tool-call-id="source"], [data-tool-call-id="checks"]');
  const live = timeline.locator('.tool-call-group[data-phase="running"] button');
  await expect(live).toHaveText(label);
  await expect(rows).toHaveCount(0);
  const runner = timeline.locator(".running-row");
  const below = async button => {
    await expect(runner).toHaveCount(1);
    await expect.poll(async () => (await runner.boundingBox()).y - await button.evaluate(el => el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(0);
  };
  await below(live);
  const labelLayout = await live.evaluate(button => {
    const label = button.querySelector(".tool-name");
    const parent = button.parentElement, style = getComputedStyle(parent);
    return { width: button.offsetWidth, available: parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      height: button.offsetHeight, clipped: label.scrollWidth > label.clientWidth + 1, overflow: getComputedStyle(label).textOverflow };
  });
  expect(labelLayout.width).toBeCloseTo(labelLayout.available, 0);
  expect(labelLayout.height).toBe(28);
  expect(labelLayout.overflow).toBe("ellipsis");
  if (width === 390) expect(labelLayout.clipped).toBe(true);
  await live.click();
  await expect(rows.locator(".tool-name")).toHaveText(["View source.ts", label]);
  await expect(runner).toBeVisible();
  await expect(runner).not.toContainText(/View source|Run unit/);
  const metrics = await timeline.evaluate(root => {
    const markerCenter = row => { const r = row.querySelector(".activity-marker").getBoundingClientRect(); return r.left + r.width / 2; };
    const toggle = root.querySelector('.tool-call-group[data-phase="running"] button');
    const children = [...root.querySelectorAll('[data-tool-call-id="source"] button, [data-tool-call-id="checks"] button')];
    return { arrow: markerCenter(toggle), runner: markerCenter(root.querySelector(".running-row")),
      segments: [toggle, ...children].map(row => {
        const rect = row.getBoundingClientRect(), guide = getComputedStyle(row, "::before");
        return { center: markerCenter(row), guide: rect.left + parseFloat(guide.left) + parseFloat(guide.width) / 2,
          top: rect.top + parseFloat(guide.top), bottom: rect.bottom - parseFloat(guide.bottom) };
      }) };
  });
  expect(metrics.runner).toBe(metrics.arrow);
  expect(metrics.segments).toHaveLength(3);
  for (const [i, segment] of metrics.segments.entries()) {
    expect(segment.guide).toBeCloseTo(metrics.arrow, 1);
    if (i) {
      expect(segment.center - metrics.arrow).toBe(16);
      expect(segment.top).toBeCloseTo(metrics.segments[i - 1].bottom, 1);
    }
  }
  await below(rows.last().getByRole("button"));
  await append("tool.execution_complete", { toolCallId: "source", success: true });
  await expect(rows.first()).toHaveAttribute("data-tool-status", "Completed");
  await expect(rows).toHaveCount(2);
  await append("tool.execution_complete", { toolCallId: "checks", success: false });
  const summary = timeline.getByRole("button", { name: "1 file read · 1 command, 2 tool calls, 1 failed" });
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(0);
  await below(summary);
  await summary.press("Enter");
  await expect(rows.locator(".tool-name")).toHaveText(["View source.ts", label]);
  const failed = rows.last().getByRole("button");
  const bounds = await failed.boundingBox(), badge = await failed.locator(".tool-failure").boundingBox();
  expect(bounds.height).toBe(28);
  expect(badge.x + badge.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
  await rows.last().getByRole("button").click();
  await expect(page.locator("#tool-dialog")).toHaveAttribute("data-tool-call-id", "checks");
  await page.keyboard.press("Escape");
  await expect(rows.last().getByRole("button")).toBeFocused();
  await summary.click();
  await expect(rows).toHaveCount(0);
  expect(reads).toEqual([]);
});

test("GitHub avatars use the authenticated local route and keep a fixed-size fallback", async ({ page, request }) => {
  const requests = [];
  await page.route("**/api/sessions/**/avatar?**", (route) => {
    requests.push(route.request().url());
    return route.fulfill({ status: 502, json: { error: "Avatar unavailable" } });
  });
  await start(page, request, { userProfile: { login: "octocat", displayName: "Octocat", host: "github.com" } });
  await expect(page.locator(".event.user .event-label")).toHaveText(["Octocat", "Octocat"]);
  await expect.poll(() => requests.length).toBeGreaterThan(0);
  expect(requests.every((url) => new URL(url).origin === new URL(page.url()).origin)).toBe(true);
  await expect(page.locator(".event.user .message-avatar").first()).toHaveAttribute("title", "GitHub avatar unavailable");
  const avatar = await page.locator(".event.user .message-avatar").first().boundingBox();
  expect(avatar.width).toBe(24);
  expect(avatar.height).toBe(24);
  await expect(page.locator(".event.user .avatar-initial").first()).toHaveText("O");
});

test("a delayed GitHub avatar loads without moving the sender, message or timeline", async ({ page, request }) => {
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/sessions/**/avatar?**", async (route) => {
    await ready;
    await route.fulfill({
      contentType: "image/png",
      body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
    });
  });
  await start(page, request, { userProfile: { login: "octocat", displayName: "Octocat", host: "github.com" } });
  const geometry = () => page.locator("#events").evaluate((viewport) => ({
    scrollTop: viewport.scrollTop,
    scrollHeight: viewport.scrollHeight,
    boxes: [".event.user", ".message-avatar", ".event-header", ".event-content"].map((selector) => {
      const rect = viewport.querySelector(selector).getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }),
  }));
  const before = await geometry();
  release();
  const image = page.locator(".event.user .message-avatar img").first();
  await expect.poll(() => image.evaluate((element) => element.complete && element.naturalWidth > 0)).toBe(true);
  await expect(image).toBeVisible();
  await expectAvatarCentersAligned(page.locator("#events"));
  await expect.poll(geometry).toEqual(before);
  const avatar = await image.boundingBox();
  expect(avatar.width).toBe(20);
  expect(avatar.height).toBe(20);
});

for (const width of [1440, 390]) test(`avatars are reused across messages and sessions until sign-out at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 1200 });
  const requests = [];
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const control = async (action, data) => {
    const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
    expect(response.ok()).toBe(true);
  };
  const select = async id => {
    if (width <= 820) await page.locator("#sessions-tab").click();
    await page.locator(`.session-card[data-session-id="${id}"]`).click();
  };
  await page.route("**/api/sessions/**/avatar?**", async route => {
    requests.push(route.request().url());
    await ready;
    await route.fulfill({ contentType: "image/png", headers: { "cache-control": "private, no-store" },
      body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") });
  });
  try {
    await start(page, request, { userProfile: { login: "octocat", displayName: "Octocat", host: "github.com" } });
    await expect.poll(() => requests.length).toBe(1);
    await control("events", { type: "user.message", data: { content: "Another message while the shared avatar loads." } });
    await expect(page.locator(".event.user .message-avatar")).toHaveCount(3);
    expect(requests).toHaveLength(1);
  } finally { release(); }
  const images = page.locator(".event.user .message-avatar img");
  await expect(images).toHaveCount(3);
  await expect.poll(() => images.evaluateAll(nodes => nodes.every(node => node.complete && node.naturalWidth > 0))).toBe(true);
  const avatar = await images.first().getAttribute("src");
  expect(avatar).toMatch(/^blob:/);
  expect(await images.evaluateAll(nodes => new Set(nodes.map(node => node.src)).size)).toBe(1);
  await control("events", { id: DOCS, type: "user.message", data: { content: "Same user in another session." } });
  await select(DOCS);
  await expect(images).toHaveCount(1);
  await expect(images).toHaveAttribute("src", avatar);
  await select(PAYMENTS);
  await expect(images).toHaveCount(3);
  await expect(images.first()).toHaveAttribute("src", avatar);
  expect(requests).toHaveLength(1);
  const logout = await page.request.post("/api/auth/logout", { headers: { origin: new URL(page.url()).origin } });
  expect(logout.ok()).toBe(true);
  await expect(page.locator("#auth-screen")).toBeVisible();
  expect(await avatarAvailable(page, avatar)).toBe(false);
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(images.first()).toBeVisible();
  await expect(images.first()).not.toHaveAttribute("src", avatar);
  expect(requests).toHaveLength(2);
});

for (const width of [1440, 390]) test(`a submitted message uses its ready avatar throughout a held receipt and native replacement at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 1000 });
  let requests = 0, entered = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/sessions/**/avatar?**", route => {
    requests++;
    return route.fulfill({ contentType: "image/png",
      body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") });
  });
  await start(page, request, { deferCommands: true, userProfile: { login: "octocat", displayName: "Octocat", host: "github.com" } });
  const ready = page.locator("#events .event.user .message-avatar img").first();
  await expect.poll(() => ready.evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
  const source = await ready.getAttribute("src");
  await page.route("**/api/commands", async route => {
    if (route.request().method() === "POST") { entered = true; await gate; }
    await route.continue();
  });
  const text = "This submitted message must reuse my existing avatar";
  const message = page.locator("#events .event.user").filter({ hasText: text });
  await page.evaluate(text => {
    window.__submittedAvatarFrames = [];
    window.__watchSubmittedAvatar = true;
    const sample = () => {
      for (const row of document.querySelectorAll("#events .event.user")) {
        if (!row.textContent.includes(text) || !row.getClientRects().length) continue;
        const image = row.querySelector(".message-avatar img");
        window.__submittedAvatarFrames.push(Boolean(image?.complete && image.naturalWidth));
      }
      if (window.__watchSubmittedAvatar) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, text);
  try {
    await page.locator("#message").fill(text);
    await page.locator("#message").press("Enter");
    await expect.poll(() => entered).toBe(true);
    await expect(message.locator(".local-message-status")).toHaveText("Sending");
    await expect(message.locator(".message-avatar img")).toHaveAttribute("src", source);
    await expect.poll(() => page.evaluate(() => window.__submittedAvatarFrames.length)).toBeGreaterThan(0);
    await page.screenshot({ path: info.outputPath("sending-cached-avatar.png"), animations: "disabled" });
    release();
    await expect(message.locator(".local-message-status")).toHaveText("Pending");
    const commandsResponse = await request.post(`${CONTROL_URL}/commands`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    const { commands } = await commandsResponse.json();
    expect(commands).toHaveLength(1);
    for (const [action, data] of [
      ["command-result", { commandId: commands[0].id, status: "accepted", messageId: "avatar-native" }],
      ["events", { type: "user.message", data: { content: text, messageId: "avatar-native" } }],
    ]) {
      const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
      expect(response.ok()).toBe(true);
    }
    await expect(message).toHaveCount(1);
    await expect(message).not.toHaveAttribute("data-entry-key", `outgoing:${commands[0].id}`);
    await expect(message.locator(".message-avatar img")).toHaveAttribute("src", source);
    expect(requests).toBe(1);
    expect(await page.evaluate(() => window.__submittedAvatarFrames.every(Boolean))).toBe(true);
    await info.attach("submitted-avatar-metrics", { contentType: "application/json", body: JSON.stringify({
      width, requests, fallbackFrames: await page.evaluate(() => window.__submittedAvatarFrames.filter(ready => !ready).length),
    }) });
    await page.screenshot({ path: info.outputPath("native-cached-avatar.png"), animations: "disabled" });
  } finally {
    release();
    await page.evaluate(() => { window.__watchSubmittedAvatar = false; });
  }
});

for (const width of [1440, 390]) test(`ready avatars survive space conversation mounting and disposal without another fallback at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 1000 });
  let requests = 0;
  await page.route("**/api/sessions/**/avatar?**", route => {
    requests++;
    return route.fulfill({ contentType: "image/png",
      body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") });
  });
  await start(page, request, { userProfile: { login: "octocat", displayName: "Octocat", host: "github.com" } });
  const main = page.locator("#events .event.user .message-avatar img").first();
  await expect.poll(() => main.evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
  const source = await main.getAttribute("src");
  await page.locator("#message").fill("Keep my draft while reusing the avatar");
  await page.evaluate(() => {
    window.__avatarFrames = [];
    window.__watchAvatars = true;
    const sample = () => {
      for (const avatar of document.querySelectorAll(".event.user .message-avatar")) {
        if (!avatar.getClientRects().length) continue;
        const image = avatar.querySelector("img");
        window.__avatarFrames.push(Boolean(image?.complete && image.naturalWidth));
      }
      if (window.__watchAvatars) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  const updated = await request.post(`${CONTROL_URL}/events`, { headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { type: "user.message", data: { content: "A new message reuses the ready avatar." } } });
  expect(updated.ok()).toBe(true);
  await expect(page.locator("#events .event.user .message-avatar img")).toHaveCount(3);
  await openSessionSpace(page, [PAYMENTS]);
  const session = pin(page);
  const image = session.locator(".event.user .message-avatar img").first();
  await expect(session.getByRole("log")).toContainText("Inspect this tool-first turn.");
  await expect(image).toBeVisible();
  await expectAvatarCentersAligned(session.getByRole("log"));
  await expect.poll(() => page.evaluate(() => window.__avatarFrames.length)).toBeGreaterThan(0);
  await info.attach("avatar-reuse-metrics", { contentType: "application/json", body: JSON.stringify({
    width, requests, imageSources: new Set([source, await image.getAttribute("src")]).size,
    fallbackFrames: await page.evaluate(() => window.__avatarFrames.filter(ready => !ready).length),
  }) });
  await expect(image).toHaveAttribute("src", source);
  expect(requests).toBe(1);
  expect(await page.evaluate(() => window.__avatarFrames.every(Boolean))).toBe(true);
  await page.evaluate(() => { window.__watchAvatars = false; });
  await session.getByRole("button", { name: "Collapse conversation", exact: true }).click();
  await session.getByRole("button", { name: "Expand conversation", exact: true }).click();
  await expect(image).toHaveAttribute("src", source);
  expect(await avatarAvailable(page, source)).toBe(true);
  expect(requests).toBe(1);
  await page.screenshot({ path: info.outputPath("shared-avatar-space.png"), animations: "disabled" });
  const logout = await page.request.post("/api/auth/logout", { headers: { origin: new URL(page.url()).origin } });
  expect(logout.ok()).toBe(true);
  await expect(page.locator("#auth-screen")).toBeVisible();
  expect(await avatarAvailable(page, source)).toBe(false);
});

for (const width of [1440, 390]) {
  test(`only the composer shows the current model without reflow or stale session labels at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.route(url => url.pathname === "/api/sessions", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      if (Array.isArray(data?.sessions)) {
        const session = data.sessions.find((item) => item.id === DOCS);
        if (session) {
          delete session.model;
          delete session.modelName;
        }
      }
      await route.fulfill({ response, json: data });
    });
    await start(page, request);
    const model = page.locator("#composer-model");
    await expect(model).toHaveText("Fixture model");
    await page.locator("#message").fill("Preserve this draft.\nAnd this line.");
    const geometry = () => page.locator("#events").evaluate((viewport) => ({
      height: viewport.clientHeight, scrollTop: viewport.scrollTop, scrollHeight: viewport.scrollHeight,
      composerHeight: document.querySelector("#message-form").getBoundingClientRect().height,
    }));
    const before = await geometry();
    await page.evaluate(() => { window.__senderHeader = document.querySelector(".speaker-row"); });
    const longName = "A long current model name ".repeat(8).trim();
    const update = await request.post(`${CONTROL_URL}/session`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      data: { id: PAYMENTS, patch: { model: "current-model", modelName: longName } },
    });
    expect(update.ok()).toBe(true);
    await expect(model).toHaveText(longName);
    await expect(page.locator("#events")).not.toContainText(longName);
    await expect(page.locator(".speaker-row .event-label")).toHaveText("Fixture model");
    expect(await geometry()).toEqual(before);
    expect(await page.evaluate(() => window.__senderHeader === document.querySelector(".speaker-row"))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator(".composer-footer").evaluate((element) => {
      const model = element.querySelector("#composer-model").getBoundingClientRect();
      const interrupt = element.querySelector("#interrupt").getBoundingClientRect();
      return model.right <= interrupt.left && interrupt.right <= element.getBoundingClientRect().right;
    })).toBe(true);
    for (const id of [DOCS]) {
      if (width < 820) await page.locator("#sessions-tab").click();
      await page.locator(`.session-card[data-session-id="${id}"]`).click();
      await expect(model).toBeVisible();
      await expect(model).toHaveText("Model");
    }
    if (width < 820) await page.locator("#sessions-tab").click();
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    await expect(model).toHaveText(longName);
    await expect(page.locator("#message")).toHaveValue("Preserve this draft.\nAnd this line.");
    const logout = await page.request.post("/api/auth/logout", { headers: { origin: new URL(page.url()).origin } });
    expect(logout.ok()).toBe(true);
    await expect(page.locator("#auth-screen")).toBeVisible();
    await expect(model).toBeHidden();
    await expect(model).toHaveText("Model");
  });
}

test("assistant speaker headers display provider brand icons, readable model names, and split on model switch", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await start(page, request);
  await request.post(`${CONTROL_URL}/events`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { type: "assistant.message", data: { content: "Gemini analysis reply", model: "gemini-2.5-pro", modelName: "Gemini 2.5 Pro", phase: "final" } },
  });
  await request.post(`${CONTROL_URL}/events`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
    data: { type: "assistant.message", data: { content: "Claude summary reply", model: "claude-sonnet-4.5", modelName: "Claude Sonnet 4.5", phase: "final" } },
  });
  await expect(page.locator(".event.assistant .event-label")).toHaveText(["Fixture model", "Gemini 2.5 Pro", "Claude Sonnet 4.5"]);
  await expect(page.locator('.event.assistant .copilot-avatar-icon[data-model-provider="openai"]')).toHaveCount(1);
  await expect(page.locator('.event.assistant .copilot-avatar-icon[data-model-provider="gemini"]')).toHaveCount(1);
  await expect(page.locator('.event.assistant .copilot-avatar-icon[data-model-provider="claude"]')).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("model-brand-headers.png"), animations: "disabled" });
});
