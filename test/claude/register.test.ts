import { describe, expect, mock, test, tier } from "claude-code/testing";

tier("user");

describe("register", () => {
  test("a long visible step keeps rolling and a waiting submission stays on the heartbeat", async ($, on) => {
    const clock = mock.clock(on);
    mock.env(on, { ERGA_HOME: "/fixture" });
    const previews: { text: string; offset: number }[] = [];
    let polls = 0, held = 0, entries = 0;
    on("session.start", (_, e) => ({ cwd: e.cwd }));
    on("session.cwd", () => ({ value: "/work" }));
    on("session.id", () => ({ value: "fixture" }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 100000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "fixture-model" }));
    on("session.info", () => ({ value: { transcriptPath: "/fixture.jsonl" } }));
    on("prompt.submit", async (_, e) => {
      entries++;
      await clock.sleep(35000);
      return { text: e.text };
    });
    on("turn.step", async function* (_, e) {
      yield { kind: "thinking", index: 0, text: "private-step" };
      yield { kind: "text", index: 1, text: "a".repeat(17000) };
      yield { kind: "text", index: 1, text: "end-marker" };
      return { turnId: e.turnId, index: e.index, answer: "end-marker", toolUses: [], stopReason: "end_turn", usage: null };
    });
    on("http.fetch", (_, e) => {
      const body = JSON.parse(String(e.init?.body));
      expect(String(e.init?.body).includes("private-step")).toBe(false);
      if (body.preview) previews.push(body.preview);
      if (body.active?.includes("held")) held++;
      const command = ++polls === 2 ? { id: "held", generation: "g", kind: "prompt", text: "wait", mode: "enqueue" } : undefined;
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ generation: "g", command }) } };
    });
    await $.session.start({ isInteractive: true, surface: "terminal", cwd: "/work" });
    await clock.settle();
    for await (const piece of $.turn.step({ turnId: "main", index: 0, model: "fixture", messageCount: 1 })) {
      if (piece.kind === "text") await clock.advance(500);
    }
    expect(previews.at(-1)?.text.endsWith("end-marker")).toBe(true);
    expect(previews.at(-1)?.text.length).toBe(9216);
    expect(previews.at(-1)?.offset).toBe(17010 - 9216);
    await clock.advance(36000);
    expect(entries).toBe(1);
    expect(held > 60).toBe(true);
  });

  test("local attachment does not depend on gateway settings or data rule labels", async ($, on) => {
    const clock = mock.clock(on);
    mock.env(on, { ERGA_HOME: "/fixture" });
    let rules: string[] | undefined;
    let remote = false;
    let polls = 0;
    on("session.start", (_, e) => ({ cwd: e.cwd }));
    on("session.cwd", () => ({ value: "/work" }));
    on("session.id", () => ({ value: "gateway-id" }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { tokens: 123, window: 100000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "fixture-model" }));
    on("session.info", () => ({ value: { transcriptPath: "/fixture.jsonl", dataRules: rules, isWorkspaceRemote: remote } }));
    on("http.fetch", (_, e) => {
      expect(e.init?.socketPath).toBe("/fixture/claude.sock");
      expect(JSON.parse(String(e.init?.body)).model).toBe("fixture-model");
      expect(JSON.parse(String(e.init?.body)).context).toEqual({ currentTokens: 123, tokenLimit: 100000 });
      polls++;
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ generation: "g" }) } };
    });
    await $.session.start({ isInteractive: true, surface: "terminal", cwd: "/work" });
    await clock.settle();
    expect(polls).toBe(1);
    for (const labels of [["zdr"], ["hipaa"], ["unknown"], []]) {
      rules = labels;
      const before = polls;
      await clock.advance(500);
      expect(polls).toBe(before + 1);
    }
    const before = polls;
    remote = true;
    await clock.advance(1100);
    expect(polls).toBe(before);
  });

  test("interactive session: forward native controls, preserve stream and consult only a pending permission", async ($, on) => {
    const clock = mock.clock(on);
    mock.env(on, { ERGA_HOME: "/fixture" });
    const sent: string[] = [], stopped: string[] = [], receipts: string[] = [];
    const commands = [
      { id: "first", kind: "prompt", text: "one", mode: "immediate" },
      { id: "second", kind: "prompt", text: "two", mode: "enqueue" },
      { id: "stop", kind: "interrupt", turnId: "main" },
    ];
    let polls = 0, asks = 0, resolved = false;
    on("session.start", (_, e) => ({ cwd: e.cwd }));
    on("session.cwd", () => ({ value: "/work" }));
    on("session.id", () => ({ value: "fixture-id" }));
    on("session.usage", () => ({ value: { startedAt: 0, context: { window: 100000 }, rateLimits: [] } }));
    on("session.model", () => ({ value: "fixture-model" }));
    on("session.info", () => ({ value: { transcriptPath: "/fixture.jsonl", dataRules: ["zdr"] } }));
    on("prompt.submit", (_, e) => { sent.push(e.text); return { text: e.text }; });
    on("turn.start", (_, e) => ({ turnId: e.turnId }));
    on("turn.step", async function* (_, e) {
      yield { kind: "thinking", index: 0, text: "private-piece" };
      yield { kind: "text", index: 1, text: "public" };
      return { turnId: e.turnId, index: e.index, answer: "public", toolUses: [], stopReason: "end_turn", usage: null };
    });
    on("turn.complete", (_, e) => ({ text: e.answer }));
    on("turn.abort", (_, e) => { stopped.push(e.turnId); return { value: undefined }; });
    on("classic.PermissionRequest", () => resolved ? { decision: { behavior: "deny" } } : {});
    on("http.fetch", (_, e) => {
      expect(e.init?.socketPath).toBe("/fixture/claude.sock");
      const body = JSON.parse(String(e.init?.body));
      expect(body.id).toBe("fixture-id");
      expect(String(e.init?.body).includes("private-piece")).toBe(false);
      const response = (data: object) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(data) } });
      if (e.url.endsWith("/poll")) {
        const command = polls++ ? commands.shift() : undefined;
        return response({ generation: "g", command: command && { ...command, generation: "g" } });
      }
      if (e.url.endsWith("/permission")) {
        asks++;
        return response({ generation: "g", commandId: "permit", requestId: body.requestId, action: "allow_once" });
      }
      receipts.push(`${body.commandId}:${body.status}`);
      return response({});
    });
    await $.session.start({ isInteractive: true, surface: "terminal", cwd: "/work" });
    await clock.settle();
    await $.turn.start({ turnId: "main", text: "fixture" });
    await $.turn.step({ turnId: "main", index: 0, model: "fixture", messageCount: 1 });
    await $.turn.complete({ turnId: "child", agentId: "agent", answer: "", reason: "answer", durationMs: 0, isAborted: false });
    await clock.advance(1600);
    expect(sent).toEqual(["one", "two"]);
    expect(stopped).toEqual(["main"]);
    const input = { session_id: "fixture-id", tool_name: "Read", tool_input: { file_path: "file" } };
    expect(await $.classic.PermissionRequest(input)).toEqual({ decision: { behavior: "allow" } });
    resolved = true;
    expect(await $.classic.PermissionRequest(input)).toEqual({ decision: { behavior: "deny" } });
    expect(asks).toBe(1);
    await clock.settle();
    expect(receipts).toEqual(["first:accepted", "second:accepted", "stop:completed", "permit:accepted"]);
  });
});
