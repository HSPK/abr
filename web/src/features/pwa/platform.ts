import { createStore } from "solid-js/store";

interface InstallEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}
const [pwaView, setPwaView] = createStore({ secure: isSecureContext, installed: false });
export { pwaView };

export class BrowserPwa {
  private installEvent: InstallEvent | undefined;
  constructor(private readonly notify: (message: string) => void) {
    const standalone = window.matchMedia("(display-mode: standalone)");
    const refresh = () => setPwaView("installed", standalone.matches || "standalone" in navigator && navigator.standalone === true);
    refresh();
    standalone.addEventListener("change", refresh);
    window.addEventListener("beforeinstallprompt", event => {
      if (!("prompt" in event) || typeof event.prompt !== "function" || !("userChoice" in event)) return;
      event.preventDefault();
      this.installEvent = event as InstallEvent;
    });
    window.addEventListener("appinstalled", () => {
      this.installEvent = undefined;
      setPwaView("installed", true);
    });
    if (isSecureContext && "serviceWorker" in navigator) {
      void navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch(error => {
        console.warn("[abr PWA] service worker registration failed", error);
      });
    }
  }
  async install() {
    const event = this.installEvent;
    if (!event) { this.notify("Use your browser menu to install abr or add it to the home screen."); return; }
    this.installEvent = undefined;
    try { await event.prompt(); await event.userChoice; }
    catch (error) {
      console.warn("[abr PWA] install prompt failed", error);
      this.notify("Could not open the install prompt. Use your browser menu to install abr.");
    }
  }
}
