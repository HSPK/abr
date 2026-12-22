import { test, expect } from "@playwright/test";
import { expandSessionProjects } from "./fixtures.mjs";
import { dirname, join } from "node:path";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { CONTROL_URL, TEST_TOKEN, MACHINE, PAYMENTS } from "./fixtures.mjs";
import { expectDividerCentered, newMachineTab, openMachine, openSidebar } from "./panels.mjs";

async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.locator("#message").fill("Preserved during file browsing");
  await openMachine(page, MACHINE);
  await newMachineTab(page, "files");
  await expect(page.getByRole("treeitem", { name: "src", exact: true })).toBeVisible();
}
async function openSessionFiles(page) {
  await openSidebar(page);
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${PAYMENTS}"]`).click();
  await page.getByRole("button", { name: "Choose session panel", exact: true }).click();
  await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  const files = page.getByRole("region", { name: "Session files", exact: true });
  await expect(files).toBeVisible();
  return files;
}
test.beforeEach(async ({ request }) => {
  const response = await request.post(`${CONTROL_URL}/reset`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data: {} });
  expect(response.ok()).toBe(true);
});
test("file and folder menus copy the clicked item's paths and name without download support", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route("**/api/machines/*/workspace", async route => {
    if (route.request().postDataJSON().operation !== "file-capabilities") return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), fileServing: false } });
  });
  await login(page);
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  const address = page.getByRole("textbox", { name: "Workspace folder" }), root = await address.inputValue();
  await tree.getByRole("treeitem", { name: "README.txt", exact: true }).click();
  await expect(address).toHaveValue(`${root}/README.txt`);
  await tree.getByRole("treeitem", { name: "src", exact: true }).click();
  await expect(address).toHaveValue(`${root}/src`);
  for (const [row, action, expected] of [
    ["nested", "Copy path", `${root}/src/nested`], ["note.txt", "Copy name", "note.txt"],
    ["note.txt", "Copy relative path", "src/note.txt"],
  ]) {
    await tree.getByRole("treeitem", { name: row, exact: true }).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Download", exact: true })).toHaveCount(0);
    await page.getByRole("menuitem", { name: action, exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
    await expect(page.getByRole("menu")).toBeHidden();
  }
  await expect(page.getByLabel("File source", { exact: true })).toContainText("Machine workspace fixture");
});

test("one left click dismisses the file menu and activates the same or another row", async ({ page }) => {
  await login(page);
  const folder = page.getByRole("treeitem", { name: "src", exact: true });
  const file = page.getByRole("treeitem", { name: "note.txt", exact: true });
  const menu = page.getByRole("menu", { name: "Folder actions" });
  await folder.click({ button: "right" });
  await expect(menu).toBeVisible();
  await folder.click({ position: { x: 8, y: 12 } });
  await expect(menu).toBeHidden();
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  await folder.click({ button: "right" });
  await expect(menu).toBeVisible();
  await file.click({ position: { x: 8, y: 12 } });
  await expect(menu).toBeHidden();
  await expect(page.getByLabel("File source", { exact: true })).toContainText("Nested file preview");
});

