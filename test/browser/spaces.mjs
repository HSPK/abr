import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { TEST_TOKEN, CONTROL_URL, PAYMENTS, DOCS } from "./fixtures.mjs";

export async function control(request, action, data = {}) {
  const response = await request.post(`${CONTROL_URL}/${action}`, { headers: { authorization: `Bearer ${TEST_TOKEN}` }, data });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

export async function login(page) {
  await page.goto("/");
  await page.locator("#token").fill(TEST_TOKEN);
  await page.locator("#connect").click();
  await expect(page.locator("#app")).toBeVisible();
}

export async function spacePost(page, path, data) {
  const response = await page.request.post(`/api/spaces${path}`, {
    headers: { origin: new URL(page.url()).origin }, data,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

const pins = new WeakMap();
export const pin = (page, sessionId = PAYMENTS) => {
  const id = pins.get(page)?.get(sessionId);
  if (!id) throw new Error(`Missing session pin fixture: ${sessionId}`);
  return page.locator(`[data-space-node="${id}"]`);
};

/** Create a real, server-backed document without hiding interaction under test in UI setup. */
export async function openSessionSpace(page, sessionIds = [PAYMENTS, DOCS], { collapsed = false } = {}) {
  const doc = await spacePost(page, "", { title: `Session fixture ${randomUUID()}` });
  const inventory = await (await page.request.get("/api/sessions")).json();
  const narrow = page.viewportSize().width < 700;
  const entries = sessionIds.map((id, i) => {
    const session = inventory.sessions.find(s => s.id === id);
    if (!session) throw new Error(`Missing inventory session: ${id}`);
    return { type: "add", node: { id: randomUUID(), kind: "session", sessionId: id, generation: session.generation,
      title: session.title, body: "", x: narrow ? -24 : i * 424, y: narrow ? i * 326 - 24 : 0,
      width: narrow ? page.viewportSize().width - 16 : 410, height: narrow ? 312 : 400, collapsed } };
  });
  await spacePost(page, `/${doc.id}/operations`, { requestId: randomUUID(), baseRevision: doc.revision, operations: entries });
  pins.set(page, new Map(entries.map(({ node }) => [node.sessionId, node.id])));
  await page.locator("#spaces-tab").click();
  const switcher = page.locator("#space-switcher");
  await expect(switcher).toBeEnabled();
  if (await switcher.getAttribute("data-value") !== doc.id) {
    await switcher.click();
    await page.getByRole("option", { name: doc.title, exact: true }).click();
  }
  await expect(pin(page, sessionIds[0])).toBeVisible();
  return doc.id;
}
