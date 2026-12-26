import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

// Runs on a fresh preview origin, never on the authenticated console origin.
export function previewSurface(response: ServerResponse, consoleOrigin: string) {
  const nonce = randomBytes(18).toString("hex");
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
    "content-security-policy": `default-src 'none'; frame-ancestors ${consoleOrigin}; frame-src 'self'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'`,
  });
  response.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser</title><style nonce="${nonce}">body{margin:0}iframe{display:block;border:0;width:100%;height:100dvh}</style>
<body><script nonce="${nonce}">
const external = window.parent === window;
const owner = external ? window.opener : window.parent;
const origin = ${JSON.stringify(consoleOrigin)};
const send = (type, path) => owner?.postMessage({ type, path }, origin);
if (external) window.opener = null;
let started = false;
addEventListener("message", async event => {
  if (event.source !== owner || event.origin !== origin || event.data?.type !== "preview-start" || started) return;
  started = true;
  const { ticket, path } = event.data;
  try {
    const result = await fetch("/.erga/authorize", { method: "POST", body: ticket });
    if (!result.ok || !(await fetch("/.erga/check")).ok) throw new Error();
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) throw new Error();
    if (external) { send("preview-opened"); location.replace(url.href); return; }
    const frame = document.createElement("iframe");
    frame.title = "Local website";
    let previous = "";
    function report() {
      try {
        const href = frame.contentWindow.location.href;
        if (!href.startsWith(location.origin + "/") || href === previous) return;
        previous = href;
        if (frame.contentDocument?.documentElement.hasAttribute("data-erga-unavailable")) {
          send("preview-unavailable", href.slice(location.origin.length));
          return;
        }
        send("preview-location", href.slice(location.origin.length));
      } catch { send("preview-blocked"); }
    }
    frame.onload = report;
    frame.src = url.href;
    document.body.append(frame);
    setInterval(() => { if (!document.hidden && previous) report(); }, 500);
  } catch { send("preview-error"); document.body.textContent = "Preview unavailable. Check browser cookie settings."; }
});
send("preview-ready");
</script>`);
}
