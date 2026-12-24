import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS, MACHINE } from "./fixtures.mjs";
import { INPUT_CAPABILITIES } from "./fixtures.mjs";
import { imageInfo } from "../../extensions/copilot/image-input.mjs";
import { imageToken, MAX_HISTORY_IMAGE_BYTES } from "../../extensions/copilot/message-images.mjs";
import { openUserIndex } from "./panels.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function setup(page, request, deferred = false) {
  await control(request, "reset", { deferCommands: deferred });
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.getByRole("button", { name: "Add images", exact: true })).toBeEnabled();
}
async function png(page, width = 100, height = width) {
  return Buffer.from(await page.evaluate(({ width, height }) => {
    const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
    const context = canvas.getContext("2d"); context.fillStyle = "#b34827"; context.fillRect(0, 0, width, height);
    context.fillStyle = "#fff"; context.font = "30px sans-serif"; context.fillText("Image", 5, 40);
    return canvas.toDataURL("image/png").split(",")[1];
  }, { width, height }), "base64");
}
async function choose(page, buffer) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  await (await chooser).setFiles({ name: "screenshot.png", mimeType: "image/png", buffer });
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
}

for (const width of [1440, 390]) test(`Messages shows cached thumbnails beside searchable text at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  const data = (await png(page, 120, 80)).toString("base64");
  const attachments = Array.from({ length: 4 }, (_, index) => ({
    type: "blob", displayName: `image-${index}-abcdefghijklmnopqrstuvwx-123456789`, mimeType: "image/png", data,
  }));
  await control(request, "events", { type: "user.message", data: {
    content: attachments.map(image => imageToken(image.displayName)).join("") + "Check the spacing",
    messageId: "thumbnail-test", attachments,
  } });
  const originals = page.locator("#events .message-picture img");
  await expect(originals).toHaveCount(4);
  const urls = await originals.evaluateAll(images => images.map(image => image.src));
  const reads = [];
  page.on("request", request => { if (request.url().includes("/images/")) reads.push(request.url()); });
  await openUserIndex(page);
  const row = page.locator(".message-marker").filter({ hasText: "Check the spacing" });
  await expect(row.locator(".marker-preview")).toHaveText("Check the spacing");
  await expect(row.locator(".marker-images")).toHaveText("+1");
  await expect(row.locator("img")).toHaveCount(3);
  await expect(row.locator("img").first()).toHaveJSProperty("naturalWidth", 120);
  expect(await row.locator("img").evaluateAll(images => images.map(image => image.src))).toEqual(urls.slice(0, 3));
  await expect(row).toHaveCSS("height", "78px");
  await page.screenshot({ path: info.outputPath(`message-thumbnails-${width}.png`), animations: "disabled" });
  await page.locator("#user-index-search").fill("spacing");
  await expect(page.locator(".navigation-summary")).toHaveText("1 result");
  await expect(row.locator("img")).toHaveCount(3);
  expect(reads).toEqual([]);
  await row.locator("img").first().click();
  await expect(page.locator("#user-index-panel")).toBeHidden();
});

test("message images fit the reading column without enlarging small images or their links", async ({ page, request }, info) => {
  await setup(page, request);
  const attachments = await Promise.all([[960, 320], [400, 800], [100, 60]].map(async ([width, height]) => ({
    type: "blob", displayName: `${width}.png`, mimeType: "image/png", data: (await png(page, width, height)).toString("base64"),
  })));
  await control(request, "events", { type: "user.message", data: {
    content: attachments.map(image => imageToken(image.displayName)).join("\n"), messageId: "image-sizes", attachments,
  } });
  const images = page.locator(".message-picture img");
  await expect(images).toHaveCount(3);
  const sizes = () => images.evaluateAll(items => items.map(el => [el.clientWidth, el.clientHeight, el.parentElement.clientWidth]));
  await expect.poll(sizes).toEqual([[480, 160, 480], [140, 280, 140], [100, 60, 100]]);
  await page.screenshot({ path: info.outputPath("image-limits.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 900 });
  const available = await page.locator(".message-picture").first().evaluate(el => el.clientWidth);
  expect(available).toBeLessThan(390);
  await expect.poll(sizes).toEqual([[available, Math.round(available / 3), available], [140, 280, 140], [100, 60, 100]]);
});

for (const width of [1440, 390]) test(`queued image receipt polling never downloads the input payload at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request, true);
  await choose(page, await png(page));
  const receipt = page.waitForResponse(response => response.request().method() === "GET" &&
    new URL(response.url()).pathname.startsWith("/api/commands/"));
  await page.locator("#message-rich").press("Enter");
  const response = await receipt, body = await response.json();
  expect(response.ok()).toBe(true);
  expect((await response.request().allHeaders())["x-abr-receipt-only"]).toBe("1");
  const commands = (await control(request, "commands")).commands;
  expect(commands).toHaveLength(1);
  expect(body.command.id).toBe(commands[0].id);
  expect(body.result.status).toBe("queued");
  expect(body).not.toHaveProperty("pendingCommand");
  await expect(page.locator('.event.user[data-entry-key^="outgoing:"] .message-picture img')).toHaveJSProperty("naturalWidth", 100);
  await page.screenshot({ path: info.outputPath("queued-image-receipt.png"), animations: "disabled" });
});