test("right-click downloads the original multi-chunk file without changing the open preview", async ({ page, request }) => {
  await login(page);
  const root = await page.getByRole("textbox", { name: "Workspace folder" }).inputValue();
  await page.getByRole("treeitem", { name: "README.txt", exact: true }).click();
  await page.getByRole("treeitem", { name: "reports", exact: true }).click();
  await page.getByRole("treeitem", { name: "large.html", exact: true }).click({ button: "right" });
  const pending = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Download", exact: true }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("large.html");
  const bytes = await readFile(await download.path());
  expect(bytes.equals(await readFile(join(root, "reports", "large.html")))).toBe(true);
  await expect(page.getByLabel("File source", { exact: true })).toContainText("Machine workspace fixture");
  expect((await request.get(download.url())).status()).toBe(401);
  const stale = new URL(download.url()); stale.searchParams.set("revision", "outdated");
  expect((await page.request.get(stale.href)).status()).toBe(409);
});
for (const width of [1440, 390]) test(`standalone PNG previews exceed the embedded asset limit at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const root = await page.getByRole("textbox", { name: "Workspace folder" }).inputValue();
  const path = join(root, "assets", "learning-all.png");
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 960; canvas.height = 768;
    const context = canvas.getContext("2d"), pixels = context.createImageData(canvas.width, canvas.height);
    for (let offset = 0; offset < pixels.data.length; offset += 65536)
      crypto.getRandomValues(pixels.data.subarray(offset, offset + 65536));
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL().split(",")[1];
  });
  await writeFile(path, Buffer.from(png, "base64"));
  try {
    await page.getByRole("treeitem", { name: "assets", exact: true }).click();
    await page.getByRole("treeitem", { name: "learning-all.png", exact: true }).click();
    const image = page.frameLocator(".file-html-preview:visible").getByRole("img", { name: "Image preview" });
    await expect.poll(() => image.evaluate(img => img.naturalWidth)).toBe(960);
    await expect(image).toBeInViewport();
    expect(await image.evaluate(img => img.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await expect(page.locator(".file-document > .file-pane-note")).toHaveCount(0);
  } finally { await unlink(path); }
});

test("an invalid image clears the previous preview and explains the decode failure", async ({ page }) => {
  await login(page);
  const root = await page.getByRole("textbox", { name: "Workspace folder" }).inputValue();
  const path = join(root, "assets", "broken.png");
  await writeFile(path, "not a PNG");
  try {
    await page.getByRole("treeitem", { name: "assets", exact: true }).click();
    await page.getByRole("treeitem", { name: "logo.svg", exact: true }).click();
    const image = page.frameLocator(".file-html-preview:visible").locator("img");
    await expect.poll(() => image.evaluate(img => img.naturalWidth)).toBe(20);
    const back = page.getByRole("button", { name: "Back to files", exact: true });
    if (await back.isVisible()) await back.click();
    await page.getByRole("treeitem", { name: "broken.png", exact: true }).click();
    await expect(page.locator(".file-document > .file-pane-note")).toContainText("could not be decoded");
    await expect(image).toHaveCount(0);
  } finally { await unlink(path); }
});

for (const width of [1440, 390]) test(`video preview plays and seeks inside the file browser at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  await page.getByRole("treeitem", { name: "assets", exact: true }).click();
  await page.getByRole("treeitem", { name: "preview.webm", exact: true }).click();
  const player = page.getByLabel("Video preview", { exact: true });
  await expect(player).toBeInViewport();
  await expect.poll(() => player.evaluate(video => video.duration)).toBe(3);
  expect(await player.evaluate(video => [video.controls, video.playsInline, video.paused])).toEqual([true, true, true]);
  await player.evaluate(async video => { video.muted = true; video.currentTime = 1.5; await video.play(); });
  await expect.poll(() => player.evaluate(video => video.currentTime)).toBeGreaterThan(1.6);
  if (width === 1440) {
    const url = await player.evaluate(video => video.currentSrc);
    const clip = await readFile(new URL("./fixtures/preview.webm", import.meta.url));
    const range = r => page.request.get(url, { headers: { Range: r } });
    for (const [header, start, end] of [["bytes=7-12", 7, 13], ["bytes=-8", clip.length - 8, clip.length], ["bytes=22-", 22, clip.length]]) {
      const result = await range(header);
      expect(result.status()).toBe(206);
      expect(result.headers()["content-type"]).toBe("video/webm");
      expect(result.headers()["content-range"]).toBe(`bytes ${start}-${end - 1}/${clip.length}`);
      expect((await result.body()).equals(clip.subarray(start, end))).toBe(true);
    }
    const invalid = await range(`bytes=${clip.length}-`);
    expect(invalid.status()).toBe(416);
    expect(invalid.headers()["content-range"]).toBe(`bytes */${clip.length}`);
    expect((await request.get(url)).status()).toBe(401);
    const stale = new URL(url); stale.searchParams.set("revision", "outdated");
    expect((await page.request.get(stale.href)).status()).toBe(409);
    const nonVideo = new URL(url); nonVideo.searchParams.set("path", "/example.html");
    expect((await page.request.get(nonVideo.href)).status()).toBe(415);
  } else await page.getByRole("button", { name: "Back to files", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.txt", exact: true }).click();
  await expect(player).toHaveCount(0);
  await expect(page.getByLabel("File source", { exact: true })).toContainText("Machine workspace fixture");
});
test("file rows switch hover backgrounds immediately during a fast sweep", async ({ page }) => {
  await login(page);
  let radius;
  for (const name of ["src", "README.md", "README.txt", "src"]) {
    const row = page.getByRole("treeitem", { name, exact: true });
    await row.hover();
    const feedback = await row.evaluate(element => ({
      hovered: element.matches(":hover"), background: getComputedStyle(element).backgroundColor,
      radius: getComputedStyle(element).borderRadius, animations: element.getAnimations().length,
    }));
    expect(feedback.hovered).toBe(true);
    expect(feedback.background).not.toBe("rgba(0, 0, 0, 0)");
    radius ??= feedback.radius;
    expect(feedback.radius).toBe(radius);
    expect(feedback.animations).toBe(0);
  }
  await page.getByRole("treeitem", { name: "src", exact: true }).click({ button: "right" });
  const item = page.getByRole("menuitem", { name: "Set as top-level folder", exact: true });
  await item.hover();
  await expect(item).toHaveCSS("border-radius", radius);
  expect(await item.evaluate(element => element.getAnimations().length)).toBe(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tree", { name: "Files", exact: true })).toBeFocused();
});
test("source preview highlights TypeScript syntax", async ({ page }) => {
  await login(page);
  await page.getByRole("treeitem", { name: "src", exact: true }).click();
  await page.getByRole("treeitem", { name: "search.ts", exact: true }).click();
  await expect(page.locator(".cm-content .tok-keyword").filter({ hasText: "export" })).toBeVisible();
  await expect(page.locator(".cm-content .tok-string").filter({ hasText: "syntax-highlight" })).toBeVisible();
  await page.getByLabel("File source").click();
  await page.keyboard.press("Home");
  await page.keyboard.down("Shift");
  for (let index = 0; index < 6; index++) await page.keyboard.press("ArrowRight");
  await page.keyboard.up("Shift");
  await expect.poll(() => page.evaluate(() => getSelection()?.toString().length)).toBe(6);
});

for (const width of [1440, 390, 320]) test(`double-click selection and editor-local find at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  let reads = 0;
  await page.route("**/workspace", route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "file-document" || !query.path.endsWith("/README.txt")) return route.continue();
    reads++;
    const content = "first shared_token\nsecond shared_token\nlast SHARED_TOKEN longer_shared_token";
    return route.fulfill({ json: { operation: "file-document", path: query.path, content, size: content.length, binary: false, truncated: false } });
  });
  const row = page.getByRole("treeitem", { name: "README.txt", exact: true });
  if (width > 800) await row.dblclick(); else await row.click();
  const source = page.getByRole("textbox", { name: "File source" });
  const word = source.locator(".cm-line").first();
  await expect(word).toHaveText("first shared_token");
  await word.dblclick({ position: { x: 70, y: 8 } });
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("shared_token");
  await expect(source.locator(".cm-selectionMatch").first()).toBeVisible();
  await source.press("Control+f");
  const find = page.getByRole("search", { name: "Find in file" }), input = find.getByRole("textbox");
  await expect(input).toBeFocused();
  if (width < 820) await expect(input).toHaveCSS("font-size", "16px");
  await expect(input).toHaveValue("shared_token");
  await expect(find.locator("output")).toHaveText("1 / 4");
  await find.getByRole("button", { name: "Match whole word" }).click();
  await find.getByRole("button", { name: "Match case" }).click();
  await expect(find.locator("output")).toHaveText("1 / 2");
  await input.press("Enter");
  await expect(find.locator("output")).toHaveText("2 / 2");
  await input.press("Shift+Enter");
  await expect(find.locator("output")).toHaveText("1 / 2");
  await find.getByRole("button", { name: "Use regular expression" }).click();
  await input.fill("[");
  await expect(find.locator("output")).toHaveText("Invalid regex");
  await input.fill("not_here");
  await expect(find.locator("output")).toHaveText("No results");
  await input.fill("shared_\\w+");
  await expect(find.locator("output")).toHaveText("1 / 2");
  await expect(source.locator(".cm-searchMatch-selected")).toBeVisible();
  const match = await source.locator(".cm-searchMatch-selected").boundingBox();
  const panel = await find.boundingBox();
  expect(match.y).toBeGreaterThanOrEqual(panel.y + panel.height);
  await page.screenshot({ path: info.outputPath("find-in-file.png"), animations: "disabled" });
  await input.press("Escape");
  await expect(find).toHaveCount(0);
  await expect(source).toBeFocused();
  expect(reads).toBe(1);
});

test("automatic file refresh keeps rendered content and display mode during a read and failure", async ({ page }) => {
  await page.clock.install();
  await login(page);
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await page.getByRole("button", { name: "Source", exact: true }).click();
  const source = page.getByLabel("File source", { exact: true });
  await expect(source).toContainText("Preview guide");
  let release, started = false;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.directory || !["file-document", "file-stat"].includes(query.operation)) return route.continue();
    started = true;
    await held;
    await route.fulfill({ status: 503, json: { error: "Read temporarily unavailable" } });
  });
  try {
    await expect(page.getByRole("button", { name: "Reload file", exact: true })).toHaveCount(0);
    await page.clock.fastForward(15100);
    await expect.poll(() => started).toBe(true);
    await expect(page.locator(".file-document")).toHaveAttribute("data-loading", "false");
    await expect(source).toContainText("Preview guide");
    release();
    await expect(source).toContainText("Preview guide");
    await expect(page.locator(".file-view-switch")).toHaveAccessibleDescription("Current view: Source");
    await expect(page.locator(".machine-files").getByRole("alert")).toBeVisible();
    await page.unroute("**/workspace");
    await page.clock.fastForward(30100);
    await expect(page.locator(".machine-files").getByRole("alert")).toHaveCount(0);
    await expect(source).toContainText("Preview guide");
  } finally { release(); }
});

test("automatic file refresh preserves source selection and scrolling and pauses in hidden tabs", async ({ page }) => {
  await page.clock.install();
  await login(page);
  let revision = 0, reads = 0, checks = 0;
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "file-stat" && query.path.endsWith("/README.txt")) {
      checks++;
      return route.fulfill({ json: { operation: "file-stat", path: query.path, revision: String(revision) } });
    }
    if (query.operation !== "file-document" || !query.path.endsWith("/README.txt")) return route.continue();
    reads++;
    const content = Array.from({ length: 200 }, (_, index) => `line ${String(index).padStart(3, "0")} version ${revision}`).join("\n");
    return route.fulfill({ json: { operation: "file-document", path: query.path, content, size: content.length, binary: false, truncated: false, revision: String(revision) } });
  });
  await page.getByRole("treeitem", { name: "README.txt", exact: true }).click();
  const source = page.getByLabel("File source", { exact: true }), scroller = page.locator(".cm-scroller");
  await expect(source).toContainText("version 0");
  await source.press("Control+Home");
  await source.press("Shift+ArrowRight");
  await source.press("Shift+ArrowRight");
  const selected = await page.evaluate(() => getSelection()?.toString());
  expect(selected).toBe("li");
  await scroller.evaluate(element => { element.scrollTop = 500; });
  const top = await scroller.evaluate(element => element.scrollTop);
  await page.clock.fastForward(3100);
  expect(checks).toBe(0);
  await page.clock.fastForward(12100);
  await expect.poll(() => checks).toBe(1);
  expect(reads).toBe(1);
  expect(await page.evaluate(() => getSelection()?.toString())).toBe(selected);
  expect(await scroller.evaluate(element => element.scrollTop)).toBe(top);
  revision++;
  await page.clock.fastForward(30100);
  await expect(source).toContainText("version 1");
  expect(await page.evaluate(() => getSelection()?.toString())).toBe(selected);
  expect(await scroller.evaluate(element => element.scrollTop)).toBe(top);
  await page.getByRole("tab", { name: "Overview", exact: true }).click();
  const before = [reads, checks];
  await page.clock.fastForward(61100);
  expect([reads, checks]).toEqual(before);
  revision++;
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(source).toContainText("version 2");
});

for (const width of [1440, 390]) test(`Markdown automatically refreshes without preview noise or scroll bounce at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.clock.install();
  await login(page);
  let revision = 0, remoteRequests = 0;
  await page.route("https://example.invalid/**", route => { remoteRequests++; return route.abort(); });
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "file-document" || !query.path.endsWith("/README.md")) return route.continue();
    const content = `# Markdown version ${revision}\n\n![Remote](https://example.invalid/blocked.png)\n\n${"Preview paragraph.\n\n".repeat(100)}`;
    return route.fulfill({ json: { operation: "file-document", path: query.path, content, size: content.length, binary: false, truncated: false } });
  });
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  const preview = page.frameLocator(".file-html-preview:visible"), footer = page.locator(".file-document-footer:visible");
  await expect(preview.getByRole("heading", { name: "Markdown version 0" })).toBeVisible();
  await expect(page.locator(".file-document > .file-pane-note")).toHaveCount(0);
  await expect(footer).not.toContainText(/Read-only|Static preview/);
  await expect(footer).toContainText("Markdown");
  await expect(footer).toContainText("lines");
  await expect(footer.getByRole("button", { name: "Diff", exact: true })).toHaveCount(0);
  await expect(footer.getByRole("button", { name: "Reload file", exact: true })).toHaveCount(0);
  await expect(preview.locator("html")).toHaveCSS("overscroll-behavior", "none");
  await expect(preview.locator("body")).toHaveCSS("overscroll-behavior", "none");
  await preview.locator("body").evaluate(() => window.scrollTo(0, 400));
  revision++;
  await page.clock.fastForward(15100);
  await expect(preview.getByRole("heading", { name: "Markdown version 1" })).toHaveCount(1);
  await expect.poll(() => preview.locator("body").evaluate(() => window.scrollY)).toBe(400);
  await preview.locator("body").evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const scroll = await preview.locator("body").evaluate(() => window.scrollY);
  const outer = await page.evaluate(() => window.scrollY);
  await page.locator(".file-html-preview:visible").hover();
  await page.mouse.wheel(0, 1000);
  await expect.poll(() => preview.locator("body").evaluate(() => window.scrollY)).toBe(scroll);
  expect(await page.evaluate(() => window.scrollY)).toBe(outer);
  expect(remoteRequests).toBe(0);
  await page.screenshot({ path: info.outputPath("clean-markdown-preview.png"), animations: "disabled" });
});

