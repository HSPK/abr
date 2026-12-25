import type { TimelineItem } from "../../domain/model.ts";
import type { VirtualList } from "./virtual-list.ts";

const limit = 8;
interface PendingArrival { key: string; expires: number; sequence?: number; suffix?: string }

function streamSuffix(previous: TimelineItem | undefined, item: TimelineItem, newest: number) {
  if (!previous?.messageText || previous.revision === item.revision || item.messageDetailLoaded ||
      previous.event.data.contentTruncated || previous.event.type !== "assistant.message" ||
      item.event.type !== "assistant.message" || item.replyGroup) return;
  const committedPreview = previous.key.startsWith("preview:") && item.sequence > newest;
  if (item.sequence !== previous.sequence && !committedPreview) return;
  if (item.messageText?.startsWith(previous.messageText)) return item.messageText.slice(previous.messageText.length);
}

// Only wrap an exact plain-text suffix. Never split formatted Markdown, code or math.
function appendedText(wrapper: HTMLElement, suffix: string) {
  const paragraph = wrapper.querySelector(".markdown > p:last-child");
  const text = paragraph?.lastChild;
  if (!(text instanceof Text) || !text.data.endsWith(suffix)) return;
  const span = document.createElement("span");
  const tail = text.splitText(text.length - suffix.length);
  tail.replaceWith(span);
  span.append(tail);
  return span;
}

function motionOptions(history: boolean) {
  const style = getComputedStyle(document.documentElement);
  const raw = style.getPropertyValue(history ? "--motion-history" : "--motion-message").trim();
  const duration = raw.endsWith("ms") ? parseFloat(raw) : raw.endsWith("s") ? parseFloat(raw) * 1000 : NaN;
  if (!Number.isFinite(duration) || duration <= 0) {
    console.warn("Message entrance skipped: shared motion tokens are unavailable.");
    return;
  }
  return { opacity: history ? .75 : .55, timing: { id: "message-arrival", duration, easing: history ? "ease-out" : "ease-in-out" } };
}

export class MessageArrival {
  private initialized = false;
  private opening = false;
  private newest = 0;
  private outgoing = new Set<string>();
  private pending: PendingArrival[] = [];
  private animations = new Set<Animation>();
  private reducedMotion?: MediaQueryList;
  private motionChanged = () => { if (this.reducedMotion?.matches) this.stop(); };

  prepare(items: readonly TimelineItem[], ready: boolean, enabled: boolean, replacements: ReadonlySet<string>, previous?: TimelineItem) {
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
      const preview = item.key.startsWith("preview:");
      if (item.localCommandId) outgoing.add(item.key);
      else if (!preview) newest = Math.max(newest, item.sequence);
      const suffix = animate ? streamSuffix(previous, item, this.newest) : undefined;
      if (suffix !== undefined) {
        if (suffix && pending.length < limit) pending.push({ key: item.key, expires: now + 600, suffix });
        previous = undefined;
        continue;
      }
      if (!item.localCommandId && !preview) {
        if (!animate || pending.length === limit || (item.sequence <= this.newest && item.sequence < oldestPending)) break;
      }
      if (!animate || pending.length === limit || item.tool || item.agentTask ||
          (item.event.type !== "user.message" && item.event.type !== "assistant.message") || replacements.has(item.event.id)) continue;
      const fresh = item.localCommandId ? !this.outgoing.has(item.key) : preview ? item.key !== previous?.key : item.sequence > this.newest;
      const expires = fresh ? now + 600 : this.pending.find(entry => entry.key === item.key)?.expires;
      if (expires && expires > now) pending.push({ key: item.key, expires, sequence: item.localCommandId ? undefined : item.sequence });
    }
    // Reveal a cold history window as one surface, never each recycled virtual row.
    if (!this.initialized && enabled && items.length && !outgoing.size && !replacements.size) this.opening = true;
    this.initialized = true;
    this.newest = newest;
    this.outgoing = outgoing;
    this.pending = pending;
    if (!enabled) this.stop();
  }

  play(list: VirtualList<TimelineItem>) {
    if (!list.visible || list.interacting || !list.following && !this.opening) { this.stop(); return; }
    if (!this.opening && !this.pending.length) return;
    if (!this.reducedMotion) {
      this.reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
      this.reducedMotion.addEventListener("change", this.motionChanged);
    }
    if (this.reducedMotion.matches) { this.stop(); return; }
    const now = performance.now();
    if (this.opening && list.mounted.size) {
      this.opening = false;
      this.fade(list.rows, motionOptions(true));
    }
    let options: ReturnType<typeof motionOptions>;
    for (let index = this.pending.length - 1; index >= 0; index--) {
      const { key, expires, suffix } = this.pending[index];
      if (expires > now && !list.mounted.has(key)) continue;
      this.pending.splice(index, 1);
      if (expires <= now || !list.following || this.animations.size >= limit) continue;
      const wrapper = list.cache.get(key)?.wrapper;
      if (!wrapper) continue;
      options ??= motionOptions(false);
      if (!options) return;
      this.fade(wrapper, options, suffix);
    }
  }

  private fade(element: HTMLElement, options: ReturnType<typeof motionOptions>, suffix?: string) {
    if (!options) return;
    const target = suffix ? appendedText(element, suffix) : element;
    if (!target) return;
    const animation = target.animate([{ opacity: options.opacity }, { opacity: 1 }], options.timing);
    this.animations.add(animation);
    const finish = () => {
      this.animations.delete(animation);
      if (suffix) {
        const parent = target.parentNode;
        target.replaceWith(...target.childNodes);
        parent?.normalize();
      }
    };
    void animation.finished.then(finish, finish);
  }

  stop() {
    this.opening = false;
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
