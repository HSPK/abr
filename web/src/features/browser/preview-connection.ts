import type { ApplicationActions } from "../../app/contracts.ts";
import { isRecord } from "../../shared/guards.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";

export type PreviewRequest = ApplicationActions["browserRequest"];

export const loadedPreviewDomain = () => document.querySelector<HTMLMetaElement>('meta[name="erga-preview-domain"]')?.content;

export function connectPreview(request: PreviewRequest, machineId: string, address: URL, frame: HTMLIFrameElement | null,
  report: (url: string) => void, error: (message: string) => void) {
  const popup = frame ? null : window.open("about:blank", "_blank");
  if (!frame && !popup) { error("Allow pop-ups to open this page."); return () => {}; }
  let host = "", ticket = "", disposed = false;
  const revoke = () => { if (host) void request({ close: host }).catch(() => {}); };
  const timeout = setTimeout(() => fail("Preview did not load. Check the preview domain and HTTPS configuration."), 20000);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timeout);
    window.removeEventListener("message", receive);
    if (popup && !popup.closed) popup.close();
    revoke();
  };
  function fail(message: string) {
    if (disposed) return;
    dispose();
    error(message);
  }
  function receive(event: MessageEvent) {
    const source = frame?.contentWindow ?? popup;
    if (!host || !source || source !== event.source || event.origin !== `https://${host}` || !isRecord(event.data)) return;
    const { type, path } = event.data;
    if (type === "preview-ready" && ticket) {
      source.postMessage({ type: "preview-start", ticket, path: address.pathname + address.search + address.hash }, event.origin);
      ticket = "";
    } else if ((type === "preview-location" || type === "preview-unavailable") && frame &&
      typeof path === "string" && path.startsWith("/") && path.length <= 8192) {
      clearTimeout(timeout);
      report(address.origin + path);
      if (type === "preview-unavailable") fail(`Cannot reach ${address.host}. Check that the HTTP service is running on this machine and reload.`);
    } else if (type === "preview-opened" && popup) {
      disposed = true;
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
    } else if (type === "preview-blocked") fail("This page cannot be embedded. Open it in a new tab.");
    else if (type === "preview-error") fail("Preview authorization failed. Try a new tab or check cookie settings.");
  }
  window.addEventListener("message", receive);
  void request({ machineId, host: address.hostname, port: Number(address.port || 80) }).then(data => {
    if (!isRecord(data) || typeof data.host !== "string" || !/^erga-preview-[a-f0-9]{24}\.[a-z0-9.-]+$/.test(data.host)
      || typeof data.ticket !== "string") throw new RequestFailure("protocol");
    host = data.host;
    if (disposed) { revoke(); return; }
    if (frame && loadedPreviewDomain() !== host.slice(host.indexOf(".") + 1)) {
      fail("Preview domain changed. Reload erga to use the new domain.");
      return;
    }
    ticket = data.ticket;
    const url = `https://${host}/.erga/start`;
    if (frame) frame.src = url;
    else popup!.location.replace(url);
  }).catch(cause => fail(cause instanceof RequestFailure && cause.sourceMessage || failureMessage(cause)));
  return dispose;
}
