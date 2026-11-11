import test from "node:test";
import assert from "node:assert/strict";
import { createFavorites } from "../../web/src/features/sessions/favorites.ts";

test("late star responses cannot replace a newer snapshot or repopulate a signed-out browser", async () => {
  let resolve;
  const state = { authenticated: true, epoch: 1 };
  const favorites = createFavorites({ state, request: () => new Promise(done => { resolve = done; }),
    refresh() {}, notify: assert.fail, disconnect: assert.fail });
  const first = { kind: "session", sessionId: "first" }, second = { kind: "session", sessionId: "second" };
  favorites.receive({ revision: 1, items: [] });
  const updating = favorites.toggle(first);
  favorites.receive({ revision: 3, items: [second] });
  resolve({ favorites: { revision: 2, items: [first] } });
  await updating;
  assert.equal(favorites.isStarred(first.sessionId), false);
  assert.equal(favorites.isStarred(second.sessionId), true);
  const signingOut = favorites.toggle(second);
  state.epoch++; state.authenticated = false; favorites.reset();
  resolve({ favorites: { revision: 4, items: [first] } });
  await signingOut;
  assert.equal(favorites.isStarred(first.sessionId), false);
  assert.equal(favorites.isStarred(second.sessionId), false);
});
