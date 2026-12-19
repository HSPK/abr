import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { PAYMENTS, DOCS, OTHER_MACHINE, expandSessionProjects } from "./fixtures.mjs";
import { control, login, spacePost } from "./spaces.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const node = (page, kind, title) => page.getByRole("article", { name: `${kind}: ${title}`, exact: true });
const active = page => page.locator("#space-switcher");
const canvas = page => page.getByRole("region", { name: "Space canvas", exact: true });
const menu = page => page.getByRole("menu", { name: "Create item", exact: true });
const choice = (page, name) => menu(page).getByRole("menuitem", { name, exact: true });
const inlineTitle = page => page.getByRole("textbox", { name: "Item title", exact: true });
const details = page => page.locator("[data-space-node]").getByRole("region", { name: "Item details", exact: true });
const noteText = card => card.getByRole("textbox", { name: "Note text", exact: true });

async function create(page) {
  await page.locator("#spaces-tab").click();
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/spaces") && r.request().method() === "POST"),
    button(page, "New space").click(),
  ]);
  expect(response.ok()).toBe(true);
  const { id } = await response.json();
  await expect(active(page)).toHaveAttribute("data-value", id);
  return id;
}

async function add(page, kind, title, body, configure) {
  await button(page, "Add item").click();
  await choice(page, kind).click();
  return finishItem(page, kind, title, body, configure);
}
async function finishItem(page, kind, title, body, configure) {
  const input = inlineTitle(page);
  await expect(input).toBeFocused();
  await input.fill(title);
  await input.press("Enter");
  await expect(node(page, kind, title)).toBeVisible();
  const card = node(page, kind, title), text = kind === "Note" ? noteText(card) : card.getByLabel("Body", { exact: true });
  await text.fill(body);
  await text.press("Control+Enter");
  await expect(button(page, "Add item")).toBeEnabled();
  if (configure) {
    await configure(card);
    await expect(button(page, "Add item")).toBeEnabled();
  }
  return card;
}
async function edit(page, title) {
  const pick = button(page, `Select ${title}`);
  await pick.click();
  await more(node(page, "Note", title), "Item details");
  await expect(details(page)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  return details(page);
}
async function more(card, name) {
  await button(card, "Item settings").click();
  await button(card.getByRole("region", { name: "Item settings" }), name).click();
}
async function snapshot(page, id) {
  const response = await page.request.get(`/api/spaces/${id}`);
  expect(response.ok()).toBe(true);
  return response.json();
}
async function drag(page, from, dx, dy) {
  await page.mouse.move(from.x, from.y); await page.mouse.down();
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 6 }); await page.mouse.up();
}
async function openAt(page, point) {
  await page.mouse.click(point.x, point.y, { button: "right" });
  await expect(menu(page)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}
async function createdAt(page, id, label, kind, expected) {
  const title = `Untitled ${label.toLowerCase()}`;
  const card = node(page, label, title);
  await expect(inlineTitle(card)).toBeFocused();
  await expect(inlineTitle(card)).toHaveValue(title);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const cardId = await card.getAttribute("data-space-node");
  const doc = await snapshot(page, id);
  const saved = doc.nodes.find(n => n.id === cardId);
  expect(saved).toMatchObject({ kind, title, body: "" });
  for (const axis of ["x", "y"]) expect(Math.abs(saved[axis] - expected[axis])).toBeLessThanOrEqual(1);
  return saved;
}
test.beforeEach(async ({ request }) => { await control(request, "reset", { spaceTools: true }); });

for (const touch of [false, true]) test.describe(`Space switcher on ${touch ? "touch" : "desktop"}`, () => {
  test.use({ hasTouch: touch, viewport: { width: touch ? 320 : 1440, height: 900 } });
  test("short breadcrumb opens a wider menu without shifting the canvas", async ({ page }, info) => {
    await login(page);
    const long = "Quarterly planning and engineering coordination for distributed teams";
    await spacePost(page, "", { title: long });
    await spacePost(page, "", { title: "default" });
    await page.locator("#spaces-tab").click();
    const trigger = active(page), list = page.getByRole("listbox", { name: "Space", exact: true });
    await expect(trigger).toBeEnabled();
    if (await trigger.textContent() !== "default") {
      await trigger.click();
      await list.getByRole("option", { name: "default", exact: true }).click();
    }
    await expect(trigger).toHaveText("default");
    await expect(canvas(page)).toBeVisible();
    const before = await canvas(page).boundingBox();
    if (touch) await trigger.tap(); else await trigger.press("Enter");
    const option = list.getByRole("option", { name: long, exact: true });
    await expect(option).toBeVisible();
    const popup = await list.boundingBox(), anchor = await trigger.boundingBox();
    expect(popup.width).toBeGreaterThan(anchor.width);
    expect(popup.width).toBeLessThanOrEqual(280);
    expect(popup.x).toBeGreaterThanOrEqual(0);
    expect(popup.x + popup.width).toBeLessThanOrEqual(page.viewportSize().width);
    expect(await canvas(page).boundingBox()).toEqual(before);
    if (touch) expect((await option.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath("space-switcher.png"), animations: "disabled" });
    if (touch) await option.tap();
    else {
      await page.keyboard.press("Escape"); await expect(trigger).toBeFocused();
      await trigger.press("Enter"); await page.keyboard.type("Quarterly"); await page.keyboard.press("Enter");
    }
    await expect(trigger).toHaveText(long);
    await expect(list).toBeHidden();
    await expect(button(page, "Space options")).toBeInViewport();
  });
});

for (const width of [1440, 390]) test(`Spaces opens straight onto the canvas at ${width}px`, async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width, height: 900 });
  await login(page);
  const { promise, resolve } = Promise.withResolvers();
  await page.route("/api/spaces", async route => {
    await promise;
    await route.fulfill({ json: { spaces: [] } });
  }, { times: 1 });
  const space = page.locator("#spaces-page");
  async function unobstructed() {
    await expect(canvas(page)).toBeVisible();
    await expect(space.getByRole("heading")).toHaveCount(0);
    await expect(space.getByRole("dialog")).toHaveCount(0);
    expect(await canvas(page).evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })).toBe(true);
  }
  try {
    await page.locator("#spaces-tab").click();
    await expect(canvas(page)).toHaveAttribute("aria-busy", "true");
    await unobstructed();
  } finally { resolve(); }
  await expect(button(page, "New space")).toBeEnabled();
  await unobstructed();
  const header = space.locator(".space-top");
  const headerHeight = (await header.boundingBox()).height;
  if (width === 1440) expect(headerHeight).toBe(48);
  else expect(headerHeight).toBeLessThanOrEqual(45);
  await expect(button(page, "New space")).toHaveText("");
  await expect(button(page, "Refresh space")).toHaveCount(0);
  const id = await create(page);
  await expect(active(page)).toHaveText("Space 1");
  await expect(header.getByRole("textbox")).toHaveCount(0);
  await button(page, "Space options").click();
  const options = page.getByRole("menu", { name: "Space options" });
  await options.getByRole("menuitem", { name: "Copy space link" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${new URL(page.url()).origin}/#space=${id}`);
  await button(page, "Space options").press("Enter");
  await options.getByRole("menuitem", { name: "Fit canvas" }).click();
  await expect(options).toBeHidden();
  await unobstructed();
  await canvas(page).click({ button: "right" });
  await expect(menu(page)).toBeVisible();
});

