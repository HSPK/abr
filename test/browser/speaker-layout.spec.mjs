import { test, expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS, expandBoardProjects, expandSessionProjects } from "./fixtures.mjs";

async function start(page, request, extra = {}) {
  await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: { speakerLayout: true, ...extra } });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator(".speaker-row")).toHaveCount(1);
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

for (const width of [1440, 390]) for (const style of ["dots", "beacon", "arc", "shimmer"]) {
  test(`the ${style} running indicator has optical inset in main and board timelines at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript(style => localStorage.setItem("abr.running-mark-style.v1", style), style);
    await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` } });
    await page.goto("/");
    await page.locator("#token").fill(TEST_TOKEN);
    await page.locator("#connect").click();
    await expandSessionProjects(page);
    await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
    async function checkInset(root, expectedBase) {
      const row = root.locator(".running-row");
      await expect(row).toHaveAttribute("data-running-style", style);
      await expect(row).toBeVisible();
      const inset = await row.evaluate(element => {
        const events = element.closest(".events");
        const mark = element.querySelector(".running-mark");
        return { base: Number.parseFloat(getComputedStyle(events).getPropertyValue("--message-inset-start")),
          offset: mark.getBoundingClientRect().left - events.getBoundingClientRect().left };
      });
      expect(inset.base).toBe(expectedBase);
      expect(inset.offset).toBe(expectedBase + 4);
    }
    await checkInset(page.locator("#events"), width === 390 ? 16 : 24);
    await page.locator("#boards-tab").click();
    await expandBoardProjects(page);
    await checkInset(page.locator(`.board-panel[data-session-id="${PAYMENTS}"]`), 12);
  });
}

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
    const geometry = await page.locator("#events").evaluate((viewport) => {
      const user = viewport.querySelector(".event.user"), header = viewport.querySelector(".speaker-row");
      const avatar = user.querySelector(".message-avatar"), userCircle = user.querySelector(".user-avatar .avatar-initial"), name = user.querySelector(".event-label"), time = user.querySelector("time"), content = user.querySelector(".event-content");
      const tools = [...viewport.querySelectorAll(".tool-badge")];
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
        fullBackground: rect(user).left === rect(viewport).left && rect(user).right === rect(viewport).right,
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
    expect(geometry.upperGap).toBeGreaterThanOrEqual(6);
    expect(geometry.lowerGap).toBeGreaterThanOrEqual(8);
    expect(geometry.fullBackground).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.mouse.move(0, 0);
    await expect(page.locator("#tool-preview")).toBeHidden();
    await page.screenshot({ path: info.outputPath("sender-message-stream.png") });
  });
}

for (const hideTools of [false, true]) test(`live turn shows its speaker before text with hide tools ${hideTools}`, async ({ page, request }) => {
  await page.setViewportSize({ width: hideTools ? 390 : 1440, height: 900 });
  if (hideTools) await page.addInitScript(() => localStorage.setItem("abr.hide-tool-calls.v1", "true"));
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
  await control("session", { id: PAYMENTS, patch: { activity: "running" } });
  await control("events", { type: "tool.execution_start", data: { toolCallId: "early-bash", toolName: "bash" } });
  await expect(hideTools ? page.locator("#events .running-row .running-tool") : page.locator('[data-tool-call-id="early-bash"]')).toContainText("bash");
  await expect(speaker).toBeVisible();
  await control("events", { type: "assistant.message", data: { content: "Inspection complete." } });
  await expect(page.locator("#events .event.assistant").last()).toContainText("Inspection complete.");
  await expect(page.locator("#events").getByRole("heading", { name: "Live assistant", exact: true })).toHaveCount(1);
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

for (const width of [1440, 390]) test(`ready avatars survive board mounting and disposal without another fallback at ${width}px`, async ({ page, request }, info) => {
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
  await page.locator("#boards-tab").click();
  await expandBoardProjects(page);
  const board = page.locator(`.board-panel[data-session-id="${PAYMENTS}"]`);
  const image = board.locator(".event.user .message-avatar img").first();
  await expect(board.getByRole("log")).toContainText("Inspect this tool-first turn.");
  await expect(image).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__avatarFrames.length)).toBeGreaterThan(0);
  await info.attach("avatar-reuse-metrics", { contentType: "application/json", body: JSON.stringify({
    width, requests, imageSources: new Set([source, await image.getAttribute("src")]).size,
    fallbackFrames: await page.evaluate(() => window.__avatarFrames.filter(ready => !ready).length),
  }) });
  await expect(image).toHaveAttribute("src", source);
  expect(requests).toBe(1);
  expect(await page.evaluate(() => window.__avatarFrames.every(Boolean))).toBe(true);
  await page.evaluate(() => { window.__watchAvatars = false; });
  await board.getByRole("button", { name: "Collapse card", exact: true }).click();
  await board.getByRole("button", { name: "Restore card", exact: true }).click();
  await expect(image).toHaveAttribute("src", source);
  expect(await avatarAvailable(page, source)).toBe(true);
  expect(requests).toBe(1);
  await page.screenshot({ path: info.outputPath("shared-avatar-board.png"), animations: "disabled" });
  const logout = await page.request.post("/api/auth/logout", { headers: { origin: new URL(page.url()).origin } });
  expect(logout.ok()).toBe(true);
  await expect(page.locator("#auth-screen")).toBeVisible();
  expect(await avatarAvailable(page, source)).toBe(false);
});

for (const width of [1440, 390]) {
  test(`only the composer shows the current model without reflow or stale session labels at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.route("**/api/sessions", async (route) => {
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
