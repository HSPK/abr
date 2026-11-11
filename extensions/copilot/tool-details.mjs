export function detailSnapshot(value, secrets = [], options = {}) {
  const limit = Math.min(32768, Math.max(1, options.limit ?? 16384));
  const maxDepth = Math.min(12, Math.max(1, options.maxDepth ?? 6));
  const maxItems = Math.min(128, Math.max(1, options.maxItems ?? 40));
  let remaining = limit;
  let truncated = false;
  let redacted = false;
  const sensitive = /token|password|passwd|secret|authorization|cookie|private.?key|api.?key|connection.?string/i;
  const hidden = /^(reasoningText|reasoningBlocks|reasoningOpaque|encryptedContent)$/i;
  const seen = new WeakSet();
  const privateRoles = new Set(["system", "developer"]);

  function clean(value, depth = 0) {
    if (remaining <= 0 || depth > maxDepth) { truncated = true; return "[truncated]"; }
    if (typeof value === "string") {
      const source = value.slice(0, remaining + 512);
      let result = source;
      for (const secret of secrets) result = result.split(secret).join("[redacted]");
      result = result
        .replace(/\b(Bearer|Basic)[ \t]+[^\s"'<>;,]+/gi, "$1 [redacted]")
        .replace(/-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z0-9]+)* PRIVATE KEY-----|$)/g, "[redacted private key]")
        .replace(/\b((?:[a-z][\w-]*[_-])?(?:password|passwd|secret|token|api[_-]?key))\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=[redacted]");
      redacted ||= result !== source;
      if (value.length > source.length || result.length > remaining) truncated = true;
      result = result.slice(0, remaining);
      remaining -= result.length;
      return result;
    }
    if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
    if (typeof value !== "object") return "[unsupported value]";
    if (seen.has(value)) { truncated = true; return "[circular]"; }
    seen.add(value);
    if (Array.isArray(value)) {
      if (value.length > maxItems) truncated = true;
      const result = [];
      for (const item of value.slice(0, maxItems)) {
        const cleaned = clean(item, depth + 1);
        if (cleaned !== undefined) result.push(cleaned);
      }
      return result;
    }
    if (privateRoles.has(value.role)) { redacted = true; return undefined; }
    const result = Object.create(null);
    let count = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (hidden.test(key)) { redacted = true; continue; }
      if (count++ >= maxItems || remaining <= 0) { truncated = true; break; }
      const name = key.slice(0, 128);
      remaining -= name.length;
      if (sensitive.test(key)) { result[name] = "[redacted]"; redacted = true; }
      else {
        const cleaned = clean(value[key], depth + 1);
        if (cleaned !== undefined) result[name] = cleaned;
      }
    }
    return result;
  }

  const cleaned = clean(value);
  const output = typeof cleaned === "string" ? cleaned : JSON.stringify(cleaned ?? "[redacted]", null, 2);
  return { text: output.slice(0, limit), truncated: truncated || output.length > limit, redacted };
}
