import test from "node:test";
import assert from "node:assert/strict";
import { automaticInput } from "../../web/src/features/timeline/automatic-input.ts";

test("scheduled inputs and standalone notifications have compact presentations without rewriting source text", () => {
  assert.deepEqual(automaticInput("[Scheduled prompt #3]\nCheck the build\nKeep the logs"), {
    kind: "scheduled", label: "Scheduled prompt #3", preview: "", body: "Check the build\nKeep the logs",
  });
  const notification = automaticInput("<system_notification>\nThe Visual Studio Code connection is available again. IDE tools are working again.\n</system_notification>");
  assert.equal(notification.preview, "VS Code reconnected");
  assert.match(notification.body, /IDE tools are working again/);
  for (const text of ["Explain [Scheduled prompt #3]", "```xml\n<system_notification>example</system_notification>\n```",
    "Explain <system_notification>example</system_notification>", "<system_notification>incomplete"]) assert.equal(automaticInput(text), undefined);
});
