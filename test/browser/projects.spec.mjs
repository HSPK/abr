import { test, expect } from "@playwright/test";
import { CONTROL_URL, DOCS, MACHINE, PAYMENTS, TEST_TOKEN } from "./fixtures.mjs";
import { openSidebar } from "./panels.mjs";

const cwd = "/workspace/services/payments-api";
const target = { machineId: MACHINE, cwd };
const projectUrl = `/api/project?${new URLSearchParams(target)}`;
const headers = { authorization: `Bearer ${TEST_TOKEN}` };

test.beforeEach(async ({ request }) => {
  expect((await request.post(`${CONTROL_URL}/reset`, { headers, data: {} })).ok()).toBe(true);
});

async function openProjectDirectory(page, directory) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
  await openSidebar(page);
  const group = page.locator(`#session-list [data-project="${directory}"]`);
  await expect(group.locator(".project-toggle")).toHaveAttribute("aria-expanded", "false");
  await group.locator(".project-open").click();
  return page.locator("#project-page");
}

async function openProject(page) {
  const project = await openProjectDirectory(page, cwd);
  await expect(page.locator("#project-heading")).toHaveText("payments-api");
  await expect(page.getByRole("button", { name: "Project progress, 0%" })).toBeVisible();
  return project;
}

async function adjustProgress(page, key) {
  await page.getByRole("button", { name: /Project progress/ }).click();
  const slider = page.getByRole("slider", { name: "Progress" });
  await slider.press(key);
  await expect(slider).toBeHidden();
  await expect(page.getByRole("button", { name: /Project progress/ })).toBeEnabled();
  await expect(page.getByRole("button", { name: /Project progress/ })).toBeFocused();
}

test("keyboard edits return focus to the corresponding project control", async ({ page }) => {
  const project = await openProject(page);
  const edit = project.getByLabel("Edit summary");
  await edit.press("Enter");
  const summary = project.getByLabel("Project summary");
  await summary.fill("Keyboard update");
  await summary.press("Enter");
  await expect(edit).toHaveText("Keyboard update");
  await expect(edit).toBeFocused();
  await edit.press("Enter");
  await summary.press("Escape");
  await expect(edit).toBeFocused();
  await adjustProgress(page, "End");
  await expect(project.locator("output")).toHaveText("100%");
  await adjustProgress(page, "Home");
  await expect(project.locator("output")).toHaveText("0%");
});

test("project properties and Markdown persist; previews are sanitized and deletion requires confirmation", async ({ page }, info) => {
  await page.route("**/sw.js", route => route.abort());
  const project = await openProject(page);
  await project.getByLabel("Edit summary").click();
  await project.getByLabel("Project summary").fill("Improve payment reliability and simplify retries.");
  await project.getByLabel("Save summary").click();
  await project.locator("#project-status").click();
  await page.getByRole("option", { name: "In progress" }).click();
  await adjustProgress(page, "PageUp");
  await project.getByRole("button", { name: "New document" }).click();
  const doc = project.locator("#project-document");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("#session-panel")).not.toHaveJSProperty("inert", true);
  await doc.getByLabel("Document title").fill("Release notes");
  await doc.getByLabel("Document actions").click();
  await page.getByRole("menuitem", { name: "Edit Markdown source" }).click();
  await doc.getByLabel("Document Markdown").fill("# Milestones\n\n![external](https://example.invalid/image.png)\n\n<script>bad()</script>");
  await doc.getByLabel("Document Markdown").blur();
  await expect(doc.locator(".project-markdown h1")).toHaveText("Milestones");
  await expect(doc.locator(".project-markdown img, .project-markdown script")).toHaveCount(0);
  await expect(doc.getByRole("status")).toHaveText("Saved");
  await doc.getByLabel("Close document").click();
  await expect(project.getByText("Release notes")).toBeVisible();
  await page.reload();
  await expect(project.getByLabel("Edit summary")).toHaveText("Improve payment reliability and simplify retries.");
  await expect(project.locator("#project-status")).toContainText("In progress");
  await expect(project.locator("output")).toHaveText("10%");
  await page.screenshot({ path: info.outputPath("project-overview.png"), animations: "disabled" });
  await project.getByRole("button", { name: "Sessions", exact: true }).click();
  await expect(project.getByLabel("Edit summary")).toBeHidden();
  await expect(project.locator(".session-card")).toHaveCount(1);
  await project.getByRole("button", { name: "Overview" }).click();
  await project.getByText("Release notes").click();
  await doc.getByText("Milestones", { exact: true }).click();
  await expect(doc.getByLabel("Document Markdown")).toBeFocused();
  await doc.getByLabel("Document title").fill("Updated notes");
  await doc.getByLabel("Document title").press("Control+s");
  await expect(doc.getByRole("status")).toHaveText("Saved");
  await page.keyboard.press("Escape");
  await expect(project.getByRole("button", { name: "Updated notes" })).toBeFocused();
  await project.getByText("Updated notes").click();
  await doc.getByLabel("Document actions").click();
  await page.getByRole("menuitem", { name: "Delete document" }).press("Enter");
  await page.route("**/api/project", route => route.fulfill({ status: 503, json: { code: "storage_unavailable" } }), { times: 1 });
  await doc.getByText("Delete", { exact: true }).click();
  await expect(doc.getByRole("alert")).toContainText("storage");
  await doc.getByRole("button", { name: "Retry delete" }).click();
  await expect(project.getByText("Updated notes")).toHaveCount(0);
  await expect(project.getByText("Add document")).toBeVisible();
  await expect(project.locator("output")).toHaveText("10%");
});

