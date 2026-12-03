import assert from "node:assert/strict";
import test from "node:test";
import { between, createSite, fit, intersects, movingIds, moveItems, place, revealTitleCamera, safeReference, shownInFrame, world, zoomAt } from "../../web/src/features/spaces/geometry.ts";

test("zoom keeps the world anchor under a moving pinch midpoint even when clamped", () => {
  const camera = { x: -110, y: 82, zoom: .75 }, finger = { x: 70, y: 112 }, moved = { x: 88, y: 113 };
  const next = zoomAt(camera, finger, 28, moved);
  assert.deepEqual(world(next, moved), world(camera, finger));
});

test("reverse marquee and fit include negative canvas coordinates", () => {
  const marquee = between({ x: 10, y: 0 }, { x: -500, y: -300 });
  const rect = { x: -502, y: -302, width: 15, height: 15 };
  assert.equal(intersects(marquee, rect), true);
  const camera = fit([marquee, rect], 600, 440);
  assert.ok(world(camera, { x: 0, y: 0 }).x < -502);
  assert.ok(world(camera, { x: 600, y: 440 }).y > 0);
});

test("point creation hits the deepest visible expanded frame under the camera, not the last painted frame", () => {
  const parent = { id: "parent", kind: "frame", x: 0, y: -60, width: 320, height: 300 };
  const inner = { ...parent, id: "inner", frameId: parent.id, width: 150 };
  const map = new Map([inner, parent].map(n => [n.id, n]));
  const camera = { x: 5, y: 29, zoom: .5 }, local = { x: 34.6, y: 7.8 }, point = { x: 59, y: -42 };
  assert.deepEqual(createSite(camera, local, map, ""), { point, frameId: inner.id });
  inner.collapsed = true;
  assert.deepEqual(createSite(camera, local, map, ""), { point, frameId: parent.id });
  assert.deepEqual(createSite(camera, local, map, inner.id), { point, frameId: inner.id });
  parent.collapsed = true; inner.collapsed = false;
  assert.deepEqual(createSite(camera, local, map, ""), { point });
  assert.deepEqual(createSite(camera, { x: 300, y: 29 }, map, inner.id), { point: { x: 590, y: 0 } });
  assert.deepEqual(createSite(camera, { x: -9e6, y: 8e6 }, map, ""), { point: { x: -1e6, y: 1e6 } });
});

test("title reveal preserves readable anchors and pans only the clipped portion, even for an oversized card", () => {
  const camera = { x: -150, y: -40, zoom: 1 }, field = { x: 300, y: 140, width: 1800, height: 28 };
  assert.equal(revealTitleCamera(camera, field, 360, 240), camera);
  assert.deepEqual(revealTitleCamera(camera, { ...field, x: 405, y: 274 }, 360, 240), { x: -197, y: -70, zoom: 1 });
  const tiny = { ...camera, zoom: .2 }, centerField = { ...field, x: 1000, y: 500 };
  assert.equal(revealTitleCamera(tiny, centerField, 360, 240), tiny);
});

test("moving or folding a frame follows nested membership, not paint order or overlap", () => {
  const nodes = [{ id: "card", frameId: "sub", x: 10, y: 30 }, { id: "sub", frameId: "root", x: 1, y: 2 },
    { id: "root", collapsed: true, x: -20, y: -20 }, { id: "outside", x: 0, y: 0 }];
  const map = new Map(nodes.map(n => [n.id, n]));
  const ids = movingIds(nodes, ["root", "card"]);
  assert.deepEqual(moveItems(nodes, ids, { x: 4, y: -23 }), [
    { type: "update", id: "card", patch: { x: 14, y: 7 } }, { type: "update", id: "sub", patch: { x: 5, y: -21 } },
    { type: "update", id: "root", patch: { x: -16, y: -43 } },
  ]);
  assert.deepEqual(nodes.filter(n => shownInFrame(n, map, "")).map(n => n.id), ["root", "outside"]);
  assert.deepEqual(nodes.filter(n => shownInFrame(n, map, "root")).map(n => n.id), ["card", "sub", "root"]);
  nodes[1].collapsed = true;
  assert.equal(shownInFrame(nodes[0], map, "root"), false);
  assert.equal(shownInFrame(nodes[0], map, "sub"), true);
});

test("references stay inert for credentialed, local, or executable destinations", () => {
  for (const raw of ["javascript:alert(1)", "file:///etc/hosts", "https://owner:password@host/x", "/local/path"]) assert.equal(safeReference(raw), undefined);
  assert.equal(safeReference("https://example.test/a?q=b"), "https://example.test/a?q=b");
});

test("new cards fit around overlapping rectangles, including a constrained frame or a full viewport", () => {
  const frame = { x: -40, y: 0, width: 280, height: 240 }, desired = { x: 20, y: 20, width: 100, height: 100 };
  const walls = [{ x: 0, y: 0, width: 35, height: 220 }, { x: 66, y: 155, width: 180, height: 80 }];
  const point = place(desired, walls, frame);
  assert.deepEqual(point, { x: 55, y: 20 });
  assert.equal(walls.some(r => intersects({ ...desired, ...point }, r)), false);
  assert.equal(place(desired, [frame], frame), undefined);
  assert.equal(intersects({ ...desired, ...place(desired, [frame]) }, frame), false);
});
