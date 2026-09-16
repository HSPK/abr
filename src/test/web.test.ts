import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const html = readFileSync(resolve("web/index.html"), "utf8");
const app = readFileSync(resolve("web/app.js"), "utf8");
const renderer = readFileSync(resolve("web/render.js"), "utf8");
const css = readFileSync(resolve("web/style.css"), "utf8");

test("console assets retain strict same-origin CSP and no inline event handlers", () => {
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\/style\.css">/);
  assert.doesNotMatch(html, /\bon\w+\s*=|\bstyle\s*=|<style\b/i);
  assert.doesNotMatch(html + css, /https?:\/\/|@import\b/i);
  assert.doesNotMatch(app + renderer, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/);
  assert.match(renderer, /DOMPurify\.sanitize/);
  assert.match(renderer, /RETURN_DOM_FRAGMENT: true/);
  assert.match(renderer, /noopener noreferrer/);
});

test("bearer tokens are not persisted by JavaScript; authentication uses HttpOnly cookie endpoints", () => {
  assert.match(html, /id="token"[^>]*type="password"[^>]*autocomplete="off"/);
  assert.doesNotMatch(app, /localStorage|sessionStorage|indexedDB|document\.cookie/);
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
  for (const id of ["token", "message", "session-search", "terminal-consent"]) assert.ok(html.includes(`for="${id}"`));
  assert.match(html, /id="workspace-tabs"[^>]*role="tablist"/);
  assert.equal([...html.matchAll(/role="tab"/g)].length, 3);
  assert.doesNotMatch(html, /id="event-tabs"|id="event-search"|id="search-results"|id="target-title"|id="sessions-heading"/);
  assert.doesNotMatch(html + app, /timeline-options/);
  assert.doesNotMatch(html, /id="previous-user"|id="next-user"|id="pause-events"|id="crypto-warning"|id="history-window"/);
  assert.match(html, /id="user-message-rail"/);
  assert.match(html, /role="log"/);
  assert.match(html, /<dialog id="interrupt-dialog"/);
  assert.match(html, /not agent task completion/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /:focus-visible/);
  assert.match(app, /TimelineController/);
  assert.match(css, /scrollbar-width:\s*thin/);
});

test("tool pills have a scoped palette while chrome stays monochrome without focus outlines", () => {
  const palette = /\.tool-call\[data-tool-color="[a-z]+"\]\s*\{[^}]*\}/g;
  assert.equal([...css.matchAll(palette)].length, 8);
  const chrome = css.replace(palette, "");
  for (const [, value] of chrome.matchAll(/#([a-f\d]{3,8})(?![a-z\d_-])/gi)) {
    assert.ok(value);
    if (value.toLowerCase() === "2da44e") continue;
    const hex = value.length <= 4 ? value.slice(0, 3).split("").map((digit) => digit + digit).join("") : value.slice(0, 6);
    assert.equal(hex.slice(0, 2), hex.slice(2, 4));
    assert.equal(hex.slice(2, 4), hex.slice(4, 6));
  }
  assert.doesNotMatch(css, /linear-gradient|radial-gradient|box-shadow\s*:\s*inset|border-left\s*:/);
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*0/);
  assert.doesNotMatch(css, /outline-offset|outline:\s*[1-9]/);
  assert.doesNotMatch(app, /state\.view\b|function changeView|view=\$\{/);
  assert.doesNotMatch(html, /class="overview"|class="route-plate"|class="empty-route"|id="target-meta"/);
  assert.doesNotMatch(html, /Load earlier events|Resume Live|Lock console/i);
  assert.match(css, /\.connection-dot\.connected \.connection-light/);
});