test("concurrent changes preserve the local draft and reject stale or invalid writes", async ({ page, request }) => {
  const project = await openProject(page);
  await adjustProgress(page, "ArrowRight");
  await project.getByLabel("Edit summary").click();
  await project.getByLabel("Project summary").fill("Local draft");
  const original = await (await request.get(projectUrl, { headers })).json();
  const save = data => request.put("/api/project", { headers, data });
  expect((await save({ ...original, progress: 67 })).status()).toBe(200);
  expect((await save(original)).status()).toBe(409);
  expect((await save({ ...original, progress: 101 })).status()).toBe(400);
  expect((await save({ ...original, cwd: "/unknown" })).status()).toBe(404);
  await expect(project.getByRole("alert")).toContainText("changed elsewhere");
  await expect(project.getByLabel("Project summary")).toHaveValue("Local draft");
  await expect(project.getByLabel("Save summary")).toBeDisabled();
  await project.getByLabel("Cancel summary").click();
  await expect(project.locator("output")).toHaveText("67%");
});

test("a slow status save permits writing a document and a failed document save keeps its draft", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  const project = await openProject(page);
  const { promise, resolve } = Promise.withResolvers();
  let writes = 0;
  await page.route("**/api/project", async route => {
    if (++writes === 1) await promise;
    else if (writes === 2) return route.fulfill({ status: 503, json: { code: "storage_unavailable" } });
    await route.continue();
  });
  await project.locator("#project-status").click();
  await page.getByRole("option", { name: "Paused" }).click();
  await project.getByLabel("New document").click();
  const dialog = page.locator("#project-document");
  await dialog.getByLabel("Document title").fill("Next steps");
  await dialog.getByLabel("Document body").fill("Waiting for review.");
  await expect(dialog.getByRole("status")).toHaveText("Saving…");
  resolve();
  await expect(dialog.getByRole("alert")).toContainText("storage");
  await expect(dialog.getByLabel("Document body")).toHaveText("Waiting for review.");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Saved");
  await dialog.getByLabel("Close document").click();
  await expect(project.getByText("Next steps")).toBeVisible();
  await page.reload();
  await expect(project.locator("#project-status")).toHaveText("Paused");
  await expect(project.getByText("Next steps")).toBeVisible();
});

test("a delayed document save does not overwrite later typing or close the editor", async ({ page, request }, info) => {
  await page.route("**/sw.js", route => route.abort());
  const project = await openProject(page);
  const held = Promise.withResolvers();
  const writes = [];
  await page.route("**/api/project", async route => {
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) await held.promise;
    await route.continue();
  });
  await project.getByLabel("New document").click();
  const doc = project.locator("#project-document");
  const body = doc.getByLabel("Document body");
  try {
    await doc.getByLabel("Document title").fill("测试");
    await body.fill("woc");
    await expect.poll(() => writes.length).toBe(1);
    await body.press("End");
    await body.press("Enter");
    await body.pressSequentially("## ");
    await page.keyboard.insertText("进度");
    await body.press("Enter");
    await body.pressSequentially("- Reviewed");
    await expect(body.locator("h2")).toHaveText("进度");
    await expect(body.locator("li")).toHaveText("Reviewed");
    await body.press("Control+s");
    await expect(body).toBeFocused();
    expect(writes).toHaveLength(1);
  } finally { held.resolve(); }
  await expect(doc.getByRole("status")).toHaveText("Saved");
  expect(writes.map(item => item.revision)).toEqual([0, 1]);
  const saved = await (await request.get(projectUrl, { headers })).json();
  expect(saved.documents[0].markdown).toBe("woc\n\n## 进度\n\n- Reviewed");
  await body.blur();
  await page.screenshot({ path: info.outputPath("document-workspace.png"), animations: "disabled" });
  await doc.getByText("Reviewed", { exact: true }).click();
  await expect(body).toBeFocused();
  await body.press("Control+a");
  await page.keyboard.insertText("Reading notes");
  await page.locator(`#session-list [data-project="${cwd}"] .project-open`).click();
  await project.getByRole("button", { name: "测试", exact: true }).click();
  await expect(doc.locator(".project-markdown")).toHaveText("Reading notes");
});

