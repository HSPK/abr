import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { CONTROL_URL, TEST_TOKEN, PAYMENTS, DOCS } from "./fixtures.mjs";
import { imageToken } from "../../extensions/copilot/message-images.mjs";

async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok()).toBe(true);
  return response.json();
}
async function login(page, request) {
  await control(request, "reset");
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
}
async function choose(page, count = 1) {
  const image = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement("canvas"); canvas.width = 320; canvas.height = 160;
    const context = canvas.getContext("2d");
    context.fillStyle = "#b34827"; context.fillRect(0, 0, 320, 160);
    context.fillStyle = "#fff"; context.font = "24px sans-serif"; context.fillText("Image fixture", 24, 90);
    return canvas.toDataURL("image/png").split(",")[1];
  }), "base64");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add images", exact: true }).click();
  await (await chooser).setFiles({ name: "picture.png", mimeType: "image/png", buffer: image });
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(count);
  await expect(page.locator("#message-rich [data-preparing]")).toHaveCount(0);
}
async function paintedCaret(page) {
  const png = await page.locator("#message-rich").screenshot({ caret: "initial", scale: "css" });
  return page.locator("#message-rich").evaluate(async (editor, data) => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), character => character.charCodeAt(0))],
      { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    image.close();
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let left = Infinity, top = Infinity, bottom = -1;
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      const offset = (y * canvas.width + x) * 4;
      if (pixels[offset] > 200 && pixels[offset + 1] < 80 && pixels[offset + 2] > 200) {
        left = Math.min(left, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
      }
    }
    const icon = editor.querySelector(".rich-image:last-of-type img").getBoundingClientRect();
    return { gap: left - (icon.right - editor.getBoundingClientRect().left), top, height: bottom - top + 1 };
  }, png.toString("base64"));
}

