import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeHistoryReader } from "../dist/history/native-history.js";
import { sessionKey } from "../dist/protocol.js";

const records = Number(process.env.ERGA_NAV_RECORDS ?? process.env.ABR_NAV_RECORDS ?? 24000);
if (!Number.isSafeInteger(records) || records < 100 || records > 1000000) throw new Error("ERGA_NAV_RECORDS must be 100–1000000");
const home = await mkdtemp(join(tmpdir(), "erga-navigation-benchmark-")), id = randomUUID();
const directory = join(home, "session-state", id), timestamp = "2026-11-11T00:00:00.000Z";
const session = { id: sessionKey("benchmark", "extension", id), nativeSessionId: id, machineId: "benchmark", adapter: "extension",
  generation: "benchmark", title: "Synthetic navigation benchmark", cwd: home, connected: false, activity: "idle",
  capabilities: { read: true, prompt: false, interrupt: false, terminal: false }, updatedAt: timestamp };
let reader;
try {
  await mkdir(directory, { recursive: true });
  const file = await open(join(directory, "events.jsonl"), "w");
  let bytes = 0;
  try {
    for (let from = 0; from < records; from += 100) {
      const batch = Array.from({ length: Math.min(100, records - from) }, (_, index) => {
        const n = from + index, user = n % 80 === 0;
        return JSON.stringify({ id: randomUUID(), timestamp, type: user ? "user.message" : "tool.execution_complete",
          data: user ? { content: `Synthetic question ${n / 80 + 1}` } :
            { toolCallId: `tool-${n}`, toolName: "view", success: true, result: { content: "x".repeat(2048) } } }) + "\n";
      }).join("");
      bytes += Buffer.byteLength(batch);
      await file.writeFile(batch);
    }
  } finally { await file.close(); }
  reader = new NativeHistoryReader({ copilotHome: home });
  const start = performance.now();
  let reply, calls = 0;
  do {
    reply = await reader.read(session, { operation: "user-overview" });
    if (++calls > records) throw new Error("Navigation index made no progress");
  } while (reply.data.complete === false);
  const indexMs = performance.now() - start, indexedBytes = reader.stats().bytesRead;
  const windowStart = performance.now();
  const page = await reader.read(session, { operation: "user-window", historyEpoch: reply.historyEpoch,
    options: { offset: Math.floor((reply.data.total - 1) / 48) * 48, limit: 48 } });
  if (page.data.complete === false || !page.data.entries.length) throw new Error("Last page was not ready");
  console.log(JSON.stringify({ records, journalBytes: bytes, users: reply.data.total, indexRequests: calls,
    indexMs: Math.round(indexMs), indexBytesRead: indexedBytes, lastPageMs: Math.round(performance.now() - windowStart),
    lastPageBytesRead: reader.stats().bytesRead - indexedBytes, maxBufferedRecordBytes: reader.stats().maxBufferedRecordBytes }));
} finally {
  reader?.close();
  await rm(home, { recursive: true, force: true });
}