for (const width of [1440, 390]) test(`repeated native image references retain one usable URL at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  const buffer = await png(page), gate = Promise.withResolvers();
  let reads = 0;
  await page.route("**/api/sessions/**/images/**", async route => {
    reads++;
    if (reads <= 2) await gate.promise;
    await route.continue();
  });
  await page.locator("#message").fill("Keep this draft while images load");
  try {
    await control(request, "events", { type: "user.message", data: {
      content: Array.from({ length: 4 }, () => imageToken("reused.png")).join("\n"),
      messageId: "repeated-image", attachments: [{ type: "blob", displayName: "reused.png", mimeType: "image/png", data: buffer.toString("base64") }],
    } });
    await expect.poll(() => reads).toBe(2);
  } finally { gate.resolve(); }
  const images = page.locator("#events .message-picture img");
  await expect(images).toHaveCount(4);
  for (const image of await images.all()) await expect(image).toHaveJSProperty("naturalWidth", 100);
  const sources = await images.evaluateAll(images => [...new Set(images.map(image => image.src))]);
  expect(sources).toHaveLength(1);
  const opened = page.waitForEvent("popup");
  await page.locator("#events .message-picture a").first().click();
  const popup = await opened;
  await expect(popup.locator("img")).toHaveJSProperty("naturalWidth", 100);
  await popup.close();
  expect(reads).toBe(2);
  await expect(page.getByText("Image unavailable", { exact: true })).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("Keep this draft while images load");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("reused-native-images.png"), animations: "disabled" });
});

for (const width of [1440, 390]) test(`both sent images remain visible when native PNG grows beyond one reply at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  const buffer = await png(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  await (await chooser).setFiles(["first.png", "second.png"].map(name => ({ name, mimeType: "image/png", buffer })));
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(2);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await page.locator("#message-rich").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const command = (await control(request, "commands")).commands[0], imageReads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.includes("/images/")) imageReads.push({ path: url.pathname, offset: url.searchParams.get("offset"), method: request.method() });
  });
  const large = Buffer.concat([buffer, Buffer.alloc(480078 - buffer.length)]).toString("base64");
  await control(request, "events", { type: "user.message", data: {
    content: command.text, messageId: `native-${command.id}`, attachments: command.attachments.map((image, index) => ({
      type: "blob", displayName: image.name, mimeType: image.mimeType, data: index === 1 ? large : image.data,
    })),
  } });
  await expect(page.locator(`[data-entry-key="outgoing:${command.id}"]`)).toHaveCount(0);
  const images = page.locator("#events .message-picture img");
  await expect(images).toHaveCount(2);
  for (const image of await images.all()) await expect(image).toHaveJSProperty("naturalWidth", 100);
  await page.reload();
  await expect(images).toHaveCount(2);
  for (const image of await images.all()) await expect(image).toHaveJSProperty("naturalWidth", 100);
  expect(imageReads.some(read => read.path.endsWith("/1") && read.offset === String(MAX_HISTORY_IMAGE_BYTES))).toBe(true);
  expect(imageReads.every(read => read.method === "GET")).toBe(true);
  await expect(page.getByText("Image unavailable", { exact: true })).toHaveCount(0);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});