test("after narrowing a Markdown preview, wheel gestures over wide code still scroll the document", async ({ page }) => {
  await login(page);
  const content = `# Guide\n\n\`\`\`\n${"long_code_line ".repeat(80)}\n\`\`\`\n\n${"More text.\n\n".repeat(100)}`;
  await page.route("**/workspace", route => {
    const q = route.request().postDataJSON();
    return q.operation === "file-document" && q.path.endsWith("/README.md")
      ? route.fulfill({ json: { operation: q.operation, path: q.path, content, size: content.length, binary: false, truncated: false } })
      : route.continue();
  });
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  const iframe = page.locator(".file-html-preview:visible"), block = iframe.contentFrame().locator("pre");
  await expect(block).toBeVisible();
  const before = (await iframe.boundingBox()).width;
  const grip = await page.getByRole("separator", { name: "Resize file tree" }).boundingBox();
  const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 80, y); await page.mouse.up();
  await expect.poll(async () => (await iframe.boundingBox()).width).toBeLessThan(before);
  await block.hover();
  await page.mouse.wheel(150, 0);
  await expect.poll(() => block.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await page.mouse.wheel(0, 250);
  await expect.poll(() => block.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("switching files immediately identifies the target while retaining the previous source", async ({ page }) => {
  await login(page);
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await page.getByRole("button", { name: "Source", exact: true }).click();
  const source = page.getByLabel("File source", { exact: true });
  await expect(source).toContainText("Preview guide");
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "file-document" || !query.path.endsWith("/README.txt")) return route.continue();
    await held;
    return route.continue();
  });
  try {
    await page.getByRole("treeitem", { name: "README.txt", exact: true }).click();
    await expect(page.locator(".file-document")).toHaveAttribute("data-loading", "true");
    await expect(page.locator(".file-document-progress")).toBeVisible();
    await expect(page.locator(".file-document-name")).toHaveText("Opening README.txt…");
    await expect(source).toContainText("Preview guide");
    await expect(page.locator(".file-source-view")).toHaveCSS("opacity", "1");
    release();
    await expect(page.locator(".file-document-name")).toHaveText("README.txt");
    await expect(source).toContainText("Machine workspace fixture");
    await expect(page.locator(".file-document-progress")).toHaveCount(0);
    await expect(page.locator(".file-document")).toHaveAttribute("data-loading", "false");
  } finally { release(); }
});