test("retrying a new space after a lost reply opens the same canvas", async ({ page }) => {
  await login(page);
  await page.locator("#spaces-tab").click();
  const first = await create(page);
  let stored;
  await page.route("/api/spaces", async route => {
    if (route.request().method() !== "POST" || stored) return route.continue();
    stored = await (await route.fetch()).json();
    await route.abort("failed");
  });
  await button(page, "New space").click();
  await expect(page.locator(".space-banner")).toBeVisible();
  await button(page, "New space").click();
  await expect(active(page)).toHaveAttribute("data-value", stored.id);
  await expect(active(page)).toHaveText("Space 2");
  const list = await (await page.request.get("/api/spaces")).json();
  expect(list.spaces.map(s => s.id).sort()).toEqual([first, stored.id].sort());
});

test("canvas inserts persist at the pointer after pan and zoom, including inside a focused frame", async ({ page, request }) => {
  await login(page);
  const id = await create(page);
  const box = await canvas(page).boundingBox();
  const shell = page.locator(".space-shell"), header = await shell.locator(".space-top").boundingBox();
  expect(box.y).toBeCloseTo(header.y + header.height, 0);
  const bounds = await shell.boundingBox();
  expect(box.y + box.height).toBeCloseTo(bounds.y + bounds.height, 0);
  await drag(page, { x: box.x + 20, y: box.y + 20 }, 79, -16);
  await button(page, "Zoom in").click();
  const origin = await canvas(page).locator(".space-world").evaluate(el => {
    const { x, y } = el.getBoundingClientRect();
    return { x, y };
  });
  const scale = parseFloat(await page.getByLabel("Zoom level").textContent()) / 100;
  expect(scale).toBeGreaterThan(1);
  const point = { x: Math.round(box.x + 84), y: Math.round(box.y + 76) };
  await openAt(page, point);
  await choice(page, "Frame").click();
  const frame = await createdAt(page, id, "Frame", "frame", { x: (point.x - origin.x) / scale, y: (point.y - origin.y) / scale });
  await inlineTitle(page).fill("Abandoned frame title");
  await inlineTitle(page).press("Escape");
  await expect(inlineTitle(page)).toHaveCount(0);
  expect((await snapshot(page, id)).nodes).toEqual([frame]);

  const frameCard = node(page, "Frame", frame.title);
  await button(frameCard, `Focus frame ${frame.title}`).click();
  await expect(button(page, "Show whole space")).toBeVisible();
  await button(page, "Fit canvas").click();
  for (const [label, kind] of [["Note", "note"], ["Work item", "work"], ["Reference", "reference"]]) {
    const rect = await frameCard.boundingBox(), zoom = rect.width / frame.width;
    const inside = { x: Math.round(rect.x + 48 * zoom), y: Math.round(rect.y + 94 * zoom) };
    await openAt(page, inside);
    await choice(page, label).click();
    const child = await createdAt(page, id, label, kind, {
      x: frame.x + (inside.x - rect.x) / zoom, y: frame.y + (inside.y - rect.y) / zoom,
    });
    expect(child.frameId).toBe(frame.id);
    const renamed = `${label} in frame`;
    await inlineTitle(page).fill(renamed);
    await inlineTitle(page).press("Enter");
    await expect(node(page, label, renamed)).toBeVisible();
    expect((await snapshot(page, id)).nodes.find(n => n.id === child.id)?.title).toBe(renamed);
    await button(page, "Undo creation").click();
    await expect(node(page, label, renamed)).toHaveCount(0);
    expect((await snapshot(page, id)).nodes).toEqual([frame]);
  }
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("a slow create shows a noninteractive preview until the single write is acknowledged", async ({ page, request }) => {
  await login(page);
  const id = await create(page), path = `/api/spaces/${id}/operations`;
  let posts = 0, held = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  page.on("request", r => { if (r.method() === "POST" && new URL(r.url()).pathname === path) posts++; });
  await page.route(path, async route => {
    const response = await route.fetch();
    held = true;
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    const rect = await canvas(page).boundingBox();
    await openAt(page, { x: rect.x + 42, y: rect.y + 38 });
    await choice(page, "Note").click();
    await expect.poll(() => held).toBe(true);
    const preview = canvas(page).locator("[data-space-pending]");
    await expect(preview).toBeVisible();
    await expect(canvas(page).locator("[data-space-node]")).toHaveCount(0);
    await expect(inlineTitle(page)).toHaveCount(0);
    const interceptsPointer = await preview.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    expect(interceptsPointer).toBe(false);
    release();
    const card = node(page, "Note", "Untitled note");
    await expect(inlineTitle(card)).toBeFocused();
    await expect(preview).toHaveCount(0);
    const cardId = await card.getAttribute("data-space-node");
    expect((await snapshot(page, id)).nodes).toEqual([expect.objectContaining({ id: cardId, title: "Untitled note" })]);
    expect(posts).toBe(1);
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { release(); }
});

test("a failed create clears its preview without resending; a later collaborator edit invalidates Undo", async ({ page }) => {
  await login(page);
  const id = await create(page), path = `/api/spaces/${id}/operations`;
  let writes = 0;
  page.on("request", r => { if (r.method() === "POST" && new URL(r.url()).pathname === path) writes++; });
  await page.route(path, route => route.fulfill({ status: 503, json: { code: "storage_unavailable", error: "Could not store this card." } }), { times: 1 });
  await button(page, "Add item").click();
  await choice(page, "Note").click();
  await expect(page.getByRole("alert")).toContainText("Could not store this card.");
  await expect(canvas(page).locator("[data-space-pending]")).toHaveCount(0);
  expect((await snapshot(page, id)).nodes).toEqual([]);
  expect(writes).toBe(1);

  await button(page, "Add item").click();
  await choice(page, "Note").click();
  await expect(inlineTitle(page)).toBeFocused();
  await inlineTitle(page).fill("My unfinished draft");
  await expect(button(page, "Undo creation")).toBeVisible();
  const doc = await snapshot(page, id);
  await spacePost(page, `/${id}/operations`, { requestId: randomUUID(), baseRevision: doc.revision,
    operations: [{ type: "update", id: doc.nodes[0].id, patch: { title: "Collaborator title" } }] });
  await expect(button(page, "Undo creation")).toHaveCount(0);
  await inlineTitle(page).press("Enter");
  await expect(inlineTitle(page)).toHaveValue("My unfinished draft");
  await expect(inlineTitle(page)).toHaveAttribute("aria-invalid", "true");
  await inlineTitle(page).press("Escape");
  await expect(node(page, "Note", "Collaborator title")).toBeVisible();
  expect(writes).toBe(2);
});

test("the keyboard menu dismisses without writes; project and search pin only the chosen generation", async ({ page, request }, info) => {
  await control(request, "session", { id: DOCS, patch: { connected: false } });
  await control(request, "session", { id: `${OTHER_MACHINE}:extension:archive`, patch: { title: "Documentation build", cwd: "/workspace/docs" } });
  await login(page);
  const id = await create(page);
  let writes = 0;
  page.on("request", r => {
    if (r.method() === "POST" && new URL(r.url()).pathname === `/api/spaces/${id}/operations`) writes++;
  });
  await canvas(page).press("Shift+F10");
  await expect(menu(page)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const entries = menu(page).getByRole("menuitem");
  await expect(entries.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(entries.nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(canvas(page)).toBeFocused();

  const box = await canvas(page).boundingBox();
  await openAt(page, { x: box.x + 55, y: box.y + 70 });
  await choice(page, "Session").click();
  const draft = canvas(page).locator("[data-space-node]").getByRole("region", { name: "Pin session" });
  await expect(button(draft, "Pin session")).toBeDisabled();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const project = draft.getByRole("combobox", { name: "Project", exact: true });
  await project.press("ArrowDown");
  await expect(draft.getByRole("listbox")).toBeVisible();
  await draft.getByRole("combobox", { name: "Source session" }).click();
  await expect(draft.getByRole("listbox")).toHaveCount(0);
  await project.press("ArrowDown");
  await project.press("Escape");
  await expect(draft.getByRole("listbox")).toHaveCount(0);
  await expect(project).toBeFocused();
  await project.press("Escape");
  await expect(draft).toHaveCount(0);
  expect(writes).toBe(0);

  await button(page, "Add item").press("Enter");
  await expect(menu(page)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await choice(page, "Session").click();
  const picker = page.getByRole("combobox", { name: "Source session", exact: true });
  await expect(picker).toBeVisible();
  const draftId = await draft.locator("..").getAttribute("data-space-node");
  await draft.getByRole("button", { name: "Show project options" }).click();
  const last = page.getByRole("option").last();
  await last.scrollIntoViewIfNeeded();
  await expect.poll(() => last.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })).toBe(true);
  await page.screenshot({ path: info.outputPath("pin-projects.png"), animations: "disabled" });
  await draft.getByRole("combobox", { name: "Project", exact: true }).fill("/workspace/docs");
  await expect(page.getByRole("option")).toHaveCount(2);
  await expect(page.getByRole("option").filter({ hasText: "review-node" })).toContainText("/workspace/docs");
  await page.getByRole("option").filter({ hasText: "dev-workstation" }).click();
  await picker.fill("Payments");
  await expect(page.getByRole("status").filter({ hasText: "No matches" })).toBeVisible();
  expect(writes).toBe(0);
  expect((await snapshot(page, id)).nodes).toEqual([]);
  await picker.fill("Documentation");
  const offline = page.getByRole("option", { name: /Documentation build/ });
  await expect(offline).toHaveCount(1);
  await expect(offline).toContainText("Session offline");
  await expect(offline).toContainText("dev-workstation");
  await offline.click();
  await expect(button(draft, "Pin session")).toBeEnabled();
  expect(writes).toBe(0);
  await button(draft, "Pin session").click();
  const card = node(page, "Session", "Documentation build");
  await expect(card).toBeVisible();
  await expect(inlineTitle(page)).toHaveCount(0);
  const doc = await snapshot(page, id);
  expect(doc.nodes).toEqual([expect.objectContaining({ id: draftId, kind: "session", sessionId: DOCS, generation: "generation-1", collapsed: true })]);
  expect(writes).toBe(1);
  await button(card, "Select Documentation build").click();
  await button(card, "Select Documentation build").press("Enter");
  await expect(inlineTitle(card)).toBeFocused();
  await inlineTitle(card).press("Escape");
  await more(card, "Remove");
  const remove = card.getByRole("region", { name: "Remove selection", exact: true });
  await button(remove, "Cancel").click();
  await expect(remove).toHaveCount(0);
  expect((await snapshot(page, id)).revision).toBe(doc.revision);
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("existing cards rename and change status in place without moving or overwriting another edit", async ({ page, request }) => {
  await login(page);
  const id = await create(page);
  const path = `/api/spaces/${id}/operations`;
  const initial = await spacePost(page, `/${id}/operations`, { requestId: randomUUID(), baseRevision: 0,
    operations: [{ type: "add", node: { id: randomUUID(), kind: "work", title: "Review", body: "Draft plan",
      status: "todo", x: 0, y: 0, width: 280, height: 224 } }] });
  let card = node(page, "Work item", "Review");
  const pick = button(card, "Select Review");
  await pick.press("F2");
  await expect(inlineTitle(card)).toBeFocused();
  await inlineTitle(card).fill("Abandon");
  await inlineTitle(card).press("Escape");
  await expect(pick).toBeFocused();
  expect((await snapshot(page, id)).revision).toBe(initial.revision);
  await pick.dblclick();
  await inlineTitle(card).fill("Publish");
  await inlineTitle(card).press("Enter");
  card = node(page, "Work item", "Publish");
  const status = card.getByRole("group", { name: "Status of Publish" });
  await button(status, "Doing").click();
  await expect(button(status, "Doing")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const edited = await snapshot(page, id);
  expect(edited.nodes[0]).toEqual({ ...initial.nodes[0], title: "Publish", status: "doing" });
  expect(edited.revision).toBe(initial.revision + 2);
  await page.route(path, async route => {
    await spacePost(page, `/${id}/operations`, { requestId: randomUUID(), baseRevision: edited.revision,
      operations: [{ type: "update", id: edited.nodes[0].id, patch: { body: "Updated by teammate" } }] });
    await route.continue();
  }, { times: 1 });
  const conflict = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "POST" && r.status() === 409);
  await button(status, "Done").click();
  expect((await conflict).request().postDataJSON().baseRevision).toBe(edited.revision);
  await expect(page.getByRole("alert")).toBeVisible();
  expect((await snapshot(page, id)).nodes[0]).toMatchObject({ status: "doing", body: "Updated by teammate" });
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test("note text and title edit on one click without opening a form or overwriting another edit", async ({ page }) => {
  await login(page);
  const id = await create(page);
  const card = await add(page, "Note", "Plan", "First draft");
  const before = await card.boundingBox();
  const oldTitle = card.getByRole("textbox", { name: "Rename Plan", exact: true }), slot = await oldTitle.boundingBox();
  const size = await oldTitle.evaluate(el => { el.dataset.original = "yes"; return getComputedStyle(el).fontSize; });
  await oldTitle.click({ position: { x: 8, y: 8 } });
  await expect(inlineTitle(card)).toHaveAttribute("data-original", "yes");
  expect(await inlineTitle(card).evaluate(el => el.selectionStart === el.selectionEnd)).toBe(true);
  expect(await inlineTitle(card).boundingBox()).toEqual(slot);
  await expect(inlineTitle(card)).toHaveCSS("font-size", size);
  await expect(inlineTitle(card)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(inlineTitle(card)).toHaveCSS("box-shadow", "none");
  await inlineTitle(card).fill("Release");
  await inlineTitle(card).press("Enter");
  const renamed = node(page, "Note", "Release"), text = noteText(renamed);
  await text.click();
  await text.fill("Saved by leaving the field");
  await text.press("Tab");
  await expect.poll(async () => (await snapshot(page, id)).nodes[0].body).toBe("Saved by leaving the field");
  expect(await renamed.boundingBox()).toEqual(before);
  const current = await snapshot(page, id);
  await text.fill("My unsaved draft");
  await Promise.all([
    page.waitForResponse(async r => r.url().endsWith(`/api/spaces/${id}`) && (await r.json()).revision > current.revision),
    spacePost(page, `/${id}/operations`, { requestId: randomUUID(), baseRevision: current.revision,
      operations: [{ type: "update", id: current.nodes[0].id, patch: { body: "Concurrent change" } }] }),
  ]);
  await text.press("Control+Enter");
  await expect(renamed.getByRole("alert")).toBeVisible();
  await expect(text).toHaveValue("My unsaved draft");
  await text.press("Escape");
  await expect(text).toHaveValue("Concurrent change");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(details(page)).toHaveCount(0);
});

for (const kind of ["Note", "Work item"]) test(`dragging a ${kind} keeps its appearance through a slow save and rolls back only on rejection`, async ({ page }) => {
  await login(page);
  const id = await create(page);
  await button(page, "Add item").click();
  await choice(page, kind).click();
  await inlineTitle(page).press("Escape");
  const title = `Untitled ${kind.toLowerCase()}`, card = node(page, kind, title);
  if (kind === "Work item") {
    await button(card, "Needs decision").click();
    await expect(card.getByLabel("Decision options", { exact: true })).toBeVisible();
  }
  await canvas(page).press("Escape");
  const viewport = await canvas(page).boundingBox(), before = await card.boundingBox();
  const path = `/api/spaces/${id}/operations`;
  const revision = (await snapshot(page, id)).revision;
  const grip = button(card, `Select ${title}`);
  await expect(grip).toHaveCSS("cursor", "grab");
  await expect(card.getByLabel(kind === "Note" ? "Note text" : "Body", { exact: true })).toHaveCSS("cursor", "text");
  await drag(page, { x: before.x + 45, y: before.y + 75 }, 40, 15);
  expect(await card.boundingBox()).toEqual(before);
  const originalGrip = await grip.boundingBox();
  await page.mouse.move(originalGrip.x + 10, originalGrip.y + 8); await page.mouse.down();
  await page.mouse.move(originalGrip.x + 50, originalGrip.y + 23, { steps: 4 });
  expect((await card.boundingBox()).x).toBeCloseTo(before.x + 40, 0);
  await expect(card).toHaveAttribute("data-selected", "false");
  await page.keyboard.press("Escape"); await page.mouse.up();
  expect(await card.boundingBox()).toEqual(before);
  expect((await snapshot(page, id)).revision).toBe(revision);
  await grip.click();
  await expect(card).toHaveAttribute("data-selected", "true");
  const field = kind === "Note" ? noteText(card) : card.getByLabel("Owner", { exact: true });
  await field.fill("Unfinished draft");
  const appearance = () => card.evaluate(el => [el, ...el.querySelectorAll("header button, input, textarea")].map(x => {
    const s = getComputedStyle(x); return [s.backgroundColor, s.borderColor, s.boxShadow, s.opacity];
  }));
  const originalAppearance = await appearance();
  for (const accept of [true, false]) {
    let release, posted = 0;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route(path, async route => {
      posted++;
      await gate;
      if (accept) await route.continue();
      else await route.fulfill({ status: 409, json: { error: "Move rejected" } });
    }, { times: 1 });
    const start = await card.boundingBox();
    const handle = await grip.boundingBox();
    try {
      await page.mouse.move(handle.x + 12, handle.y + 8); await page.mouse.down();
      await page.mouse.move(handle.x + 73, handle.y + 36, { steps: 6 });
      const held = await card.boundingBox();
      expect(await appearance()).toEqual(originalAppearance);
      expect(held.x - start.x).toBeCloseTo(61, 0);
      expect(held.y - start.y).toBeCloseTo(28, 0);
      expect(await canvas(page).boundingBox()).toEqual(viewport);
      await page.mouse.up();
      await expect.poll(() => posted).toBe(1);
      expect(await card.boundingBox()).toEqual(held);
      await expect(field).toBeFocused();
      await expect(field).toHaveValue("Unfinished draft");
      expect(await appearance()).toEqual(originalAppearance);
      await expect(page.locator(".space-feedback")).not.toContainText(/saving/i);
      if (accept) {
        const other = await page.context().newPage();
        try {
          await other.bringToFront();
          await page.bringToFront();
          const colors = await card.locator("textarea[readonly]").evaluateAll(els => els.map(el => getComputedStyle(el).backgroundColor));
          expect(colors).toEqual(Array(kind === "Note" ? 1 : 2).fill("rgba(0, 0, 0, 0)"));
        } finally { await other.close(); }
      }
      release();
      if (accept) {
        await expect(button(page, "Add item")).toBeEnabled();
        expect(await card.boundingBox()).toEqual(held);
        const doc = await snapshot(page, id);
        expect(doc.revision).toBe(revision + 1);
        expect(doc.nodes[0].owner ?? doc.nodes[0].body).toBe("");
        expect(await appearance()).toEqual(originalAppearance);
        await expect(page.locator(".space-feedback")).not.toContainText(/saved/i);
      } else {
        await expect(page.getByRole("alert")).toContainText("Move rejected");
        const saved = await snapshot(page, id);
        const discarded = await card.evaluate(el => new DOMMatrix(getComputedStyle(el).transform).m41);
        expect(discarded).toBe(saved.nodes[0].x);
        expect(start.x - before.x).toBeCloseTo(61, 0);
      }
    } finally { release(); }
  }
});

test("canvas edits and movement are shared across independent browsers; camera stays personal", async ({ page, browser, baseURL, request }, info) => {
  await login(page);
  const id = await create(page);
  const note = await add(page, "Note", "Plan", "First review draft");
  await expect(noteText(note)).toHaveValue("First review draft");
  await expect(page.getByRole("button", { name: "Undo creation", exact: true, disabled: false })).toHaveCount(0);
  const original = (await snapshot(page, id)).nodes[0];
  const handle = await button(note, "Select Plan").boundingBox();
  await drag(page, { x: handle.x + 20, y: handle.y + 12 }, 82, -34);
  await expect.poll(async () => (await snapshot(page, id)).nodes[0].x).toBe(original.x + 82);
  const moved = await snapshot(page, id);
  expect(moved.nodes[0].y).toBe(original.y - 34);
  const before = await note.boundingBox(), viewport = await canvas(page).boundingBox();
  await drag(page, { x: viewport.x + 12, y: viewport.y + 12 }, 71, 35);
  const panned = await note.boundingBox();
  expect(panned.x - before.x).toBeCloseTo(71, 0);
  expect(panned.y - before.y).toBeCloseTo(35, 0);
  await button(page, "Zoom in").click();
  await expect.poll(async () => (await note.boundingBox()).width).toBeGreaterThan(panned.width);
  expect((await snapshot(page, id)).revision).toBe(moved.revision);
  await page.screenshot({ path: info.outputPath("space-canvas.png"), animations: "disabled" });

  const other = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 } });
  try {
    const second = await other.newPage();
    await login(second);
    await second.locator("#spaces-tab").click();
    await expect(active(second)).toHaveAttribute("data-value", id);
    await expect(noteText(node(second, "Note", "Plan"))).toHaveValue("First review draft");
    const ownZoom = await page.getByLabel("Zoom level").textContent();
    await expect(second.getByLabel("Zoom level")).not.toHaveText(ownZoom);
    const draft = await edit(page, "Plan");
    await draft.getByLabel("Body", { exact: true }).fill("Ready for review");
    const concurrent = await edit(second, "Plan");
    await concurrent.getByLabel("Title", { exact: true }).fill("Updated plan");
    await button(concurrent, "Save item").click();
    await expect(node(second, "Note", "Updated plan")).toBeVisible();
    await page.bringToFront();
    await expect(draft).toContainText("Updated plan", { timeout: 12_000 });
    await expect(button(draft, "Save item")).toBeDisabled();
    await expect(draft.getByLabel("Body", { exact: true })).toHaveValue("Ready for review");
    await button(draft, "Keep my edits").click();
    await button(draft, "Save item").click();
    await expect(noteText(node(page, "Note", "Updated plan"))).toHaveValue("Ready for review");
    await second.reload();
    await expect(noteText(node(second, "Note", "Updated plan"))).toHaveValue("Ready for review");
    await page.reload();
    await expect(page.getByLabel("Zoom level")).toHaveText(ownZoom);
    expect((await snapshot(page, id)).nodes[0]).toMatchObject({ id: original.id, x: original.x + 82, y: original.y - 34,
      title: "Updated plan", body: "Ready for review" });
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { await other.close(); }
});

test("a change announced during a slow read appears without waiting for polling", async ({ page }) => {
  let changes = 0;
  page.on("websocket", socket => socket.on("framereceived", frame => {
    const message = JSON.parse(String(frame.payload));
    if (message.type === "changed" && message.spaces) changes++;
  }));
  await login(page);
  const { id } = await spacePost(page, "", { title: "Live review" });
  let captured = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(`/api/spaces/${id}`, async route => {
    const response = await route.fetch();
    captured = true;
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await page.locator("#spaces-tab").click();
    await expect.poll(() => captured).toBe(true);
    const announced = changes;
    await spacePost(page, `/${id}/operations`, { baseRevision: 0, requestId: randomUUID(),
      operations: [{ type: "add", node: { id: randomUUID(), kind: "note", title: "New while reading", body: "",
        x: 0, y: 0, width: 240, height: 160 } }] });
    await expect.poll(() => changes).toBeGreaterThan(announced);
    release();
    await expect(node(page, "Note", "New while reading")).toBeAttached();
  } finally { release(); }
});

test("a confirmed handoff sends only its grant to an eligible exact session; agent writeback updates the card", async ({ page, request }) => {
  await login(page);
  const spaceId = await create(page);
  const work = await add(page, "Work item", "Prepare release", "Private release checklist");
  const workId = await work.getAttribute("data-space-node");
  const reference = await add(page, "Reference", "Design notes", "Private reference body", async form => {
    await form.getByLabel("URL", { exact: true }).fill("https://example.com/design");
    await form.getByLabel("URL", { exact: true }).press("Enter");
  });
  const refId = await reference.getAttribute("data-space-node");
  await button(page, "Fit canvas").click();
  await button(work, "Select Prepare release").click();
  await button(reference, "Select Design notes").click({ modifiers: ["Shift"] });
  await expect(page.getByRole("toolbar", { name: "Selection actions" })).toHaveCount(0);
  await more(reference, "Link selection");
  await reference.getByLabel("Relationship label", { exact: true }).fill("informed by");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await button(page, "Create link").click();
  await expect(page.locator("[data-space-link]")).toHaveText("informed by");
  expect((await snapshot(page, spaceId)).links).toEqual([expect.objectContaining({ from: workId, to: refId, label: "informed by" })]);
  // Only the work item, not its linked reference, is authorized.
  await canvas(page).press("Escape");
  await button(work, "Select Prepare release").click({ button: "right" });
  await button(work.getByRole("region", { name: "Item settings" }), "Hand off").click();
  const dialog = work.getByRole("region", { name: "Hand off context" }), picker = dialog.getByRole("combobox", { name: "Target session", exact: true });
  const project = dialog.getByRole("combobox", { name: "Project", exact: true }), send = button(dialog, "Send context");
  let grants = 0;
  page.on("request", r => { if (r.method() === "POST" && r.url().endsWith(`/api/spaces/${spaceId}/grants`)) grants++; });
  await expect(dialog).toContainText("Prepare release");
  await expect(dialog).not.toContainText("Design notes");
  await picker.fill("Payments");
  await page.getByRole("option", { name: /Payments API/ }).click();
  await expect(send).toBeEnabled();
  await picker.press("Enter");
  await picker.fill("Documentation");
  await expect(picker).toHaveValue("Documentation");
  await expect(send).toBeDisabled();
  const unsupported = page.getByRole("option", { name: /Documentation build/ });
  await expect(unsupported).toBeDisabled();
  await expect(unsupported).toContainText("Space tools unavailable");
  await picker.press("Enter");
  await picker.fill("Payments");
  await picker.press("ArrowDown");
  await picker.press("Enter");
  await expect(send).toBeEnabled();
  await project.fill("/workspace/docs");
  await expect(send).toBeDisabled();
  await page.getByRole("option", { name: /docs/ }).click();
  await expect(dialog.getByRole("status")).toContainText("No handoff targets in this project");
  await expect(dialog.getByRole("status")).toContainText("updated abr extension");
  await project.fill("/workspace/archive");
  await page.getByRole("option", { name: /archive/ }).click();
  await expect(dialog.getByRole("status")).toContainText("Reconnect an offline session");
  await button(dialog, "Show project options").click();
  await page.getByRole("option", { name: "All projects" }).click();
  await picker.fill("Payments");
  await page.getByRole("option", { name: /Payments API/ }).click();
  await control(request, "session", { id: PAYMENTS, patch: { generation: "generation-2" } });
  await expect(send).toBeDisabled();
  await picker.fill("Payments");
  await page.getByRole("option", { name: /Payments API/ }).click();
  await expect(dialog.getByRole("status")).toContainText("dev-workstation");
  expect(grants).toBe(0);
  expect((await control(request, "commands")).commands).toHaveLength(0);
  const grant = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith(`/api/spaces/${spaceId}/grants`));
  await send.click();
  const receipt = await grant;
  expect(receipt.ok()).toBe(true);
  expect(receipt.request().postDataJSON()).toMatchObject({ sessionId: PAYMENTS, generation: "generation-2", nodeIds: [workId] });
  const { handoffId } = await receipt.json();
  await expect.poll(async () => (await control(request, "commands")).commands.length).toBe(1);
  const [cmd] = (await control(request, "commands")).commands;
  expect(cmd).toMatchObject({ kind: "prompt", sessionId: PAYMENTS, generation: "generation-2" });
  expect(cmd.text).toContain(handoffId);
  expect(cmd.text).toContain("abr_space_read"); expect(cmd.text).toContain("abr_space_apply");
  for (const privateValue of ["Private release checklist", "Private reference body", "example.com/design", refId]) expect(cmd.text).not.toContain(privateValue);
  const binding = { generation: cmd.generation, sessionId: PAYMENTS, handoffId };
  const rejected = await control(request, "space-tool", { ...binding, sessionId: DOCS });
  expect(rejected.ok).toBe(false);
  const scoped = await control(request, "space-tool", binding);
  expect(scoped.ok).toBe(true);
  const context = JSON.parse(scoped.text);
  expect(context.nodes.map(n => n.id)).toEqual([workId]);
  expect(context.links).toHaveLength(0);
  const writeback = await control(request, "space-tool", { ...binding, batch: { requestId: randomUUID(), baseRevision: context.revision,
    operations: [{ type: "update", id: workId, patch: { status: "decision", body: "Approve the release window." } }] } });
  expect(writeback.ok, writeback.text).toBe(true);
  await expect(work.getByLabel("Body", { exact: true })).toHaveValue("Approve the release window.");
  await button(work, "Select Prepare release").click();
  await expect(work).toHaveAttribute("data-selected", "true");
  await more(work, "Unlink: Prepare release → informed by → Design notes");
  await expect(page.locator("[data-space-link]")).toHaveCount(0);
  expect((await snapshot(page, spaceId)).nodes).toHaveLength(2);
  expect((await control(request, "commands")).commands).toHaveLength(1);
});

test("frame selection and focus links reopen just that region without changing sessions or drafts", async ({ page, context, request }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await expandSessionProjects(page);
  await page.locator(`.session-card[data-session-id="${DOCS}"]`).click();
  await page.locator("#message").fill("Private session draft");
  const id = await create(page);
  await add(page, "Note", "First", "Owned item");
  await add(page, "Note", "Second", "Related item");
  await add(page, "Note", "Outside", "Keep out of focused view");
  await button(page, "Fit canvas").click();
  await button(page, "Select First").click();
  await button(page, "Select Second").click({ modifiers: ["Shift"] });
  await more(node(page, "Note", "Second"), "Frame selection");
  await page.getByLabel("Frame title", { exact: true }).fill("Release gate");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await button(page, "Create frame").click();
  const frame = node(page, "Frame", "Release gate");
  await expect(frame).toHaveAttribute("data-selected", "true");
  const frameId = await frame.getAttribute("data-space-node");
  const members = (await snapshot(page, id)).nodes.filter(n => n.frameId === frameId);
  expect(members.map(n => n.title).sort()).toEqual(["First", "Second"]);
  await button(frame, "Fold frame").click();
  await expect(node(page, "Note", "First")).toHaveCount(0);
  await expect(node(page, "Note", "Outside")).toHaveCount(1);
  await more(frame, "Copy focus link");
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(link).hash).toBe(`#space=${id}&frame=${frameId}`);
  const reopened = await context.newPage();
  try {
    await reopened.goto(link);
    await expect(reopened.locator("#spaces-tab")).toHaveAttribute("aria-selected", "true");
    await expect(node(reopened, "Frame", "Release gate")).toBeVisible();
    await expect(node(reopened, "Note", "First")).toBeVisible();
    await expect(node(reopened, "Note", "Outside")).toHaveCount(0);
    await button(reopened, "Show whole space").click();
    await expect(node(reopened, "Note", "Outside")).toBeVisible();
    expect((await control(request, "commands")).commands).toHaveLength(0);
  } finally { await reopened.close(); }
  await page.locator("#sessions-tab").click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  await expect(page.locator("#message")).toHaveValue("Private session draft");
});

test("the session wall template pins exact registered sessions read-only until one is opened", async ({ page, request }) => {
  await login(page);
  const id = await create(page);
  const reads = [];
  page.on("request", r => {
    if (/\/api\/sessions\/[^/]+\/(?:events|sync|bootstrap)$/.test(new URL(r.url()).pathname)) reads.push(r.url());
  });
  await button(page, "Space options").click();
  await page.getByRole("menuitem", { name: "Session wall", exact: true }).click();
  const preview = page.getByRole("region", { name: "Session wall", exact: true });
  await expect(preview).toContainText("Documentation build");
  await expect(preview).not.toContainText("Worker process");
  await button(preview, "Add session wall").click();
  await expect(preview).toHaveCount(0);
  const doc = await snapshot(page, id), frame = doc.nodes.find(n => n.kind === "frame");
  const sessions = (await (await page.request.get("/api/sessions")).json()).sessions.filter(s => s.adapter === "extension");
  const pins = doc.nodes.filter(n => n.kind === "session");
  expect(pins.map(n => [n.sessionId, n.generation]).sort()).toEqual(sessions.map(s => [s.id, s.generation]).sort());
  expect(pins.every(n => n.frameId === frame.id && n.collapsed)).toBe(true);
  await expect(page.locator(".session-conversation")).toHaveCount(0);
  expect(reads).toEqual([]);
  const docs = node(page, "Session", "Documentation build");
  await button(docs, "Expand conversation").click();
  await expect(docs.getByRole("log")).toContainText("Documentation build is complete");
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(url => url.includes(encodeURIComponent(DOCS)))).toBe(true);
  await button(docs, "Open session").click();
  await expect(page.locator(".conversation-heading h1")).toHaveText("Documentation build");
  expect((await control(request, "commands")).commands).toHaveLength(0);
});

test.describe("touch space", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("long-press to create on mobile, pan by touch, zoom, answer on the card and restore", async ({ page, request }, info) => {
    await login(page);
    const id = await create(page);
    const header = page.locator(".space-top");
    expect((await header.boundingBox()).height).toBeLessThanOrEqual(45);
    await button(page, "Space options").tap();
    await expect(page.getByRole("menu", { name: "Space options" })).toBeVisible();
    await button(page, "Space options").tap();
    await expect(page.getByRole("menu", { name: "Space options" })).toBeHidden();
    const surface = await canvas(page).boundingBox();
    const finger = await page.context().newCDPSession(page);
    try {
      const start = { x: Math.round(surface.x + 36), y: Math.round(surface.y + 64) };
      await finger.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
      await expect(menu(page)).toBeVisible();
      await finger.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await choice(page, "Work item").tap();
    } finally { await finger.detach(); }
    const work = await finishItem(page, "Work item", "Choose rollout", "Can we proceed?", async form => {
      await button(form, "Needs decision").tap();
      await page.screenshot({ path: info.outputPath("mobile-item-editor.png"), animations: "disabled" });
      await form.getByLabel("Owner", { exact: true }).fill("Release captain");
      await form.getByLabel("Owner", { exact: true }).press("Enter");
      await form.getByLabel("Next step", { exact: true }).fill("Approve window");
      await form.getByLabel("Next step", { exact: true }).press("Enter");
    });
    await expect(canvas(page)).toBeVisible();
    const rect = await canvas(page).boundingBox(), before = await work.boundingBox();
    const pan = await page.context().newCDPSession(page);
    try {
      const handle = await button(work, "Select Choose rollout").boundingBox();
      const grip = { x: Math.round(handle.x + 14), y: Math.round(handle.y + 12) };
      await pan.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [grip] });
      await pan.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: grip.x + 20, y: grip.y + 12 }] });
      await pan.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(async () => (await work.boundingBox()).x - before.x).toBeCloseTo(20, 0);
      const start = { x: Math.round(rect.x + 12), y: Math.round(rect.y + 26) };
      await pan.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
      await pan.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: start.x + 61, y: start.y + 45 }] });
      await pan.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } finally { await pan.detach(); }
    await expect.poll(async () => (await work.boundingBox()).x - before.x).toBeCloseTo(81, 0);
    await expect(menu(page)).toHaveCount(0);
    await button(page, "Zoom out").tap();
    await expect.poll(async () => (await work.boundingBox()).width).toBeLessThan(before.width);
    await button(page, "Fit canvas").tap();
    await button(work, "Select Choose rollout").tap();
    await expect(work).toHaveAttribute("data-selected", "true");
    await expect(work.getByLabel("Next step", { exact: true })).toHaveValue("Approve window");
    await page.screenshot({ path: info.outputPath("mobile-focused-decision.png"), animations: "disabled" });
    await button(page, "Answer decision").tap();
    const answer = work.getByRole("region", { name: "Answer decision", exact: true });
    await answer.getByRole("textbox", { name: "Decision answer", exact: true }).fill("Approved for Friday.");
    await button(answer, "Record decision").tap();
    await expect(work).toContainText("Approved for Friday.");
    await page.reload();
    await expect(work).toContainText("Approved for Friday.");
    await expect(button(work, "Answer decision")).toHaveCount(0);
    expect((await snapshot(page, id)).nodes[0]).toMatchObject({ kind: "work", status: "doing", owner: "Release captain",
      body: "Can we proceed?", decisionAnswer: "Approved for Friday." });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect((await control(request, "commands")).commands).toHaveLength(0);
  });
});