test("switching projects retains a failed draft only on its original project", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  const project = await openProject(page);
  await page.route("**/api/project", route => route.fulfill({ status: 503, json: { code: "storage_unavailable" } }), { times: 1 });
  await project.getByLabel("New document").click();
  const doc = project.locator("#project-document");
  await doc.getByLabel("Document title").fill("Unpublished");
  await doc.getByLabel("Document body").fill("Only for payments");
  await page.locator('#session-list [data-project="/workspace/docs"] .project-open').click();
  await expect(project.locator("#project-heading")).toHaveText("docs");
  await expect(doc).toBeHidden();
  await expect(page.getByText(/Document not saved/)).toBeVisible();
  await page.locator(`#session-list [data-project="${cwd}"] .project-open`).click();
  await expect(doc.getByLabel("Document title")).toHaveValue("Unpublished");
  await expect(doc.locator(".project-markdown")).toHaveText("Only for payments");
  await doc.getByRole("button", { name: "Retry" }).click();
  await expect(doc.getByRole("status")).toHaveText("Saved");
});

test("a remote revision cannot overwrite local edits or be overwritten by a stale save", async ({ page, request }) => {
  const project = await openProject(page);
  await project.getByLabel("New document").click();
  const doc = project.locator("#project-document");
  await doc.getByLabel("Document title").fill("Plan");
  const body = doc.getByLabel("Document body");
  await body.fill("Shared text");
  await body.press("Control+s");
  await expect(doc.getByRole("status")).toHaveText("Saved");
  const original = await (await request.get(projectUrl, { headers })).json();
  await doc.getByLabel("Document title").fill("");
  await body.fill("Private draft");
  original.documents[0].markdown = "Published elsewhere";
  expect((await request.put("/api/project", { headers, data: original })).ok()).toBe(true);
  await expect(doc.getByRole("alert")).toContainText("changed elsewhere");
  await expect(body).toHaveText("Private draft");
  await doc.getByLabel("Document title").fill("Plan");
  await body.press("Control+s");
  await expect(doc.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await doc.getByLabel("Close document").click();
  await doc.getByText("Discard", { exact: true }).click();
  await project.getByText("Plan", { exact: true }).click();
  await expect(body).toHaveText("Published elsewhere");
});

test("leaving for a session saves the document; Settings and sign out protect untitled changes", async ({ page, request }) => {
  const project = await openProject(page);
  const group = page.locator(`#session-list [data-project="${cwd}"]`);
  await group.locator(".project-toggle").click();
  await project.getByLabel("New document").click();
  await project.getByLabel("Document title").fill("Roadmap");
  const body = project.getByLabel("Document body");
  await body.fill("First release");
  await body.press("Control+a");
  await body.press("Control+b");
  await expect(body.locator("strong")).toHaveText("First release");
  await page.locator(`#session-list .session-card[data-session-id="${PAYMENTS}"]`).click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
  await expect.poll(async () => (await (await request.get(projectUrl, { headers })).json()).documents[0]?.markdown)
    .toBe("**First release**");
  await group.locator(".project-open").click();
  await project.getByText("Roadmap").click();
  await expect(body.locator("strong")).toHaveText("First release");
  await project.getByLabel("Document title").fill("");
  await page.locator("#workspace-menu-toggle").click();
  await expect(page.getByText(/Document not saved/)).toBeVisible();
  expect(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
  const confirmation = page.waitForEvent("dialog");
  const signOut = page.locator("#disconnect").click();
  const dialog = await confirmation;
  expect(dialog.message()).toContain("discard unsaved edits");
  await dialog.dismiss();
  await signOut;
  await page.getByLabel("Close settings").click();
  await expect(project.getByLabel("Document title")).toHaveValue("");
  await expect(body.locator("strong")).toHaveText("First release");
  await project.getByLabel("Close document").click();
  await project.getByText("Discard", { exact: true }).click();
  await page.locator("#workspace-menu-toggle").click();
  await page.locator("#disconnect").click();
  await expect(page.locator("#token")).toBeVisible();
});

test("return and Escape protect untitled edits and restore the document opener", async ({ page }) => {
  const project = await openProject(page);
  const open = project.getByLabel("New document");
  const dialog = page.locator("#project-document");
  await open.click();
  await expect(dialog.getByLabel("Document title")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await open.click();
  await dialog.getByLabel("Document body").fill("Unsaved");
  await dialog.getByLabel("Close document").click();
  await dialog.getByText("Cancel").click();
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("alert")).toContainText("Discard unsaved changes?");
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("alert")).toBeHidden();
  await expect(dialog.getByLabel("Document body")).toHaveText("Unsaved");
  await page.keyboard.press("Escape");
  await dialog.getByText("Discard", { exact: true }).click();
  await expect(open).toBeFocused();
  await open.click();
  await expect(dialog.getByLabel("Document title")).toHaveValue("");
  await dialog.getByLabel("Close document").click();
  await expect(dialog).toBeHidden();
});

test.describe("project phone", () => {
  test.use({ viewport: { width: 402, height: 874 }, isMobile: true, hasTouch: true });

  test("empty planned project shows its single session without horizontal scrolling", async ({ page, request }, info) => {
    const directory = "/home/dev/hangxing/abr";
    const data = { id: PAYMENTS, patch: { cwd: directory, title: "ABR 开发" } };
    expect((await request.post(`${CONTROL_URL}/session`, { headers, data })).ok()).toBe(true);
    for (const alias of [
      { target: { kind: "machine", machineId: MACHINE }, name: "lz" },
      { target: { kind: "project", machineId: MACHINE, cwd: directory }, name: "hx/abr" },
    ]) {
      expect((await request.put("/api/inventory-aliases", { headers, data: { ...alias, revision: 0 } })).ok()).toBe(true);
    }

    const project = await openProjectDirectory(page, directory);
    await expect(project.getByText("hx/abr", { exact: true })).toBeVisible();
    await expect(project.getByText("lz", { exact: true })).toBeVisible();
    const session = project.locator(".session-card");
    await expect(session).toHaveText("ABR 开发");
    await expect(project.getByLabel("Project summary")).toBeHidden();
    await expect(project.getByLabel("New document")).toBeVisible();
    await expect(project.getByRole("group", { name: "Project view" })).toBeHidden();
    await page.evaluate(() => document.fonts.ready);
    expect((await session.boundingBox()).y).toBeLessThan(page.viewportSize().height / 3);
    await page.screenshot({ path: info.outputPath("project-phone.png"), fullPage: true, animations: "disabled" });
    expect(await project.evaluate(el => {
      const scrollers = [...el.querySelectorAll("*")].filter(node => ["auto", "scroll"].includes(getComputedStyle(node).overflowX));
      return [document.documentElement, el, ...scrollers].every(node => node.scrollWidth <= node.clientWidth);
    })).toBe(true);
    await project.locator("#project-status").tap();
    await page.getByRole("option", { name: "In progress" }).tap();
    await expect(project.getByLabel("New document")).toBeEnabled();
    await session.tap();
    await expect(page.locator("#events")).toContainText("Retry strategy");
    await openSidebar(page);
    await page.locator(`#session-list [data-project="${directory}"] .project-open`).tap();
    await expect(project.locator("#project-status")).toHaveText("In progress");
    await project.getByRole("button", { name: /Project progress/ }).tap();
    const slider = page.getByRole("slider");
    await slider.tap();
    await expect(slider).toBeHidden();
    await expect(project.locator("output")).toHaveText("50%");
    await project.getByLabel("Edit summary").tap();
    await expect(project.getByLabel("Project summary")).toBeFocused();
    await project.getByLabel("Project summary").fill("整理项目文档与开发计划");
    await project.getByLabel("Save summary").tap();
    await expect(project.getByText("整理项目文档与开发计划")).toBeVisible();
    await project.getByLabel("New document").tap();
    const dialog = page.locator("#project-document");
    await dialog.getByLabel("Document title").fill("项目计划");
    await dialog.getByLabel("Document title").press("Enter");
    const body = dialog.getByLabel("Document body");
    await expect(body).toBeFocused();
    await page.setViewportSize({ width: 402, height: 370 });
    await body.pressSequentially("## ");
    await page.keyboard.insertText("开发计划");
    await body.press("Enter");
    await body.pressSequentially("- ");
    await page.keyboard.insertText("整理文档");
    await body.press("Enter");
    await page.keyboard.insertText("进度同步");
    await expect(body.locator("li")).toHaveText(["整理文档", "进度同步"]);
    await expect(body).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("document-editor.png"), animations: "disabled" });
    await body.blur();
    await expect(dialog.locator(".project-markdown h2")).toHaveText("开发计划");
    await page.setViewportSize({ width: 402, height: 874 });
    await page.screenshot({ path: info.outputPath("document-preview.png"), animations: "disabled" });
    await dialog.getByLabel("Close document").tap();
    await expect(dialog).toBeHidden();
    await expect(project.getByText("项目计划")).toBeVisible();
    await page.screenshot({ path: info.outputPath("project-populated.png"), animations: "disabled" });
    await project.getByText("项目计划").tap();
    await body.locator("li").first().tap();
    await expect(body).toBeFocused();
    await expect(body.locator("h2")).toHaveText("开发计划");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async text => { window.copiedDocument = text; },
      } });
    });
    await dialog.getByLabel("Document actions").tap();
    await page.getByRole("menuitem", { name: "Copy as Markdown" }).tap();
    await expect(dialog.getByRole("status")).toHaveText("Copied");
    await expect(page.locator("#toast")).toBeHidden();
    expect(await page.evaluate(() => window.copiedDocument)).toBe("# 项目计划\n\n## 开发计划\n\n- 整理文档\n- 进度同步");
    await dialog.getByLabel("Document actions").tap();
    await page.getByRole("menuitem", { name: "Delete document" }).tap();
    await dialog.getByText("Cancel").tap();
    await dialog.getByLabel("Close document").tap();
    await expect(dialog).toBeHidden();
    await expect(project.getByText("项目计划")).toBeVisible();
  });
});

