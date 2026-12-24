import { createSignal, onCleanup } from "solid-js";
import { completedResponse, notificationPreferences, notificationPreview } from "../../../../src/protocol/notifications.ts";
import type { Request } from "../../shared/request.ts";
import { createInstalledPush } from "../pwa/session-push.ts";
import { pwaView } from "../pwa/platform.ts";
import type { Session } from "../../../../src/protocol.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import { shortId } from "../../shared/short-id.ts";

const key = "erga.session-notifications.v1";
let push: ReturnType<typeof createInstalledPush> | undefined;
const pushError = "Could not sync background notifications. Check your connection and notification permission, then try again.";
function readPreferences() {
  try {
    const raw = localStorage.getItem(key);
    const stored = raw && notificationPreferences.parse(JSON.parse(raw));
    if (stored) return { enabled: stored.enabled, overrides: new Map(stored.overrides) };
  } catch {
    // Unavailable or invalid preferences must never opt a browser in.
  }
  return { enabled: false, overrides: new Map<string, boolean | "agent">() };
}
const [preferences, setPreferences] = createSignal(readPreferences());
export function notificationsEnabled() { return preferences().enabled; }
export function notificationMode(id: string) {
  const { enabled, overrides } = preferences();
  return overrides.get(id) ?? enabled;
}

export async function setNotifications(enabled: boolean | "agent", id?: string) {
  const installed = push;
  if (enabled) {
    if (!isSecureContext) return "Notifications require HTTPS or localhost.";
    if (pwaView.ios && !pwaView.installed) return "Add erga to your Home Screen in Safari, then open it from there.";
    if (typeof Notification === "undefined") return "This browser does not support notifications.";
    if (enabled === "agent" && !installed) return "Agent notifications require Web Push.";
    try {
      const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      if (permission !== "granted") return "Allow notifications in your browser’s site settings, then try again.";
    } catch {
      return "Could not request notification permission. Check your browser’s site settings.";
    }
  }
  if (installed !== push) return;
  const current = preferences();
  const overrides = new Map(current.overrides);
  if (id) {
    if (enabled === current.enabled) overrides.delete(id);
    else overrides.set(id, enabled);
  }
  const next = { enabled: id ? current.enabled : enabled === true, overrides };
  const saved = notificationPreferences.safeParse({ ...next, overrides: [...overrides] });
  if (!saved.success) return "Too many session notification overrides.";
  try { await installed?.update(saved.data); }
  catch { return pushError; }
  if (installed !== push) return;
  setPreferences(next);
  try {
    localStorage.setItem(key, JSON.stringify(saved.data));
  } catch {
    return "Could not save notifications. Check browser storage and try again.";
  }
}

export function createSessionNotifications(state: RuntimeState, api: Request, notify: (message: string) => void) {
  function activate() {
    push = undefined;
    if (!isSecureContext || !("serviceWorker" in navigator) || typeof Notification === "undefined") return;
    const epoch = state.epoch;
    const current = () => state.authenticated && state.epoch === epoch && !state.signingOut;
    push = createInstalledPush(api, current, pwaView.installed);
    const { enabled, overrides } = preferences();
    if (Notification.permission === "granted" && (enabled || [...overrides.values()].some(Boolean))) {
      void push.update({ enabled, overrides: [...overrides] }).catch(() => { if (current()) notify(pushError); });
    }
  }
  function sync(event: StorageEvent) {
    if (event.key === key || event.key === null) setPreferences(readPreferences());
  }
  window.addEventListener("storage", sync);
  onCleanup(() => window.removeEventListener("storage", sync));

  async function deliver(session: Session, response: string) {
    const epoch = state.epoch;
    const preview = await api("/api/notifications/preview", { method: "POST", timeoutMs: 3000,
      body: { sessionId: session.id, generation: session.generation, responseId: response },
    }).then(value => notificationPreview.parse(value)).catch(() => undefined);
    const title = preview?.title || session.title || "Untitled session";
    const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
    const token = shortId(session.id);
    const options = { body: preview?.body, tag: `erga:${token}:${shortId(response)}`, data: { token } };
    const show = async () => {
      // All open tabs observe the same inventory. Check the shared tray under the same lock.
      if (registration?.active && (await registration.getNotifications?.({ tag: options.tag }))?.length) return;
      if (state.epoch !== epoch || !state.authenticated || state.signingOut || notificationMode(session.id) !== true ||
          Notification.permission !== "granted" || !state.sessions.some(row => row.id === session.id &&
            row.generation === session.generation && row.cwd === session.cwd)) return;
      if (registration?.active && registration.showNotification) {
        await registration.showNotification(title, options);
      } else {
        const notice = new Notification(title, options);
        notice.onclick = () => { notice.close(); window.focus(); };
      }
    };
    try {
      if (navigator.locks) await navigator.locks.request(options.tag, show);
      else await show();
    } catch {
      if (state.epoch === epoch) notify("Could not show a notification. Check your browser’s site settings.");
    }
  }

  function receive(previous: Session[]) {
    if (push?.handlesCompletions || !previous.length || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const { enabled, overrides } = preferences();
    if (!enabled && !overrides.size) return;
    const before = new Map(previous.map(session => [session.id, session]));
    for (const session of state.sessions) {
      const response = completedResponse(before.get(session.id), session);
      if (!response || notificationMode(session.id) !== true) continue;
      void deliver(session, response);
    }
  }
  async function clear() {
    push = undefined;
    try {
      const registration = await navigator.serviceWorker?.getRegistration();
      for (const notice of await registration?.getNotifications?.() ?? []) {
        if (notice.tag.startsWith("erga:")) notice.close();
      }
    } catch { /* Signing out cannot depend on access to the system tray. */ }
  }
  return { activate, receive, clear };
}
