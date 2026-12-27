"use strict";

const assert = require("node:assert/strict");
const { it } = require("node:test");
const { CanvasGrid } = require("../../lib/canvas-grid");

function measuredGrid(width = (text) => text.length) {
  const calls = [];
  const grid = Object.create(CanvasGrid.prototype);
  grid.textFitCache = new Map();
  grid.ctx = {
    measureText(text) {
      calls.push(text.length);
      return { width: width(text) };
    },
  };
  return { grid, calls };
}

it("fits only complete graphemes before an ellipsis", () => {
  const { grid } = measuredGrid();
  for (const glyph of ["😀", "a\u0301", "🇵🇱", "👩🏽‍💻", "क्‍ष", "\r\n"]) {
    const text = "X" + glyph + " tail";
    for (let i = 1; i < glyph.length; i++)
      assert.equal(grid.fitText(text, 2 + i), "X…", glyph);
    assert.equal(grid.fitText(text, 2 + glyph.length), "X" + glyph + "…");
    assert.equal(grid.fitText(text, text.length), text);
  }
});

it("measures a bounded prefix for a narrow cell without caching a megabyte key", () => {
  const { grid, calls } = measuredGrid();
  const value = "a".repeat(1024 * 1024);
  assert.equal(grid.fitText(value, 7), "aaaaaa…");
  assert.ok(Math.max(...calls) < 512);
  assert.ok([...grid.textFitCache.keys()].every((key) => key.length < 512));
});

it("extends a sample across combining marks and never cuts a hidden suffix", () => {
  const { grid } = measuredGrid((text) => text.replaceAll("\u0301", "").length);
  const accent = "a" + "\u0301".repeat(513);
  assert.equal(grid.fitText(accent + "XYZ", 2), accent + "…");
  assert.equal(grid.fitText(accent + "XYZ", 4), accent + "XYZ");
  assert.equal(grid.fitText(accent, 0), "");
});

it("stops sampling a column after the first value that reaches the width cap", () => {
  const { grid } = measuredGrid((text) => text.length * 8);
  const seen = [];
  Object.assign(grid, {
    columns: [
      {
        key: "path",
        label: "Path",
        formatCell(value, _row, index) {
          seen.push(index);
          return value;
        },
      },
    ],
    rowCount: 3,
    totalRows: 3,
    columnWidthOverrides: new Map(),
    autoColumnWidths: [],
    windowMode: true,
    windowRows: ["a", "b".repeat(4096), "c"].map((path) => ({ path })),
    applyColumnWidths() {},
  });

  grid.computeLayout();
  assert.deepEqual(seen, [0, 1]);
  grid.computeLayout();
  assert.deepEqual(seen, [0, 1]);
});
