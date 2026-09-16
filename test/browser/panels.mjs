export async function openUserIndex(page) {
  if (await page.locator("#user-message-rail").isHidden()) {
    if (!await page.locator("#user-index-toggle").isVisible()) await openWorkspaceControls(page);
    await page.locator("#user-index-toggle").click();
  }
}

export async function openWorkspaceControls(page) {
  if (await page.locator("#workspace-controls").isHidden()) await page.locator("#workspace-menu-toggle").click();
}
