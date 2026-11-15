import { z } from "zod";
import type { Session, SessionAnnotations } from "../../../src/protocol.ts";

export const completionNoticeSchema = z.object({
  key: z.string().min(1).max(1024), sessionId: z.string().min(1).max(512),
  generation: z.string().min(1).max(128), at: z.string().datetime(), read: z.boolean(),
}).strict();
export type CompletionNotice = z.infer<typeof completionNoticeSchema>;
interface Observation { generation: string; connected: boolean; working: boolean; watching: boolean }
const working = (session: Session) => ["running", "waiting"].includes(session.activity) && !session.pendingInteractions;
export class CompletionTracker {
  private previous = new Map<string, Observation>();
  clear() { this.previous.clear(); }
  watch(session: Session, watching: boolean) {
    this.previous.set(session.id, { generation: session.generation, connected: session.connected, working: working(session), watching });
  }
  observe(sessions: readonly Session[], annotations: Record<string, SessionAnnotations>): CompletionNotice[] {
    const next = new Map<string, Observation>(), notices: CompletionNotice[] = [];
    for (const session of sessions) {
      const watching = annotations[session.id]?.notifyWhenFinish === true;
      const before = this.previous.get(session.id);
      if (before?.watching && watching && before.connected && session.connected && before.generation === session.generation &&
          before.working && session.activity === "idle" && !session.pendingInteractions) {
        notices.push({ key: `${session.id}\0${session.generation}\0${session.updatedAt}`,
          sessionId: session.id, generation: session.generation, at: session.updatedAt, read: false });
      }
      next.set(session.id, { generation: session.generation, connected: session.connected, working: working(session), watching });
    }
    this.previous = next;
    return notices;
  }
}
