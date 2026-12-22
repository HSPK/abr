import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const html = readFileSync(resolve("web/index.html"), "utf8");
const read = (path: string) => readFileSync(resolve(`web/src/${path}`), "utf8");
const shell = ["app/App.tsx", "app/navigation.tsx", "features/sessions/dialogs.tsx", "features/timeline/navigation-panel.tsx"].map(read).join("\n");
const components = ["components/icon.tsx", "components/modal.tsx", "components/notice.tsx", "features/sessions/list.tsx"].map(read).join("\n");
const app = ["app/controller.ts", "app/auth.ts", "app/events.ts", "app/commands.ts", "app/session-actions.ts", "shared/request.ts"].map(read).join("\n");
const renderer = read("features/timeline/renderer.tsx");
const markdown = read("features/timeline/markdown-cache.ts") + read("shared/markdown-fragment.ts");
const css = read("styles/style.css");

test("console assets retain strict same-origin CSP and no inline event handlers", () => {
  assert.match(html, /<script type="module" src="\/src\/app\/App\.tsx"><\/script>/);
  assert.doesNotMatch(html, /\bon\w+\s*=|\bstyle\s*=|<style\b/i);
  assert.doesNotMatch(html + css + read("styles/typography.css"), /https?:\/\/|@import\b/i);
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
  assert.doesNotMatch(app, /error\.message|notice\([^\n;]*(?<!\bsafe\()result\.error/);
  assert.doesNotMatch(html, /name="token"/);
});

test("console declares keyboard-accessible workspace navigation", () => {
  for (const id of ["token", "message"]) assert.ok(shell.includes(`for="${id}"`));
  assert.match(shell, /InventoryToolbar searchId="session-search" label=\{issueMode\(\) \? "Search issues" : "Search sessions"\}/);
  assert.match(read("components/inventory.tsx"), /<label[^>]+for=\{props.searchId\}/);
  assert.match(shell, /<nav id="workspace-tabs"[^>]*aria-label="Workspace"/);
  assert.doesNotMatch(html, /id="event-tabs"|id="event-search"|id="search-results"|id="target-title"|id="sessions-heading"/);
  assert.doesNotMatch(html + app, /timeline-options/);
  assert.doesNotMatch(html, /id="previous-user"|id="next-user"|id="pause-events"|id="crypto-warning"|id="history-window"/);
  assert.match(shell, /id="user-message-rail"/);
  assert.match(shell, /role="log"/);
  assert.match(shell, /id="interrupt"[^>]*aria-label="Interrupt session"/);
  assert.doesNotMatch(components + app + shell, /Sent messages|refreshDeliveryPanel|updateReceipts/);
  assert.match(css, /:focus-visible/);
  assert.match(app, /TimelineController/);
  assert.match(css, /scrollbar-width:\s*thin/);
});

test("tool pills use a neutral baseline and failure tint while chrome has no focus outlines", () => {
  assert.doesNotMatch(css, /data-tool-color=/);
  assert.match(renderer, /class="activity-row activity-action tool-badge"/);
  assert.match(css, /\.tool-call\[data-tool-status="Failed"\] \.tool-badge\s*\{[^}]*color: light-dark\(#a33a32, #e7a9a5\)/);
  const action = /\.activity-action\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
  assert.match(action, /min-height: 28px/);
  assert.match(action, /color: var\(--muted\)/);
  const root = /:root\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
  const chrome = root.replace(/--(?:accent|accent-hover|accent-active|plan-started|plan-completed|connected):[^;]+;/g, "") + action;
  assert.match(chrome, /--muted:/);
  for (const [, value] of chrome.matchAll(/#([a-f\d]{3,8})(?![a-z\d_-])/gi)) {
    assert.ok(value);
    const hex = value.length <= 4 ? value.slice(0, 3).split("").map((digit) => digit + digit).join("") : value.slice(0, 6);
    const channels = [0, 2, 4].map(start => parseInt(hex.slice(start, start + 2), 16));
    // The warm neutral palette has up to five levels of RGB channel separation.
    assert.ok(Math.max(...channels) - Math.min(...channels) <= 5, `Expected neutral chrome, got #${value}`);
  }
  assert.doesNotMatch(chrome, /linear-gradient|radial-gradient|box-shadow\s*:\s*inset|border-left\s*:/);
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*0/);
  assert.doesNotMatch(css, /outline-offset|outline:\s*[1-9]/);
  assert.doesNotMatch(html, /class="overview"|class="route-plate"|class="empty-route"|id="target-meta"/);
  assert.doesNotMatch(html, /Load earlier events|Resume Live|Lock console/i);
  assert.match(css, /:is\(\.connection-dot, \.connection-state\)\.connected \.connection-light\s*\{\s*background: var\(--connected\)/);
});
