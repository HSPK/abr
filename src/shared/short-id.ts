// Two mixed 24-bit words keep links stable across renames, restarts and inventory order.
export function shortId(key: string, length = 8) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ a >>> 16, 2246822507) ^ Math.imul(b ^ b >>> 13, 3266489909);
  b = Math.imul(b ^ b >>> 16, 2246822507) ^ Math.imul(a ^ a >>> 13, 3266489909);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const word = (n: number) => alphabet[n >>> 18 & 63]! + alphabet[n >>> 12 & 63]! + alphabet[n >>> 6 & 63]! + alphabet[n & 63]!;
  return (word(a) + word(b)).slice(0, length);
}

export function resolveId(keys: Iterable<string>, token: string) {
  let match: string | undefined;
  for (const key of keys) {
    if (shortId(key, token.length) !== token) continue;
    if (match !== undefined && key !== match) return;
    match = key;
  }
  return match;
}
