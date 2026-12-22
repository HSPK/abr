import { expect } from "@playwright/test";

export async function sidebarColors(page) {
  return page.evaluate(() => {
    const sample = document.createElement("span");
    document.querySelector("#session-panel").append(sample);
    const color = name => {
      sample.style.color = `var(--${name})`;
      return getComputedStyle(sample).color;
    };
    const colors = { background: color("sidebar-bg"), label: color("nav-label"), muted: color("muted"),
      text: color("text"), hover: color("hover"), selected: color("selected") };
    sample.remove();
    return colors;
  });
}

export async function expectDisclosure(trigger, body, open, { floating = false, reduced = false } = {}) {
  await body.evaluate(element => {
    window.addEventListener("click", () => {
      const effect = element.getAnimations().find(item => item.effect.getKeyframes().some(frame => frame.opacity))?.effect;
      window.disclosure = { inert: element.inert, frames: effect?.getKeyframes() ?? [] };
    }, { once: true });
  });
  await trigger.click();
  const { inert, frames } = await body.page().evaluate(() => window.disclosure);
  expect(inert).toBe(!open);
  if (reduced) expect(frames).toEqual([]);
  else {
    expect(frames.map(frame => Number(frame.opacity))).toEqual(open ? [0, 1] : [1, 0]);
    if (!floating) {
      expect(parseFloat(frames[open ? 0 : 1].height)).toBe(0);
      expect(parseFloat(frames[open ? 1 : 0].height)).toBeGreaterThan(0);
    }
  }
  if (open) await expect(body).toBeVisible();
  else await expect(body).toBeHidden();
  await expect.poll(() => body.evaluate(el => el.getAnimations().length)).toBe(0);
}

export async function expectMenuSpacing(rows) {
  const [first, second] = await rows.evaluateAll(items => items.slice(0, 2).map(item => {
    const { top, bottom } = item.getBoundingClientRect();
    const style = getComputedStyle(item);
    const inset = edge => style.backgroundClip === "padding-box" && style[`border${edge}Color`] === "rgba(0, 0, 0, 0)"
      ? parseFloat(style[`border${edge}Width`]) : 0;
    return { top, bottom, fillTop: top + inset("Top"), fillBottom: bottom - inset("Bottom") };
  }));
  expect(second.top).toBeCloseTo(first.bottom);
  expect(second.fillTop - first.fillBottom).toBeCloseTo(2);
}

export async function expectDividerCentered(handle, before, after, orientation = "vertical") {
  await expect(handle).toBeVisible();
  await expect.poll(async () => {
    const [grip, first, last] = await Promise.all([handle.boundingBox(), before.boundingBox(), after.boundingBox()]);
    if (!grip || !first || !last) throw new Error("Divider and adjacent panels must be visible");
    const position = orientation === "vertical" ? "x" : "y", size = orientation === "vertical" ? "width" : "height";
    return Math.abs(grip[position] + grip[size] / 2 - (first[position] + first[size] + last[position]) / 2);
  }, { message: "Divider must be centered between its adjacent panels" }).toBeLessThan(0.6);
}

export async function openUserIndex(page) {
  if (await page.locator("#user-index-panel[hidden]").count()) {
    if (await page.locator("#workspace-pages[inert]").count()) await page.locator("#session-pin").click();
    await page.locator("#user-overview").press("ArrowRight");
  }
}

export async function openWorkspaceControls(page) {
  if (await page.locator("#settings-page").isHidden()) {
    await openSidebar(page);
    await page.locator("#workspace-menu-toggle").click();
  }
}

export async function openSidebar(page) {
  if (await page.locator("#session-panel").getAttribute("inert") !== null) {
    await page.getByRole("button", { name: "Open sidebar", exact: true }).click();
  }
}

export async function openLaunchDialog(page) {
  await page.locator("#session-add").click();
  await page.getByRole("button", { name: "New session options" }).click();
  await page.getByRole("menuitem", { name: "Start session" }).click();
}

export async function chooseSessionFilter(page, kind, value) {
  await openSidebar(page);
  if (await page.locator("#sessions-tab").getAttribute("aria-expanded") !== "true") await page.locator("#sessions-tab").click();
  if (await page.locator("#registry-options").isHidden()) await page.locator("#filter-toggle").click();
  await page.locator(`#${kind}-filter`).click();
  await page.locator(`#registry-options .filter-choices [role="option"][data-value=${JSON.stringify(value)}]`).click();
}

export async function chooseMachineStatus(page, status) {
  const label = { all: "All states", online: "Online", offline: "Offline" }[status];
  if (!label) throw new Error("Unknown machine filter fixture");
  await showMachineList(page);
  if (!await page.locator("#machine-status-filter").isVisible()) await sidebarAction(page, "machines", "Filter machines");
  await page.locator("#machine-status-filter").click();
  await page.getByRole("option", { name: label, exact: true }).click();
}

export async function sidebarAction(page, group, name) {
  await page.locator(`#${group}-tab`).click({ button: "right" });
  await page.getByRole("menuitem", { name, exact: true }).click();
}

export async function openMachine(page, id) {
  await showMachineList(page);
  await page.locator(`.machine-row[data-machine-id="${id}"] .machine-select`).click();
}

export async function showMachineList(page) {
  await openSidebar(page);
  if (await page.locator("#machines-tab").getAttribute("aria-expanded") !== "true") await page.locator("#machines-tab").click();
}

export async function newMachineTab(page, kind) {
  await page.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menuitem", { name: kind === "files" ? "Files" : "Terminal", exact: true }).click();
}
