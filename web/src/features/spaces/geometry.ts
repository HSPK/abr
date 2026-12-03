import type { SpaceNode, SpaceOp } from "../../../../src/protocol/space-protocol.ts";
import type { CreateSite } from "./types.ts";

export interface Point { x: number; y: number }
export interface Rect extends Point { width: number; height: number }
export interface Camera extends Point { zoom: number }
export const initialCamera: Camera = { x: 32, y: 32, zoom: 1 };
export const clampZoom = (value: number) => Math.max(.15, Math.min(2.5, value));
export function world(camera: Camera, point: Point): Point {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}
export function zoomAt(camera: Camera, anchor: Point, zoom: number, destination = anchor): Camera {
  const before = world(camera, anchor);
  zoom = clampZoom(zoom);
  return { x: destination.x - before.x * zoom, y: destination.y - before.y * zoom, zoom };
}
export function between(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}
export const intersects = (a: Rect, b: Rect) => a.x <= b.x + b.width && b.x <= a.x + a.width &&
  a.y <= b.y + b.height && b.y <= a.y + a.height;
export function extent(rects: readonly Rect[]): Rect | undefined {
  if (!rects.length) return;
  const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y));
  return { x, y, width: Math.max(...rects.map(r => r.x + r.width)) - x, height: Math.max(...rects.map(r => r.y + r.height)) - y };
}
export function fit(rects: readonly Rect[], width: number, height: number): Camera {
  const bounds = extent(rects);
  if (!bounds || width <= 0 || height <= 0) return { ...initialCamera };
  const zoom = clampZoom(Math.min(1, Math.max(50, width - (width < 560 ? 24 : 72)) / bounds.width, Math.max(50, height - 90) / bounds.height));
  return { x: width / 2 - (bounds.x + bounds.width / 2) * zoom, y: height / 2 - (bounds.y + bounds.height / 2) * zoom, zoom };
}
/** Nearest non-overlapping origin. Sweep obstacle edges, then consider free vertical intervals. */
export function place(rect: Rect, occupied: readonly Rect[], within?: Rect): Point | undefined {
  const gap = 20, minX = Math.max(-1e6, Math.ceil(within?.x ?? -1e6)), minY = Math.max(-1e6, Math.ceil(within?.y ?? -1e6));
  const maxX = Math.min(1e6, Math.floor(within ? within.x + within.width - rect.width : 1e6));
  const maxY = Math.min(1e6, Math.floor(within ? within.y + within.height - rect.height : 1e6));
  if (minX > maxX || minY > maxY) return;
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
  const obstacles = [...occupied].sort((a, b) => a.y - b.y);
  const origins = new Set([clamp(rect.x, minX, maxX), minX, maxX]);
  for (const o of obstacles) {
    origins.add(Math.floor(o.x - gap - rect.width)); origins.add(Math.ceil(o.x + o.width + gap));
  }
  let best: Point | undefined, cost = Infinity;
  for (const x of [...origins].sort((a, b) => Math.abs(a - rect.x) - Math.abs(b - rect.x))) {
    const dx = (x - rect.x) ** 2;
    if (x < minX || x > maxX || dx >= cost) continue;
    let start = minY;
    const consider = (end: number) => {
      if (start > end) return;
      const y = clamp(rect.y, start, end), score = dx + (y - rect.y) ** 2;
      if (score < cost) { cost = score; best = { x, y }; }
    };
    for (const o of obstacles) {
      if (x + rect.width + gap <= o.x || o.x + o.width + gap <= x) continue;
      consider(Math.min(maxY, Math.floor(o.y - gap - rect.height)));
      start = Math.max(start, Math.ceil(o.y + o.height + gap));
      if (start > maxY) break;
    }
    consider(maxY);
  }
  return best;
}
export function movingIds(nodes: readonly SpaceNode[], selected: readonly string[]): Set<string> {
  const children = new Map<string, string[]>();
  for (const n of nodes) if (n.frameId) {
    const list = children.get(n.frameId) ?? [];
    list.push(n.id); children.set(n.frameId, list);
  }
  const result = new Set(selected);
  // Set iterators include newly inserted members, and terminate even on malformed cycles.
  for (const id of result) for (const child of children.get(id) ?? []) result.add(child);
  return result;
}
export function shownInFrame(node: SpaceNode, nodes: ReadonlyMap<string, SpaceNode>, focus: string) {
  if (node.id === focus) return true;
  const seen = new Set<string>();
  let parent = node.frameId;
  while (parent) {
    if (parent === focus) return true;
    const n = nodes.get(parent);
    if (!n || n.collapsed || seen.has(parent)) return false;
    seen.add(parent); parent = n.frameId;
  }
  return !focus;
}
export function createSite(camera: Camera, local: Point, nodes: ReadonlyMap<string, SpaceNode>, focus: string): CreateSite {
  const hit = world(camera, local);
  const position = (n: number) => Math.max(-1e6, Math.min(1e6, Math.round(n)));
  const point = { x: position(hit.x), y: position(hit.y) };
  let frameId: string | undefined, depth = -1;
  for (const n of nodes.values()) {
    if (n.kind !== "frame" || n.collapsed && n.id !== focus || hit.x < n.x || hit.x > n.x + n.width ||
      hit.y < n.y || hit.y > n.y + n.height || !shownInFrame(n, nodes, focus)) continue;
    const seen = new Set([n.id]);
    let parent = n.frameId;
    while (parent && !seen.has(parent)) { seen.add(parent); parent = nodes.get(parent)?.frameId; }
    // At equal nesting depth, the last frame in paint order is on top.
    if (seen.size >= depth) { depth = seen.size; frameId = n.id; }
  }
  return frameId ? { point, frameId } : { point };
}
/** Reveal the start of the title, not the whole card. Coordinates are in world units. */
export function revealTitleCamera(camera: Camera, title: Rect, width: number, height: number): Camera {
  if (width <= 16 || height <= 16) return camera;
  const start = { x: title.x * camera.zoom + camera.x, y: title.y * camera.zoom + camera.y };
  const dx = Math.min(width - 8 - Math.min(144, title.width * camera.zoom, width - 16), Math.max(8, start.x)) - start.x;
  const dy = Math.min(height - 8 - Math.min(title.height * camera.zoom, height - 16), Math.max(8, start.y)) - start.y;
  return dx || dy ? { ...camera, x: camera.x + dx, y: camera.y + dy } : camera;
}
export function moveItems(nodes: readonly SpaceNode[], ids: Set<string>, delta: Point): SpaceOp[] {
  return nodes.filter(n => ids.has(n.id)).map(n => ({
    type: "update", id: n.id, patch: { x: Math.round(n.x + delta.x), y: Math.round(n.y + delta.y) },
  }));
}
export function safeReference(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Plain text stays inert. */ }
}
