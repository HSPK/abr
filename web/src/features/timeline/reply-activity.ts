import type { TimelineEntry } from "../../domain/model.ts";
import type { TimelineController } from "./controller.ts";
import { cancelled, timelinePage } from "./history-validation.ts";
import { sequenceIndex } from "./reading-window.ts";

export function readReplyActivity(t: TimelineController, key: string, toggle: () => void) {
  const index = t.list.positions.get(key);
  const row = index === undefined ? undefined : t.list.items[index];
  const activity = row?.event.data.activity;
  if (!row || !activity || row.event.type !== "assistant.activity") { toggle(); return; }
  const { session, historyEpoch: epoch, version } = t;
  if (!session || !epoch || t.sourcePending || t.pendingDetails.has(key)) return;
  const current = () => t.active(version) && t.historyEpoch === epoch && !t.sourcePending &&
    t.window.entries[sequenceIndex(t.window.entries, row.sequence)]?.event === row.event;
  t.queueDetail(key, async () => {
    try {
      const { count, through } = activity;
      if (!Number.isSafeInteger(count) || count < 1 || count > 500 ||
          !Number.isSafeInteger(through) || through < row.sequence) throw new Error("Invalid activity range");
      const entries: TimelineEntry[] = [];
      let after = row.sequence - 1;
      while (current() && entries.length < count) {
        const path = `events?after=${after}&snapshot=${through}&compact=true&visible=true&excludeSubagents=true&limit=${count - entries.length}`;
        const result = await t.request(t.path(path, epoch), { signal: t.signal() });
        if (!current()) return;
        const page = timelinePage(result, session, epoch);
        if (page.historyEpoch !== epoch || !page.events.length || page.events.length > count - entries.length ||
            page.events.some(entry => entry.sequence <= after || entry.sequence > through ||
              entry.event.generation !== row.event.generation)) throw new Error("Unexpected activity page");
        entries.push(...page.events);
        if (!page.hasMore) break;
        if (page.cursor <= after || page.cursor > through) throw new Error("Invalid activity cursor");
        after = page.cursor;
      }
      if (!current()) return;
      if (entries.length !== count || entries[0].sequence !== row.sequence || entries[0].event.id !== row.event.id ||
          entries.at(-1)?.sequence !== through) throw new Error("Activity range changed");
      // Restore only this native span, never advance the live or pagination cursors.
      const oldest = t.window.oldest;
      t.window.merge(entries, "newer", row.sequence);
      t.hasEarlier ||= oldest !== null && t.window.oldest! > oldest;
      if (t.live.entries[sequenceIndex(t.live.entries, row.sequence)]?.event === row.event) {
        const prior = t.live.oldest;
        t.live.merge(entries);
        t.liveEarlier ||= prior !== null && t.live.oldest! > prior;
      }
      if (t.visible && t.list.mounted.has(key)) toggle();
      else t.schedulePaint();
    } catch (error) {
      if (!current() || cancelled(error)) return;
      t.notify("Could not load activity. Select the summary to retry.");
      t.onError(error, { handledLocally: true });
    } finally {
      if (current()) t.schedulePaint();
    }
  });
  t.schedulePaint();
}