for (const width of [1440, 390, 320]) test(`native caret keeps its image boundary after deleting and retyping text at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message-rich").evaluate(editor => {
    editor.style.caretColor = "#ff00ff";
    editor.style.setProperty("caret-animation", "manual");
  });
  await page.locator("#message").focus();
  await choose(page);
  const editor = page.locator("#message-rich");
  await expect(editor).toHaveCSS("caret-animation", "manual");
  const name = await editor.locator(".rich-image").getAttribute("data-image-name");
  for (const text of ["abc", "中文", "x"]) {
    await page.keyboard.insertText(text);
    for (const character of text) await editor.press("ArrowLeft");
    const before = await paintedCaret(page);
    await editor.press("End");
    for (const character of text) await editor.press("Backspace");
    const after = await paintedCaret(page);
    expect(after.height).toBeGreaterThan(0);
    expect(Number.isFinite(after.gap)).toBe(true);
    expect(Math.abs(after.gap - 4)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.gap - before.gap)).toBeLessThanOrEqual(1);
    await expect(page.locator("#message")).toHaveValue(imageToken(name));
    await expect(editor.locator(".rich-image")).toHaveCount(1);
  }
  await editor.screenshot({ path: info.outputPath("caret-after-backspace.png"), caret: "initial" });
  await editor.press("Backspace");
  await expect(page.locator("#message")).toBeFocused();
  await expect(page.locator("#message")).toHaveValue("");
  expect((await control(request, "commands")).commands).toEqual([]);
});

test("inline image typing and multiline growth skip measurement copies before the next frame", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").focus();
  await choose(page);
  const editor = page.locator("#message-rich");
  const result = await editor.evaluate(async el => {
    const frame = () => new Promise(requestAnimationFrame);
    await document.fonts.ready;
    await frame();
    await frame();
    const height = el.clientHeight;
    let copies = 0;
    const observer = new MutationObserver(records => { for (const record of records) copies += record.addedNodes.length; });
    observer.observe(document.querySelector(".rich-message-measure"), { childList: true });
    for (const ch of "draft") {
      document.execCommand("insertText", false, ch);
      await frame();
    }
    document.execCommand("insertText", false, "\nsecond line");
    await Promise.resolve();
    const expanded = el.clientHeight;
    for (const record of observer.takeRecords()) copies += record.addedNodes.length;
    observer.disconnect();
    return { height, expanded, copies };
  });
  await expect(page.locator("#message")).toHaveValue(/draft\nsecond line$/);
  expect(result.copies).toBe(0);
  expect(result.expanded).toBeGreaterThan(result.height);
  await expect(editor.locator(".rich-image")).toHaveCount(1);
});

test("long rich drafts capture image boundaries and backward selections without cloning the prefix", async ({ page, request }) => {
  await login(page, request);
  const input = page.locator("#message"), editor = page.locator("#message-rich");
  const before = "long draft ".repeat(2000) + "中";
  await input.fill(before + "😀after");
  await input.evaluate((input, at) => input.setSelectionRange(at, at), before.length);
  await choose(page);
  await editor.focus();
  const afterImage = before.length + imageToken(await editor.locator(".rich-image").getAttribute("data-image-name")).length;
  const captured = await editor.evaluate(editor => {
    const input = document.querySelector("#message"), image = editor.querySelector(".rich-image");
    const index = [...editor.childNodes].indexOf(image);
    const select = (anchor, start, focus, end) => {
      getSelection().setBaseAndExtent(anchor, start, focus, end);
      document.dispatchEvent(new Event("selectionchange"));
      return [input.selectionStart, input.selectionEnd];
    };
    const original = Range.prototype.cloneContents;
    let clones = 0;
    Range.prototype.cloneContents = function () { clones++; return original.call(this); };
    try {
      const boundaries = select(editor, index, editor, index + 1);
      const caret = select(editor, index + 1, editor, index + 1);
      const backward = select(image.nextSibling, 2, image.previousSibling, image.previousSibling.length - 1);
      return { boundaries, caret, backward, clones };
    } finally { Range.prototype.cloneContents = original; }
  });
  expect(captured).toEqual({ boundaries: [before.length, afterImage], caret: [afterImage, afterImage],
    backward: [before.length - 1, afterImage + 2], clones: 0 });
});

test("native filler breaks stay out of drafts while authored line breaks and pasted whitespace survive editing", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").focus();
  await choose(page);
  const editor = page.locator("#message-rich");
  const name = await editor.locator(".rich-image").getAttribute("data-image-name"), token = imageToken(name);
  await editor.press("Shift+Enter");
  await page.keyboard.insertText("line");
  await expect(page.locator("#message")).toHaveValue(`${token}\nline`);
  for (let index = 0; index < 4; index++) await editor.press("Backspace");
  await expect(page.locator("#message")).toHaveValue(`${token}\n`);
  await editor.press("Backspace");
  await expect(page.locator("#message")).toHaveValue(token);
  const pasted = "  text\n\n\u200b";
  await editor.evaluate((editor, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, pasted);
  await expect(page.locator("#message")).toHaveValue(token + pasted);
  await editor.press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const command = (await control(request, "commands")).commands[0];
  expect(command.text).toBe(token + pasted);
  expect(command.attachments).toHaveLength(1);
});

test("native undo and redo preserve text next to an image", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").focus();
  await choose(page);
  const editor = page.locator("#message-rich");
  const token = imageToken(await editor.locator(".rich-image").getAttribute("data-image-name"));
  await page.keyboard.insertText("text");
  await expect(page.locator("#message")).toHaveValue(`${token}text`);
  await editor.press("Control+z");
  await expect(page.locator("#message")).toHaveValue(token);
  await editor.press("Control+Shift+z");
  await expect(page.locator("#message")).toHaveValue(`${token}text`);
  await page.keyboard.insertText(" after redo");
  await expect(page.locator("#message")).toHaveValue(`${token}text after redo`);
  expect((await control(request, "commands")).commands).toEqual([]);
});

for (const width of [1440, 390]) test(`text and images retain their order through send and native reload at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  await page.locator("#message").fill("BeforeAfter");
  await page.locator("#message").evaluate(input => input.setSelectionRange(6, 6));
  await choose(page);
  const previewSize = await page.locator("#message-rich .rich-image").evaluate(image => {
    const box = image.getBoundingClientRect();
    return { width: box.width, height: box.height, lineHeight: Number.parseFloat(getComputedStyle(image.parentElement).lineHeight) };
  });
  expect(previewSize.height).toBeLessThanOrEqual(previewSize.lineHeight * 1.25);
  expect(previewSize.width).toBeLessThanOrEqual(previewSize.lineHeight * 1.5);
  const alignment = await page.locator("#message-rich").evaluate(editor => {
    const text = [...editor.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent);
    const range = document.createRange(); range.selectNodeContents(text);
    const textBox = range.getBoundingClientRect(), icon = editor.querySelector(".rich-image").getBoundingClientRect();
    return Math.abs(icon.top + icon.height / 2 - textBox.top - textBox.height / 2);
  });
  expect(alignment).toBeLessThanOrEqual(2);
  const thumbnail = page.locator("#message-rich .rich-image img");
  await expect(thumbnail).toHaveJSProperty("naturalWidth", 128);
  await expect(thumbnail).toHaveJSProperty("naturalHeight", 64);
  await expect(thumbnail).toHaveCSS("object-fit", "cover");
  await expect(thumbnail).toHaveCSS("width", "24px");
  await expect(thumbnail).toHaveCSS("height", "24px");
  const caret = await page.locator("#message").evaluate(input => [input.selectionStart, input.selectionEnd]);
  const height = (await page.locator("#message-rich").boundingBox()).height;
  if (width > 500) await page.locator(".rich-image").hover();
  else await page.locator(".rich-image").click();
  await expect(page.getByRole("tooltip", { name: "Image preview" })).toBeVisible();
  await expect(page.locator(".draft-image-preview img")).toHaveJSProperty("naturalWidth", 320);
  expect((await page.locator("#message-rich").boundingBox()).height).toBe(height);
  if (width > 500) expect(await page.locator("#message").evaluate(input => [input.selectionStart, input.selectionEnd])).toEqual(caret);
  await page.screenshot({ path: info.outputPath("image-icon-preview.png"), animations: "disabled" });
  await expect(page.locator("#message-rich")).toContainText("Before");
  await page.locator("#message-rich").press("Control+End");
  await page.keyboard.insertText(" ending");
  await expect(page.locator("#message-rich")).toContainText("After ending");
  await page.locator("#message-rich").press("Shift+Enter");
  await page.keyboard.insertText("line2");
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.drafts.find(item => item.id.endsWith(":payments"))?.text)).toBe("BeforeAfter ending\nline2");
  expect(await page.evaluate(() => JSON.stringify(sessionStorage).includes("abr-image:"))).toBe(false);
  await page.screenshot({ path: info.outputPath("mixed-composer.png"), animations: "disabled" });
  await page.locator("#message-rich").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const command = (await control(request, "commands")).commands[0];
  const attachment = command.attachments[0];
  expect(command.text).toBe(`Before${imageToken(attachment.name)}After ending\nline2`);
  await expect(page.locator("#message")).toBeFocused();
  const outgoing = page.locator(`[data-entry-key="outgoing:${command.id}"]`);
  await expect(outgoing.locator(".message-picture img")).toBeVisible();
  await control(request, "events", { type: "user.message", data: {
    content: command.text, messageId: `native-${command.id}`, attachments: [{ type: "blob", mimeType: attachment.mimeType,
      displayName: attachment.name, data: attachment.data }],
  } });
  await expect(outgoing).toHaveCount(0);
  const native = page.locator(".event.user").filter({ hasText: "Before" });
  await expect(native.locator(".message-picture img")).toBeVisible();
  await expect(native.locator(".event-content")).toHaveText(["Before", "After ending\nline2"]);
  await page.reload();
  await expect(native.locator(".message-picture img")).toBeVisible();
  await expect(native.locator(".message-picture img")).toHaveJSProperty("naturalWidth", 320);
  await page.screenshot({ path: info.outputPath("native-image-message.png"), animations: "disabled" });
});

