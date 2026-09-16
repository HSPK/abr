export class WorkspaceLifecycle {
  constructor({ layout, onPresence, connection, authenticated, refresh }) {
    this.layout = layout;
    this.onPresence = onPresence;
    this.connection = connection;
    this.authenticated = authenticated;
    this.refresh = refresh;
    this.frame = null;
    this.connection.setActive(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.activate();
      else this.suspend();
    });
    window.addEventListener("focus", () => this.activate());
    window.addEventListener("pageshow", () => this.activate());
    window.addEventListener("pagehide", () => this.suspend());
  }

  suspend() {
    cancelAnimationFrame(this.frame);
    this.frame = null;
    this.connection.setActive(false);
    this.onPresence(false);
  }

  activate() {
    if (document.visibilityState !== "visible" || this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      if (document.visibilityState !== "visible") return;
      this.layout.updateViewport();
      this.onPresence(true);
      this.connection.setActive(true);
      if (this.authenticated()) {
        this.connection.start();
        this.connection.probe();
        this.refresh();
      }
    });
  }
}