for (const paths of [["/a/b", "/a", "/"], ["C:\\a\\b", "C:\\a", "C:\\"]]) {
  test(`Parent folder follows ${paths[0]} to its root and preserves navigation history`, async ({ page }) => {
    await login(page);
    await page.route("**/workspace", async route => {
      const query = route.request().postDataJSON();
      if (query.operation !== "directory" || !paths.includes(query.path)) return route.continue();
      await route.fulfill({ json: { operation: "directory", root: query.path, path: query.path, parent: null,
        revision: "parent-folder-fixture", sort: "name", order: "asc", total: 0, offset: 0, nextOffset: null, entries: [] } });
    });
    const folder = page.getByRole("textbox", { name: "Workspace folder", exact: true });
    const up = page.getByRole("button", { name: "Parent folder", exact: true });
    await folder.fill(paths[0]); await folder.press("Enter");
    await expect(folder).toBeEnabled();
    await up.click();
    await expect(folder).toHaveValue(paths[1]);
    await page.getByRole("button", { name: "Back folder", exact: true }).click();
    await expect(folder).toHaveValue(paths[0]);
    await page.getByRole("button", { name: "Forward folder", exact: true }).click();
    await expect(folder).toHaveValue(paths[1]);
    await up.click();
    await expect(folder).toHaveValue(paths[2]);
    await expect(up).toBeDisabled();
    await expect(page.locator("#message")).toHaveValue("Preserved during file browsing");
  });
}

test("the visible repository tree removes deleted files even when Git reports no changes", async ({ page }) => {
  await page.clock.install();
  await login(page);
  const root = await page.getByRole("textbox", { name: "Workspace folder" }).inputValue();
  const folder = await mkdtemp(join(root, "untracked-tree-"));
  const file = join(folder, "ignored.log");
  try {
    await writeFile(file, "fixture");
    const checks = [], reads = [];
    await page.route("**/workspace", route => {
      const q = route.request().postDataJSON();
      if (q.operation === "git-status") return route.fulfill({ json: { operation: "git-status", root, branch: "fixture", entries: [] } });
      if (q.operation === "file-stat" && q.directory) checks.push(q.path);
      if (q.operation === "directory") reads.push(q.path);
      return route.continue();
    });
    const panel = await openSessionFiles(page);
    const input = panel.getByRole("textbox", { name: "Working folder" });
    await input.fill(root); await input.press("Enter");
    const row = panel.getByRole("treeitem", { name: folder.split("/").at(-1), exact: true });
    await row.click();
    const deleted = panel.getByRole("treeitem", { name: "ignored.log", exact: true });
    await expect(deleted).toBeVisible();
    await panel.getByRole("button", { name: "Hide file sidebar" }).click();
    await unlink(file);
    reads.length = checks.length = 0;
    await page.clock.fastForward(60100);
    expect(checks).toEqual([]);
    await panel.getByRole("button", { name: "Show file sidebar" }).click();
    await page.clock.fastForward(8100);
    await expect(deleted).toHaveCount(0);
    await expect(row).toHaveAttribute("aria-expanded", "true");
    expect(reads).toEqual([folder]);
  } finally {
    await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(folder);
  }
});

test("a missing browsing root clears stale rows but a temporary directory error does not", async ({ page }) => {
  await page.clock.install();
  await login(page);
  const root = "/fixture/sidebar-root";
  let status = 200, name = "before.txt";
  const missing = { code: "machine_workspace", error: "File or directory no longer exists" };
  await page.route("**/workspace", route => {
    const q = route.request().postDataJSON();
    if (q.path === `${root}/absent` && q.operation === "directory") return route.fulfill({ status: 404, json: missing });
    if (q.path !== root || !["directory", "file-stat"].includes(q.operation)) return route.continue();
    if (status !== 200) return route.fulfill({ status, json: { code: "machine_workspace",
      error: status === 404 ? "File or directory no longer exists" : "Directory temporarily unavailable" } });
    if (q.operation === "file-stat") return route.fulfill({ json: { operation: "file-stat", path: root, revision: name } });
    return route.fulfill({ json: { operation: "directory", root, path: root, parent: "/fixture", revision: name, signature: name,
      sort: "name", order: "asc", total: 1, offset: 0, nextOffset: null,
      entries: [{ path: `${root}/${name}`, name, kind: "file", size: 12, modified: null }] } });
  });
  const folder = page.getByRole("textbox", { name: "Workspace folder" });
  await folder.fill(root); await folder.press("Enter");
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  const before = tree.getByRole("treeitem", { name: "before.txt", exact: true });
  await expect(before).toBeVisible();
  status = 503;
  await page.clock.fastForward(8100);
  await expect(tree.getByRole("alert")).toContainText("temporarily unavailable");
  await expect(before).toBeVisible();
  status = 404;
  await page.clock.fastForward(8100);
  const sidebar = page.getByRole("complementary", { name: "Explorer sidebar" });
  async function expectCenteredError() {
    const alert = sidebar.getByRole("alert");
    await expect(alert).toHaveText(missing.error);
    const r = await alert.boundingBox(), p = await sidebar.boundingBox();
    expect(Math.abs(r.x + r.width / 2 - p.x - p.width / 2)).toBeLessThan(2);
    expect(Math.abs(r.y + r.height / 2 - p.y - p.height / 2)).toBeLessThan(2);
  }
  await expectCenteredError();
  await expect(before).toHaveCount(0);
  status = 200; name = "after.txt";
  await page.clock.fastForward(8100);
  await expect(tree.getByRole("treeitem", { name, exact: true })).toBeVisible();
  await expect(tree.getByRole("alert")).toHaveCount(0);
  await folder.fill(`${root}/absent`); await folder.press("Enter");
  await expectCenteredError();
  await expect(tree.getByRole("treeitem", { name, exact: true })).toBeVisible();
});

test("Session Files updates Git decorations without reloading unchanged directory structure", async ({ page }) => {
  await page.clock.install();
  await login(page);
  const root = "/workspace/services/payments-api", modified = `${root}/existing.ts`, added = `${root}/new.ts`;
  const entry = (path, status, options = {}) => ({ path, status, staged: false, unstaged: true, untracked: false, conflicted: false, ...options });
  let entries = [entry(modified, "M")], directoryReads = 0;
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "git-status") return route.fulfill({ json: { operation: "git-status", root, branch: "fixture", entries } });
    if (query.operation === "file-stat" && query.directory && query.path === root)
      return route.fulfill({ json: { operation: "file-stat", path: root, revision: `git-tree-${directoryReads}` } });
    if (query.operation === "directory" && query.path === root) {
      directoryReads++;
      const present = entries.filter(entry => entry.status !== "D");
      return route.fulfill({ json: { operation: "directory", root, path: root, parent: dirname(root),
        revision: `git-tree-${directoryReads}`, signature: `git-tree-${directoryReads}`, sort: "name", order: "asc", total: present.length, offset: 0, nextOffset: null,
        entries: present.map(({ path }) => ({ name: path.split("/").at(-1), path, kind: "file", size: 10, modified: null })) } });
    }
    return route.continue();
  });
  const files = await openSessionFiles(page);
  await expect(files.getByRole("button", { name: "Refresh files", exact: true })).toHaveCount(0);
  const refresh = async () => {
    const response = page.waitForResponse(response => response.request().method() === "POST"
      && new URL(response.url()).pathname.endsWith("/workspace") && response.request().postDataJSON().operation === "git-status");
    await page.clock.fastForward(60100);
    await response;
  };
  await expect(files.getByRole("treeitem", { name: "existing.ts M", exact: true })).toBeVisible();
  expect(directoryReads).toBe(1);
  entries = [entry(modified, "M", { staged: true, unstaged: false })];
  await refresh();
  expect(directoryReads).toBe(1);
  entries = [entry(modified, "M"), entry(added, "?", { untracked: true })];
  await refresh();
  await expect(files.getByRole("treeitem", { name: "new.ts U", exact: true })).toBeVisible();
  expect(directoryReads).toBe(2);
  entries = [entry(modified, "M"), entry(added, "A", { staged: true, unstaged: false })];
  await refresh();
  await expect(files.getByRole("treeitem", { name: "new.ts A", exact: true }).locator(".file-tree-status")).toHaveAttribute("data-git-status", "A");
  expect(directoryReads).toBe(2);
  entries = [entry(modified, "M"), entry(`${root}/renamed.ts`, "R", { staged: true, unstaged: false })];
  await refresh();
  await expect(files.getByRole("treeitem", { name: "renamed.ts R", exact: true })).toBeVisible();
  expect(directoryReads).toBe(3);
  entries = [entry(modified, "M"), entry(`${root}/renamed.ts`, "D")];
  await refresh();
  await expect(files.getByRole("treeitem", { name: /^renamed\.ts/ })).toHaveCount(0);
  await files.getByRole("button", { name: "Changes", exact: true }).click();
  await expect(files.getByRole("button", { name: /renamed\.ts/ })).toBeDisabled();
});

