import { createHash } from "node:crypto";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const identity = value => {
  if (typeof value !== "string" || !value || value.length > 4096) throw new Error("Invalid context source identity");
  return createHash("sha256").update(value).digest("hex");
};
const count = value => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("Invalid context token count");
  return value;
};
export function projectContext(value, clean) {
  const source = value.contextAttribution;
  if (source === null) return { total: 0, rows: [], summary: null };
  if (!object(source) || !object(source.categories) || !object(source.compactions) ||
      !Array.isArray(source.entries) || source.entries.length > 4096) throw new Error("Missing or oversized context attribution");
  const summary = { categories: {}, compactions: count(source.compactions.count) };
  for (const key of ["totalTokens", "limit", "promptTokenLimit", "bufferTokens", "compactionThreshold"]) summary[key] = count(source[key]);
  for (const key of ["systemPrompt", "customInstructions", "systemTools", "mcpTools", "messages", "freeSpace", "buffer"]) {
    summary.categories[key] = count(source.categories[key]);
  }
  for (const [key, limit] of [["modelId", 256], ["modelSource", 64]]) {
    if (typeof source[key] !== "string") throw new Error("Missing context model identity");
    summary[key] = clean(source[key], limit);
  }
  const ids = new Set();
  const rows = source.entries.slice(0, 128).map(entry => {
    if (!object(entry) || typeof entry.kind !== "string" || typeof entry.label !== "string") throw new Error("Invalid context source");
    const id = identity(entry.id);
    if (ids.has(id)) throw new Error("Duplicate context source identity");
    ids.add(id);
    return { id, kind: clean(entry.kind, 64), label: clean(entry.label, 256), tokens: count(entry.tokens),
      ...(entry.parentId === undefined ? {} : { parentId: identity(entry.parentId) }) };
  });
  return { total: source.entries.length, rows, summary };
}
