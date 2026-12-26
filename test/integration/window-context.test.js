const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { CanvasGrid } = require("../../lib/canvas-grid");

describe("CanvasGrid document ownership", () => {
  let grid;
  beforeEach(() => {
    window.attachToDOM(lumine.workspace.getElement());
  });
  afterEach(async () => {
    grid?.destroy();
    await lumine.workspace.discardEditorWindows();
  });
  it("rebinds observers, frames and window pointer listeners after adoption", async (t) => {
    grid = new CanvasGrid({
      columns: [{ key: 0 }],
      rows: [["one"], ["two"]],
      width: 240,
      height: 100,
    });
    lumine.workspace.getElement().appendChild(grid.element);
    grid.setSelections([{ r0: 1, r1: 1, c0: 0, c1: 0 }]);
    const oldObserver = grid.resizeObserver;
    const release = t.mock.method(oldObserver, "disconnect");
    const extra = await lumine.workspace.openEditorWindow({ show: false });
    const document = extra.getDocument();
    const frames = t.mock.method(
      document.defaultView,
      "requestAnimationFrame",
      () => 700,
    );
    document.adoptNode(grid.element);
    extra.getElement().appendChild(grid.element);
    grid.bindDocument();
    assert.ok(release.mock.callCount() > 0);
    assert.notEqual(grid.resizeObserver, oldObserver);
    assert.equal(grid.presentationWindow, document.defaultView);
    assert.equal(grid.selection.r0, 1);
    grid.scheduleDraw();
    assert.ok(frames.mock.callCount() > 0);
    const moved = t.mock.method(grid, "handleWindowMouseMove");
    grid.dragging = true;
    document.defaultView.addEventListener(
      "mousemove",
      grid.handlers.windowMousemove,
    );
    window.dispatchEvent(new MouseEvent("mousemove"));
    assert.equal(moved.mock.callCount(), 0);
    document.defaultView.dispatchEvent(
      new document.defaultView.MouseEvent("mousemove"),
    );
    assert.ok(moved.mock.callCount() > 0);
    grid.bindDocument(window.document);
    assert.equal(grid.presentationWindow, window);
  });
});
