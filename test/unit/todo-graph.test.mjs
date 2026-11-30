import test from "node:test";
import assert from "node:assert/strict";
import { layoutTodoGraph } from "../../web/src/features/session-tools/todo-graph.ts";

test("layoutTodoGraph groups linear chains with completion-aware connector tones and preserves independent groups", () => {
  const groups = layoutTodoGraph([
    { id: "a1", title: "Step A1", status: "done" },
    { id: "a2", title: "Step A2", status: "done", dependsOn: ["a1"] },
    { id: "b1", title: "Step B1", status: "done" },
    { id: "b2", title: "Step B2", status: "in_progress", dependsOn: ["b1"] },
    { id: "b3", title: "Step B3", status: "pending", dependsOn: ["b2"] },
    { id: "solo", title: "Standalone", status: "done" },
  ]);

  assert.equal(groups.length, 3);
  assert.equal(groups[0].stages.length, 2);
  assert.equal(groups[0].stages[0].kind, "single");
  assert.deepEqual(groups[0].stages[0].connectorOut, { kind: "straight", tone: "completed" });
  assert.equal(groups[0].stages[1].connectorIn, "completed");
  assert.equal(groups[0].stages[1].connectorOut, null);

  assert.equal(groups[1].stages.length, 3);
  assert.deepEqual(groups[1].stages[0].connectorOut, { kind: "straight", tone: "pending" });
  assert.equal(groups[1].stages[1].connectorIn, "pending");
  assert.deepEqual(groups[1].stages[1].connectorOut, { kind: "straight", tone: "pending" });
  assert.equal(groups[1].stages[2].connectorIn, "pending");

  assert.equal(groups[2].stages.length, 1);
  assert.equal(groups[2].stages[0].connectorIn, null);
  assert.equal(groups[2].stages[0].connectorOut, null);
});

test("layoutTodoGraph places fan-out parallel tasks into a branched card and aligns fan-in successor underneath", () => {
  const groups = layoutTodoGraph([
    { id: "audit", title: "Auditing advanced topic feasibility", status: "done" },
    { id: "research", title: "Researching new theme precedents", status: "done", dependsOn: ["audit"] },
    { id: "eval", title: "Evaluating feasible complex themes", status: "done", dependsOn: ["audit"] },
    { id: "update", title: "Updating the persistent idea library", status: "done", dependsOn: ["research", "eval"] },
  ]);

  assert.equal(groups.length, 1);
  const [audit, parallel, update] = groups[0].stages;
  assert.equal(audit.kind, "single");
  assert.equal(audit.rail, 0);
  assert.deepEqual(audit.connectorOut, { kind: "branch", tone: "completed" });

  assert.equal(parallel.kind, "parallel");
  assert.equal(parallel.rail, 2);
  assert.deepEqual(parallel.incoming, { kind: "branch", tone: "completed" });
  assert.equal(parallel.connectorOut, "completed");
  assert.deepEqual(parallel.nodes.map(node => node.id), ["research", "eval"]);

  assert.equal(update.kind, "single");
  assert.equal(update.rail, 2);
  assert.equal(update.connectorIn, "completed");
  assert.equal(update.connectorOut, null);
});

test("layoutTodoGraph handles parallel roots and cyclic edges without dropping tasks", () => {
  const parallelRoots = layoutTodoGraph([
    { id: "p1", title: "Parallel root 1", status: "done" },
    { id: "p2", title: "Parallel root 2", status: "in_progress" },
    { id: "merge", title: "Merge", status: "pending", dependsOn: ["p1", "p2"] },
  ]);
  assert.equal(parallelRoots.length, 1);
  assert.equal(parallelRoots[0].stages[0].kind, "parallel");
  assert.equal(parallelRoots[0].stages[0].incoming, null);
  assert.equal(parallelRoots[0].stages[0].rail, 1);
  assert.equal(parallelRoots[0].stages[0].connectorOut, "pending");
  assert.equal(parallelRoots[0].stages[1].kind, "single");
  assert.equal(parallelRoots[0].stages[1].rail, 1);

  const cyclic = layoutTodoGraph([
    { id: "c1", title: "Cycle 1", status: "pending", dependsOn: ["c2"] },
    { id: "c2", title: "Cycle 2", status: "pending", dependsOn: ["c1"] },
  ]);
  const totalNodes = cyclic.flatMap(g => g.stages.flatMap(s => s.kind === "single" ? [s.node] : s.nodes)).length;
  assert.equal(totalNodes, 2);
});
