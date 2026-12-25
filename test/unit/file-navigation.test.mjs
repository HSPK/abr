import test from "node:test";
import assert from "node:assert/strict";
import { localFileTarget } from "../../web/src/features/machines/file-navigation.ts";
import { createLocalFileLinks } from "../../web/src/app/local-file-links.ts";
import { restoreSessionFileStates, savedSessionFileStates, sessionFileState, updateSessionFileState } from "../../web/src/features/session-tools/file-state.ts";

test("file links resolve against the exact session directory and retain source positions", () => {
  assert.deepEqual(localFileTarget("owner", "/workspace/project", "../docs/notes%20one.ts#L12C3"), {
    machineId: "owner", folder: "/workspace/docs", path: "/workspace/docs/notes one.ts", line: 12, column: 3,
  });
  assert.deepEqual(localFileTarget("owner", "/workspace/project", "file:///tmp/report.html?q=one#chart"), {
    machineId: "owner", folder: "/tmp", path: "/tmp/report.html",
  });
  assert.deepEqual(localFileTarget("owner", "C:\\project\\src", "..\\notes.txt"), {
    machineId: "owner", folder: "C:/project", path: "C:/project/notes.txt",
  });
  assert.deepEqual(localFileTarget("owner", "/workspace", "/tmp/"), { machineId: "owner", folder: "/tmp" });
  assert.deepEqual(localFileTarget("owner", "/workspace", "/report.txt"), {
    machineId: "owner", folder: "/", path: "/report.txt",
  });
});

test("sandbox artifacts use the explicit absolute path and only sandbox ZIPs request download", () => {
  assert.deepEqual(localFileTarget("owner", "/workspace", "sandbox:/mnt/data/r13-timelines.html"), {
    machineId: "owner", folder: "/mnt/data", path: "/mnt/data/r13-timelines.html",
  });
  assert.deepEqual(localFileTarget("owner", "/workspace", "sandbox:/mnt/data/charts%201.ZIP?version=2"), {
    machineId: "owner", folder: "/mnt/data", path: "/mnt/data/charts 1.ZIP", download: true,
  });
  assert.equal(localFileTarget("owner", "/workspace", "./charts.zip").download, undefined);
  for (const href of ["sandbox:charts.zip", "sandbox://host/chart.png", "sandbox:/%2Fhost/a", "sandbox:/%5Chost/a", "sandbox:/%00.html"]) {
    assert.equal(localFileTarget("owner", "/workspace", href), null, href);
  }
});

test("file navigation rejects non-local links and unresolved relative session directories", () => {
  for (const href of ["https://example.com/report.html", "file://other/tmp/report.html", "javascript:alert(1)", "%bad.html"]) {
    assert.equal(localFileTarget("owner", "/workspace", href), null);
  }
  assert.equal(localFileTarget("owner", "relative", "./report.html"), null);
});

test("cached file links never retarget after session changes, removal or sign-out", () => {
  for (const change of ["generation", "cwd", "machineId", "removed", "signed-out", "machine-removed"]) {
    const session = { id: "session", generation: "one", cwd: "/workspace", machineId: "owner" };
    const state = { authenticated: true, sessions: [session], inventory: { machineById: new Map([["owner", {}]]) } };
    const notices = [];
    let opened = 0;
    const links = createLocalFileLinks(state, message => notices.push(message), () => opened++, () => opened++);
    const open = links("session", "./report.html");
    if (change === "removed") state.sessions = [];
    else if (change === "machine-removed") state.inventory.machineById.clear();
    else if (change === "signed-out") state.authenticated = false;
    else session[change] = "changed";
    open();
    assert.equal(opened, 0, change);
    assert.deepEqual(notices, [change === "machine-removed" ? "Machine unavailable. Reopen the file link when it reconnects."
      : "Session changed. Reopen the file link."], change);
  }
});

test("file links select their original session and open its Files panel", () => {
  const session = { id: "session", generation: "one", cwd: "/workspace", machineId: "owner" };
  const state = { authenticated: true, sessions: [session], inventory: { machineById: new Map([["owner", {}]]) } };
  const actions = [];
  const links = createLocalFileLinks(state, message => assert.fail(message), id => actions.push(id), target => actions.push(target));
  links("session", "./main.ts#L12")();
  assert.deepEqual(actions, ["session", { machineId: "owner", folder: "/workspace", path: "/workspace/main.ts", line: 12 }]);
});

test("file workspace preferences retain tabs during folder updates and round-trip without file contents", t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: new EventTarget() });
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, "document", descriptor); else delete globalThis.document; });
  restoreSessionFileStates([]);
  t.after(() => restoreSessionFileStates([]));
  updateSessionFileState("session", { root: "/repo", mode: "changes", files: [{ path: "/repo/one.ts" }, { path: "/repo/two.ts" }],
    activeFile: "/repo/two.ts", sidebarHidden: true, listWidth: 240 });
  updateSessionFileState("session", { root: "/repo/src", mode: "repository", expanded: ["/repo/src/nested"] });
  const saved = savedSessionFileStates();
  restoreSessionFileStates(saved);
  assert.deepEqual(sessionFileState("session"), { root: "/repo/src", mode: "repository", expanded: ["/repo/src/nested"],
    files: [{ path: "/repo/one.ts" }, { path: "/repo/two.ts" }], activeFile: "/repo/two.ts", sidebarHidden: true, listWidth: 240 });
  assert.doesNotMatch(JSON.stringify(saved), /content|generation/);
});
