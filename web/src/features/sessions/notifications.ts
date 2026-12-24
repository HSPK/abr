import { createSignal, onCleanup } from "solid-js";
import { z } from "zod";
import type { Session } from "../../../../src/protocol.ts";
import { projectKey } from "../../../../src/protocol/favorites.ts";
import type { Project } from "../../../../src/protocol/projects.ts";
import type { RuntimeState } from "../../app/runtime-state.ts";
import { shortId } from "../../shared/short-id.ts";
import type { ProjectRequest } from "../projects/client.ts";

const key = "erga.session-notifications.v1";
const schema = z.object({
  enabled: z.boolean(),
  overrides: z.array(z.tuple([z.string().max(512), z.boolean()])).max(2000),
});
function readPreferences() {
  try {
    const raw = localStorage.getItem(key);
    const stored = raw && schema.parse(JSON.parse(raw));
    if (stored) return { enabled: stored.enabled, overrides: new Map(stored.overrides) };
  } catch {
    // Unavailable or invalid preferences must never opt a browser in.
  }
  return { enabled: false, overrides: new Map<string, boolean>() };
}
const [preferences, setPreferences] = createSignal(readPreferences());
export function notificationsEnabled(id?: string) {
  const { enabled, overrides } = preferences();
  return id ? overrides.get(id) ?? enabled : enabled;
}

export async function setNotifications(enabled: boolean, id?: string) {
  if (enabled) {
    if (!isSecureContext) return "Notifications require HTTPS or localhost.";
    if (typeof Notification === "undefined") return "This browser does not support notifications.";
    try {
      const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      if (permission !== "granted") return "Allow notifications in your browser’s site settings, then try again.";
    } catch {
      return "Could not request notification permission. Check your browser’s site settings.";
    }
  }
  const current = preferences();
  const overrides = new Map(current.overrides);
  if (id) {
    if (enabled === current.enabled) overrides.delete(id);
    else overrides.set(id, enabled);
  }
  const next = { enabled: id ? current.enabled : enabled, overrides };
  try {
    localStorage.setItem(key, JSON.stringify(schema.parse({ ...next, overrides: [...overrides] })));
  } catch {
    return "Could not save notifications. Check browser storage and try again.";
  }
  setPreferences(next);
}

function notificationText(session: Session, project?: Project) {
  const linked = project?.plan?.issues.filter(issue => issue.sessionIds.includes(session.id));
  // A session can be reused. Prefer work in progress, then the most recently active issue.
  const issue = linked?.sort((a, b) => Number(b.status === "In progress") - Number(a.status === "In progress") ||
    (b.activity.at(-1)?.at ?? "").localeCompare(a.activity.at(-1)?.at ?? "") || b.id - a.id)[0];
  if (!issue) return { title: session.title || "Untitled session" };
  const text = issue.description.replace(/\[Image\]\(abr-image:[^)]*\)/g, "").replace(/\s+/g, " ").trim();
  return { title: issue.title, body: text.length > 240 ? `${text.slice(0, 239)}…` : text };
}

export function createSessionNotifications(state: RuntimeState, request: ProjectRequest, notify: (message: string) => void) {
  function sync(event: StorageEvent) {
    if (event.key === key || event.key === null) setPreferences(readPreferences());
  }
  window.addEventListener("storage", sync);
  onCleanup(() => window.removeEventListener("storage", sync));

  async function deliver(session: Session, response: string, project: Promise<Project | undefined>) {
    const epoch = state.epoch;
    const { title, body } = notificationText(session, await project);
    const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined);
    const token = shortId(session.id);
    const options = { body, tag: `erga:${token}:${shortId(response)}`, data: { token } };
    const show = async () => {
      // All open tabs observe the same inventory. Check the shared tray under the same lock.
      if (registration?.active && (await registration.getNotifications?.({ tag: options.tag }))?.length) return;
      if (state.epoch !== epoch || !state.authenticated || state.signingOut || !notificationsEnabled(session.id) ||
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
    if (!previous.length || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const { enabled, overrides } = preferences();
    if (!enabled && !overrides.size) return;
    const before = new Map(previous.map(session => [session.id, session]));
    const projects = new Map<string, Promise<Project | undefined>>();
    for (const session of state.sessions) {
      const response = session.lastResponse;
      if (!response?.completed || !notificationsEnabled(session.id)) continue;
      const prior = before.get(session.id);
      if (!prior?.connected || !session.connected || prior.generation !== session.generation ||
          prior.lastResponse?.completed && prior.lastResponse.id === response.id) continue;
      const id = projectKey(session.machineId, session.cwd);
      let project = projects.get(id);
      if (!project) {
        project = session.cwd ? request(session, undefined, AbortSignal.timeout(5000)).catch(() => undefined) : Promise.resolve(undefined);
        projects.set(id, project);
      }
      void deliver(session, response.id, project);
    }
  }
  async function clear() {
    try {
      const registration = await navigator.serviceWorker?.getRegistration();
      for (const notice of await registration?.getNotifications?.() ?? []) {
        if (notice.tag.startsWith("erga:")) notice.close();
      }
    } catch { /* Signing out cannot depend on access to the system tray. */ }
  }
  return { receive, clear };
}