test("inserting another image before the first preserves visual attachment order and IME safety", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").fill("Between");
  await choose(page);
  await page.locator("#message-rich").press("Control+Home");
  await choose(page, 2);
  const names = await page.locator("#message-rich .rich-image").evaluateAll(images => images.map(image => image.dataset.imageName));
  await page.locator("#message-rich").dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  await page.locator("#message-rich").dispatchEvent("keydown", { key: "Enter", isComposing: true });
  expect((await control(request, "commands")).commands).toHaveLength(0);
  await page.locator("#message-rich").press("Enter");
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const command = (await control(request, "commands")).commands[0];
  expect(command.attachments.map(image => image.name)).toEqual(names);
  expect(command.text).toBe(`${imageToken(names[0])}Between${imageToken(names[1])}`);
});

for (const width of [1440, 390, 320]) test(`image-only and Chinese drafts keep text metrics and caret placement at ${width}px`, async ({ page, request }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page, request);
  const metrics = element => {
    const style = getComputedStyle(element);
    return { font: style.fontFamily, size: style.fontSize, line: style.lineHeight,
      top: style.paddingTop, bottom: style.paddingBottom };
  };
  const plain = await page.locator("#message").evaluate(metrics);
  const start = (await page.locator("#message").boundingBox()).x;
  await page.locator("#message").focus();
  await choose(page);
  await expect(page.locator("#message-rich")).toBeFocused();
  expect(await page.locator("#message-rich").evaluate(metrics)).toEqual(plain);
  expect((await page.locator("#message-rich .rich-image-frame").boundingBox()).x).toBeCloseTo(start, 1);
  await page.keyboard.insertText("有一个布局的问题");
  const name = await page.locator("#message-rich .rich-image").getAttribute("data-image-name");
  await expect(page.locator("#message")).toHaveValue(`${imageToken(name)}有一个布局的问题`);
  const geometry = await page.locator("#message-rich").evaluate(editor => {
    const text = [...editor.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent);
    const range = document.createRange(); range.selectNodeContents(text);
    const box = range.getBoundingClientRect(), chip = editor.querySelector(".rich-image-frame").getBoundingClientRect();
    const slot = editor.querySelector(".rich-image").getBoundingClientRect();
    const selection = getSelection().getRangeAt(0), caret = selection.getBoundingClientRect();
    return { center: Math.abs(slot.top + slot.height / 2 - box.top - box.height / 2), lift: slot.top - chip.top,
      height: caret.height, textHeight: box.height, caret: caret.left, end: box.right, gap: box.left - chip.right };
  });
  expect(geometry.center).toBeLessThanOrEqual(1);
  expect(geometry.lift).toBeCloseTo(1.5, 1);
  expect(geometry.gap).toBeCloseTo(4, 0);
  expect(Math.abs(geometry.height - geometry.textHeight)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.caret - geometry.end)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("chinese-image-caret.png"), animations: "disabled" });
  await page.locator("#message-rich").press("Control+Home");
  await page.keyboard.insertText("前");
  await expect(page.locator("#message")).toHaveValue(`前${imageToken(name)}有一个布局的问题`);
  await expect(page.locator("#message-rich .rich-image")).toHaveCSS("padding-inline-start", "4px");
  await page.locator("#message-rich").press("ArrowRight");
  await page.keyboard.insertText("后");
  await expect(page.locator("#message")).toHaveValue(`前${imageToken(name)}后有一个布局的问题`);
});

