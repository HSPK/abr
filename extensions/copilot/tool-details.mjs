export const credentialField = /(?:token|password|passwd|secret|authorization|cookie|private[_.-]?key|api[_.-]?key|connection[_.-]?string)$/i;
const hidden = /^(reasoningText|reasoningBlocks|reasoningOpaque|encryptedContent)$/i;
const authorization = /\b(Bearer|Authorization:[ \t]*Basic)[ \t]+[^\s"'<>;,]+/gi;
const basicAuth = /\bBasic[ \t]+([a-z\d+/]+=*)/gi;
const privateKey = /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?(?:-----END(?: [A-Z0-9]+)* PRIVATE KEY-----|$)/g;
const credential = /\b((?:[a-z][\w-]*[_-])?(?:password|passwd|secret|token|api[_-]?key))\s*[:=]\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;]+)/gi;
const highSurrogate = /[\uD800-\uDBFF]$/;
const lowSurrogate = /^[\uDC00-\uDFFF]/;
const privateRoles = new Set(["system", "developer"]);

// A page boundary may fall inside a credential. Locate matches in the surrounding
// window before clipping, then replace each intersecting span just once.
export function textRangeSnapshot(value, start, end, secrets = []) {
  const spans = [];
  function mark(left, right) {
    if (left < end && right > start) spans.push([Math.max(start, left), Math.min(end, right)]);
  }
  for (const secret of secrets) {
    if (!secret) continue;
    for (let i = value.indexOf(secret); i !== -1; i = value.indexOf(secret, i + secret.length)) mark(i, i + secret.length);
  }
  for (const pattern of [authorization, basicAuth, privateKey, credential]) {
    for (const match of value.matchAll(pattern)) {
      if (pattern === basicAuth && !Buffer.from(match[1], "base64").includes(58)) continue;
      mark(match.index, match.index + match[0].length);
    }
  }
  let cursor = start, text = "";
  for (const [left, right] of spans.sort((a, b) => a[0] - b[0])) {
    if (left >= cursor) text += value.slice(cursor, left) + "[redacted]";
    cursor = Math.max(cursor, right);
  }
  return { text: text + value.slice(cursor, end), redacted: spans.length > 0 };
}

export function textSnapshot(value, secrets = [], limit = 65536) {
  let lookahead = 512;
  if (value.length > limit + lookahead) {
    for (const secret of secrets) lookahead = Math.max(lookahead, secret.length);
  }
  const source = value.slice(0, limit + lookahead);
  let clean = source;
  // Redact before clipping so a credential crossing the limit cannot leak its prefix.
  for (const secret of secrets) if (clean.includes(secret)) clean = clean.split(secret).join("[redacted]");
  clean = clean
    .replace(authorization, "$1 [redacted]")
    .replace(basicAuth, (value, encoded) => Buffer.from(encoded, "base64").includes(58) ? "Basic [redacted]" : value)
    .replace(privateKey, "[redacted private key]")
    .replace(credential, "$1=[redacted]");
  let text = clean.slice(0, limit);
  const clipped = clean.length > text.length;
  if (clipped && highSurrogate.test(text) && lowSurrogate.test(clean.slice(limit))) text = text.slice(0, -1);
  return {
    text,
    truncated: value.length > source.length || clipped,
    redacted: clean !== source,
  };
}

export function detailSnapshot(value, secrets = [], options = {}) {
  const limit = Math.min(32768, Math.max(1, options.limit ?? 16384));
  if (typeof value === "string") return textSnapshot(value, secrets, limit);
  const maxDepth = Math.min(12, Math.max(1, options.maxDepth ?? 6));
  const maxItems = Math.min(128, Math.max(1, options.maxItems ?? 40));
  let remaining = limit;
  let truncated = false;
  let redacted = false;
  let seen;

  function clean(value, depth = 0) {
    if (remaining <= 0 || depth > maxDepth) { truncated = true; return "[truncated]"; }
    if (typeof value === "string") {
      const snapshot = textSnapshot(value, secrets, remaining);
      truncated ||= snapshot.truncated;
      redacted ||= snapshot.redacted;
      remaining -= snapshot.text.length;
      return snapshot.text;
    }
    if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
    if (typeof value !== "object") return "[unsupported value]";
    if (seen?.has(value)) { truncated = true; return "[circular]"; }
    (seen ??= new WeakSet()).add(value);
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
      if (credentialField.test(key)) { result[name] = "[redacted]"; redacted = true; }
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
