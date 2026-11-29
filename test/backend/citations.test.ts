import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { normalizeCitations } from "../../extensions/copilot/citations.mjs";
import { eventData } from "../../extensions/copilot/event-data.mjs";
import { compactPublicEvent, publicEvent } from "../../dist/history/event-public.js";
import { NativeEventMapper } from "../../dist/history/native-events.js";
import { NativeRecordDecoder } from "../../dist/history/native-json.js";

const citations = {
  sources: [{ id: "turn0search0", provider: "fixture", title: "Documentation", url: "https://example.org/docs",
    privateReasoning: "not-public" }],
  spans: [{ startIndex: 0, endIndex: 7, references: [{ sourceId: "turn0search0", citedText: "not-needed",
    providerMetadata: { hidden: "not-public" } }] }],
};
const raw = () => ({ id: randomUUID(), timestamp: "2026-11-07T17:20:00.000Z", type: "assistant.message",
  data: { content: "A claim with a source.", citations } });

test("native and compact messages preserve bounded citation sources without quotes or provider internals", () => {
  const native = raw();
  const full = new NativeEventMapper("fixture", "native:epoch").map(native)!;
  const compact = compactPublicEvent(full);
  assert.deepEqual(JSON.parse(JSON.stringify(full.data.citations)), normalizeCitations(citations));
  assert.deepEqual(JSON.parse(JSON.stringify(compact.data.citations)), JSON.parse(JSON.stringify(full.data.citations)));
  assert.doesNotMatch(JSON.stringify(full), /not-public|not-needed|providerMetadata|privateReasoning|citedText/);
  assert.equal(eventData(native, [], true)?.citations, undefined);
  assert.equal(eventData({ ...native, data: { ...native.data, phase: "analysis" } }), undefined);
  assert.equal(publicEvent({ ...full, data: { ...full.data, phase: "analysis" } }).data.citations, undefined);
});

test("citation metadata has safe URLs, unambiguous IDs and a fixed transfer budget", () => {
  const normalized = normalizeCitations({
    sources: [
      { id: "unsafe", url: "javascript:void(0)", title: "Unlinked source" },
      { id: "credentials", url: "https://user:password@example.org/" },
      { id: "relative", url: "/api/sessions" },
      { id: "duplicate", url: "https://example.org/one" },
      { id: "duplicate", url: "https://example.org/two" },
      ...Array.from({ length: 60 }, (_, i) => ({ id: `source-${i}`, url: `https://example.org/${"x".repeat(1000)}/${i}`, title: "文".repeat(200) })),
    ],
    spans: Array.from({ length: 100 }, (_, i) => ({ startIndex: i, endIndex: i + 1,
      references: Array.from({ length: 20 }, (_, j) => ({ sourceId: `source-${j}`, providerMetadata: "private" })) })),
  })!;
  assert.equal(normalized.sources.find(source => source.id === "unsafe")?.url, undefined);
  assert.equal(normalized.sources.find(source => source.id === "credentials")?.url, undefined);
  assert.equal(normalized.sources.find(source => source.id === "relative")?.url, undefined);
  assert.equal(normalized.sources.some(source => source.id === "duplicate"), false);
  assert.ok(normalized.sources.length <= 32);
  assert.ok(normalized.spans.length <= 64);
  assert.ok(normalized.spans.every(span => span.references.length <= 8));
  assert.ok(Buffer.byteLength(JSON.stringify(normalized)) <= 16384);
});

test("streamed late-header records preserve citations without retaining large provider payloads", async () => {
  const native = raw();
  native.data.citations.sources.push({ id: "secret-url", provider: "fixture", title: "Unlinked",
    url: "https://example.org/private-value", privateReasoning: "" });
  const input = {
    data: { ...native.data, citations: {
      ...native.data.citations,
      spans: native.data.citations.spans.map(span => ({ ...span, references: span.references.map(reference => ({
        ...reference, providerMetadata: { ignored: "x".repeat(1024 * 1024) },
      })) })),
    } },
    id: native.id, timestamp: native.timestamp, type: native.type,
  };
  const buffer = Buffer.from(JSON.stringify(input));
  const decoder = new NativeRecordDecoder(1024, true, false, ["private-value"]);
  for (let offset = 0; offset < buffer.length; offset += 8192) await decoder.write(buffer.subarray(offset, offset + 8192));
  const parsed = (await decoder.finish())!;
  const mapper = new NativeEventMapper("fixture", "native:epoch", ["private-value"]);
  const streamed = mapper.map(parsed.event, parsed.message)!;
  const buffered = mapper.map(input)!;
  assert.deepEqual(streamed.data.citations, buffered.data.citations);
  const result = normalizeCitations(streamed.data.citations)!;
  assert.equal(result.sources[0]?.url, "https://example.org/docs");
  assert.equal(result.sources.find(source => source.id === "secret-url")?.url, undefined);
  assert.ok(decoder.footprint().retainedChars < 65536);
  assert.doesNotMatch(JSON.stringify(streamed), /private-value|providerMetadata|ignored/);
});
