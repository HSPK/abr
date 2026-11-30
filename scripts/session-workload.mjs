import { randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";

export const profiles = {
  small: { records: 64, output: 256 },
  medium: { records: 2400, output: 512 },
  ranged: { records: 8000, output: 6144 },
  children: { records: 4800, output: 8192, children: true },
  long: { records: 800, output: 32768, long: true },
};
export const timestamp = "2026-01-01T00:00:00.000Z";
export const machineId = "benchmark";

export function record(n, type, data, agentId) {
  return JSON.stringify({ id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`, timestamp, type, data, agentId }) + "\n";
}

export async function seed(home, name) {
  const { records, output, children, long } = profiles[name], nativeSessionId = randomUUID();
  const dir = join(home, "session-state", nativeSessionId);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "events.jsonl"), file = await open(path, "wx");
  let bytes = 0, middle = 0;
  try {
    let batch = "";
    for (let n = 0; n < records; n++) {
      if (n === Math.floor(records / 2)) middle = bytes + 1;
      const step = n % 8, agent = children && n % 80 < 72 ? "worker" : undefined;
      const toolCallId = `tool-${n >> 1}`;
      const line = n === records - 1 ? record(n, "assistant.message", { content: `## End of ${name}` }) :
        step === 0 ? record(n, "user.message", { content: `Question ${n / 8}` }, agent) :
        step === 7 ? record(n, "assistant.message", { content: `## Result ${n}\n\n${"Synthetic text. ".repeat(long ? 1500 : 20)}` }, agent) :
        step === 1 ? record(n, "assistant.turn_start", { turnId: `turn-${n}`, model: "fixture" }, agent) :
        step % 2 === 0 ? record(n, "tool.execution_start", { toolName: "view", toolCallId }, agent) :
        record(n, "tool.execution_complete", { success: true, toolCallId, result: { content: "x".repeat(output) } }, agent);
      batch += line; bytes += Buffer.byteLength(line);
      if (batch.length >= 256 * 1024) { await file.writeFile(batch); batch = ""; }
    }
    if (batch) await file.writeFile(batch);
  } finally { await file.close(); }
  const session = { id: `${machineId}:extension:${nativeSessionId}`, nativeSessionId, machineId, adapter: "extension",
    generation: "fixture", title: name, cwd: home, connected: false, activity: "idle", updatedAt: timestamp,
    capabilities: { read: true, prompt: false, interrupt: false, terminal: false } };
  return { path, session, bytes, middle };
}

export function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const round = n => +n.toFixed(2);
  return { p50: round(sorted[Math.ceil(sorted.length * .5) - 1]), p95: round(sorted[Math.ceil(sorted.length * .95) - 1]),
    mean: round(values.reduce((a, b) => a + b, 0) / values.length) };
}
