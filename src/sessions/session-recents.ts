import { z } from "zod";
import { HttpError } from "../shared/service.js";
import { recentSessionSchema, type RecentSession } from "../protocol/machine-workspace-protocol.js";
import { readCopilotMetadata } from "./copilot-metadata.js";

const LIMIT = 100;
const metadata = z.object({
  sessionId: z.string().uuid(), modifiedTime: z.string().datetime(), isRemote: z.literal(false),
  name: z.string().optional(), summary: z.string().optional(), isDetached: z.boolean().optional(),
  context: z.object({ cwd: z.string() }).optional(),
});
type RecentResult = { sessions: RecentSession[]; truncated: boolean };

// Native metadata RPCs only; never resume a session or fetch its events.
export function readNativeSessions(executable: string, cwd: string, env: NodeJS.ProcessEnv,
  sessionId?: string, timeoutMs = 15000): Promise<RecentResult> {
  if (sessionId !== undefined && !z.string().uuid().safeParse(sessionId).success) {
    return Promise.reject(new HttpError(400, "Invalid native session ID"));
  }
  return readCopilotMetadata({ executable, cwd, env, timeoutMs }, async call => {
    const result = sessionId ? await call("session.getMetadata", { sessionId }) :
      await call("sessions.list", { source: "local", metadataLimit: LIMIT, includeDetached: false });
    const entries = sessionId
      ? [z.object({ session: z.unknown().optional() }).parse(result).session].filter(Boolean)
      : z.object({ sessions: z.array(z.unknown()).max(10000) }).parse(result).sessions;
    const sessions: RecentSession[] = [], seen = new Set<string>();
    for (const entry of entries.slice(0, LIMIT)) {
      const parsed = metadata.safeParse(entry);
      if (!parsed.success || parsed.data.isDetached) continue;
      const item = parsed.data, nativeSessionId = item.sessionId.toLowerCase();
      if (sessionId && nativeSessionId !== sessionId.toLowerCase()) throw new Error("Metadata target mismatch");
      if (seen.has(nativeSessionId)) continue;
      seen.add(nativeSessionId);
      sessions.push(recentSessionSchema.parse({
        nativeSessionId, title: (item.name || item.summary || "Untitled session").slice(0, 256),
        cwd: item.context?.cwd, modifiedAt: item.modifiedTime, inUse: false,
      }));
    }
    if (sessions.length) {
      const usage = await call("sessions.checkInUse", { sessionIds: sessions.map(item => item.nativeSessionId) });
      const inUse = new Set(z.object({ inUse: z.array(z.string().uuid()).max(LIMIT) }).parse(usage).inUse.map(id => id.toLowerCase()));
      for (const item of sessions) item.inUse = inUse.has(item.nativeSessionId);
    }
    return { sessions, truncated: entries.length > LIMIT };
  });
}
