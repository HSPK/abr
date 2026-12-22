import type { TimelineItem } from "../../domain/model.ts";
import type { VirtualList } from "./virtual-list.ts";

const limit = 8;
interface PendingArrival { key: string; expires: number; sequence?: number }

function motionOptions() {
  const style = getComputedStyle(document.documentElement);
  const raw = style.getPropertyValue("--motion-panel").trim(), easing = style.getPropertyValue("--ease-out").trim();
  const duration = raw.endsWith("ms") ? parseFloat(raw) : raw.endsWith("s") ? parseFloat(raw) * 1000 : NaN;
  if (!Number.isFinite(duration) || duration <= 0 || !easing) {
    console.warn("Message entrance skipped: shared motion tokens are unavailable.");
    return;
  }
  return { id: "message-arrival", duration, easing };
}

export class MessageArrival {
  private initialized = false;
  private newest = 0;
  private outgoing = new Set<string>();
  private pending: PendingArrival[] = [];
  private animations = new Set<Animation>();
  private reducedMotion?: MediaQueryList;
  private motionChanged = () => { if (this.reducedMotion?.matches) this.stop(); };

  prepare(items: readonly TimelineItem[], ready: boolean, enabled: boolean, replacements: ReadonlySet<string>) {
    if (!ready) return;
    const animate = enabled && this.initialized;
    const now = performance.now(), pending: PendingArrival[] = [], outgoing = new Set<string>();
    let oldestPending = Infinity;
    for (const entry of this.pending) {
      if (entry.sequence !== undefined && entry.expires > now) oldestPending = Math.min(oldestPending, entry.sequence);
    }
    let newest = this.newest;
    // Presentation appends local rows after sequence-sorted history. Only unmounted
    // arrivals can still need attention below the previous native watermark.
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index];
      if (item.speakerHeader) continue;
      if (item.localCommandId) outgoing.add(item.key);
      else {
        newest = Math.max(newest, item.sequence);
        if (!animate || pending.length === limit || (item.sequence <= this.newest && item.sequence < oldestPending)) break;
      }
      if (!animate || pending.length === limit || item.tool || item.agentTask ||
          (item.event.type !== "user.message" && item.event.type !== "assistant.message") || replacements.has(item.event.id)) continue;
      const fresh = item.localCommandId ? !this.outgoing.has(item.key) : item.sequence > this.newest;
      const expires = fresh ? now + 600 : this.pending.find(entry => entry.key === item.key)?.expires;
      if (expires && expires > now) pending.push({ key: item.key, expires, sequence: item.localCommandId ? undefined : item.sequence });
    }
    this.initialized = true;
    this.newest = newest;
    this.outgoing = outgoing;
    this.pending = pending;
    if (!enabled) this.stop();
  }

  play(list: VirtualList<TimelineItem>) {
    if (!list.visible || !list.following || list.interacting) { this.stop(); return; }
    if (!this.pending.length) return;
    if (!this.reducedMotion) {
      this.reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
      this.reducedMotion.addEventListener("change", this.motionChanged);
    }
    if (this.reducedMotion.matches) { this.stop(); return; }
    const now = performance.now();
    let options: KeyframeAnimationOptions | undefined;
    for (let index = this.pending.length - 1; index >= 0; index--) {
      const { key, expires } = this.pending[index];
      if (expires > now && !list.mounted.has(key)) continue;
      this.pending.splice(index, 1);
      if (expires <= now || this.animations.size >= limit) continue;
      const wrapper = list.cache.get(key)?.wrapper;
      if (!wrapper) continue;
      options ??= motionOptions();
      if (!options) { this.stop(); return; }
      const animation = wrapper.animate([
        { opacity: .16 },
        { opacity: 1 },
      ], options);
      this.animations.add(animation);
      void animation.finished.then(() => this.animations.delete(animation), () => this.animations.delete(animation));
    }
  }

  stop() {
    this.pending.length = 0;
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
