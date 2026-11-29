import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const html = readFileSync(resolve("web/index.html"), "utf8");
const read = (path: string) => readFileSync(resolve(`web/src/${path}`), "utf8");
const shell = ["app/App.tsx", "features/sessions/dialogs.tsx", "features/notifications/page.tsx", "features/timeline/navigation-panel.tsx"].map(read).join("\n");
const components = ["components/icon.tsx", "components/modal.tsx", "components/notice.tsx", "features/sessions/list.tsx"].map(read).join("\n");
const app = ["app/controller.ts", "app/auth.ts", "app/events.ts", "app/commands.ts", "app/session-actions.ts", "shared/request.ts"].map(read).join("\n");
const renderer = read("features/timeline/renderer.tsx");
const markdown = read("features/timeline/markdown-cache.ts") + read("shared/markdown-fragment.ts");
const css = read("styles/style.css");

test("console assets retain strict same-origin CSP and no inline event handlers", () => {
  assert.match(html, /<script type="module" src="\/src\/app\/App\.tsx"><\/script>/);
  assert.doesNotMatch(html, /\bon\w+\s*=|\bstyle\s*=|<style\b/i);
  assert.doesNotMatch(html + css, /https?:\/\/|@import\b/i);
  assert.doesNotMatch(app + renderer + markdown, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/);
  assert.match(renderer, /markdownCache\.read\(/);
  assert.match(markdown, /sanitizeMarkdownFragment\(html\)/);
  assert.match(markdown, /DOMPurify\.sanitize/);
  assert.match(markdown, /RETURN_DOM_FRAGMENT: true/);
  assert.match(renderer, /secureMarkdownLinks\(/);
  assert.match(markdown, /noopener noreferrer/);
});

test("bearer tokens are not persisted by JavaScript; authentication uses HttpOnly cookie endpoints", () => {
  assert.match(shell, /id="token"[^>]*type="password"[^>]*autocomplete="off"/);
  assert.doesNotMatch(app, /localStorage|sessionStorage|indexedDB|document\.cookie/);
  assert.doesNotMatch(read("app/page-state.ts") + read("app/page-state-storage.ts"), /ui\.token|loginToken|document\.cookie|indexedDB/);
  assert.match(read("app/page-state.ts"), /window\.localStorage, options\.notify, READING_STATE_KEY, readingStateSchema/);
  assert.match(read("app/page-state-storage.ts"), /readingStateSchema = pageStateSchema\.pick\(/);
  assert.match(app, /redirect: "error"/);
  assert.doesNotMatch(app, /state\.token/);
  assert.match(app, /state\.authenticated = false/);
  assert.match(app, /credentials: "same-origin"/);
  assert.match(app, /\/api\/auth\/session/);
  assert.match(app, /\/api\/auth\/logout/);
  assert.match(app, /state\.drafts\.clear\(\)/);
  assert.doesNotMatch(app, /error\.message|notice\([^\n;]*result\.error/);
  assert.doesNotMatch(html, /name="token"/);
});

test("console declares keyboard-accessible navigation, safety confirmation and reduced-motion support", () => {
  for (const id of ["token", "message"]) assert.ok(shell.includes(`for="${id}"`));
  assert.match(shell, /InventoryToolbar searchId="session-search" label="Search sessions"/);
  assert.match(read("components/inventory.tsx"), /<label[^>]+for=\{props.searchId\}/);
  assert.match(shell, /id="workspace-tabs"[^>]*role="tablist"/);
  assert.doesNotMatch(html, /id="event-tabs"|id="event-search"|id="search-results"|id="target-title"|id="sessions-heading"/);
  assert.doesNotMatch(html + app, /timeline-options/);
  assert.doesNotMatch(html, /id="previous-user"|id="next-user"|id="pause-events"|id="crypto-warning"|id="history-window"/);
  assert.match(shell, /id="user-message-rail"/);
  assert.match(shell, /role="log"/);
  assert.match(shell, /<Modal id="interrupt-dialog"/);
  assert.doesNotMatch(components + app + shell, /Sent messages|refreshDeliveryPanel|updateReceipts/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /:focus-visible/);
  assert.match(app, /TimelineController/);
  assert.match(css, /scrollbar-width:\s*thin/);
});

test("tool pills use a neutral baseline and failure tint while chrome has no focus outlines", () => {
  assert.doesNotMatch(css, /data-tool-color=/);
  assert.match(css, /\.tool-call\[data-tool-status="Failed"\],[^{]+\{[^}]*--tool-ink:/);
  assert.match(css, /\.tool-call > \.tool-badge\s*\{[^}]*height: 28px/);
  const chrome = `${/:root\s*\{[^}]*\}/.exec(css)?.[0] ?? ""}${/\.tool-call\s*\{[^}]*--tool-ink:[^}]*\}/.exec(css)?.[0] ?? ""}`;
  assert.ok(chrome.includes("--tool-ink"));
  for (const [, value] of chrome.matchAll(/#([a-f\d]{3,8})(?![a-z\d_-])/gi)) {
    assert.ok(value);
    if (value.toLowerCase() === "2da44e") continue;
    const hex = value.length <= 4 ? value.slice(0, 3).split("").map((digit) => digit + digit).join("") : value.slice(0, 6);
    assert.equal(hex.slice(0, 2), hex.slice(2, 4));
    assert.equal(hex.slice(2, 4), hex.slice(4, 6));
  }
  assert.doesNotMatch(chrome, /linear-gradient|radial-gradient|box-shadow\s*:\s*inset|border-left\s*:/);
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*0/);
  assert.doesNotMatch(css, /outline-offset|outline:\s*[1-9]/);
  assert.doesNotMatch(html, /class="overview"|class="route-plate"|class="empty-route"|id="target-meta"/);
  assert.doesNotMatch(html, /Load earlier events|Resume Live|Lock console/i);
  assert.match(css, /\.connection-dot\.connected \.connection-light/);
});
