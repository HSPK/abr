import type { TimelineItem } from "../../domain/model.ts";
import type { VirtualList } from "./virtual-list.ts";

export class MessageArrival {
  private initialized = false;
  private newest = 0;
  private outgoing = new Set<string>();
  private pending = new Map<string, number>();
  private animations = new Set<Animation>();
  private motion?: MediaQueryList;

  prepare(items: readonly TimelineItem[], ready: boolean, enabled: boolean, replacements: ReadonlySet<string>) {
    if (!ready) return;
    const now = performance.now(), pending = new Map<string, number>(), outgoing = new Set<string>();
    let newest = this.newest;
    for (const item of items) {
      if (item.localCommandId) outgoing.add(item.key);
      else newest = Math.max(newest, item.sequence);
      if (!enabled || !this.initialized || item.speakerHeader || item.tool || item.agentTask ||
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
    if (!this.motion) {
      this.motion = matchMedia("(prefers-reduced-motion: reduce)");
      this.motion.addEventListener("change", () => { if (this.motion?.matches) this.stop(); });
    }
    if (this.motion.matches) { this.stop(); return; }
    for (const [key, expires] of this.pending) {
      if (expires <= performance.now()) { this.pending.delete(key); continue; }
      if (!list.mounted.has(key)) continue;
      this.pending.delete(key);
      const wrapper = list.cache.get(key)?.wrapper;
      if (!wrapper) continue;
      const animation = wrapper.animate([
        { opacity: .16 },
        { opacity: 1 },
      ], { id: "message-arrival", duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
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
    this.initialized = false;
    this.newest = 0;
    this.outgoing.clear();
  }
}