for (const width of [1440, 390]) test(`Git gutter renders compact million-line changes inside a bounded preview at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const root = "/workspace/services/payments-api", path = `${root}/range.ts`;
  const content = Array.from({ length: 8 }, (_, index) => `const value${index} = ${index};`).join("\n") + "\n";
  let commands = 0;
  page.on("request", request => { if (request.method() === "POST" && new URL(request.url()).pathname === "/api/commands") commands++; });
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "git-status") return route.fulfill({ json: { operation: "git-status", root, branch: "fixture",
      entries: [{ path, status: "M", staged: true, unstaged: false, untracked: false, conflicted: false }] } });
    if (query.operation === "directory" && query.path === root) return route.fulfill({ json: {
      operation: "directory", root, path: root, parent: dirname(root), revision: "compact-git-fixture", sort: "name", order: "asc",
      total: 1, offset: 0, nextOffset: null, entries: [{ name: "range.ts", path, kind: "file", size: content.length, modified: null }],
    } });
    if (query.operation === "file-document" && query.path === path) return route.fulfill({ json: {
      operation: "file-document", path, content, size: 20000000, truncated: true, binary: false,
    } });
    if (query.operation === "git-lines") return route.fulfill({ json: { operation: "git-lines", path, lines: [
      { start: 1, end: 1, status: "deleted" }, { start: 2, end: 3, status: "modified" }, { start: 4, end: 1000000, status: "added" },
    ] } });
    return route.continue();
  });
  await openSessionFiles(page);
  await expect(page.locator('[role="menu"][aria-label="Session panels"]')).toHaveCount(0);
  if (width === 1440) await page.getByRole("separator", { name: "Resize session tools", exact: true }).press("End");
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  await page.locator(".session-change-row").filter({ hasText: "range.ts" }).click();
  await expect(page.locator(".cm-git-deleted")).toHaveCount(1);
  await expect(page.locator(".cm-git-modified")).toHaveCount(2);
  await expect(page.locator(".cm-git-added")).toHaveCount(6);
  await expect(page.getByRole("textbox", { name: "File source" })).toHaveAttribute("aria-readonly", "true");
  await expect(page.locator('[id="app"]')).toHaveCount(1);
  await expect(page.locator("#message")).toHaveValue("Preserved during file browsing");
  expect(commands).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("compact-git-gutter.png"), animations: "disabled" });
  if (width === 390) {
    await page.getByRole("button", { name: "Back to files", exact: true }).click();
    await expect(page.locator(".session-change-row").filter({ hasText: "range.ts" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "File source" })).toBeHidden();
  }
});
for (const width of [1440, 390]) test(`file browsing and search can leave Home and return at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const path = page.getByRole("textbox", { name: "Workspace folder", exact: true }), home = await path.inputValue();
  const external = join(dirname(home), `external-${MACHINE}`);
  if (width === 390) await expect(path).toHaveCSS("font-size", "16px");
  await path.fill(external); await path.press("Enter");
  await expect(page.getByRole("treeitem", { name: "outside.txt", exact: true })).toBeVisible();
  await expect(path).toHaveValue(external);
  await page.getByRole("treeitem", { name: "outside.txt", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("A readable folder outside the configured default.");
  await page.getByRole("button", { name: "Search files", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search file contents" }).fill("external-folder-search-marker");
  await page.getByRole("button", { name: "Run file search" }).click();
  await expect(page.locator(".file-search-hit")).toHaveCount(1);
  await page.locator(".file-search-hit").click();
  await expect(page.locator(".cm-activeLine")).toContainText("external-folder-search-marker");
  await page.screenshot({ path: info.outputPath("external-folder.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("button", { name: "Home folder", exact: true }).click();
  await expect(path).toHaveValue(home);
  await expect(page.getByRole("treeitem", { name: "README.txt", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back folder", exact: true }).click();
  await expect(path).toHaveValue(external);
  await expect(page.getByRole("treeitem", { name: "outside.txt", exact: true })).toBeVisible();
  await expect(page.locator("#message")).toHaveValue("Preserved during file browsing");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a pending tree refresh leaves existing rows interactive and does not cover them", async ({ page }) => {
  await login(page);
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/workspace", async route => {
    if (route.request().postDataJSON().operation === "directory") await held;
    return route.continue();
  });
  try {
    await page.getByRole("button", { name: "Refresh files", exact: true }).click();
    await expect(tree).toHaveAttribute("aria-busy", "true");
    await expect(page.locator(".file-tree-host .list-loading")).toHaveCount(0);
    await tree.getByRole("treeitem", { name: "README.txt", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "File source" })).toContainText("Machine workspace fixture");
  } finally { release(); }
  await expect(tree.getByRole("treeitem", { name: "README.txt", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("nested directory expansion retains row identity and geometry when earlier siblings change", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await login(page);
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  const src = page.getByRole("treeitem", { name: "src", exact: true });
  await expect(src).toHaveAttribute("aria-level", "1");
  await src.click();
  await tree.press("ArrowLeft");
  await expect(src).toHaveAttribute("aria-expanded", "false");
  await tree.press("ArrowLeft");
  await expect(src).toHaveAttribute("aria-selected", "true");
  await src.click();
  await page.getByRole("treeitem", { name: "nested", exact: true }).click();
  await expect(page.getByRole("treeitem", { name: "nested", exact: true })).toHaveAttribute("aria-level", "2");
  await page.getByRole("treeitem", { name: "deeper", exact: true }).click();
  await expect(page.getByRole("treeitem", { name: "leaf.txt", exact: true })).toBeVisible();
  const leafId = await page.getByRole("treeitem", { name: "leaf.txt", exact: true }).getAttribute("id");
  for (let count = 0; count < 3; count++) {
    await page.getByRole("treeitem", { name: "assets", exact: true }).click();
    await expect(page.getByRole("treeitem", { name: "colors.css", exact: true })).toBeVisible();
    await expect(page.getByRole("treeitem", { name: "leaf.txt", exact: true })).toHaveAttribute("id", leafId);
    await page.getByRole("treeitem", { name: "assets", exact: true }).click();
    await src.click();
    await expect(page.getByRole("treeitem", { name: "leaf.txt", exact: true })).toHaveCount(0);
    await src.click();
    await expect(page.getByRole("treeitem", { name: "leaf.txt", exact: true })).toBeVisible();
  }
  const boxes = await tree.getByRole("treeitem").evaluateAll(items => items.map(item => ({
    top: item.getBoundingClientRect().top, height: item.getBoundingClientRect().height, id: item.id,
  })));
  expect(new Set(boxes.map(box => box.id)).size).toBe(boxes.length);
  for (let index = 1; index < boxes.length; index++) expect(boxes[index].top - boxes[index - 1].top).toBe(28);
  await page.getByRole("treeitem", { name: "leaf.txt", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Deep file preview");
  expect(errors).toEqual([]);
});
for (const width of [1440, 390]) test(`lazy tree and rg results open the exact source line at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => {
    window.__styleViolations = [];
    document.addEventListener("securitypolicyviolation", event => {
      if (event.effectiveDirective.startsWith("style-src")) window.__styleViolations.push(event.blockedURI);
    });
  });
  await login(page);
  await expect(page.locator(".file-table")).toHaveCount(0);
  const folder = page.getByRole("treeitem", { name: "src", exact: true });
  const arrowGap = () => folder.evaluate(row => row.querySelector(".file-tree-name").getBoundingClientRect().left -
    row.querySelector(".file-tree-chevron").getBoundingClientRect().right);
  const closedGap = await arrowGap();
  expect(closedGap).toBeGreaterThanOrEqual(0);
  expect(closedGap).toBeLessThan(5);
  await folder.click();
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  expect(await arrowGap()).toBe(closedGap);
  await expect(page.getByRole("treeitem", { name: "note.txt", exact: true })).toBeVisible();
  const iconSizes = await page.locator(".file-tree-row .file-type-icon").evaluateAll(icons => [...new Set(icons.map(icon => {
    const box = icon.getBoundingClientRect(), ink = icon.getBBox();
    return `${box.width}x${box.height} / ${ink.width}x${ink.height}`;
  }))]);
  expect(iconSizes).toEqual(["14x14 / 14x14"]);
  await page.getByRole("treeitem", { name: "note.txt", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Nested file preview");
  const source = page.getByRole("textbox", { name: "File source" });
  await expect(source).toHaveAttribute("aria-readonly", "true");
  const original = await source.textContent();
  await source.click();
  await source.press("End");
  await source.press("Backspace");
  await source.press("x");
  await expect(source).toHaveText(original);
  await expect(page.locator(".file-document-footer")).not.toContainText(/Read-only|Static preview/);
  await expect(page.getByRole("button", { name: "Reload file" })).toHaveCount(0);
  const footerBelowSource = await page.evaluate(() => {
    const source = document.querySelector(".file-source-view").getBoundingClientRect();
    const footer = document.querySelector(".file-document-footer").getBoundingClientRect();
    return footer.top >= source.bottom - 1;
  });
  expect(footerBelowSource).toBe(true);
  await page.getByRole("button", { name: "Search files", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search file contents" }).fill("rg-target-needle");
  await expect(page.getByRole("button", { name: "Run file search" })).toBeEnabled();
  await page.getByRole("button", { name: "Run file search" }).click();
  await expect(page.locator(".file-search-hit")).toHaveCount(1);
  await expect(page.locator(".file-search-hit")).toContainText("1234");
  await page.locator(".file-search-hit").click();
  await expect(page.locator(".cm-activeLine")).toContainText("rg-target-needle");
  await expect(page.locator(".cm-lineNumbers .cm-activeLineGutter")).toHaveText("1234");
  await page.screenshot({ path: info.outputPath("tree-rg-source.png"), fullPage: true });
  await expect(page.locator("#message")).toHaveValue("Preserved during file browsing");
  expect(await page.evaluate(() => window.__styleViolations)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("returning from a compact file preview renders the scrolled tree without another swipe", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await login(page);
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation === "file-document") {
      return route.fulfill({ json: { operation: query.operation, path: query.path, content: "hello", size: 5, binary: false, truncated: false } });
    }
    if (query.operation !== "directory") return route.continue();
    const data = await (await route.fetch()).json();
    const entries = Array.from({ length: 180 }, (_, i) => ({
      name: `item${i}.txt`, path: `${data.path}/item${i}.txt`, kind: "file", size: 5, modified: null,
    }));
    await route.fulfill({ json: { ...data, entries, total: entries.length, nextOffset: null } });
  });
  await page.getByRole("button", { name: "Refresh files" }).click();
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  await expect(tree.getByText("item0.txt", { exact: true })).toBeVisible();
  await tree.evaluate(el => { el.scrollTop = 2520; });
  const row = tree.getByRole("treeitem", { name: "item94.txt" });
  await expect(row).toBeInViewport();
  const before = await row.boundingBox();
  await row.click();
  await expect(page.getByLabel("File source", { exact: true })).toContainText("hello");
  await page.getByRole("button", { name: "Back to files" }).click();
  await expect(row).toBeInViewport();
  expect((await row.boundingBox()).y).toBe(before.y);
});

test("large trees virtualize rows, paginate with the keyboard and defer hidden directory reads", async ({ page }) => {
  await login(page);
  const offsets = [];
  let original;
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "directory") return route.continue();
    original ??= await (await route.fetch()).json();
    const offset = query.offset ?? 0;
    offsets.push(offset);
    const entries = Array.from({ length: Math.min(200, 480 - offset) }, (_, index) => {
      const name = `file-${String(index + offset).padStart(4, "0")}.txt`;
      return { name, path: `${original.path}/${name}`, kind: "file", size: 10, modified: null };
    });
    await route.fulfill({ json: { ...original, total: 480, offset, entries, nextOffset: offset + entries.length < 480 ? offset + entries.length : null } });
  });
  await page.getByRole("button", { name: "Refresh files", exact: true }).click();
  await expect.poll(() => offsets.length).toBe(1);
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  await expect(tree).toHaveAttribute("aria-busy", "false");
  for (const offset of [200, 400]) {
    await tree.press("End");
    const more = page.getByRole("treeitem", { name: "Load more", exact: true });
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowUp");
    const last = tree.getByRole("treeitem", { name: `file-${String(offset - 1).padStart(4, "0")}.txt`, exact: true });
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(tree).toHaveAttribute("aria-activedescendant", await last.getAttribute("id"));
    await page.keyboard.press("ArrowDown");
    await expect(more).toHaveAttribute("aria-selected", "true");
    await expect(tree).toBeFocused();
    await tree.press("Enter");
    await expect.poll(() => offsets.includes(offset)).toBe(true);
    await expect(tree).toHaveAttribute("aria-busy", "false");
  }
  await tree.press("End");
  await expect(page.getByRole("treeitem", { name: "file-0479.txt", exact: true })).toBeVisible();
  expect(await page.getByRole("treeitem").count()).toBeLessThan(80);
  await tree.press("Home");
  await expect.poll(() => tree.evaluate(element => Boolean(document.getElementById(element.getAttribute("aria-activedescendant"))))).toBe(true);
  await page.getByRole("tab", { name: "Overview", exact: true }).click();
  await expect(page.getByLabel("Show hidden files")).toBeChecked();
  await page.getByLabel("Show hidden files").uncheck();
  await page.waitForTimeout(100);
  expect(offsets).toEqual([0, 200, 400]);
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await expect.poll(() => offsets.length).toBe(4);
});

test("changing the explorer root invalidates an outstanding file response", async ({ page }) => {
  await login(page);
  const path = page.getByRole("textbox", { name: "Workspace folder", exact: true }), root = await path.inputValue();
  let release, started = false;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "file-document" || !query.path.endsWith("/README.txt")) return route.continue();
    const response = await route.fetch();
    started = true;
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole("treeitem", { name: "README.txt", exact: true }).click();
    await expect.poll(() => started).toBe(true);
    await expect(path).toHaveValue(`${root}/README.txt`);
    await path.fill(`${root}/src`);
    await path.press("Enter");
    await page.getByRole("treeitem", { name: "note.txt", exact: true }).click();
    await expect(page.locator(".cm-content")).toContainText("Nested file preview");
    release();
    await expect(page.locator(".file-document-name")).toHaveText("note.txt");
    await expect(page.locator(".cm-content")).not.toContainText("Machine workspace fixture");
  } finally { release(); }
});

for (const width of [1440, 390, 320]) test(`folder context root, path entry and back forward home navigation at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const path = page.getByRole("textbox", { name: "Workspace folder", exact: true }), root = await path.inputValue();
  expect(await page.getByRole("treeitem").evaluateAll((rows, root) =>
    rows.some(row => row.dataset.path === root), root)).toBe(false);
  await expect(page.getByRole("button", { name: "Open folder", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Back folder", exact: true })).toBeDisabled();
  await page.getByRole("treeitem", { name: "src", exact: true }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Set as top-level folder", exact: true })).toBeVisible();
  const menu = page.getByRole("menu", { name: "Folder actions" });
  await expect(menu).toBeInViewport({ ratio: 1 });
  const bounds = await menu.boundingBox();
  expect(bounds.width).toBeLessThan(180);
  expect(bounds.height).toBeLessThan(200);
  await page.screenshot({ path: info.outputPath("compact-file-menu.png"), animations: "disabled" });
  const tree = page.getByRole("tree", { name: "Files", exact: true });
  const treeBox = await tree.boundingBox();
  expect(treeBox).not.toBeNull();
  await tree.click({ position: { x: 8, y: treeBox.height - 4 } });
  await expect(page.getByRole("menuitem", { name: "Set as top-level folder", exact: true })).toBeHidden();
  await page.getByRole("treeitem", { name: "src", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Set as top-level folder", exact: true }).click();
  await expect(path).toHaveValue(`${root}/src`);
  await expect(page.getByRole("treeitem", { name: "src", exact: true })).toHaveCount(0);
  await expect(page.getByRole("treeitem", { name: "README.txt", exact: true })).toHaveCount(0);
  await expect(page.getByRole("treeitem", { name: "nested", exact: true })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: "nested", exact: true })).toHaveAttribute("aria-level", "1");
  await path.fill(`${root}/src/nested`);
  await path.press("Enter");
  await expect(page.getByRole("treeitem", { name: "deeper", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back folder", exact: true }).click();
  await expect(path).toHaveValue(`${root}/src`);
  await page.getByRole("button", { name: "Forward folder", exact: true }).click();
  await expect(path).toHaveValue(`${root}/src/nested`);
  await path.fill(`${root}/does-not-exist`);
  await path.press("Enter");
  await expect(page.locator(".machine-files [role=alert]")).toBeVisible();
  await expect(page.getByRole("treeitem", { name: "deeper", exact: true })).toBeVisible();
  await path.press("Escape");
  await expect(path).toHaveValue(`${root}/src/nested`);
  await page.getByRole("button", { name: "Home folder", exact: true }).click();
  await expect(path).toHaveValue(root);
  await expect(page.getByRole("treeitem", { name: "README.txt", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back folder", exact: true }).click();
  await expect(path).toHaveValue(`${root}/src/nested`);
  await path.fill(`${root}/assets`);
  await path.press("Enter");
  await expect(page.getByRole("treeitem", { name: "logo.svg", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Forward folder", exact: true })).toBeDisabled();
  for (const name of ["Back folder", "Forward folder", "Parent folder", "Refresh files", "Home folder", "Search files"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeInViewport();
  }
  await page.screenshot({ path: info.outputPath("folder-navigation.png"), fullPage: true, animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("latest root choice wins and failed navigation cannot overwrite root history", async ({ page }) => {
  await login(page);
  const path = page.getByRole("textbox", { name: "Workspace folder", exact: true }), root = await path.inputValue();
  let release, started = false;
  await page.route("**/workspace", async route => {
    const query = route.request().postDataJSON();
    if (query.operation !== "directory" || query.path !== `${root}/src`) return route.continue();
    const response = await route.fetch(); started = true;
    await new Promise(resolve => { release = resolve; });
    await route.fulfill({ response });
  });
  try {
    await path.fill(`${root}/src`); await path.press("Enter");
    await expect.poll(() => started).toBe(true);
    await page.getByRole("treeitem", { name: "assets", exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Set as top-level folder", exact: true }).click();
    await expect(path).toHaveValue(`${root}/assets`);
    release();
    await expect(page.getByRole("treeitem", { name: "colors.css", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Back folder", exact: true }).click();
    await expect(path).toHaveValue(root);
  } finally { release?.(); }
});

test("file tree and machine inventory resize independently with pointer and keyboard", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  const machine = page.getByRole("separator", { name: "Resize sidebar", exact: true });
  const tree = page.getByRole("separator", { name: "Resize file tree", exact: true });
  const sidebar = page.locator("#session-panel"), explorer = page.getByRole("complementary", { name: "Explorer sidebar" });
  const preview = page.locator(".file-preview-pane:visible");
  await expectDividerCentered(machine, sidebar, page.locator("#machine-detail"));
  await expectDividerCentered(tree, explorer, preview);
  const machineWidth = (await sidebar.boundingBox()).width, treeWidth = (await explorer.boundingBox()).width;
  await machine.focus(); await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(async () => (await sidebar.boundingBox()).width).toBe(machineWidth + 50);
  expect((await explorer.boundingBox()).width).toBe(treeWidth);
  const grip = await tree.boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2); await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 60, grip.y + grip.height / 2); await page.mouse.up();
  await expect.poll(async () => (await explorer.boundingBox()).width).toBe(treeWidth + 60);
  expect((await sidebar.boundingBox()).width).toBe(machineWidth + 50);
  await tree.focus(); await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => (await explorer.boundingBox()).width).toBe(treeWidth + 50);
  const available = await page.locator(".file-workspace-body:visible").evaluate(el => el.clientWidth);
  await tree.press("End");
  await expect.poll(async () => (await explorer.boundingBox()).width).toBe(available);
  await tree.press("Home");
  await expect.poll(async () => (await explorer.boundingBox()).width).toBe(1);
  await tree.press("Enter");
  await expect.poll(async () => (await explorer.boundingBox()).width).toBe(treeWidth);
  await expectDividerCentered(machine, sidebar, page.locator("#machine-detail"));
  await expectDividerCentered(tree, explorer, preview);
  await page.getByRole("treeitem", { name: "src", exact: true }).click();
  await expect(page.getByRole("treeitem", { name: "src", exact: true }).locator("svg")).toHaveCount(1);
  await page.getByRole("treeitem", { name: "note.txt", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Nested file preview");
  await page.screenshot({ path: info.outputPath("resizable-workspace.png"), fullPage: true, animations: "disabled" });
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("abr.page-state.v1"))?.sidebarWidth)).toBe(machineWidth + 50);
  await page.reload();
  await expect(page.locator("#machines-page")).toBeVisible();
  await expect.poll(async () => (await sidebar.boundingBox()).width).toBe(machineWidth + 50);
});

for (const width of [1440, 390]) test(`HTML and Markdown previews load local resources but execute no scripts at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  let remoteRequests = 0;
  await page.route("https://example.invalid/**", route => { remoteRequests++; return route.abort(); });
  await login(page);
  await page.getByRole("treeitem", { name: "report.html", exact: true }).click();
  const preview = page.frameLocator('iframe[title="Rendered file preview"]');
  await expect(preview.getByRole("heading", { name: "Static report" })).toBeVisible();
  await expect(preview.locator("#report-title")).toHaveCSS("color", "rgb(24, 90, 160)");
  await expect.poll(() => preview.locator("#local-logo").evaluate(img => img.complete && img.naturalWidth === 20)).toBe(true);
  await expect(preview.locator("script")).toHaveCount(0);
  expect(await preview.locator("body").evaluate(() => window.previewScriptRan)).toBeUndefined();
  expect(remoteRequests).toBe(0);
  await page.screenshot({ path: info.outputPath("html-preview.png"), fullPage: true });
  await page.getByRole("button", { name: "Source", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("window.previewScriptRan=true");
  if (width < 820) await page.getByRole("button", { name: "Back to files", exact: true }).click();
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await expect(preview.getByRole("heading", { name: "Preview guide" })).toBeVisible();
  await expect(preview.locator("strong")).toHaveText("Markdown works");
  await expect.poll(() => preview.getByRole("img", { name: "Local logo" }).evaluate(img => img.complete && img.naturalWidth === 20)).toBe(true);
  await page.screenshot({ path: info.outputPath("markdown-preview.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("rapid clicks in the file explorer sidebar do not select row text", async ({ page }) => {
  await login(page);
  const folder = page.getByRole("treeitem", { name: "src", exact: true });
  await folder.click({ clickCount: 3 });
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
  const readme = page.getByRole("treeitem", { name: "README.txt", exact: true });
  await readme.dblclick();
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
});

test("drag-and-drop uploads files into root, target subfolders, resolves conflicts, and works in Session Files", async ({ page, request }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await login(page);
  const root = await page.getByRole("textbox", { name: "Workspace folder" }).inputValue();
  const created = [
    join(root, "dropped.txt"),
    join(root, "src", "nested-drop.txt"),
    join(root, "session-drop.txt"),
  ];
  const createdDirs = [
    join(root, "src", "new-sub"),
    join(root, "root-new-dir"),
  ];
  async function dragOver(locator, files) {
    await locator.evaluate((element, list) => {
      const dt = new DataTransfer();
      for (const item of list) dt.items.add(new File([item.content], item.name, { type: item.type ?? "text/plain" }));
      element.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, files);
  }
  async function drop(locator, files) {
    await locator.evaluate((element, list) => {
      const dt = new DataTransfer();
      for (const item of list) dt.items.add(new File([item.content], item.name, { type: item.type ?? "text/plain" }));
      element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, files);
  }
  try {
    const body = page.locator(".file-workspace-body");
    const tree = page.getByRole("tree", { name: "Files", exact: true });

    await dragOver(body, [{ name: "dropped.txt", content: "first-version" }]);
    await expect(body.locator(".file-drop-overlay")).toBeVisible();
    await drop(body, [{ name: "dropped.txt", content: "first-version" }]);
    await expect(body.locator(".file-drop-overlay")).toHaveCount(0);
    await expect(tree.getByRole("treeitem", { name: "dropped.txt", exact: true })).toBeVisible();
    expect(await readFile(join(root, "dropped.txt"), "utf8")).toBe("first-version");

    const srcRow = tree.getByRole("treeitem", { name: "src", exact: true });
    await dragOver(srcRow, [{ name: "nested-drop.txt", content: "inside-src" }]);
    await expect(srcRow).toHaveAttribute("data-drop-target", "true");
    await expect(body.locator(".file-drop-badge")).toContainText("Drop to upload into src");
    await drop(srcRow, [{ name: "nested-drop.txt", content: "inside-src" }]);
    await expect(srcRow).toHaveAttribute("aria-expanded", "true");
    await expect(tree.getByRole("treeitem", { name: "nested-drop.txt", exact: true })).toBeVisible();
    expect(await readFile(join(root, "src", "nested-drop.txt"), "utf8")).toBe("inside-src");

    await drop(body, [{ name: "dropped.txt", content: "second-version" }]);
    const conflictBar = page.locator(".file-upload-conflict");
    await expect(conflictBar).toContainText("dropped.txt already exists");
    await conflictBar.getByRole("button", { name: "Skip", exact: true }).click();
    await expect(conflictBar).toHaveCount(0);
    expect(await readFile(join(root, "dropped.txt"), "utf8")).toBe("first-version");

    await drop(body, [{ name: "dropped.txt", content: "second-version" }]);
    await expect(conflictBar).toBeVisible();
    await conflictBar.getByRole("button", { name: "Replace", exact: true }).click();
    await expect(conflictBar).toHaveCount(0);
    await expect.poll(() => readFile(join(root, "dropped.txt"), "utf8")).toBe("second-version");

    await srcRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: "New folder…", exact: true }).click();
    const folderInput = page.getByRole("textbox", { name: "New folder name", exact: true });
    await expect(folderInput).toBeFocused();
    await folderInput.fill("new-sub");
    await folderInput.press("Enter");
    await expect(folderInput).toHaveCount(0);
    await expect(tree.getByRole("treeitem", { name: "new-sub", exact: true })).toBeVisible();

    await tree.click({ button: "right", position: { x: 20, y: 600 } });
    await page.getByRole("menuitem", { name: "New folder…", exact: true }).click();
    await expect(folderInput).toBeFocused();
    await folderInput.fill("root-new-dir");
    await folderInput.press("Enter");
    await expect(tree.getByRole("treeitem", { name: "root-new-dir", exact: true })).toBeVisible();

    await request.post(`${CONTROL_URL}/session`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
      data: { id: PAYMENTS, patch: { cwd: root } },
    });
    const sessionFiles = await openSessionFiles(page);
    await expect(sessionFiles.getByRole("textbox", { name: "Working folder", exact: true })).toHaveValue(root);
    const sessionBody = sessionFiles.locator(".session-files-body");
    await dragOver(sessionBody, [{ name: "session-drop.txt", content: "from-session-panel" }]);
    await expect(sessionBody.locator(".file-drop-overlay")).toBeVisible();
    await drop(sessionBody, [{ name: "session-drop.txt", content: "from-session-panel" }]);
    await expect(sessionFiles.getByRole("treeitem", { name: "session-drop.txt", exact: true })).toBeVisible();
    expect(await readFile(join(root, "session-drop.txt"), "utf8")).toBe("from-session-panel");
    await expect(page.locator("#message")).toHaveValue("Preserved during file browsing");
    expect(errors).toEqual([]);
  } finally {
    await Promise.all(created.map(path => unlink(path).catch(() => {})));
    await Promise.all(createdDirs.map(path => rmdir(path).catch(() => {})));
  }
});
