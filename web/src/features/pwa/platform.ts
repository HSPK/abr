import { createStore } from "solid-js/store";

export interface NotificationTarget { sessionId: string; generation: string }
interface InstallEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}
const isTarget = (value: unknown): value is NotificationTarget => typeof value === "object" && value !== null &&
  "sessionId" in value && typeof value.sessionId === "string" && value.sessionId.length > 0 && value.sessionId.length <= 512 &&
  "generation" in value && typeof value.generation === "string" && value.generation.length > 0 && value.generation.length <= 128;
export const [pwaView, setPwaView] = createStore({
  secure: false, worker: "unavailable" as "unavailable" | "starting" | "ready" | "error",
  permission: "unsupported" as NotificationPermission | "unsupported", installed: false, canInstall: false, error: "",
});

export class BrowserPwa {
  private registration: Promise<ServiceWorkerRegistration> | undefined;
  private installEvent: InstallEvent | undefined;
  private installed = false;
  private scope = "";
  private target: NotificationTarget | null = null;
  constructor(private readonly open: (target: NotificationTarget) => boolean, private readonly notify: (message: string) => void) {
    this.refresh();
    window.addEventListener("focus", () => this.refresh());
    window.matchMedia("(display-mode: standalone)").addEventListener("change", () => this.refresh());
    window.addEventListener("beforeinstallprompt", event => {
      if (!("prompt" in event) || typeof event.prompt !== "function" || !("userChoice" in event)) return;
      event.preventDefault(); this.installEvent = event as InstallEvent; setPwaView("canInstall", true);
    });
    window.addEventListener("appinstalled", () => {
      this.installed = true;
      this.installEvent = undefined; setPwaView({ installed: true, canInstall: false });
    });
    const readLink = () => {
      if (!location.hash.startsWith("#session=")) return;
      const params = new URLSearchParams(location.hash.slice(1));
      const target = { sessionId: params.get("session"), generation: params.get("generation") };
      if (isTarget(target)) { this.target = target; this.flushNavigation(); }
      else { history.replaceState(null, "", location.pathname + location.search); this.notify("Invalid notification target."); }
    };
    queueMicrotask(readLink); window.addEventListener("hashchange", readLink);
    if (!isSecureContext || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.addEventListener("message", event => {
      const sender = event.source, data: unknown = event.data;
      if (!(sender instanceof ServiceWorker) || new URL(sender.scriptURL).origin !== location.origin ||
          new URL(sender.scriptURL).pathname !== "/sw.js" || typeof data !== "object" || data === null ||
          !("type" in data) || data.type !== "abr.open-session" || !("target" in data) || !isTarget(data.target)) return;
      this.target = data.target; event.ports[0]?.postMessage({ ok: true }); this.flushNavigation();
    });
    setPwaView("worker", "starting");
    this.registration = navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).then(async registration => {
      if (!registration.active) await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error("PWA worker activation timed out")); }, 10000);
        const service = registration.installing ?? registration.waiting;
        const cleanup = () => { clearTimeout(timer); service?.removeEventListener("statechange", changed); };
        const changed = () => {
          if (registration.active) { cleanup(); resolve(); }
          else if (service?.state === "redundant") { cleanup(); reject(new Error("PWA worker could not start")); }
        };
        service?.addEventListener("statechange", changed); changed();
      });
      setPwaView("worker", "ready");
      return registration;
    }).catch(error => {
      console.warn("[abr PWA]", error);
      setPwaView({ worker: "error", error: "PWA service is unavailable. Reload the page to retry." });
      throw error;
    });
    void this.registration.catch(() => {});
  }
  refresh() {
    setPwaView({
      secure: isSecureContext,
      permission: isSecureContext && "Notification" in window ? Notification.permission : "unsupported",
      installed: this.installed || matchMedia("(display-mode: standalone)").matches || "standalone" in navigator && navigator.standalone === true,
    });
  }
  activate(scope: string) {
    this.scope = scope;
    if (this.registration) void this.send({ type: "abr.activate", scope }).catch(error => this.report(error));
  }
  deactivate(preserve = false) {
    const scope = this.scope; this.scope = "";
    if (!preserve) {
      if (scope) this.target = null;
      if (scope && this.registration) void this.send({ type: "abr.clear-notifications", scope }).catch(error => this.report(error));
    }
  }
  flushNavigation() {
    if (!this.target || !this.open(this.target)) return;
    this.target = null;
    if (location.hash.startsWith("#session=")) history.replaceState(null, "", location.pathname + location.search);
  }
  async install() {
    const event = this.installEvent;
    if (!event) { this.notify("Use your browser menu to install abr or add it to the home screen."); return; }
    this.installEvent = undefined; setPwaView("canInstall", false);
    try { await event.prompt(); await event.userChoice; }
    catch (error) { this.report(error); }
  }
  async enableNotifications() {
    this.refresh();
    if (!isSecureContext || !("Notification" in window)) {
      this.notify("System notifications require HTTPS or localhost and a supported browser."); return false;
    }
    try {
      const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      this.refresh();
      if (permission !== "granted") { this.notify("System notifications are not allowed. Enable them in your browser's site settings."); return false; }
      if (!this.registration) throw new Error("PWA service unavailable");
      await this.registration; setPwaView("error", ""); return true;
    } catch (error) { this.report(error); return false; }
  }
  async show(target: NotificationTarget, key: string, title: string) {
    const scope = this.scope;
    if (!scope || pwaView.permission !== "granted") return;
    try {
      if (!this.registration) throw new Error("PWA service unavailable");
      await this.registration;
      if (this.scope !== scope) return;
      await this.send({ type: "abr.notify", scope, target, key, title: title.slice(0, 160) });
      if (this.scope === scope) setPwaView("error", "");
    } catch (error) { this.report(error); }
  }
  private async send(data: object) {
    const registration = await this.registration;
    if (!registration?.active) throw new Error("PWA service unavailable");
    const worker = registration.active;
    await new Promise<void>((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => { channel.port1.close(); reject(new Error("PWA request timed out")); }, 10000);
      channel.port1.onmessage = event => {
        clearTimeout(timer); channel.port1.close();
        if (event.data?.ok === true) resolve(); else reject(new Error("PWA request failed"));
      };
      try { worker.postMessage(data, [channel.port2]); }
      catch (error) { clearTimeout(timer); channel.port1.close(); channel.port2.close(); reject(error); }
    });
  }
  private report(error: unknown) {
    console.warn("[abr PWA]", error);
    const message = "System notification could not be confirmed. In-app notifications remain available.";
    if (pwaView.error !== message) this.notify(message);
    setPwaView("error", message);
  }
}
