import test from "node:test";
import assert from "node:assert/strict";
import { createAuth } from "../../web/src/app/auth.ts";
import { RequestFailure } from "../../web/src/shared/request.ts";

const session = { authenticated: true, expiresAt: "2099-01-01T00:00:00Z", pageStateScope: "a".repeat(64) };

function fixture(t, options = {}) {
  const state = { epoch: 0, authenticated: false, authBusy: false, restoring: true };
  const requests = [], activations = [], errors = [];
  const auth = createAuth({
    state, ui: { token: { value: "" } },
    request: (path, options) => new Promise((resolve, reject) => requests.push({ path, options, resolve, reject })),
    activate: scope => activations.push(scope),
    disconnect: () => { state.epoch++; state.authenticated = false; state.restoring = false; },
    renderAuth: () => {}, controls: () => {}, connection: () => {},
    notice: (id, message) => { if (message) errors.push({ id, message }); },
    ...options,
  });
  t.after(() => clearTimeout(state.restoreTimer));
  return { ...auth, state, requests, activations, errors };
}

test("concurrent restore triggers issue one session check and activate once", async t => {
  const f = fixture(t);
  const pending = f.restoreSession();
  await Promise.all([f.restoreSession(), f.restoreSession(), f.restoreSession()]);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].path, "/api/auth/session");
  assert.deepEqual(f.requests[0].options, { authorized: false });
  f.requests[0].resolve(session);
  await pending;
  assert.deepEqual(f.activations, [session.pageStateScope]);
  assert.equal(f.state.restoring, false);
  await f.restoreSession();
  assert.equal(f.requests.length, 1);
});

test("an obsolete restore cannot activate or unlock the new epoch's pending check", async t => {
  const f = fixture(t);
  const old = f.restoreSession();
  f.state.epoch++;
  const current = f.restoreSession();
  assert.equal(f.requests.length, 2);
  f.requests[0].resolve(session);
  await old;
  assert.deepEqual(f.activations, []);
  assert.equal(f.state.restoring, true);
  await f.restoreSession();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve(session);
  await current;
  assert.deepEqual(f.activations, [session.pageStateScope]);
});

test("a failed check unlocks retries and online recovery cancels the queued retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const failed = f.restoreSession();
  f.requests[0].reject(new RequestFailure("network"));
  await failed;
  assert.equal(f.state.restoring, false);
  assert.deepEqual(f.errors, [{ id: "auth-error", message: "Server unreachable" }]);
  const retry = f.restoreSession();
  assert.equal(f.requests.length, 2);
  t.mock.timers.tick(5000);
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve(session);
  await retry;
  assert.deepEqual(f.activations, [session.pageStateScope]);
});

test("a shared successful restore prepares inventory once without discarding it", async t => {
  let prepares = 0, discards = 0;
  const f = fixture(t, { prepare: () => { prepares++; return () => { discards++; }; } });
  const pending = f.restoreSession();
  await f.restoreSession();
  assert.equal(prepares, 1);
  f.requests[0].resolve(session);
  await pending;
  assert.equal(discards, 0);
});

test("failed, invalid and obsolete authentication discard their prepared inventory", async t => {
  for (const reason of ["auth", "protocol", "obsolete"]) {
    let discards = 0;
    const f = fixture(t, { prepare: () => () => { discards++; } });
    const pending = f.restoreSession();
    if (reason === "auth") f.requests[0].reject(new RequestFailure("auth"));
    else {
      if (reason === "obsolete") f.state.epoch++;
      f.requests[0].resolve(reason === "protocol" ? {} : session);
    }
    await pending;
    assert.equal(discards, 1, reason);
    assert.deepEqual(f.activations, []);
  }
});
