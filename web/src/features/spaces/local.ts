import { clampZoom, type Camera } from "./geometry.ts";

function key(scope: string, field: string) { return `abr.space.v1.${scope}.${field}`; }
export function readLocal(scope: string, field: string) {
  try { return scope ? localStorage.getItem(key(scope, field)) : null; } catch { return null; }
}
export function writeLocal(scope: string, field: string, value: string) {
  try { if (scope) localStorage.setItem(key(scope, field), value); } catch { /* Optional, device-local state. */ }
}
export function readCamera(scope: string, id: string): Camera | undefined {
  try {
    const camera: unknown = JSON.parse(readLocal(scope, `camera.${id}`) ?? "null");
    if (camera && typeof camera === "object" && "x" in camera && typeof camera.x === "number" && Number.isFinite(camera.x)
      && "y" in camera && typeof camera.y === "number" && Number.isFinite(camera.y)
      && "zoom" in camera && typeof camera.zoom === "number" && Number.isFinite(camera.zoom))
      return { x: camera.x, y: camera.y, zoom: clampZoom(camera.zoom) };
  } catch { /* Ignore obsolete or damaged preferences. */ }
}
export function focusTarget() {
  const hash = new URLSearchParams(location.hash.slice(1));
  return { space: hash.get("space") ?? "", frame: hash.get("frame") ?? "" };
}
