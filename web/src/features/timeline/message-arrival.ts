import type { TimelineItem } from "../../domain/model.ts";
import type { VirtualList } from "./virtual-list.ts";

export class MessageArrival {
  private initialized = false;
  private newest = 0;
  private outgoing = new Set<string>();
  private pending = new Map<string, number>();
  private animations = new Set<Animation>();
  private reducedMotion?: MediaQueryList;
  private motionChanged = () => { if (this.reducedMotion?.matches) this.stop(); };

  prepare(items: readonly TimelineItem[], ready: boolean, enabled: boolean, replacements: ReadonlySet<string>) {
    if (!ready) return;
    const now = performance.now(), pending = new Map<string, number>(), outgoing = new Set<string>();
    let newest = this.newest;
    for (const item of items) {
      if (item.speakerHeader) continue;
      if (item.localCommandId) outgoing.add(item.key);
      else newest = Math.max(newest, item.sequence);
      if (!enabled || !this.initialized || item.tool || item.agentTask ||
          !["user.message", "assistant.message"].includes(item.event.type) || replacements.has(item.event.id)) continue;
      const fresh = item.localCommandId ? !this.outgoing.has(item.key) : item.sequence > this.newest;
      const expires = this.pending.get(item.key) ?? (fresh ? now + 600 : 0);
      if (expires > now) pending.set(item.key, expires);
    }
    this.initialized = true;
    this.newest = newest;
    this.outgoing = outgoing;
    this.pending = new Map([...pending].slice(-8));
    if (!enabled) this.stop();
  }

  play(list: VirtualList<TimelineItem>) {
    if (!list.visible || !list.following || list.interacting) { this.stop(); return; }
    if (!this.pending.size) return;
    if (!this.reducedMotion) {
      this.reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
      this.reducedMotion.addEventListener("change", this.motionChanged);
    }
    if (this.reducedMotion.matches) { this.stop(); return; }
    const style = getComputedStyle(document.documentElement);
    const raw = style.getPropertyValue("--motion-panel").trim(), easing = style.getPropertyValue("--ease-out").trim();
    const duration = raw.endsWith("ms") ? parseFloat(raw) : raw.endsWith("s") ? parseFloat(raw) * 1000 : NaN;
    if (!Number.isFinite(duration) || duration <= 0 || !easing) {
      console.warn("Message entrance skipped: shared motion tokens are unavailable.");
      this.stop(); return;
    }
    for (const [key, expires] of this.pending) {
      if (expires <= performance.now()) { this.pending.delete(key); continue; }
      if (!list.mounted.has(key)) continue;
      this.pending.delete(key);
      const wrapper = list.cache.get(key)?.wrapper;
      if (!wrapper || this.animations.size >= 8) continue;
      const animation = wrapper.animate([
        { opacity: .16 },
        { opacity: 1 },
      ], { id: "message-arrival", duration, easing });
      this.animations.add(animation);
      void animation.finished.then(() => this.animations.delete(animation), () => this.animations.delete(animation));
    }
  }

  stop() {
    this.pending.clear();
    for (const animation of this.animations) animation.cancel();
    this.animations.clear();
  }
  clear() {
    this.stop();
    this.reducedMotion?.removeEventListener("change", this.motionChanged);
    this.reducedMotion = undefined;
    this.initialized = false;
    this.newest = 0;
    this.outgoing.clear();
  }
}
