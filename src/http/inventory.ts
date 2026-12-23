import { hash } from "node:crypto";
import type { Session } from "../protocol.js";

// Keep fingerprints only. A missed or evicted base simply gets a full response.
export class InventoryResponses {
  private readonly snapshots = new Map<string, Map<string, number>>();
  private entries = 0;

  serialize(sessions: Session[], metadata: object, redact: ((json: string) => string) | undefined,
    clientVersion: string | undefined, references: boolean) {
    const encode = (value: unknown) => {
      const json = JSON.stringify(value);
      return redact ? redact(json) : json;
    };
    const rows = sessions.map(encode);
    const tail = encode(metadata).slice(1, -1);
    const full = `{"sessions":[${rows.join(",")}],${tail}}`;
    const version = hash("sha256", full).slice(0, 24);
    if (clientVersion === version) return JSON.stringify({ unchanged: true, version });
    if (references && rows.length && rows.length <= 8192) {
      const previous = clientVersion && this.snapshots.get(clientVersion);
      const current = new Map<string, number>();
      let reused = false;
      for (let i = 0; i < rows.length; i++) {
        const key = hash("sha256", rows[i]!);
        current.set(key, i);
        const index = previous ? previous.get(key) : undefined;
        if (index !== undefined) { rows[i] = String(index); reused = true; }
      }
      if (!this.snapshots.has(version)) {
        while (this.snapshots.size >= 8 || this.entries + current.size > 16384) {
          const oldest = this.snapshots.keys().next().value!;
          this.entries -= this.snapshots.get(oldest)!.size;
          this.snapshots.delete(oldest);
        }
        this.snapshots.set(version, current);
        this.entries += current.size;
      }
      if (reused) return `{"sessions":[${rows.join(",")}],${tail},"baseVersion":"${clientVersion}","version":"${version}"}`;
    }
    return `${full.slice(0, -1)},"version":"${version}"}`;
  }
}
