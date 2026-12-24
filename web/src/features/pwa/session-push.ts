import type { NotificationPreferences } from "../../../../src/protocol/notifications.ts";
import type { Request } from "../../shared/request.ts";

const path = "/api/notifications/push";

function applicationKey(value: string) {
  const bytes = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bytes, character => character.charCodeAt(0));
}

export function createInstalledPush(request: Request, current: () => boolean, installed: boolean) {
  // Prepare before the tap: Safari requires the permission request to start in a user gesture.
  async function prepare() {
    const { publicKey } = await request<{ publicKey: string }>(path, { timeoutMs: 8000 });
    const registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => setTimeout(reject, 10000)),
    ]);
    return { manager: registration.pushManager, key: applicationKey(publicKey) };
  }
  let prepared = installed ? prepare().catch(() => undefined) : undefined;
  let pending = Promise.resolve();
  let active = false;
  async function sync(settings: NotificationPreferences) {
    if (!current()) return;
    // Ordinary tabs already receive completions over their live connection.
    const preferences = installed ? settings : { enabled: false, overrides: settings.overrides.filter(([, mode]) => mode === "agent") };
    if (!preferences.enabled && !preferences.overrides.some(([, value]) => value)) {
      if (!installed && !active) return;
      await request(path, { method: "DELETE" });
      active = false;
      return;
    }
    const { manager, key } = await prepared ?? await prepare();
    if (!current()) return;
    let subscription = await manager.getSubscription();
    const old = subscription?.options.applicationServerKey;
    if (old && !new Uint8Array(old).every((byte, i) => key[i] === byte)) {
      await subscription!.unsubscribe();
      subscription = null;
    }
    if (!current()) return;
    subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    if (!current()) return;
    await request(path, { method: "PUT", body: { subscription: subscription.toJSON(), preferences } });
    active = true;
  }
  return {
    get handlesCompletions() { return installed && active; },
    update(preferences: NotificationPreferences) {
      const result = pending.then(() => sync(preferences));
      pending = result.catch(() => { prepared = undefined; });
      return result;
    },
  };
}
