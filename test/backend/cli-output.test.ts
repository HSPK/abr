import test from "node:test";
import assert from "node:assert/strict";
import { printFields, printJson, printSessionInfo, printSessions } from "../../dist/cli/cli-output.js";
import type { Session } from "../../dist/protocol.js";

test("human CLI output aligns fields, preserves multiline output and strips terminal controls", context => {
  const output: string[] = [];
  context.mock.method(console, "log", (value: string) => output.push(value));
  printFields("Example", [["Status", "ready"], ["Output", "\x1b[31mfirst\x1b[0m\x07\nsecond"], ["PID", undefined]]);
  assert.equal(output[0], "Example\n  Status  ready\n  Output  first\n          second\n  PID     -");
  printJson({ status: "ready", output: "first\nsecond" });
  assert.deepEqual(JSON.parse(output[1]!), { status: "ready", output: "first\nsecond" });
});

test("human CLI displays connected unknown sessions as idle while JSON preserves the recorded activity", context => {
  const output: string[] = [];
  context.mock.method(console, "log", (value: string) => output.push(value));
  const session: Session = {
    id: "machine:extension:session", nativeSessionId: "session", machineId: "machine",
    generation: "generation", adapter: "extension", title: "Example", cwd: "/fixture",
    connected: true, activity: "unknown", updatedAt: new Date().toISOString(),
    capabilities: { read: true, prompt: true, interrupt: true, terminal: false },
  };
  printSessions([session]);
  assert.match(output.pop()!, /\n  idle\s+Example/);
  printSessionInfo(session);
  assert.match(output.pop()!, /Activity\s+idle/);
  printSessions([{ ...session, connected: false }]);
  assert.match(output.pop()!, /\n  offline\s+Example/);
  printSessions([{ ...session, activity: "running" }, { ...session, pendingInteractions: 1 }]);
  assert.match(output.at(-1)!, /\n  working\s+Example/);
  assert.match(output.pop()!, /\n  input\s+Example/);
  printJson(session);
  assert.equal(JSON.parse(output.pop()!).activity, "unknown");
});
