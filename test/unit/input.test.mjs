import test from "node:test";
import assert from "node:assert/strict";
import { slashName, inputOptions, validInputCapabilities } from "../../web/input.js";

test("slash commands are classified only at the start of input without interpreting arguments", () => {
  assert.equal(slashName("/help"), "help");
  assert.equal(slashName("/HELP"), "help");
  assert.equal(slashName(" \n/model gpt-name"), "model");
  assert.equal(slashName("/rename new title\nsecond line"), "rename");
  assert.equal(slashName("/"), "");
  assert.equal(slashName("Describe /help and /model"), null);
  assert.equal(slashName(""), null);
  assert.equal(slashName("!echo local shell"), null);
});

test("input presentation follows advertised capabilities and keeps legacy sessions explicit", () => {
  const input = { modes: ["auto", "enqueue"], defaultMode: "auto", slashCommands: [{ name: "help", description: "Help", usage: "/help" }] };
  assert.equal(validInputCapabilities(input), true);
  assert.equal(validInputCapabilities({ ...input, modes: ["fabricated"] }), false);
  assert.equal(validInputCapabilities({ ...input, slashCommands: [{ name: 1 }] }), false);
  assert.equal(validInputCapabilities(undefined), true);
  assert.deepEqual(inputOptions({ capabilities: { input } }).modes.map((mode) => mode.value), ["auto", "enqueue"]);
  assert.deepEqual(inputOptions({ capabilities: {} }).commands, []);
});

test("Web defaults to native immediate delivery even when older extensions advertise auto", () => {
  const options = inputOptions({ adapter: "extension", activity: "running", capabilities: {
    input: { modes: ["auto", "enqueue", "immediate"], defaultMode: "auto", slashCommands: [] },
  } });
  assert.equal(options.defaultMode, "immediate");
  assert.deepEqual(options.modes.map((mode) => mode.value), ["immediate", "enqueue"]);
  const limited = inputOptions({ capabilities: { input: { modes: ["auto"], defaultMode: "auto", slashCommands: [] } } });
  assert.equal(limited.defaultMode, "auto");
});
