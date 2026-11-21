import test from "node:test";
import assert from "node:assert/strict";
import { BOARD_GAP, boardGrid, boardSectionColumns } from "../../web/src/features/boards/layout.ts";

const group = count => ({ lanes: [{ sessions: Array.from({ length: count }, (_, id) => ({ id: String(id) })) }] });

test("board grids fill available width without squeezing default reading columns or overflowing mobile", () => {
  for (const width of [288, 390, 800, 1280, 2560]) {
    const grid = boardGrid(width, 400);
    assert.ok(grid.columns >= 1 && grid.columns <= 4);
    assert.ok(grid.columns * grid.cardWidth + (grid.columns - 1) * BOARD_GAP <= width);
    assert.ok(width - (grid.columns * grid.cardWidth + (grid.columns - 1) * BOARD_GAP) < grid.columns);
    if (grid.columns > 1) assert.ok(grid.cardWidth >= 400);
  }
  assert.equal(boardGrid(1280, 260).columns, 3);
});

test("single-project panels share a row while wide and expanded panels reserve enough grid tracks", () => {
  const grid = boardGrid(1280, 400), cards = new Map();
  assert.equal(boardSectionColumns(group(1), grid, cards, "grid", false), 1);
  assert.equal(boardSectionColumns(group(2), grid, cards, "grid", false), 2);
  cards.set("0", { width: 650 });
  assert.equal(boardSectionColumns(group(1), grid, cards, "grid", false), 2);
  cards.set("0", { expanded: true });
  assert.equal(boardSectionColumns(group(1), grid, cards, "grid", false), 3);
  assert.equal(boardSectionColumns(group(1), grid, cards, "grid", true), 1);
});

test("lane layouts remain bounded and use the largest lane rather than stacking unrelated states horizontally", () => {
  const grid = boardGrid(1280, 400), cards = new Map(), section = group(1);
  section.lanes.push(...group(1).lanes, ...group(1).lanes);
  assert.equal(boardSectionColumns(section, grid, cards, "grid", false), 1);
  assert.equal(boardSectionColumns(section, grid, cards, "columns", false), 3);
  assert.equal(boardSectionColumns(section, grid, cards, "list", false), 3);
  assert.equal(boardSectionColumns(group(1000), grid, cards, "grid", false), 3);
});