test("rich image drafts stay session-bound and deleting an image preserves surrounding text", async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").fill("LeftRight");
  await page.locator("#message").evaluate(input => input.setSelectionRange(4, 4));
  await choose(page);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await expect(page.locator("#message")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("");
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(1);
  await page.locator("#message-rich .rich-image").focus();
  await page.keyboard.press("Backspace");
  await expect(page.locator("#message")).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("LeftRight");
});

for (const mode of ["Backspace", "Delete", "selection", "beforeinput"]) test(`atomic image deletion with ${mode} keeps surrounding text`, async ({ page, request }) => {
  await login(page, request);
  await page.locator("#message").fill("LeftRight");
  await page.locator("#message").evaluate(input => input.setSelectionRange(4, 4));
  await choose(page);
  const length = await page.locator("#message").evaluate(input => input.value.length - 9);
  await page.locator("#message").evaluate((input, { mode, length }) => {
    input.focus();
    input.setSelectionRange(mode === "Delete" || mode === "selection" ? 4 : 4 + length,
      mode === "Delete" ? 4 : 4 + length);
  }, { mode, length });
  if (mode === "beforeinput") await page.locator("#message-rich").evaluate(editor =>
    editor.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true })));
  else await page.keyboard.press(mode === "selection" ? "Backspace" : mode);
  await expect(page.locator("#message-rich .rich-image")).toHaveCount(0);
  await expect(page.locator(".draft-image-preview")).toHaveCount(0);
  await expect(page.locator("#message")).toHaveValue("LeftRight");
  await expect(page.locator("#message")).toBeFocused();
});
