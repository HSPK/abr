import test from "node:test";
import assert from "node:assert/strict";
import { InteractionController, createInteractionState, interactionKey } from "../../web/src/features/interactions/controller.ts";
import { RequestFailure } from "../../web/src/shared/request.ts";

const question = { requestId: "question", kind: "question", fingerprint: "a".repeat(64), title: "Choose", message: "Choose an option", choices: ["One"], canRespond: true };
const session = (id, generation = "g") => ({ id, generation, connected: true, capabilities: { interactions: true }, activity: "waiting_input" });
function fixture() {
  const commands = [], requests = new Map(), statuses = new Map();
  let uncertain = false;
  const request = async (path, options) => {
    if (options?.method === "POST") {
      commands.push(options.body);
      if (uncertain) {
        statuses.set(options.body.id, "delivery_unknown");
        throw new RequestFailure("network");
      }
      return { result: { commandId: options.body.id, sessionId: options.body.sessionId, generation: options.body.generation, status: "queued" } };
    }
    if (path.startsWith("/api/commands/")) {
      const command = commands.find(command => command.id === path.split("/").at(-1));
      return { command, result: { commandId: command.id, sessionId: command.sessionId, generation: command.generation, status: statuses.get(command.id) ?? "queued" } };
    }
    const url = new URL(path, "http://fixture"), id = decodeURIComponent(url.pathname.split("/")[3]);
    return { sessionId: id, generation: url.searchParams.get("generation"), requests: requests.get(id) ?? [question], incomplete: false };
  };
  const create = () => new InteractionController({ state: createInteractionState(), request, onError: error => { throw error; } });
  return { create, commands, requests, statuses, uncertain: () => { uncertain = true; } };
}

test("panel controllers isolate requests and responses with identical request IDs across sessions", async () => {
  const f = fixture(), a = f.create(), b = f.create();
  a.clear();
  a.setSession(session("a"), true); b.setSession(session("b"), true);
  await Promise.all([a.refresh(), b.refresh()]);
  assert.equal(a.view.sessionId, "a"); assert.equal(b.view.sessionId, "b");
  await a.respond(question, { action: "answer", answer: "One", wasFreeform: false });
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0].sessionId, "a");
  assert.equal(b.view.deliveries[interactionKey(question)], undefined);
  b.setSession(session("b", "new-generation"), true);
  await b.refresh();
  await b.respond(question, { action: "answer", answer: "One", wasFreeform: false });
  assert.equal(f.commands[1].generation, "new-generation");
  a.clear(); b.clear();
});

test("uncertain response receipts survive panel disposal and reopening without sending again", async () => {
  const f = fixture(), first = f.create();
  first.clear(); f.uncertain();
  first.setSession(session("same"), true); await first.refresh();
  await first.respond(question, { action: "answer", answer: "One", wasFreeform: false });
  first.setSession(null, false);
  const reopened = f.create();
  reopened.setSession(session("same"), true); await reopened.refresh();
  assert.equal(reopened.view.deliveries[interactionKey(question)].status, "delivery_unknown");
  await reopened.respond(question, { action: "answer", answer: "One", wasFreeform: false });
  assert.equal(f.commands.length, 1);
  f.requests.set("same", [{ ...question, fingerprint: "b".repeat(64) }]);
  await reopened.refresh();
  await reopened.respond(question, { action: "answer", answer: "One", wasFreeform: false });
  assert.equal(f.commands.length, 1);
  reopened.clear();
});

test("uncertain responses reconcile late authoritative completion without another submission", async () => {
  const f = fixture(), controller = f.create();
  controller.clear(); f.uncertain();
  controller.setSession(session("same"), true); await controller.refresh();
  await controller.respond(question, { action: "answer", answer: "One", wasFreeform: false });
  assert.equal(controller.view.deliveries[interactionKey(question)].status, "delivery_unknown");
  f.statuses.set(f.commands[0].id, "completed");
  await controller.refresh();
  assert.equal(controller.view.deliveries[interactionKey(question)].status, "completed");
  await controller.respond(question, { action: "answer", answer: "One", wasFreeform: false });
  assert.equal(f.commands.length, 1);
  controller.clear();
});
test("shared response receipts lock concurrent views and release them after authoritative rejection", async () => {
  const f = fixture(), a = f.create(), b = f.create();
  a.clear();
  a.setSession(session("same"), true); b.setSession(session("same"), true);
  await Promise.all([a.refresh(), b.refresh()]);
  const response = { action: "answer", answer: "One", wasFreeform: false };
  await Promise.all([a.respond(question, response), b.respond(question, response)]);
  assert.equal(f.commands.length, 1);
  await b.refresh();
  assert.equal(b.view.deliveries[interactionKey(question)].status, "queued");
  f.statuses.set(f.commands[0].id, "rejected");
  await a.refresh(); await b.refresh();
  assert.equal(b.view.authoritative, true);
  await b.respond(question, response);
  assert.equal(f.commands.length, 2);
  a.clear(); b.clear();
});
