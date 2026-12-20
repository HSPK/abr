export const COMPACT_LAYOUT_QUERY = "(max-width: 820px), (max-width: 1024px) and (hover: none) and (pointer: coarse)";
export const COARSE_POINTER_QUERY = "(any-pointer: coarse)";

export function inventoryWidth() {
  return Math.max(244, Math.min(320, Math.round(innerWidth * .2)));
}
