import test from "node:test";
import assert from "node:assert/strict";
import { ErgaClient } from "../../dist/client.js";

test("client history forwards source epochs and uses a separate timeout from ordinary requests", async context => {
  const timeouts: number[] = [];
  const urls: URL[] = [];
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    timeouts.push(milliseconds);
    return new AbortController().signal;
  });
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    urls.push(url);
    return Response.json(url.pathname === "/api/sessions" ? { sessions: [] }
      : { events: [], cursor: 42, historyEpoch: "opaque:epoch/one" });
  });
  const client = new ErgaClient("http://127.0.0.1:7789", "fixture-token-not-a-real-credential");
  await client.history("session", 42, "opaque:epoch/one");
  await client.sessions();
  assert.equal(urls[0]?.searchParams.get("historyEpoch"), "opaque:epoch/one");
  assert.equal(urls[0]?.searchParams.get("after"), "42");
  assert.deepEqual(timeouts, [35000, 15000]);
});
