import { appendFile, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeHistoryReader } from "../dist/history/native-history.js";
import { NativeEventMapper } from "../dist/history/native-events.js";
import { profiles, record, seed, summary } from "./session-workload.mjs";

const samples = +(process.env.ERGA_BENCH_SAMPLES ?? process.env.ABR_BENCH_SAMPLES ?? 5);
if (!Number.isSafeInteger(samples) || samples < 1) throw new Error("Invalid ERGA_BENCH_SAMPLES");
const home = await mkdtemp(join(tmpdir(), "erga-session-load-"));
// Instrument the isolated benchmark process, never daemon I/O or production requests.
const probe = await open(new URL(import.meta.url), "r"), proto = Object.getPrototypeOf(probe);
await probe.close();
const read = proto.read, parse = JSON.parse;
const from = Buffer.from, concat = Buffer.concat;
const map = NativeEventMapper.prototype.map;
let reads = 0, readMs = 0, parses = 0, parseMs = 0, mapMs = 0, bufferCopies = 0, copiedBytes = 0;
NativeEventMapper.prototype.map = function (...args) {
  const start = performance.now();
  try { return map.apply(this, args); }
  finally { mapMs += performance.now() - start; }
};
// Counts explicit JS Buffer-to-Buffer copies, not V8 heap allocations or OS cache traffic.
Buffer.from = function (source, ...args) {
  if (Buffer.isBuffer(source)) { bufferCopies++; copiedBytes += source.length; }
  return from.call(this, source, ...args);
};
Buffer.concat = function (...args) {
  const buffer = concat.apply(this, args);
  if (buffer.length) { bufferCopies++; copiedBytes += buffer.length; }
  return buffer;
};
proto.read = async function (...args) {
  const start = performance.now();
  try { return await read.apply(this, args); }
  finally { reads++; readMs += performance.now() - start; }
};
JSON.parse = function (...args) {
  const start = performance.now();
  try { return parse(...args); }
  finally { parses++; parseMs += performance.now() - start; }
};
try {
  for (const [name, profile] of Object.entries(profiles)) {
    const measurements = {};
    for (let i = 0; i < samples; i++) {
      const { session, path, bytes, middle } = await seed(home, name);
      const reader = new NativeHistoryReader({ copilotHome: home });
      const measure = async (label, run) => {
        const previous = reader.stats().bytesRead, cpu = process.cpuUsage(), start = performance.now();
        reads = 0; readMs = 0; parses = 0; parseMs = 0; mapMs = 0; bufferCopies = 0; copiedBytes = 0;
        const result = await run(), elapsed = performance.now() - start, used = process.cpuUsage(cpu);
        const row = { ms: elapsed, cpuMs: (used.user + used.system) / 1000, readMs, reads, parseMs, parses, mapMs, bufferCopies, copiedBytes,
          bytes: reader.stats().bytesRead - previous, responseBytes: Buffer.byteLength(JSON.stringify(result)) };
        for (const [key, value] of Object.entries(row)) ((measurements[label] ??= {})[key] ??= []).push(value);
        return result;
      };
      const bootstrap = { operation: "sync", options: { after: 0, usersAfter: 0, tail: true, limit: 80, excludeSubagents: true } };
      const history = opts => ({ operation: "history", options: { limit: 80, visible: true, compact: true, excludeSubagents: true, ...opts } });
      try {
        const first = await measure("cold", () => reader.read(session, bootstrap));
        if (!first.data.events.events.at(-1)?.event.data.content?.includes(`End of ${name}`)) throw new Error("Incomplete bootstrap");
        await measure("warm", () => reader.read(session, bootstrap));
        for (const [op, opts] of [["tail", { tail: true }], ["before", { before: middle }], ["after", { after: middle }]]) {
          await measure(op, () => reader.read(session, history(opts)));
        }
        await measure("users", () => reader.read(session, { operation: "user-messages", options: { tail: true, limit: 80 } }));
        await measure("overview", async () => {
          let result;
          do { result = await reader.read(session, { operation: "user-overview" }); } while (result.data.complete === false);
          return result;
        });
        await measure("window", () => reader.read(session, { operation: "user-window", options: { offset: 0, limit: 48 } }));
        await measure("find", async () => {
          let result;
          do { result = await reader.read(session, { operation: "user-window", options: { q: "Question 0", offset: 0, limit: 48 } }); }
          while (result.data.complete === false);
          return result;
        });
        await appendFile(path, record(profile.records, "user.message", { content: "New message" }));
        const cursor = first.data.highWatermark;
        const live = await measure("live", () => reader.read(session, { operation: "sync", historyEpoch: first.historyEpoch,
          options: { after: cursor, usersAfter: cursor, limit: 200, excludeSubagents: true } }));
        if (live.data.events.events.length !== 1 || live.data.users.messages.length !== 1) throw new Error("Incomplete live sync");
        if (!i) console.log(JSON.stringify({ profile: name, records: profile.records, journalBytes: bytes }));
      } finally { reader.close(); await rm(path); }
    }
    for (const [operation, row] of Object.entries(measurements)) {
      console.log(JSON.stringify({ profile: name, operation, samples,
        ...Object.fromEntries(Object.entries(row).map(([key, values]) => [key, summary(values)])) }));
    }
  }
} finally {
  proto.read = read; JSON.parse = parse;
  NativeEventMapper.prototype.map = map;
  Buffer.from = from; Buffer.concat = concat;
  await rm(home, { recursive: true, force: true });
}