for (const width of [1440, 390, 320]) test(`image picker compresses, previews and sends image-only Queue at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await setup(page, request);
  await choose(page, await png(page, 3000));
  await expect(page.locator("#message-rich")).toHaveAttribute("enterkeyhint", "send");
  const plus = await page.getByRole("button", { name: "Add images", exact: true }).boundingBox();
  const queue = await page.locator("#input-mode").boundingBox();
  expect(plus.x + plus.width).toBeLessThanOrEqual(queue.x + 1);
  await page.locator("#message-rich .rich-image").hover();
  await expect(page.locator(".draft-image-preview img")).toBeVisible();
  expect(await page.locator(".draft-image-preview img").evaluate(image => image.complete && image.naturalWidth <= 2048)).toBe(true);
  expect(await page.evaluate(() => JSON.stringify(sessionStorage).includes("base64"))).toBe(false);
  await page.screenshot({ path: info.outputPath("image-composer.png"), animations: "disabled" });
  await page.locator("#input-mode").click();
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
  await page.locator("#message-rich").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands[0]).toMatchObject({ kind: "prompt", mode: "enqueue", sessionId: PAYMENTS });
  expect(commands[0].text).toContain("abr-image:");
  expect(Buffer.from(commands[0].attachments[0].data, "base64").length).toBeLessThanOrEqual(512 * 1024);
  expect(imageInfo(Buffer.from(commands[0].attachments[0].data, "base64")).width).toBe(2048);
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(0);
  await expect(page.locator("#events .message-picture img")).toBeVisible();
});

test("pasted images remain session-bound, cannot attach to slash commands and restore after rejection", async ({ page, request }) => {
  await setup(page, request, true);
  const buffer = await png(page);
  await page.locator("#message").evaluate((input, data) => {
    const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], "clipboard.png", { type: "image/png" }));
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, buffer.toString("base64"));
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(0);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await page.locator("#message-rich").press("Control+Home");
  await page.keyboard.insertText("/help ");
  await page.locator("#message-rich").press("Enter");
  await expect(page.locator("#action-error")).toContainText("Remove images");
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#message-rich .rich-image").focus();
  await page.keyboard.press("Backspace");
  await page.locator("#message").fill("Describe this");
  await choose(page, buffer);
  await page.locator("#send").click();
  await expect(page.locator("#message")).toBeFocused();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands[0].text).toContain("Describe this");
  expect(commands[0].attachments).toHaveLength(1);
  await control(request, "command-result", { commandId: commands[0].id, status: "rejected", error: "Not delivered" });
  await expect(page.locator("#message-rich")).toContainText("Describe this");
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await page.locator("#message-rich .rich-image").focus();
  await page.keyboard.press("Backspace");
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(0);
  await page.locator("#message").fill("Different draft");
  await page.getByRole("button", { name: "Retry unsent message" }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(2);
  const retry = (await control(request, "commands")).commands[1];
  expect(retry.attachments).toEqual(commands[0].attachments);
  expect(retry.text).toBe(commands[0].text);
  await expect(page.locator("#message")).toHaveValue("Different draft");
});

async function holdImageDecode(page) {
  await page.evaluate(() => {
    const decode = window.createImageBitmap.bind(window);
    window.createImageBitmap = async (...args) => {
      window.focusAtDecode = document.activeElement.id;
      await new Promise(resolve => { window.releaseImageDecode = resolve; });
      return decode(...args);
    };
  });
}

test("late image decoding cannot cross a selection and old extensions cannot accept images", async ({ page, request }) => {
  await setup(page, request);
  const buffer = await png(page);
  await holdImageDecode(page);
  const add = page.getByRole("button", { name: "Add images", exact: true });
  await add.hover();
  await expect(add).not.toHaveAttribute("title");
  const chooser = page.waitForEvent("filechooser");
  await add.click();
  await (await chooser).setFiles({ name: "delayed.png", mimeType: "image/png", buffer });
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(1);
  await page.waitForFunction(() => window.releaseImageDecode !== undefined);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await page.evaluate(() => window.releaseImageDecode());
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(0);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("");
  await control(request, "session", { id: PAYMENTS, patch: { capabilities: {
    read: true, prompt: true, interrupt: true, terminal: false, input: { ...INPUT_CAPABILITIES, images: false },
  } } });
  await expect(add).toBeDisabled();
  await expect(add).toHaveAttribute("title", /unavailable/);
  await page.locator("#message").fill("Text still works");
  await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "true");
});

test("model controls preserve image drafts and a new generation does not inherit them", async ({ page, request }) => {
  await setup(page, request);
  await control(request, "inspection", { id: PAYMENTS, snapshot: { kind: "models", truncated: false, total: 1,
    rows: [{ id: "other-model", name: "Other model" }] } });
  await page.locator("#message").fill("My caption");
  await choose(page, await png(page));
  await page.locator("#model-settings").click();
  await page.getByRole("button", { name: "Other model", exact: true }).click();
  await page.getByRole("button", { name: "Use model", exact: true }).click();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands[0].kind).toBe("slash");
  expect(commands[0].attachments).toBeUndefined();
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await expect(page.locator("#message-rich")).toContainText("My caption");
  await control(request, "session", { id: PAYMENTS, patch: { generation: "next-generation" } });
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("My caption");
});

test("Codex displays and queues a seventeenth image without truncating the batch", async ({ page, request }) => {
  await setup(page, request);
  const id = `${MACHINE}:codex:payments`;
  await control(request, "session", { id: PAYMENTS, patch: { id, adapter: "codex", title: "Codex pictures" } });
  await page.locator(`.session-card[data-session-id="${id}"]`).click();
  const buffer = await png(page, 42);
  const attachments = Array.from({ length: 17 }, (_, i) => ({
    type: "blob", displayName: `${i}.png`, mimeType: "image/png", data: buffer.toString("base64"),
  }));
  await control(request, "events", { id, type: "user.message", data: {
    content: attachments.map(image => imageToken(image.displayName)).join(""), attachments,
  } });
  const pictures = page.locator("#events .message-picture img");
  await expect(pictures).toHaveCount(17);
  await expect(pictures.nth(16)).toHaveJSProperty("naturalWidth", 42);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  await (await chooser).setFiles(attachments.map(({ displayName, mimeType }) => ({ name: displayName, mimeType, buffer })));
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(17);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await page.locator("#input-mode").click();
  await page.locator("#message-rich").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const [sent] = (await control(request, "commands")).commands;
  expect(sent).toMatchObject({ sessionId: id, kind: "prompt", mode: "enqueue" });
  expect(sent.attachments).toHaveLength(17);
  expect(sent.attachments[16].name).toMatch(/^16-/);
});

test("ten photographic images exceeding the history chunk size preview and send together", async ({ page, request }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await setup(page, request);
  const buffer = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = 840;
    const context = canvas.getContext("2d");
    const pixels = context.createImageData(canvas.width, canvas.height);
    let seed = 7;
    for (let offset = 0; offset < pixels.data.length; offset += 4) {
      for (let channel = 0; channel < 3; channel++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        pixels.data[offset + channel] = seed >>> 24;
      }
      pixels.data[offset + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL("image/png").split(",")[1];
  }), "base64");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  await (await chooser).setFiles(Array.from({ length: 10 }, (_, index) => ({ name: `photo-${index}.png`, mimeType: "image/png", buffer })));
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(10);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await page.locator("#message-rich").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands[0].attachments).toHaveLength(10);
  expect(Buffer.byteLength(JSON.stringify(commands[0]))).toBeLessThanOrEqual(8 * 1024 * 1024);
  await expect(page.locator("#events .message-picture img")).toHaveCount(10);
  for (const image of commands[0].attachments) {
    expect(image.mimeType).toBe("image/jpeg");
    const size = Buffer.from(image.data, "base64").length;
    expect(size).toBeGreaterThan(MAX_HISTORY_IMAGE_BYTES);
    expect(size).toBeLessThanOrEqual(512 * 1024);
  }
});

test("any browser-decodable image format converts to an icon chip, empty-box drop works, and unsupported files report inline", async ({ page, request }) => {
  await setup(page, request);
  // 1x1 GIF (not PNG/JPEG/WebP) + SVG (uses HTMLImageElement fallback when createImageBitmap rejects SVG).
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#2563eb"/></svg>');
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  await (await chooser).setFiles([
    { name: "anim.gif", mimeType: "image/gif", buffer: gif },
    { name: "vector.svg", mimeType: "image/svg+xml", buffer: svg },
  ]);
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(2);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await expect(page.locator("#action-error")).toBeHidden();
  await page.locator("#message-rich").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const { commands } = await control(request, "commands");
  expect(commands[0].attachments).toHaveLength(2);
  for (const image of commands[0].attachments) expect(["image/png", "image/jpeg"]).toContain(image.mimeType);

  const badChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  await (await badChooser).setFiles({ name: "broken.heic", mimeType: "image/heic", buffer: Buffer.from("not-an-image") });
  await expect(page.locator("#composer-feedback #image-error")).toContainText("Unsupported image format.");
  await expect(page.locator("#toast")).toBeHidden();
  await expect(page.locator("#action-error")).toBeHidden();
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("");

  // Dropping an image directly onto the empty plain textarea attaches an icon chip.
  const dropped = await png(page);
  await page.locator("#message").evaluate((input, data) => {
    const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([bytes], "dropped.png", { type: "image/png" }));
    input.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  }, dropped.toString("base64"));
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await expect(page.locator("#image-error")).toBeHidden();
});

test("picker return while backgrounded still attaches and limit failures appear near the composer", async ({ page, request }) => {
  await setup(page, request);
  const buffer = await png(page);

  // Simulate iOS Photos/Camera picker hiding the page before the file input change event fires.
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  const picker = await chooser;
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await picker.setFiles({ name: "ios-photo.png", mimeType: "image/png", buffer });
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await expect(page.locator("#toast")).not.toContainText("Add images");
  await page.evaluate(() => {
    document.activeElement.blur();
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("#message-rich")).toBeFocused();

  // Pasting an 11th image reports the limit instead of the button tooltip.
  const moreChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  await (await moreChooser).setFiles(Array.from({ length: 9 }, (_, i) => ({ name: `p${i}.png`, mimeType: "image/png", buffer })));
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(10);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await page.locator("#message-rich").evaluate((editor, data) => {
    const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], "extra.png", { type: "image/png" }));
    editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, buffer.toString("base64"));
  await expect(page.locator("#image-error")).toContainText("Attach up to 10 images.");
  await expect(page.locator("#toast")).toBeHidden();
});

test.describe("mobile image input", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  for (const button of ["Add images", "Take photo"]) test(`${button} returns the caret before decoding and preserves new typing`, async ({ page, request }) => {
    await setup(page, request);
    const buffer = await png(page);
    await holdImageDecode(page);
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: button, exact: true }).tap();
    await (await chooser).setFiles({ name: "delayed.png", mimeType: "image/png", buffer });
    const editor = page.locator("#message-rich"), chip = editor.locator(".rich-image");
    await expect.poll(() => page.evaluate(() => window.focusAtDecode)).toBe("message-rich");
    await expect(chip).toHaveAttribute("data-preparing", "");
    await page.keyboard.insertText("继续输入");
    const token = imageToken(await chip.getAttribute("data-image-name"));
    await expect(page.locator("#message")).toHaveValue(`${token}继续输入`);
    await expect(page.locator("#message-form")).toHaveAttribute("data-can-send", "false");
    await page.evaluate(() => window.releaseImageDecode());
    await expect(page.locator("#send")).toBeEnabled();
    await expect(editor).toBeFocused();
    await page.keyboard.insertText("完成");
    await expect(page.locator("#message")).toHaveValue(`${token}继续输入完成`);
    expect((await control(request, "commands")).commands).toEqual([]);
  });

  test("the first tap can start a new draft while the image request is still in flight", async ({ page, request }) => {
    await setup(page, request);
    await choose(page, await png(page));
    const input = page.locator("#message");
    const form = page.locator("#message-form");
    const camera = page.locator("#camera-capture");
    const cameraBox = await camera.boundingBox();
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await page.route("**/api/commands", async route => { await held; await route.continue(); });
    try {
      await page.locator("#send").tap();
      await expect(form).toHaveAttribute("aria-busy", "true");
      await expect(camera).toBeDisabled();
      expect(await camera.boundingBox()).toEqual(cameraBox);
      await expect(input).toBeVisible();
      await expect(input).toBeFocused();
      await input.tap();
      await expect(input).toBeFocused();
      await expect(input).toBeEditable();
      await page.keyboard.insertText("下一条");
      await expect(input).toHaveValue("下一条");
      await expect(form).toHaveAttribute("data-can-send", "false");
    } finally { release(); }
    await expect(form).toHaveAttribute("aria-busy", "false");
    await expect(camera).toBeEnabled();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("下一条");
    await expect(page.locator("#send")).toBeEnabled();
    expect((await control(request, "commands")).commands).toHaveLength(1);
  });
});

test("mobile camera stays aligned beside Add while drafting and sending", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setup(page, request);
  await expect(page.locator("#camera-capture")).toHaveCount(0);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const camera = page.locator("#camera-capture");
    await expect(camera).toBeVisible();
    await expect(page.locator("#send")).toHaveCount(0);
    const input = page.locator('input[type="file"][aria-label="Capture photo"]');
    await expect(input).toHaveAttribute("accept", "image/*");
    await expect(input).toHaveAttribute("capture", "environment");
    await expect.poll(() => page.locator("#message-form").evaluate(form => form.scrollWidth <= form.clientWidth)).toBe(true);

    const [plus, photo, queue] = await page.locator(".composer-controls :is(.icon-plus, .icon-camera, .icon-queue)")
      .evaluateAll(icons => icons.map(icon => icon.getBoundingClientRect()));
    expect(plus.right).toBeLessThan(photo.left);
    expect(photo.right).toBeLessThan(queue.left);
    expect(plus.y + plus.height / 2).toBe(photo.y + photo.height / 2);
    expect(photo.y + photo.height / 2).toBe(queue.y + queue.height / 2);
    expect(photo.x + photo.width / 2 - plus.x - plus.width / 2).toBe(queue.x - photo.x);
    const cameraBox = await camera.boundingBox();
    await page.locator("#message").fill("hello");
    await expect(page.locator("#send")).toBeVisible();
    expect(await camera.boundingBox()).toEqual(cameraBox);
    await page.locator("#message").fill("");
    await expect(camera).toBeVisible();
  }

  // Capturing a photo attaches a thumbnail and reveals Send.
  const buffer = await png(page);
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#camera-capture").click();
  await (await chooser).setFiles({ name: "camera.png", mimeType: "image/png", buffer });
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
  await expect(page.locator("#send")).toBeVisible();
  await expect(page.locator("#camera-capture")).toBeVisible();

  // Stop stays on the right without overflow at 320px.
  await page.locator("#message-rich").press("Backspace");
  await expect(page.locator("#camera-capture")).toBeVisible();
  await control(request, "session", { id: PAYMENTS, patch: { activity: "running" } });
  await expect(page.locator("#interrupt")).toBeVisible();
  await expect(page.locator("#camera-capture")).toBeVisible();
  const fit = await page.locator("#message-form").evaluate(form => {
    const stop = form.querySelector("#interrupt")?.getBoundingClientRect();
    const cam = form.querySelector("#camera-capture")?.getBoundingClientRect();
    return Boolean(stop && cam && form.scrollWidth <= form.clientWidth && cam.right <= stop.left);
  });
  expect(fit).toBe(true);
});
