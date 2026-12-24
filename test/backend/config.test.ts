import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialize, loadConfig, loadExtensionSettings, readLoginTokenFile, readTokenFile, setAutoAgents, setToolDetailCapture, storageHome } from "../../dist/shared/config.js";

test("private storage placement changes only database location and rejects invalid settings", async t => {
  const home = await mkdtemp(join(tmpdir(), "erga-storage-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const credentials = await initialize(home);
  assert.equal(await storageHome(home), home);
  const directory = join(home, "databases"), path = join(home, "storage.json");
  await writeFile(path, JSON.stringify({ version: 1, directory }), { mode: 0o600 });
  assert.equal(await storageHome(home), directory);
  assert.deepEqual(await loadConfig(home), credentials);
  await writeFile(path, JSON.stringify({ version: 1, directory: "relative" }));
  await assert.rejects(storageHome(home));
  await writeFile(path, "{broken");
  await assert.rejects(storageHome(home), SyntaxError);
  if (process.platform !== "win32") {
    await chmod(path, 0o644);
    await assert.rejects(storageHome(home), /private permissions/);
  }
});

test("initialization preserves identities and protects credentials", async () => {
  const home = await mkdtemp(join(tmpdir(), "erga-config-"));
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

test("server login token file configuration preserves both original access tokens", async context => {
  const home = await mkdtemp(join(tmpdir(), "erga-login-config-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const original = await initialize(home);
  const loginTokenFile = join(home, "browser-token");
  const expected = { ...original, server: { ...original.server, loginTokenFile } };
  await writeFile(join(home, "config.json"), JSON.stringify(expected));
  assert.deepEqual(await loadConfig(home), expected);
  await writeFile(join(home, "config.json"), JSON.stringify({
    ...original, server: { ...original.server, loginTokenFile: "relative-token" },
  }));
  await assert.rejects(loadConfig(home));
});

test("login token files accept private non-hex bearer tokens without relaxing regular access-token validation", async context => {
  const home = await mkdtemp(join(tmpdir(), "erga-login-token-")), path = join(home, "token");
  context.after(() => rm(home, { recursive: true, force: true }));
  const token = "BrowserOnly-Token_".repeat(4) + ".~+/==";
  await writeFile(path, `${token}\r\n`, { mode: 0o600 });
  assert.equal(await readLoginTokenFile(path), token);
  await assert.rejects(readTokenFile(path), /64-character erga hexadecimal token/);
  for (const invalid of ["", "too-short", "x".repeat(1025), "x".repeat(32) + "\ny", "x".repeat(32) + " y",
    "x".repeat(32) + "é", "x".repeat(32) + "\u0000", "x".repeat(32) + "=y"]) {
    await writeFile(path, invalid);
    await assert.rejects(readLoginTokenFile(path), /one 32-1024 character ASCII bearer token/);
  }
  await writeFile(path, `${token}${" ".repeat(4096)}`);
  await assert.rejects(readLoginTokenFile(path), /4096 bytes/);
  await writeFile(path, token);
  if (process.platform !== "win32") {
    await chmod(path, 0o644);
    await assert.rejects(readLoginTokenFile(path), /private permissions/);
  }
  await assert.rejects(readLoginTokenFile(home), /Invalid erga configuration file/);
  await assert.rejects(readLoginTokenFile(join(home, "missing")), { code: "ENOENT" });
});

test("missing configuration gives an actionable error", async () => {
  const home = await mkdtemp(join(tmpdir(), "erga-uninitialized-"));
  try { await assert.rejects(() => loadConfig(home), /erga init/); }
  finally { await rm(home, { recursive: true, force: true }); }
});

test("configuration refuses group/world-readable credentials", async () => {
  if (process.platform === "win32") return;
  const home = await mkdtemp(join(tmpdir(), "erga-private-"));
  try {
    await initialize(home);
    await chmod(join(home, "config.json"), 0o644);
    await assert.rejects(() => loadConfig(home), /private permissions/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("tool detail capture is an explicit private setting and does not rewrite credentials", async () => {
  const home = await mkdtemp(join(tmpdir(), "erga-details-"));
  try {
    const original = await initialize(home);
    assert.equal((await loadExtensionSettings(home)).captureToolDetails, false);
    await setToolDetailCapture(true, home);
    await setAutoAgents(true, home);
    assert.equal((await loadExtensionSettings(home)).captureToolDetails, true);
    assert.equal((await stat(join(home, "extension-settings.json"))).mode & 0o777, 0o600);
    assert.deepEqual(await loadConfig(home), original);
    await setToolDetailCapture(false, home);
    assert.equal((await loadExtensionSettings(home)).captureToolDetails, false);
    assert.equal((await loadExtensionSettings(home)).autoAgents, true);
  } finally { await rm(home, { recursive: true, force: true }); }
});
