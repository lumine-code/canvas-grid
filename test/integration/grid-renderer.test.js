const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { CanvasGrid } = require("../../lib/canvas-grid");

function pixel(ctx, x, y) {
  return Array.from(ctx.getImageData(x, y, 1, 1).data);
}

describe("CanvasGrid rasterization", () => {
  let grid;

  function mount(dpr = 1, background = "white") {
    grid = new CanvasGrid({
      columns: Array.from({ length: 5 }, (_, key) => ({ key, width: 61 })),
      rows: Array.from({ length: 10 }, () => Array(5).fill("")),
      getDevicePixelRatio: () => dpr,
      observeTheme: false,
    });
    const style = grid.element.style;
    style.background = background;
    style.width = "241px";
    style.height = "131px";
    style.setProperty("--canvas-grid-row-height", "25px");
    style.setProperty("--canvas-grid-header-height", "25px");
    style.setProperty("--canvas-grid-border-color", "black");
    style.setProperty("--canvas-grid-accent-color", "red");
    window.attachToDOM(grid.element);
    grid.resize(241, 131);
    grid.flushDraw();
  }

  afterEach(() => grid?.destroy());

  it("uses a solid background only for the base and follows theme changes", () => {
    mount(1.25);
    const base = grid.canvas;
    const overlay = grid.overlayCanvas;
    assert.equal(grid.ctx.getContextAttributes().alpha, false);
    assert.equal(grid.overlayCtx.getContextAttributes().alpha, true);
    assert.deepEqual(pixel(grid.ctx, 90, 45), [255, 255, 255, 255]);
    assert.equal(pixel(grid.overlayCtx, 90, 45)[3], 0);

    grid.element.style.background = "rgb(16, 24, 32)";
    grid.readTheme();
    grid.canvas.dispatchEvent(new Event("contextrestored"));
    grid.flushDraw();
    assert.equal(grid.canvas, base);
    assert.deepEqual(pixel(grid.ctx, 90, 45), [16, 24, 32, 255]);

    for (const background of [
      "rgba(0,0,0,0.5)",
      "linear-gradient(red,blue) white",
      "transparent",
      "white",
    ]) {
      grid.element.style.background = background;
      grid.readTheme();
      grid.draw();
      const transparent = background !== "white";
      assert.equal(grid.ctx.getContextAttributes().alpha, transparent);
      assert.equal(pixel(grid.ctx, 90, 45)[3], transparent ? 0 : 255);
      assert.equal(grid.overlayCanvas, overlay);
      assert.equal(grid.viewport.children.length, 2);
      assert.equal(grid.canvas.width, 301);
    }
    const oldEvent = new Event("contextlost", { cancelable: true });
    base.dispatchEvent(oldEvent);
    assert.equal(oldEvent.defaultPrevented, false);
    const event = new Event("contextlost", { cancelable: true });
    grid.canvas.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  });

  for (const dpr of [1, 1.25, 1.5, 1.75, 2]) {
    it(`aligns grid lines, guides and selections at DPR ${dpr}`, () => {
      mount(dpr);
      grid.scrollElement.scrollLeft = 7;
      grid.scrollElement.scrollTop = 9;
      grid.draw();
      const x = Math.round(
        (grid.columnStarts[1] - grid.scrollElement.scrollLeft) * dpr,
      );
      const y = Math.round(
        (grid.headerHeight + grid.rowOffset(1) - grid.logicalScrollTop()) * dpr,
      );
      const thickness = Math.round(dpr);
      for (let i = -1; i <= thickness; i++) {
        const color = i >= 0 && i < thickness ? 0 : 255;
        assert.equal(pixel(grid.ctx, x + i, y + 8)[0], color);
        assert.equal(pixel(grid.ctx, x + 8, y + i)[0], color);
      }

      grid.resizeState = { hit: { column: 0 } };
      grid.drawOverlay();
      assert.equal(pixel(grid.overlayCtx, x - 1, 4)[3], 0);
      assert.equal(pixel(grid.overlayCtx, x, 4)[3], 255);
      assert.equal(pixel(grid.overlayCtx, x + thickness, 4)[3], 0);
      grid.resizeState = null;
      grid.focused = true;
      grid.setSelections([{ r0: 1, r1: 1, c0: 1, c1: 1 }]);
      grid.drawOverlay();
      assert.equal(pixel(grid.overlayCtx, x - 1, y + 8)[3], 0);
      assert.equal(pixel(grid.overlayCtx, x, y + 8)[3], 255);
      assert.equal(pixel(grid.overlayCtx, x + 8, y - 1)[3], 0);
      assert.equal(pixel(grid.overlayCtx, x + 8, y)[3], 255);
      assert.ok(
        pixel(grid.overlayCtx, x + 8, y + Math.round(2 * dpr))[3] < 100,
      );
    });
  }
});