test("mobile project sessions keep their actions and creation directory", async ({ page, request }, info) => {
  expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id: DOCS, patch: { cwd } } })).ok()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  const project = await openProject(page);
  await expect(project.locator(".session-card")).toHaveCount(2);
  await page.screenshot({ path: info.outputPath("mobile-project.png"), animations: "disabled" });
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ colorScheme: "dark" });
  await project.getByRole("button", { name: /Project progress/ }).click();
  await expect(page.getByRole("slider")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(page.getByRole("slider")).toBeHidden();
  expect(await project.locator(".project-scroll").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const status = await project.locator("#project-status").boundingBox();
  expect((await project.getByLabel("New document").boundingBox()).y).toBeCloseTo(status.y, 0);
  await page.screenshot({ path: info.outputPath("narrow-project-dark.png"), animations: "disabled" });
  await project.getByRole("button", { name: "Project actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Set project alias" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(project.getByLabel("Project summary")).toBeHidden();
  await expect(project.locator(".session-card")).toHaveCount(2);
  await project.getByLabel("New session in project").click();
  await expect(page.locator("#new-session-directory")).toHaveValue(cwd);
  await page.keyboard.press("Escape");
  const session = project.locator(`.session-card[data-session-id="${PAYMENTS}"]`);
  await session.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Star", exact: true }).click();
  await expect(session).toHaveAttribute("data-starred", "true");
  expect(await project.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await session.click();
  await expect(page.locator("#events")).toContainText("Retry strategy");
});

test("sidebar filtering does not limit project sessions or retarget a project reorder", async ({ page, request }) => {
  expect((await request.post(`${CONTROL_URL}/session`, { headers, data: { id: DOCS, patch: { cwd } } })).ok()).toBe(true);
  const project = await openProject(page);
  await page.locator("#session-search").fill("Documentation");
  await expect(page.locator("#session-list .session-card")).toHaveCount(1);
  const cards = project.locator(".session-card");
  await expect(cards).toHaveCount(2);
  const first = await cards.first().getAttribute("data-session-id");
  await cards.first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move session down" }).click();
  await expect(cards.last()).toHaveAttribute("data-session-id", first);
  await page.locator("#session-search").fill("");
  await page.locator('#session-list [data-project="/workspace/archive"] .project-open').click();
  await expect(project.locator(".project-identity")).toContainText("/workspace/archive");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("Archive cleanup");
});
