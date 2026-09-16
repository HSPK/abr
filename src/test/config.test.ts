import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialize, loadConfig, loadExtensionSettings, setToolDetailCapture } from "../config.js";

test("initialization preserves identities and protects credentials", async () => {
  const home = await mkdtemp(join(tmpdir(), "abr-config-"));
  try {
    const first = await initialize(home);
    const second = await initialize(home);
    assert.deepEqual(first, second);
    assert.notEqual(first.daemon.token, first.server.token);
    assert.equal(first.daemon.token.length, 64);
    assert.deepEqual(await loadConfig(home), first);
    assert.equal((await stat(join(home, "config.json"))).mode & 0o777, 0o600);
    assert.match(await readFile(join(home, "config.json"), "utf8"), /"version": 1/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("missing configuration gives an actionable error", async () => {
  const home = await mkdtemp(join(tmpdir(), "abr-uninitialized-"));
  try { await assert.rejects(() => loadConfig(home), /abr init/); }
  finally { await rm(home, { recursive: true, force: true }); }
});

test("configuration refuses group/world-readable credentials", async () => {
  if (process.platform === "win32") return;
  const home = await mkdtemp(join(tmpdir(), "abr-private-"));
  try {
    await initialize(home);
    await chmod(join(home, "config.json"), 0o644);
    await assert.rejects(() => loadConfig(home), /private permissions/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("tool detail capture is an explicit private setting and does not rewrite credentials", async () => {
  const home = await mkdtemp(join(tmpdir(), "abr-details-"));
  try {
    const original = await initialize(home);
    assert.equal((await loadExtensionSettings(home)).captureToolDetails, false);
    await setToolDetailCapture(true, home);
    assert.equal((await loadExtensionSettings(home)).captureToolDetails, true);
    assert.equal((await stat(join(home, "extension-settings.json"))).mode & 0o777, 0o600);
    assert.deepEqual(await loadConfig(home), original);
    await setToolDetailCapture(false, home);
    assert.equal((await loadExtensionSettings(home)).captureToolDetails, false);
  } finally { await rm(home, { recursive: true, force: true }); }
});
