import test from "node:test";
import assert from "node:assert/strict";
import { draftKey, restoreDraft } from "../../web/src/app/runtime-state.ts";

test("draft restoration moves only the same session's unsent draft and Queue mode", () => {
  const old = { id: "machine-a:extension:session", generation: "old" };
  const current = { ...old, generation: "new" };
  const other = { id: "machine-b:extension:session", generation: "old" };
  const draft = { text: "Keep my input", mode: "enqueue" };
  const drafts = new Map([[draftKey(old), draft], [draftKey(other), { text: "Other machine", mode: "auto" }]]);
  assert.equal(restoreDraft(drafts, current, old), draft);
  assert.equal(drafts.has(draftKey(old)), false);
  assert.equal(drafts.get(draftKey(current)), draft);
  assert.equal(drafts.get(draftKey(other)).text, "Other machine");
  assert.equal(restoreDraft(drafts, { id: "unrelated", generation: "new" }), undefined);
});

test("an inactive session restores its older draft while an existing current draft takes precedence", () => {
  const current = { id: "session", generation: "new" };
  const old = { ...current, generation: "old" };
  const drafts = new Map([[draftKey(old), { text: "Stored draft", mode: "immediate" }]]);
  assert.equal(restoreDraft(drafts, current).text, "Stored draft");
  drafts.set(draftKey(old), { text: "Older draft", mode: "auto" });
  assert.equal(restoreDraft(drafts, current).text, "Stored draft");
  assert.equal(drafts.has(draftKey(old)), false);
  drafts.delete(draftKey(current));
  assert.equal(restoreDraft(drafts, current), undefined);
});
