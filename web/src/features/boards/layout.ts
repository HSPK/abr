import type { BoardSection } from "./model.ts";
import type { BoardCardPreferences } from "./preferences.ts";

export const BOARD_GAP = 16;

export function boardGrid(available: number, preferred: number) {
  const width = Math.max(1, available);
  const columns = Math.max(1, Math.min(4, Math.floor((width + BOARD_GAP) / (Math.max(360, preferred) + BOARD_GAP))));
  return { columns, cardWidth: Math.floor((width - (columns - 1) * BOARD_GAP) / columns) };
}

export function boardSectionColumns(section: BoardSection, grid: ReturnType<typeof boardGrid>,
  cards: ReadonlyMap<string, BoardCardPreferences>, layout: "grid" | "list" | "columns", collapsed: boolean) {
  if (collapsed) return 1;
  if (layout !== "grid") return grid.columns;
  let span = 1;
  for (const lane of section.lanes) {
    let width = 0;
    for (const session of lane.sessions) {
      const card = cards.get(session.id);
      if (card?.expanded) return grid.columns;
      width += (card?.width ?? grid.cardWidth) + BOARD_GAP;
      if (width >= grid.columns * (grid.cardWidth + BOARD_GAP)) return grid.columns;
    }
    span = Math.max(span, Math.ceil(width / (grid.cardWidth + BOARD_GAP)));
  }
  return Math.min(grid.columns, span);
}
