const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { setImmediate: nextTurn } = require("node:timers/promises");
const {
  AxisMetrics,
  CanvasGrid,
  MAX_CACHED_PAGES,
} = require("../../lib/canvas-grid");

function frameQueue() {
  let nextId = 1;
  const callbacks = new Map();
  return {
    request(callback) {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    },
    cancel(id) {
      callbacks.delete(id);
    },
    step(time) {
      const pending = Array.from(callbacks.values());
      callbacks.clear();
      pending.forEach((callback) => callback(time));
    },
    flush() {
      let passes = 0;
      while (callbacks.size && passes++ < 20) {
        this.step();
      }
      if (callbacks.size)
        throw new Error("Animation frame queue did not settle");
    },
    get size() {
      return callbacks.size;
    },
  };
}

function fakeContext() {
  const calls = { fillText: [], fillRect: [], strokeRect: [] };
  return {
    calls,
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    textBaseline: "",
    measureText: (text) => ({ width: String(text).length * 6 }),
    setTransform() {},
    clearRect() {},
    fillRect(...args) {
      calls.fillRect.push(args);
    },
    fillText(text, ...args) {
      calls.fillText.push([String(text), ...args]);
    },
    strokeRect(...args) {
      calls.strokeRect.push(args);
    },
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
  };
}

function fakeStyle(overrides = {}) {
  const values = {
    "--data-grid-row-height": "20px",
    "--data-grid-header-height": "20px",
    "--data-grid-accent-color": "rgb(1, 2, 3)",
    "--data-grid-null-color": "rgb(4, 5, 6)",
    "--data-grid-border-color": "rgb(80, 80, 80)",
    "--text-color": "rgb(220, 220, 220)",
    "--text-color-subtle": "rgb(140, 140, 140)",
    "--base-border-color": "rgb(80, 80, 80)",
    "--pane-item-background-color": "rgb(20, 20, 20)",
    "--background-color-highlight": "rgb(35, 35, 35)",
    ...overrides,
  };
  return {
    fontSize: "12px",
    fontFamily: "monospace",
    color: values["--text-color"],
    getPropertyValue(name) {
      return values[name] || "";
    },
  };
}

function commandHarness() {
  const harness = {
    map: null,
    disposed: false,
    add(_element, map) {
      harness.map = map;
      return { dispose: () => (harness.disposed = true) };
    },
    dispatch(name) {
      const entry = harness.map[name];
      const callback = typeof entry === "function" ? entry : entry.didDispatch;
      callback({ stopPropagation() {}, preventDefault() {} });
    },
  };
  return harness;
}

function createGrid(options = {}) {
  const frames = frameQueue();
  const context = fakeContext();
  const overlayContext = fakeContext();
  const commands = commandHarness();
  let resizeDisconnected = false;
  const grid = new CanvasGrid({
    columns: [
      { key: "a", label: "A", width: 60 },
      { key: "b", label: "B", width: 70 },
    ],
    rowCount: null,
    windowRows: [],
    width: 240,
    height: 100,
    context,
    overlayContext,
    className: "sqlite-view-grid",
    commandPrefix: "sqlite-view",
    clipboard: {
      write() {
        throw new Error("Provide a test clipboard before copying");
      },
    },
    commands,
    requestAnimationFrame: (callback) => frames.request(callback),
    cancelAnimationFrame: (id) => frames.cancel(id),
    getComputedStyle: () => fakeStyle(),
    getDevicePixelRatio: () => 2,
    resizeObserverFactory: () => ({
      observe() {},
      disconnect() {
        resizeDisconnected = true;
      },
    }),
    observeTheme: false,
    ...options,
  });
  let scrollTop = 0;
  let scrollLeft = 0;
  Object.defineProperties(grid.scrollElement, {
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set(value) {
        scrollTop = Number(value) || 0;
      },
    },
    scrollLeft: {
      configurable: true,
      get: () => scrollLeft,
      set(value) {
        scrollLeft = Number(value) || 0;
      },
    },
  });
  grid.element.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    right: 240,
    bottom: 100,
    width: 240,
    height: 100,
  });
  frames.flush();
  return {
    grid,
    frames,
    context,
    overlayContext,
    commands,
    resizeWasDisconnected: () => resizeDisconnected,
  };
}

describe("CanvasGrid", () => {
  let current;

  it("paints both layers in each resize delivery during a drag", (t) => {
    let deliver;
    current = createGrid({
      resizeObserverFactory(callback) {
        deliver = callback;
        return { observe() {}, disconnect() {} };
      },
    });
    const { grid } = current;
    const base = t.mock.method(grid, "drawBase");
    const overlay = t.mock.method(grid, "drawOverlay");
    let width;
    Object.defineProperties(grid.element, {
      clientWidth: { get: () => width },
      clientHeight: { value: 100 },
    });
    for (width of [320, 220, 280]) {
      deliver();
      assert.equal(grid.viewWidth, width);
      assert.equal(grid.framePending, false);
    }
    assert.equal(base.mock.callCount(), 3);
    assert.equal(overlay.mock.callCount(), 3);
  });

  it("keeps unchanged backing stores across tab returns and single-axis resizes", () => {
    current = createGrid();
    const { grid } = current;
    const observer = new MutationObserver(() => {});
    for (const canvas of [grid.canvas, grid.overlayCanvas]) {
      observer.observe(canvas, { attributeFilter: ["width", "height"] });
    }
    try {
      grid.resize(0, 0);
      grid.resize(240, 100);
      assert.equal(observer.takeRecords().length, 0);
      grid.resize(320, 100);
      assert.deepEqual(
        observer.takeRecords().map((entry) => entry.attributeName),
        ["width", "width"],
      );
    } finally {
      observer.disconnect();
    }
  });

  it("does not consume or repaint a later frame after flushing or closing the grid", (t) => {
    current = createGrid();
    const { grid } = current;
    const frames = [];
    t.mock.method(grid, "requestFrame", (callback) => frames.push(callback));
    t.mock.method(grid, "cancelFrame", () => {});
    const paint = t.mock.method(grid, "drawBase");
    grid.scheduleDraw();
    grid.flushDraw();
    grid.scheduleDraw();
    frames[0]();
    assert.equal(paint.mock.callCount(), 1);
    assert.equal(grid.framePending, true);
    grid.destroy();
    frames[1]();
    assert.equal(paint.mock.callCount(), 1);
  });

  afterEach(() => {
    current?.grid.destroy();
    current = null;
  });

  it("coalesces host wheel input and paints the new viewport only once", async (t) => {
    const grid = new CanvasGrid({
      columns: [{ key: "name", label: "Name", width: 100 }],
      rows: Array.from({ length: 1000 }, (_, i) => ({ name: String(i) })),
      commands: false,
      observeTheme: false,
    });
    current = { grid };
    grid.element.style.cssText += ";height:120px;width:300px";
    window.attachToDOM(grid.element);
    grid.resize(300, 120);
    const binding = globalThis.lumine.scrollbars.bindGrid(grid);
    grid.disposables.push(binding);
    lumine.config.set("editor.wheelScrollMultiplier", 1);
    let frame = 0;
    await waitForFrames(() => ++frame === 3);
    const draw = t.mock.method(grid, "drawBase");
    const notify = t.mock.fn();
    grid.onDidScroll(notify);
    for (let i = 0; i < 5; i++) {
      const wheel = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: 4,
      });
      grid.scrollElement.dispatchEvent(wheel);
      assert.equal(wheel.defaultPrevented, true);
    }
    await waitForFrames(() => notify.mock.callCount() > 0);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(grid.scrollElement.scrollTop, 20);
    assert.equal(draw.mock.callCount(), 1);
    assert.equal(notify.mock.callCount(), 1);
  });

  it("publishes wheel movement once without repainting the same offset on native scroll", (t) => {
    current = createGrid();
    const { grid } = current;
    const schedule = t.mock.method(grid, "scheduleDraw");
    const listener = t.mock.fn();
    grid.onDidScroll(listener);
    grid.scrollElement.scrollTop = 20;
    grid.paintScrollFrame();
    assert.equal(listener.mock.callCount(), 1);
    assert.equal(listener.mock.calls[0].arguments[0].top, 20);
    grid.scrollElement.dispatchEvent(new Event("scroll"));
    assert.equal(schedule.mock.callCount(), 0);
    assert.equal(listener.mock.callCount(), 1);
    grid.scrollElement.scrollTop = 30;
    grid.scrollElement.dispatchEvent(new Event("scroll"));
    assert.equal(schedule.mock.callCount(), 1);
  });

  it("uses a fixed DOM, a DPR-sized canvas, and an accessible active-cell mirror", () => {
    current = createGrid({
      baseRow: 100,
      windowRows: [
        { a: "alpha", b: "beta" },
        { a: "gamma", b: "delta" },
      ],
      totalRows: null,
    });
    const { grid, context } = current;

    assert.equal(grid.element.classList.contains("sqlite-view-grid"), true);
    assert.equal(grid.element.children.length, 4);
    assert.equal(grid.element.firstElementChild, grid.scrollElement);
    assert.equal(grid.scrollElement.firstElementChild, grid.sizer);
    assert.equal(grid.element.style.overflow, "hidden");
    assert.equal(grid.scrollElement.style.overflow, "auto");
    assert.equal(grid.scrollElement.style.left, "44px");
    assert.equal(grid.scrollElement.style.top, "20px");
    assert.equal(
      grid.scrollElement.style.borderTop,
      "1px solid rgb(80, 80, 80)",
    );
    assert.equal(
      grid.scrollElement.style.borderLeft,
      "1px solid rgb(80, 80, 80)",
    );
    assert.equal(grid.viewport.children.length, 2);
    assert.equal(grid.element.getAttribute("role"), "grid");
    assert.equal(grid.element.getAttribute("aria-rowcount"), "-1");
    assert.equal(grid.element.getAttribute("aria-colcount"), "2");
    grid.setBusy(true);
    assert.equal(grid.element.getAttribute("aria-busy"), "true");
    assert.equal(grid.canvas.width, 480);
    assert.equal(grid.canvas.height, 200);
    assert.equal(grid.overlayCanvas.width, 480);
    assert.equal(grid.overlayCanvas.height, 200);
    assert.ok(
      !context.calls.fillRect.some((rect) =>
        isDeepStrictEqual(rect, [0, 0, 240, 100]),
      ),
    );

    grid.moveActiveSelectionTo(1, 1);
    assert.equal(grid.ariaCell.getAttribute("aria-rowindex"), "102");
    assert.equal(grid.ariaCell.getAttribute("aria-colindex"), "2");
    assert.ok(
      grid.ariaCell.textContent.includes(
        "B, row 102 of an unknown total: delta",
      ),
    );
    assert.ok(
      grid.liveRegion.textContent.includes("Selected row 102, column B"),
    );
  });

  it("sizes the backing canvas correctly at common fractional DPR values", () => {
    for (const dpr of [1, 1.25, 2]) {
      current = createGrid({ getDevicePixelRatio: () => dpr });
      current.grid.resize(240, 100);
      current.frames.flush();
      assert.equal(current.grid.canvas.width, Math.round(240 * dpr));
      assert.equal(current.grid.canvas.height, Math.round(100 * dpr));
      current.grid.destroy();
      current = null;
    }
  });

  it("inherits core grid tokens while allowing a local canvas override", () => {
    current = createGrid({
      getComputedStyle: () =>
        fakeStyle({
          "--data-grid-row-height": "25px",
          "--data-grid-header-height": "27px",
          "--data-grid-accent-color": "rgb(10, 20, 30)",
          "--canvas-grid-row-height": "31px",
        }),
    });
    assert.equal(current.grid.rowHeight, 31);
    assert.equal(current.grid.headerHeight, 27);
    assert.equal(current.grid.colorAccent, "rgb(10, 20, 30)");
  });

  it("resolves relative CSS lengths to pixels in the attached grid", () => {
    current = createGrid({
      windowRows: [{ a: "alpha", b: "beta" }],
      getComputedStyle: (element) => getComputedStyle(element),
    });
    const { grid } = current;
    grid.element.style.fontSize = "20px";
    grid.element.style.setProperty("--data-grid-row-height", "1.5em");
    grid.element.style.setProperty(
      "--data-grid-header-height",
      "calc(2rem + 3px)",
    );
    window.attachToDOM(grid.element);
    grid.resize(240, 100);
    const rootFontSize = Number.parseFloat(
      getComputedStyle(document.documentElement).fontSize,
    );
    assert.equal(grid.rowHeight, 30);
    assert.equal(grid.headerHeight, rootFontSize * 2 + 3);
    assert.equal(grid.rowMetrics.sizeAt(0), 30);
    assert.equal(
      Number.parseFloat(grid.scrollElement.style.top),
      grid.headerHeight,
    );

    grid.element.style.setProperty(
      "--canvas-grid-row-height",
      "calc(1em + 7px)",
    );
    grid.readTheme();
    assert.equal(grid.rowHeight, 27);
    assert.equal(grid.rowMetrics.sizeAt(0), 27);
    assert.equal(grid.element.children.length, 4);
  });

  it("keeps valid default geometry when a CSS length is invalid or nonpositive", () => {
    current = createGrid({
      getComputedStyle: (element) => getComputedStyle(element),
    });
    const { grid } = current;
    grid.element.style.setProperty("--data-grid-row-height", "invalid");
    grid.element.style.setProperty("--data-grid-header-height", "0px");
    window.attachToDOM(grid.element);
    grid.resize(240, 100);
    assert.equal(grid.rowHeight, 24);
    assert.equal(grid.headerHeight, 24);
  });

  it("resolves relative colors and currentColor before drawing on canvas", () => {
    current = createGrid({
      getComputedStyle: (element) => getComputedStyle(element),
    });
    const { grid } = current;
    grid.element.style.color = "rgb(10, 20, 30)";
    grid.element.style.setProperty(
      "--data-grid-text-color",
      "rgb(from rgb(10, 20, 30) calc(r + 10) g b)",
    );
    grid.element.style.setProperty("--data-grid-header-color", "currentColor");
    grid.element.style.setProperty(
      "--data-grid-accent-color",
      "color-mix(in srgb, rgb(0, 0, 0) 50%, rgb(200, 100, 50))",
    );
    window.attachToDOM(grid.element);
    grid.resize(240, 100);
    assert.ok(!grid.colorText.includes("from"));
    assert.equal(grid.colorHeader, "rgb(10, 20, 30)");
    assert.ok(!grid.colorAccent.includes("color-mix"));
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    context.fillStyle = grid.colorText;
    context.fillRect(0, 0, 1, 1);
    assert.deepEqual(
      Array.from(context.getImageData(0, 0, 1, 1).data),
      [20, 20, 30, 255],
    );
    context.fillStyle = "#ff00ff";
    context.fillStyle = grid.colorAccent;
    context.fillRect(0, 0, 1, 1);
    assert.deepEqual(
      Array.from(context.getImageData(0, 0, 1, 1).data),
      [100, 50, 25, 255],
    );
    assert.equal(grid.element.children.length, 4);
  });

  it("repaints synchronously when a theme variant changes", async (t) => {
    let accent = "rgb(10, 20, 30)";
    current = createGrid({
      observeTheme: true,
      getComputedStyle: () => fakeStyle({ "--data-grid-accent-color": accent }),
    });
    const { grid, frames, context } = current;
    Object.defineProperties(grid.element, {
      clientWidth: { configurable: true, get: () => 240 },
      clientHeight: { configurable: true, get: () => 100 },
    });
    window.attachToDOM(grid.element);
    t.mock.method(grid, "flushDraw");
    const fillsBeforeThemeChange = context.calls.fillRect.length;

    await lumine.themes.updateAppearance(() => {
      accent = "rgb(40, 50, 60)";
    });
    await null;

    assert.equal(grid.colorAccent, "rgb(40, 50, 60)");
    assert.ok(grid.flushDraw.mock.callCount() > 0);
    assert.ok(context.calls.fillRect.length > fillsBeforeThemeChange);
    assert.equal(frames.size, 0);
  });

  it("refreshes accent aliases and CSS geometry when a user stylesheet changes", async (t) => {
    current = createGrid({
      className: "canvas-grid-live-variables-spec",
      observeTheme: true,
      windowRows: [{ a: "alpha", b: "beta" }],
      getComputedStyle: (element) => getComputedStyle(element),
    });
    const { grid, frames } = current;
    Object.defineProperties(grid.element, {
      clientWidth: { configurable: true, get: () => 240 },
      clientHeight: { configurable: true, get: () => 100 },
    });
    window.attachToDOM(grid.element);
    grid.resize(240, 100);
    const previousAccent = grid.colorAccent;
    const previousHeight = grid.rowHeight;
    const source = (accent, size) => `
      :root { --accent-indicator-color: ${accent}; --ui-font-size: ${size}px; }
      .canvas-grid-live-variables-spec { --data-grid-row-height: calc(var(--ui-font-size) * 2); }
    `;
    const options = {
      sourcePath: "canvas-grid-live-variables-spec",
      priority: 10000,
    };
    let stylesheet;
    try {
      t.mock.method(grid, "flushDraw");
      stylesheet = lumine.styles.addStyleSheet(
        source("rgb(10, 20, 30)", 20),
        options,
      );
      await null;
      assert.equal(grid.colorAccent, "rgb(10, 20, 30)");
      assert.equal(grid.rowHeight, 40);
      assert.equal(grid.rowMetrics.sizeAt(0), 40);
      assert.equal(grid.flushDraw.mock.callCount(), 1);
      assert.equal(frames.size, 0);

      grid.flushDraw.mock.resetCalls();
      stylesheet = lumine.styles.addStyleSheet(
        source("rgb(40, 50, 60)", 22),
        options,
      );
      await null;
      assert.equal(grid.colorAccent, "rgb(40, 50, 60)");
      assert.equal(grid.rowHeight, 44);
      assert.equal(grid.flushDraw.mock.callCount(), 1);

      grid.flushDraw.mock.resetCalls();
      stylesheet.dispose();
      stylesheet = null;
      await null;
      assert.equal(grid.colorAccent, previousAccent);
      assert.equal(grid.rowHeight, previousHeight);
      assert.equal(grid.flushDraw.mock.callCount(), 1);
    } finally {
      stylesheet?.dispose();
    }
  });

  it("renders only the visible window and finds columns through prefix offsets", () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({
      a: `a${index}`,
      b: `b${index}`,
    }));
    current = createGrid({ windowRows: rows, totalRows: 20, height: 80 });
    const { grid, frames, context } = current;
    grid.resize(240, 80);
    frames.flush();

    const labels = context.calls.fillText.map(([text]) => text);
    assert.ok(labels.includes("a0"));
    assert.ok(labels.includes("a3"));
    assert.ok(!labels.includes("a10"));
    assert.equal(grid.hit(grid.rowHeaderWidth + 61, 40, false).column, 1);
    assert.equal(grid.columnAtContentX(grid.columnStarts[1]), 1);
  });

  it("accepts an unbounded in-memory row array without treating it as a keyset window", () => {
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      a: index,
      b: index,
    }));
    current = createGrid({
      windowRows: undefined,
      rows,
      copyRows: false,
    });
    assert.equal(current.grid.memoryMode, true);
    assert.equal(current.grid.rowCount, 1000);
    assert.equal(current.grid.totalRows, 1000);
    assert.equal(current.grid.cache.size, 0);
    assert.equal(current.grid.windowRows, rows);
  });

  it("uses variable row metrics for layout, hit-testing, selection, and resizing", () => {
    const rowMetrics = new AxisMetrics({
      count: 3,
      defaultSize: 20,
      sizes: [10, 30, 20],
    });
    current = createGrid({
      windowRows: [
        { a: "a0", b: "b0" },
        { a: "a1", b: "b1" },
        { a: "a2", b: "b2" },
      ],
      totalRows: 3,
      rowMetrics,
      resizableRows: true,
    });
    const { grid } = current;
    assert.equal(grid.logicalHeight, 80);
    assert.equal(grid.hit(100, 29, false).row, 0);
    assert.equal(grid.hit(100, 30, false).row, 1);
    assert.equal(grid.setRowSize(1, 45), true);
    assert.equal(grid.rowOffset(2), 55);
    assert.equal(grid.logicalHeight, 95);
  });

  it("resizes rows from gutter boundaries and reports the committed height", () => {
    const resized = [];
    current = createGrid({
      windowRows: [
        { a: "a0", b: "b0" },
        { a: "a1", b: "b1" },
      ],
      totalRows: 2,
      resizableRows: true,
      onRowResize: (event) => resized.push(event),
    });
    const { grid } = current;
    assert.deepEqual(grid.resizeHit(2, 40), { row: 0 });
    grid.handleMouseDown({
      button: 0,
      clientX: 2,
      clientY: 40,
      preventDefault() {},
    });
    grid.handleResizeMove({ clientX: 2, clientY: 52 });
    grid.handleResizeUp();
    assert.equal(grid.rowSize(0), 32);
    assert.equal(resized.length, 1);
    assert.partialDeepStrictEqual(resized[0], {
      row: 0,
      windowRow: 0,
      height: 32,
    });
  });

  it("auto-scrolls a dragged selection near the viewport edge", () => {
    current = createGrid({
      windowRows: Array.from({ length: 10 }, (_, index) => ({
        a: `a${index}`,
        b: `b${index}`,
      })),
      totalRows: 10,
    });
    const { grid, frames } = current;
    grid.startSelection({ zone: "body", row: 0, column: 0 });
    grid.dragging = true;
    grid.handleWindowMouseMove({ clientX: 100, clientY: 99, buttons: 1 });
    frames.flush();
    assert.ok(grid.scrollElement.scrollTop > 0);
    assert.ok(grid.normalizedSelections()[0].r1 > 0);
    grid.handleWindowMouseUp();
  });

  function dragFixture(options = {}) {
    current = createGrid({
      windowRows: Array.from({ length: 200 }, (_, index) => ({
        a: index,
        b: -index,
      })),
      totalRows: 200,
      ...options,
    });
    const { grid } = current;
    grid.scrollElement.getBoundingClientRect = () => ({
      top: 20,
      left: 44,
      right: 240,
      bottom: 100,
      width: 196,
      height: 80,
    });
    const mouse = (type, x, y, buttons = 1, button = 0) => {
      (type === "mousedown" ? grid.element : window).dispatchEvent(
        new MouseEvent(type, { clientX: x, clientY: y, buttons, button }),
      );
    };
    return { ...current, mouse };
  }

  it("tracks a stationary press through wheel paints, native scroll and release before scroll", (t) => {
    const { grid, mouse } = dragFixture();
    const changes = t.mock.fn();
    grid.onDidChangeSelection(changes);
    mouse("mousedown", 90, 30);
    for (let x = 89; x >= 84; x--) mouse("mousemove", x, 30);
    assert.equal(changes.mock.callCount(), 1);
    grid.scrollElement.scrollTop = 40;
    grid.paintScrollFrame();
    assert.deepEqual(grid.selection, { r0: 0, c0: 0, r1: 2, c1: 0 });
    grid.scrollElement.dispatchEvent(new Event("scroll"));
    assert.equal(changes.mock.callCount(), 2);
    grid.scrollElement.scrollTop = 100;
    grid.scrollElement.dispatchEvent(new Event("scroll"));
    assert.equal(grid.selection.r1, 5);
    mouse("mouseup", 90, 30, 1, 2);
    assert.equal(grid.dragging, true);
    grid.scrollElement.scrollTop = 80;
    grid.scrollElement.scrollLeft = 32;
    mouse("mouseup", 90, 50, 0);
    assert.equal(grid.dragging, false);
    assert.deepEqual(grid.selection, { r0: 0, c0: 0, r1: 5, c1: 1 });
    grid.scrollElement.scrollTop = 180;
    grid.scrollElement.dispatchEvent(new Event("scroll"));
    assert.equal(changes.mock.callCount(), 4);
    assert.equal(grid.selection.r1, 5);
  });

  it("extends the current range after a state restoration", () => {
    const { grid } = dragFixture();
    grid.startSelection({ zone: "body", row: 3, column: 1 });
    grid.extendSelection({ row: 1, column: 0 });
    grid.restoreState(grid.captureState());
    grid.extendSelection({ row: 6, column: 0 });
    assert.deepEqual(grid.normalizedSelections(), [
      { r0: 3, c0: 0, r1: 6, c1: 1 },
    ]);
  });

  it("follows a wheel before the first move and stops when the anchor record is replaced", () => {
    const { grid, mouse } = dragFixture({ baseRow: 10 });
    const rows = grid.windowRows;
    mouse("mousedown", 90, 30);
    grid.scrollElement.scrollTop = 60;
    grid.scrollElement.dispatchEvent(new Event("scroll"));
    assert.equal(grid.selection.r1, 3);
    grid.setWindow({ baseRow: 9, rows: [{ a: -1 }, ...rows] });
    assert.equal(grid.dragging, true);
    assert.equal(grid.selection.r0, 1);
    assert.equal(grid.selection.r1, 4);
    grid.setWindow({ baseRow: 9, rows: rows.map((row) => ({ ...row })) });
    assert.equal(grid.dragging, false);
  });

  for (const rate of [60, 120]) {
    it(`keeps edge selection speed independent of a ${rate} Hz display`, (t) => {
      const { grid, frames, mouse } = dragFixture();
      t.mock.method(window.performance, "now", () => 1000);
      mouse("mousedown", 90, 50);
      mouse("mousemove", 90, 100);
      for (let i = 1; i <= rate / 2; i++) frames.step(1000 + (1000 * i) / rate);
      assert.ok(Math.abs(grid.scrollElement.scrollTop - 600) < 1);
      const before = grid.scrollElement.scrollTop;
      mouse("mousemove", 90, 60);
      frames.step(1550);
      assert.equal(grid.scrollElement.scrollTop, before);
      mouse("mouseup", 90, 60, 0);
    });
  }

  it("cancels edge scrolling when publication destroys the active grid", () => {
    const { grid, frames, mouse } = dragFixture();
    mouse("mousedown", 90, 30);
    grid.onDidScroll(() => grid.destroy());
    mouse("mousemove", 90, 100);
    frames.flush();
    assert.equal(grid.destroyed, true);
    assert.equal(grid.dragging, false);
    assert.equal(frames.size, 0);
  });

  it("stops edge frames at a fractionally clamped native maximum", () => {
    const { grid, frames, mouse } = dragFixture();
    const max = grid.physicalMaxScroll();
    let top = max - 8;
    Object.defineProperty(grid.scrollElement, "scrollTop", {
      get: () => top,
      set: (value) => {
        top = Math.min(max - 0.25, value);
      },
    });
    mouse("mousedown", 90, 50);
    mouse("mousemove", 90, 100);
    frames.flush();
    assert.equal(top, max - 0.25);
    assert.equal(grid.dragScrollHandle, null);
    mouse("mouseup", 90, 100, 0);
  });

  it("cancels pending edge motion for a wheel reversal until the pointer moves", () => {
    const { grid, frames, mouse } = dragFixture();
    grid.scrollElement.scrollTop = 500;
    mouse("mousedown", 90, 50);
    mouse("mousemove", 90, 99);
    assert.notEqual(grid.dragScrollHandle, null);
    const wheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: -120,
      buttons: 1,
    });
    grid.scrollElement.dispatchEvent(wheel);
    assert.equal(wheel.defaultPrevented, false);
    grid.scrollElement.scrollTop = 380;
    grid.paintScrollFrame();
    mouse("mousemove", 90, 99);
    frames.flush();
    assert.equal(grid.scrollElement.scrollTop, 380);
    assert.equal(grid.selection.r1, grid.hit(90, 99, true).row);
    mouse("mousemove", 90, 98);
    assert.notEqual(grid.dragScrollHandle, null);
    mouse("mouseup", 90, 98, 0);
    assert.equal(grid.dragScrollHandle, null);
  });

  it("does not attach a new drag to a grid closed by its selection listener", () => {
    const { grid, mouse } = dragFixture();
    grid.onDidChangeSelection(() => grid.destroy());
    mouse("mousedown", 90, 50);
    assert.equal(grid.destroyed, true);
    assert.equal(grid.dragging, false);
  });

  for (const end of ["blur", "lost release", "hidden", "mouse up"]) {
    it(`ends a row resize once on ${end}, independently of other buttons`, (t) => {
      const changed = t.mock.fn();
      const { grid, mouse } = dragFixture({
        resizableRows: true,
        onRowResize: changed,
      });
      mouse("mousedown", 2, 40);
      mouse("mousemove", 2, 52);
      mouse("mouseup", 2, 52, 1, 2);
      assert.equal(changed.mock.callCount(), 0);
      if (end === "blur") window.dispatchEvent(new FocusEvent("blur"));
      if (end === "lost release") mouse("mousemove", 2, 100, 0);
      if (end === "hidden") grid.resize(0, 0);
      if (end === "mouse up") mouse("mouseup", 2, 56, 0);
      mouse("mousemove", 2, 75);
      mouse("mouseup", 2, 75, 0);
      assert.equal(changed.mock.callCount(), 1);
      assert.equal(
        changed.mock.calls[0].arguments[0].height,
        end === "mouse up" ? 36 : 32,
      );
    });
  }

  for (const interruption of ["window blur", "grid blur", "lost release"]) {
    it(`stops selection and pending edge scrolling on ${interruption}`, () => {
      current = createGrid({
        windowRows: Array.from({ length: 10 }, (_, index) => ({ a: index })),
        totalRows: 10,
      });
      const { grid, frames } = current;
      const move = (clientY, buttons) =>
        window.dispatchEvent(
          new MouseEvent("mousemove", { clientX: 100, clientY, buttons }),
        );
      grid.element.dispatchEvent(
        new MouseEvent("mousedown", { clientX: 100, clientY: 30, buttons: 1 }),
      );
      move(99, 1);
      assert.notEqual(grid.dragScrollHandle, null);
      const selection = grid.normalizedSelections();
      assert.ok(selection[0].r1 > 0);
      if (interruption === "window blur")
        window.dispatchEvent(new FocusEvent("blur"));
      if (interruption === "grid blur")
        grid.element.dispatchEvent(new FocusEvent("blur"));
      move(30, interruption === "lost release" ? 0 : 1);
      assert.equal(grid.dragging, false);
      assert.equal(grid.dragScrollHandle, null);
      frames.flush();
      assert.equal(grid.scrollElement.scrollTop, 0);
      assert.deepEqual(grid.normalizedSelections(), selection);
    });
  }

  it("measures each surface once on hover and keeps the tooltip stable inside a cell", (t) => {
    const { grid } = dragFixture({
      windowRows: [{ a: "long cell name".repeat(12) }],
    });
    const bounds = t.mock.method(grid.element, "getBoundingClientRect");
    const port = t.mock.method(grid.scrollElement, "getBoundingClientRect");
    const observer = new MutationObserver(() => {});
    observer.observe(grid.element, { attributeFilter: ["title"] });
    try {
      grid.handleMouseMove({ clientX: 90, clientY: 30 });
      assert.equal(bounds.mock.callCount(), 1);
      assert.equal(port.mock.callCount(), 1);
      assert.equal(grid.element.title, "long cell name".repeat(12));
      grid.handleMouseMove({ clientX: 88, clientY: 31 });
      assert.equal(observer.takeRecords().length, 1);
      grid.handleMouseMove({ clientX: 104, clientY: 10 });
      assert.equal(grid.element.title, "");
      assert.equal(grid.element.style.cursor, "col-resize");
    } finally {
      observer.disconnect();
    }
  });

  it("uses the default cursor over native scrollbar areas", () => {
    current = createGrid({
      windowRows: [{ a: "a", b: "b" }],
      totalRows: 1,
    });
    const { grid } = current;
    grid.scrollElement.getBoundingClientRect = () => ({
      left: 44,
      top: 20,
      right: 240,
      bottom: 100,
      width: 196,
      height: 80,
    });
    Object.defineProperties(grid.scrollElement, {
      clientWidth: { configurable: true, value: 180 },
      clientHeight: { configurable: true, value: 64 },
    });
    grid.handleMouseMove({ clientX: 230, clientY: 50 });
    assert.equal(grid.element.style.cursor, "default");
    assert.equal(grid.hit(230, 50, false), null);
    grid.handleMouseMove({ clientX: 100, clientY: 50 });
    assert.equal(grid.element.style.cursor, "");
  });

  it("clips and invokes a custom painter only for visible loaded cells", (t) => {
    const painter = t.mock.fn();
    current = createGrid({
      columns: [{ key: "a", label: "A", width: 60, paintCell: painter }],
      windowRows: [{ a: "painted" }],
      totalRows: 1,
    });
    current.frames.flush();
    assert.ok(painter.mock.callCount() > 0);
    assert.partialDeepStrictEqual(painter.mock.calls.at(-1).arguments[1], {
      value: "painted",
      text: "painted",
      row: 0,
      column: 0,
    });
  });

  it("keeps controlled ranges intact while drawing a separate active cell", (t) => {
    current = createGrid({
      windowRows: [
        { a: "a0", b: "b0" },
        { a: "a1", b: "b1" },
      ],
      totalRows: 2,
    });
    const { grid, overlayContext } = current;
    grid.setSelections([{ r0: 0, c0: 0, r1: 1, c1: 1 }], { row: 0, column: 1 });
    assert.deepEqual(grid.normalizedSelections(), [
      { r0: 0, c0: 0, r1: 1, c1: 1 },
    ]);
    assert.deepEqual(grid.activeCell(), { row: 0, column: 1 });
    grid.focused = true;
    t.mock.method(overlayContext, "clip");
    grid.drawOverlay();
    assert.deepEqual(overlayContext.calls.fillText, []);
    assert.equal(overlayContext.clip.mock.callCount(), 4);
  });

  it("restores the directed anchor from a controlled range and active endpoint", () => {
    current = createGrid({
      windowRows: [
        { a: "a0", b: "b0" },
        { a: "a1", b: "b1" },
      ],
      totalRows: 2,
    });
    const { grid } = current;
    grid.setSelections([{ r0: 0, c0: 0, r1: 1, c1: 1 }], {
      row: 0,
      column: 0,
    });
    assert.deepEqual(grid.selection, { r0: 1, c0: 1, r1: 0, c1: 0 });
    assert.equal(grid.activeOverride, null);

    grid.moveActiveSelection(0, 1, true);
    assert.deepEqual(grid.publicActiveCell(), {
      row: 0,
      column: 1,
      windowRow: 0,
    });
    assert.deepEqual(grid.normalizedSelections(), [
      { r0: 0, c0: 1, r1: 1, c1: 1 },
    ]);
  });

  it("keeps the active directed range linked across data-window refreshes", () => {
    const columns = ["A", "B", "C"];
    const rows = [
      ["a0", "b0", "c0"],
      ["a1", "b1", "c1"],
      ["a2", "b2", "c2"],
    ];
    current = createGrid({ columns, windowRows: rows, totalRows: 3 });
    const { grid } = current;
    grid.startSelection({ zone: "body", row: 2, column: 2 });
    grid.moveActiveSelection(-1, 0, true);
    grid.setWindow({ baseRow: 0, rows, totalRows: 3, columns });

    assert.equal(grid.selection, grid.selections.at(-1));
    grid.moveActiveSelection(0, -1, true);
    assert.deepEqual(grid.publicActiveCell(), {
      row: 1,
      column: 1,
      windowRow: 1,
    });
    assert.deepEqual(grid.normalizedSelections(), [
      { r0: 1, c0: 1, r1: 2, c1: 2 },
    ]);
  });

  it("draws search and row highlights on the overlay canvas", () => {
    current = createGrid({
      windowRows: [{ a: "alpha", b: "beta" }],
      totalRows: 1,
    });
    const { grid, frames, overlayContext } = current;
    const before = overlayContext.calls.fillRect.length;
    grid.setHighlights([{ row: 0, column: 1 }], {
      row: 0,
      column: 1,
    });
    grid.setHighlightRow(0);
    frames.flush();
    assert.ok(overlayContext.calls.fillRect.length > before);
  });

  it("schedules a complete repaint after a restored canvas context", (t) => {
    current = createGrid();
    const { grid } = current;
    t.mock.method(grid, "scheduleDraw", () => {});
    grid.canvas.dispatchEvent(new Event("contextrestored"));
    assert.ok(grid.scheduleDraw.mock.callCount() > 0);
  });

  it("caches fitted visible text instead of measuring it on every draw", (t) => {
    current = createGrid();
    const { grid, context } = current;
    t.mock.method(context, "measureText");

    const first = grid.fitText("a value that is wider than its cell", 30);
    const measurements = context.measureText.mock.callCount();
    const second = grid.fitText("a value that is wider than its cell", 30);

    assert.equal(second, first);
    assert.equal(context.measureText.mock.callCount(), measurements);
  });

  it("reports the visible column tile with bounded overscan", () => {
    const ranges = [];
    current = createGrid({
      columns: Array.from({ length: 20 }, (_, index) => ({
        key: index,
        label: `C${index}`,
        width: 50,
      })),
      windowRows: [Array.from({ length: 20 }, (_, index) => index)],
      totalRows: 1,
      columnOverscan: 1,
      onVisibleColumnsChange: (range) => ranges.push(range),
    });
    const { grid } = current;

    assert.equal(ranges[0].start, 0);
    assert.ok(ranges[0].end < 20);
    grid.scrollElement.scrollLeft = 500;
    grid.handleScroll();
    assert.ok(ranges.at(-1).start > 0);
    assert.ok(ranges.at(-1).columns.length < 20);
  });

  it("crosses a keyset window with keyboard navigation and requests the real end", () => {
    const requests = [];
    const ends = [];
    current = createGrid({
      baseRow: 10,
      windowRows: [
        { a: "a10", b: "b10" },
        { a: "a11", b: "b11" },
        { a: "a12", b: "b12" },
        { a: "a13", b: "b13" },
        { a: "a14", b: "b14" },
      ],
      height: 60,
      hasNext: true,
      totalRows: null,
      onNeedNext: (context) => {
        requests.push(context);
        return {
          baseRow: 15,
          rows: [
            { a: "a15", b: "b15" },
            { a: "a16", b: "b16" },
          ],
          hasPrevious: true,
          hasNext: true,
          totalRows: null,
        };
      },
      onRequestEnd: (context) => {
        ends.push(context);
        return {
          baseRow: 98,
          rows: [
            { a: "a98", b: "b98" },
            { a: "a99", b: "b99" },
          ],
          hasPrevious: true,
          hasNext: false,
          totalRows: 100,
        };
      },
    });
    const { grid, commands } = current;

    grid.moveActiveSelectionTo(4, 0);
    commands.dispatch("core:move-down");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].activeRow, 14);
    assert.equal(grid.baseRow, 15);
    assert.deepEqual(grid.publicActiveCell(), {
      row: 15,
      column: 0,
      windowRow: 0,
    });

    commands.dispatch("core:move-to-bottom");
    assert.equal(ends.length, 1);
    assert.equal(grid.baseRow, 98);
    assert.deepEqual(grid.publicActiveCell(), {
      row: 99,
      column: 1,
      windowRow: 1,
    });
    assert.equal(grid.element.getAttribute("aria-rowcount"), "100");
  });

  it("keeps a keyboard target pending across an intermediate two-page window", () => {
    current = createGrid({
      baseRow: 0,
      windowRows: Array.from({ length: 6 }, (_, index) => ({
        a: index,
        b: index,
      })),
      hasNext: true,
      totalRows: null,
      onNeedNext() {},
    });
    const { grid, commands } = current;
    grid.moveActiveSelectionTo(5, 0);
    commands.dispatch("core:move-down");

    grid.setWindow({
      baseRow: 2,
      rows: Array.from({ length: 4 }, (_, index) => ({
        a: index + 2,
        b: index + 2,
      })),
      hasPrevious: true,
      hasNext: true,
      totalRows: null,
    });
    assert.equal(grid.pendingNavigation.absoluteRow, 6);
    assert.equal(grid.publicActiveCell().row, 5);

    grid.setWindow({
      baseRow: 2,
      rows: Array.from({ length: 6 }, (_, index) => ({
        a: index + 2,
        b: index + 2,
      })),
      hasPrevious: true,
      hasNext: true,
      totalRows: null,
    });
    assert.equal(grid.pendingNavigation, null);
    assert.deepEqual(grid.publicActiveCell(), {
      row: 6,
      column: 0,
      windowRow: 4,
    });
  });

  it("deduplicates edge requests until a new window arrives", () => {
    let requests = 0;
    current = createGrid({
      windowRows: Array.from({ length: 10 }, (_, index) => ({
        a: index,
        b: index,
      })),
      hasNext: true,
      totalRows: null,
      height: 60,
      onNeedNext: () => requests++,
    });
    const { grid } = current;
    grid.resize(240, 60);
    grid.scrollElement.scrollTop = grid.physicalMaxScroll();
    grid.handleScroll();
    grid.handleScroll();
    assert.equal(requests, 1);
  });

  for (const kind of ["previous", "next", "end"]) {
    for (const failure of [false, true]) {
      it(`ignores the old ${kind} ${failure ? "error" : "window"} without disturbing a retry on another source`, async (t) => {
        const old = Promise.withResolvers();
        const active = Promise.withResolvers();
        const requests = [old, active];
        const load = t.mock.fn(() => requests.shift().promise);
        const onError = t.mock.fn();
        const rows = [{ a: 10 }, { a: 11 }];
        const source = {
          baseRow: 10,
          hasNext: true,
          hasPrevious: true,
          totalRows: 100,
        };
        current = createGrid({
          ...source,
          windowRows: rows,
          onNeedPrevious: load,
          onNeedNext: load,
          onRequestEnd: load,
          onError,
        });
        const { grid } = current;
        const request = () =>
          kind === "end"
            ? grid.moveToEnd()
            : grid.requestBoundary(kind === "next" ? 1 : -1);
        request();
        grid.setData({ rowCount: 1, fetchRows: () => [{ a: 0 }] });
        assert.equal(grid.pendingNavigation, null);
        grid.setWindow({ ...source, rows: [{ a: 20 }, { a: 21 }] });
        request();
        const target = grid.pendingNavigation;
        if (failure) old.reject(new Error("old boundary"));
        else old.resolve({ baseRow: 77, rows: [{ a: "old" }] });
        await nextTurn();
        request();
        assert.equal(load.mock.callCount(), 2);
        assert.equal(grid.baseRow, 10);
        assert.equal(grid.pendingNavigation.absoluteRow, target.absoluteRow);
        assert.equal(onError.mock.callCount(), 0);
        active.resolve({
          baseRow: target.absoluteRow,
          rows: [{ a: "new" }],
          totalRows: 100,
        });
        await nextTurn();
        assert.equal(grid.publicActiveCell().row, target.absoluteRow);
        assert.equal(grid.windowRows[0].a, "new");
        assert.equal(grid.pendingNavigation, null);
      });
    }
  }

  it("applies only the latest keyboard request, including a scroll promoted to a move", async (t) => {
    const boundary = Promise.withResolvers();
    const end = Promise.withResolvers();
    const onNeedNext = t.mock.fn(() => boundary.promise);
    current = createGrid({
      windowRows: [{ a: 1 }, { a: 2 }],
      hasNext: true,
      totalRows: null,
      onNeedNext,
      onRequestEnd: () => end.promise,
    });
    const { grid } = current;
    grid.moveActiveSelectionTo(1, 1);
    grid.requestBoundary(1, "scroll");
    grid.moveActiveSelection(1, 0);
    assert.equal(onNeedNext.mock.callCount(), 1);
    assert.equal(grid.pendingNavigation.absoluteRow, 2);
    grid.moveToEnd();
    boundary.resolve({ baseRow: 2, rows: [{ a: "older" }] });
    await nextTurn();
    assert.equal(grid.baseRow, 0);
    assert.ok(grid.pendingNavigation.end);
    end.resolve({ baseRow: 14, rows: [{ a: 15 }, { a: 16 }], totalRows: 16 });
    await nextTurn();
    assert.deepEqual(grid.publicActiveCell(), {
      row: 15,
      column: 1,
      windowRow: 1,
    });
  });

  it("allows an async boundary request to finish after publishing metadata for the same rows", async () => {
    const page = Promise.withResolvers();
    const rows = [{ a: 1 }, { a: 2 }];
    current = createGrid({
      windowRows: rows,
      hasNext: true,
      onNeedNext: () => page.promise,
    });
    const { grid } = current;
    grid.moveActiveSelectionTo(1, 1);
    grid.moveActiveSelection(1, 0);
    grid.setWindow({ rows, hasNext: true, totalRows: 3 });
    page.resolve({ rows: [...rows, { a: 3 }], totalRows: 3 });
    await nextTurn();
    assert.deepEqual(grid.publicActiveCell(), {
      row: 2,
      column: 1,
      windowRow: 2,
    });
    assert.equal(grid.pendingNavigation, null);
  });

  it("reports a live boundary failure once and allows a new request", async (t) => {
    const failure = Promise.withResolvers();
    const onError = t.mock.fn();
    const error = new Error("current read failed");
    current = createGrid({
      windowRows: [{ a: 1 }],
      hasNext: true,
      onNeedNext: () => failure.promise,
      onError,
    });
    const { grid } = current;
    grid.requestBoundary(1);
    failure.reject(error);
    await nextTurn();
    assert.deepEqual(
      onError.mock.calls.map((call) => call.arguments),
      [[error, { direction: 1, reason: "keyboard" }]],
    );
    assert.equal(grid.requestedNext, false);
    assert.equal(grid.pendingNavigation, null);
    grid.updateOptions({
      onNeedNext: () => ({ baseRow: 1, rows: [{ a: 2 }] }),
    });
    grid.requestBoundary(1);
    assert.equal(grid.publicActiveCell().row, 1);
  });

  it("retires a pending End failure on destruction", async (t) => {
    const end = Promise.withResolvers();
    const onError = t.mock.fn();
    current = createGrid({
      windowRows: [{ a: 1 }],
      hasNext: true,
      onRequestEnd: () => end.promise,
      onError,
    });
    current.grid.moveToEnd();
    current.grid.destroy();
    end.reject(new Error("late End"));
    await nextTurn();
    assert.equal(onError.mock.callCount(), 0);
  });

  it("allows another boundary after a same-range replacement and ignores the earlier result", async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const pending = [first, second];
    current = createGrid({
      windowRows: [{ a: "old" }],
      hasNext: true,
      onNeedNext: () => pending.shift().promise,
    });
    const { grid } = current;
    grid.requestBoundary(1);
    grid.setWindow({ rows: [{ a: "new" }], hasNext: true });
    assert.equal(grid.requestedNext, false);
    assert.equal(grid.pendingNavigation, null);
    grid.requestBoundary(1);
    first.resolve({ baseRow: 9, rows: [{ a: "stale" }] });
    await nextTurn();
    assert.equal(grid.windowRows[0].a, "new");
    assert.equal(grid.requestedNext, true);
    second.resolve({ baseRow: 1, rows: [{ a: "current" }] });
    await nextTurn();
    assert.equal(grid.windowRows[0].a, "current");
    assert.equal(grid.publicActiveCell().row, 1);
  });

  it("does not jump to a delayed End after the user chose another cell", async () => {
    const end = Promise.withResolvers();
    current = createGrid({
      windowRows: [{ a: 1 }, { a: 2 }],
      hasNext: true,
      onRequestEnd: () => end.promise,
    });
    const { grid } = current;
    grid.moveToEnd();
    grid.moveActiveSelectionTo(1, 0);
    end.resolve({ baseRow: 99, rows: [{ a: 100 }], totalRows: 100 });
    await nextTurn();
    assert.deepEqual(grid.publicActiveCell(), {
      row: 1,
      column: 0,
      windowRow: 1,
    });
  });

  it("sorts a selected header and copies rectangular selections as TSV", async (t) => {
    const sorted = [];
    const clipboard = { write: t.mock.fn() };
    current = createGrid({
      windowRows: [
        { a: "alpha", b: null },
        { a: Buffer.from([1, 2]), b: "omega" },
      ],
      totalRows: 2,
      clipboard,
      onSort: (column, index) => sorted.push([column.label, index]),
    });
    const { grid, commands } = current;

    grid.selectColumnAt(1);
    assert.equal(grid.ariaCell.getAttribute("role"), "columnheader");
    commands.dispatch("core:confirm");
    assert.deepEqual(sorted, [["B", 1]]);

    grid.moveActiveSelectionTo(0, 0);
    grid.moveActiveSelectionTo(1, 1, true);
    const text = await grid.copySelection();
    assert.equal(text, "alpha\tNULL\n[BLOB 2 bytes]\tomega");
    assert.deepEqual(
      clipboard.write.mock.calls.map((call) => call.arguments),
      [[text]],
    );

    grid.selectRowAt(0);
    assert.equal(grid.ariaCell.getAttribute("role"), "rowheader");
  });

  for (const platform of ["win32", "linux", "darwin"]) {
    it(`copies only with the unmodified primary shortcut on ${platform}`, (t) => {
      current = createGrid({
        windowRows: [{ a: "alpha", b: "beta" }],
        totalRows: 1,
      });
      const { grid } = current;
      grid.moveActiveSelectionTo(0, 0);
      const copy = t.mock.method(grid, "copySelection", () => {});
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", {
        ...descriptor,
        value: platform,
      });
      try {
        for (let modifiers = 0; modifiers < 16; modifiers++) {
          copy.mock.resetCalls();
          const event = {
            key: "c",
            ctrlKey: Boolean(modifiers & 1),
            metaKey: Boolean(modifiers & 2),
            altKey: Boolean(modifiers & 4),
            shiftKey: Boolean(modifiers & 8),
            preventDefault: t.mock.fn(),
            stopImmediatePropagation: t.mock.fn(),
          };
          grid.handleKeyDown(event);
          const expected =
            modifiers === (platform === "darwin" ? 2 : 1) ? 1 : 0;
          assert.equal(copy.mock.callCount(), expected);
          assert.equal(event.preventDefault.mock.callCount(), expected);
          assert.equal(
            event.stopImmediatePropagation.mock.callCount(),
            expected,
          );
        }
        grid.clearSelection();
        copy.mock.resetCalls();
        grid.handleKeyDown({
          key: "c",
          ctrlKey: platform !== "darwin",
          metaKey: platform === "darwin",
        });
        assert.equal(copy.mock.callCount(), 0);
      } finally {
        Object.defineProperty(process, "platform", descriptor);
      }
    });
  }

  it("selects column headers normally and routes Alt-click and context sort actions to the host", () => {
    const sorts = [];
    let prevented = false;
    current = createGrid({
      windowRows: [{ a: "alpha", b: "beta" }],
      totalRows: 1,
      onSort: (column, index, request) =>
        sorts.push({ label: column.label, index, ...request }),
    });
    const { grid, commands } = current;

    grid.handleMouseDown({
      button: 0,
      clientX:
        grid.rowHeaderWidth + grid.columnWidths[0] + grid.columnWidths[1] / 2,
      clientY: 4,
      altKey: false,
      preventDefault() {},
    });
    assert.equal(grid.selectionMode, "column");
    assert.partialDeepStrictEqual(grid.normalizedSelections()[0], {
      c0: 1,
      c1: 1,
    });
    grid.handleWindowMouseUp();

    grid.handleMouseDown({
      button: 0,
      clientX: grid.rowHeaderWidth + grid.columnWidths[0] / 2,
      clientY: 4,
      altKey: true,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.deepEqual(sorts.at(-1), {
      label: "A",
      index: 0,
      direction: "cycle",
      source: "alt-click",
    });

    grid.contextTarget = { zone: "column", row: 0, column: 1 };
    commands.dispatch("sqlite-view:grid-sort-descending");
    assert.deepEqual(sorts.at(-1), {
      label: "B",
      index: 1,
      direction: "descending",
      source: "command",
    });
  });

  it("refuses oversized copies before writing any partial clipboard text", async (t) => {
    const clipboard = { write: t.mock.fn() };
    const limits = [];
    current = createGrid({
      windowRows: [
        { a: "alpha", b: "beta" },
        { a: "gamma", b: "delta" },
      ],
      totalRows: 2,
      clipboard,
      maxCopyCells: 3,
      onCopyLimit: (details) => limits.push(details),
    });
    const { grid } = current;
    grid.moveActiveSelectionTo(0, 0);
    grid.moveActiveSelectionTo(1, 1, true);

    assert.equal(await grid.copySelection(), null);
    assert.equal(limits[0].reason, "cells");
    assert.equal(clipboard.write.mock.callCount(), 0);

    limits.length = 0;
    grid.maxCopyCells = 100;
    grid.maxCopyBytes = 5;
    assert.equal(await grid.copySelection(), null);
    assert.equal(limits[0].reason, "bytes");
    assert.equal(clipboard.write.mock.callCount(), 0);
  });

  it("yields during a large copy and writes a complete TSV only for a live source", async (t) => {
    const clipboard = { write: t.mock.fn() };
    const rows = Array.from({ length: 2500 }, (_, i) => ({ a: "α", b: i }));
    current = createGrid({ rows, windowRows: undefined, clipboard });
    const { grid } = current;
    grid.selectAll();
    const expected = rows.map(({ a, b }) => `${a}\t${b}`).join("\n");
    const completed = grid.copySelection();
    await nextTurn();
    assert.equal(clipboard.write.mock.callCount(), 0);
    assert.equal(await completed, expected);
    assert.deepEqual(clipboard.write.mock.calls[0].arguments, [expected]);

    const interrupted = grid.copySelection();
    await nextTurn();
    grid.setRows({ rows: [{ a: "new" }] });
    assert.equal(await interrupted, null);
    await nextTurn();
    assert.equal(clipboard.write.mock.callCount(), 1);
  });

  it("resolves unloaded cells before copying them", async (t) => {
    const clipboard = { write: t.mock.fn() };
    const resolver = t.mock.fn(({ columnIndex }) =>
      Promise.resolve(columnIndex === 0 ? "fetched-a" : "fetched-b"),
    );
    current = createGrid({
      windowRows: [{ a: ["loading"], b: ["loading"] }],
      totalRows: 1,
      clipboard,
      resolveCell: resolver,
    });
    const { grid } = current;
    grid.moveActiveSelectionTo(0, 0);
    grid.moveActiveSelectionTo(0, 1, true);

    assert.equal(await grid.copySelection(), "fetched-a\tfetched-b");
    assert.equal(resolver.mock.callCount(), 2);
  });

  for (const change of ["rows", "window", "pages", "columns", "destroy"]) {
    it(`retires a pending row copy and confirmation on ${change}`, async (t) => {
      const row = Promise.withResolvers();
      const onError = t.mock.fn();
      const onConfirm = t.mock.fn();
      const clipboard = { write: t.mock.fn() };
      current = createGrid({
        windowRows: [{ a: "old" }],
        baseRow: 12,
        clipboard,
        onConfirm,
        onError,
      });
      const { grid } = current;
      grid.moveActiveSelectionTo(0, 0);
      t.mock.method(grid, "rowAt", () => row.promise);
      const copy = grid.copySelection();
      const confirm = grid.confirmActiveCell();
      if (change === "rows") grid.setRows({ rows: [{ a: "new" }] });
      if (change === "window")
        grid.setWindow({ baseRow: 12, rows: [{ a: "new" }] });
      if (change === "pages")
        grid.setData({ rowCount: 1, fetchRows: () => [{ a: "new" }] });
      if (change === "columns") grid.setColumns([{ key: "b" }, { key: "a" }]);
      if (change === "destroy") grid.destroy();
      assert.deepEqual(
        await Promise.race([Promise.all([copy, confirm]), nextTurn("waiting")]),
        [null, undefined],
      );
      if (change === "pages" || change === "destroy")
        row.reject(new Error("stale row"));
      else row.resolve({ a: "old" });
      await nextTurn();
      assert.equal(clipboard.write.mock.callCount(), 0);
      assert.equal(onConfirm.mock.callCount(), 0);
      assert.equal(onError.mock.callCount(), 0);
    });
  }

  for (const change of ["replace", "destroy", "reject"]) {
    it(`never writes or requests more cells when the resolver outlives the source (${change})`, async (t) => {
      const reading = Promise.withResolvers();
      const cell = Promise.withResolvers();
      const resolveCell = t.mock.fn(() => {
        reading.resolve();
        return cell.promise;
      });
      const clipboard = { writeText: t.mock.fn() };
      const onError = t.mock.fn();
      current = createGrid({
        windowRows: [{ a: 1, b: 2 }],
        resolveCell,
        clipboard,
        onError,
      });
      const { grid } = current;
      grid.selectAll();
      const copy = grid.copySelection();
      await reading.promise;
      if (change === "destroy") grid.destroy();
      else grid.setWindow({ rows: [{ a: 3, b: 4 }] });
      if (change === "reject") cell.reject(new Error("old data"));
      else cell.resolve("stale");
      assert.equal(await copy, null);
      await nextTurn();
      assert.equal(resolveCell.mock.callCount(), 1);
      assert.equal(clipboard.writeText.mock.callCount(), 0);
      assert.equal(onError.mock.callCount(), 0);
    });
  }

  it("keeps a copy through column metadata, resize, tile publication and an appended page", async (t) => {
    const row = { a: 1, b: 2 };
    const first = Promise.withResolvers();
    const reading = Promise.withResolvers();
    const clipboard = { write: t.mock.fn() };
    current = createGrid({
      windowRows: [row],
      baseRow: 10,
      hasNext: true,
      clipboard,
      resolveCell({ columnIndex, absoluteRow, value }) {
        assert.equal(absoluteRow, 10);
        reading.resolve();
        return columnIndex === 0 ? first.promise : value;
      },
    });
    const { grid } = current;
    grid.selectAll();
    const copy = grid.copySelection();
    await reading.promise;
    grid.resize(300, 120);
    grid.setColumns([
      { key: "a", label: "renamed", width: 100 },
      { key: "b", formatCell: () => "other" },
    ]);
    grid.updateOptions({ busy: true, resolveCell: () => "other" });
    grid.setWindow({ rows: [row, { a: 3, b: 4 }], baseRow: 10, totalRows: 12 });
    first.resolve("fetched");
    assert.equal(await copy, "fetched\t2");
    assert.deepEqual(clipboard.write.mock.calls[0].arguments, ["fetched\t2"]);
  });

  it("discards a delayed offset page after reconfiguring even the same loader", async (t) => {
    const page = Promise.withResolvers();
    const requested = Promise.withResolvers();
    const clipboard = { write: t.mock.fn() };
    const onError = t.mock.fn();
    const onConfirm = t.mock.fn();
    let first = true;
    const fetchRows = ({ signal }) => {
      if (!first) return [{ a: "new" }];
      first = false;
      requested.resolve(signal);
      return page.promise;
    };
    current = createGrid({
      windowRows: undefined,
      rowCount: 1,
      fetchRows,
      clipboard,
      onConfirm,
      onError,
    });
    const { grid } = current;
    const signal = await requested.promise;
    grid.moveActiveSelectionTo(0, 0);
    const copy = grid.copySelection();
    const confirm = grid.confirmActiveCell();
    grid.setData({ rowCount: 1, fetchRows });
    assert.equal(signal.aborted, true);
    await grid.whenIdle();
    page.reject(new Error("late page"));
    assert.equal(await copy, null);
    await confirm;
    await nextTurn();
    assert.equal(onError.mock.callCount(), 0);
    assert.equal(onConfirm.mock.callCount(), 0);
    assert.equal(clipboard.write.mock.callCount(), 0);
    assert.equal(await grid.copySelection(), "new");
    await grid.confirmActiveCell();
    assert.equal(onConfirm.mock.calls[0].arguments[0].value, "new");
  });

  it("caps an explicit keyset window at three pages", () => {
    current = createGrid({ pageSize: 2 });
    assert.throws(
      () =>
        current.grid.setWindow({ rows: Array.from({ length: 7 }, () => []) }),
      RangeError,
    );
  });

  it("keeps the optional offset provider bounded to three pages", async () => {
    const pages = [];
    current = createGrid({
      rowCount: 100,
      windowRows: undefined,
      pageSize: 5,
      fetchRows: ({ offset, limit, pageIndex }) => {
        pages.push(pageIndex);
        return Array.from({ length: limit }, (_, index) => ({
          a: offset + index,
          b: pageIndex,
        }));
      },
      height: 60,
    });
    const { grid } = current;
    grid.resize(240, 60);
    await grid.whenIdle();
    assert.equal(grid.cache.size, MAX_CACHED_PAGES);
    assert.deepEqual(pages.slice(0, 3), [0, 1, 2]);

    grid.scrollElement.scrollTop = grid.physicalMaxScroll();
    grid.handleScroll();
    await grid.whenIdle();
    assert.equal(grid.cache.size, MAX_CACHED_PAGES);
    assert.ok(pages.includes(19));
  });

  it("keeps work bounded for ten million rows and one hundred columns", async () => {
    const requests = [];
    current = createGrid({
      columns: Array.from({ length: 100 }, (_, index) => ({
        key: index,
        label: `Column ${index + 1}`,
        width: 120,
      })),
      rowCount: 10_000_000,
      windowRows: undefined,
      pageSize: 256,
      width: 1920,
      height: 1080,
      fetchRows: ({ offset, limit }) => {
        requests.push({ offset, limit });
        return Array.from({ length: limit }, (_, row) =>
          Array.from(
            { length: 100 },
            (_, column) => `${offset + row}:${column}`,
          ),
        );
      },
    });
    const { grid, frames, context } = current;
    grid.resize(1920, 1080);
    grid.scrollElement.scrollTop = grid.physicalMaxScroll();
    grid.handleScroll();
    await grid.whenIdle();
    frames.flush();

    assert.equal(grid.element.children.length, 4);
    assert.ok(grid.cache.size <= MAX_CACHED_PAGES);
    assert.ok(requests.length <= MAX_CACHED_PAGES * 2);
    assert.equal(
      requests.some(({ offset }) => offset > 9_000_000),
      true,
    );
    assert.ok(grid.physicalHeight <= 10_000_000);
    assert.ok(context.calls.fillText.length < 2000);
  });

  it("exposes stable host geometry, measurement, and scroll facades", () => {
    current = createGrid({
      windowRows: Array.from({ length: 10 }, (_, index) => ({
        a: index,
        b: index + 1,
      })),
      totalRows: 10,
    });
    const { grid } = current;
    grid.element.getBoundingClientRect = () => ({
      left: 100,
      top: 50,
      right: 340,
      bottom: 150,
      width: 240,
      height: 100,
    });
    grid.setColumnWidths([160, 160]);

    const scrollStates = [];
    const subscription = grid.onDidScroll((state) =>
      scrollStates.push({ ...state }),
    );
    grid.setScrollState({ left: 50, logicalTop: 40 });

    assert.equal(scrollStates.length, 1);
    assert.partialDeepStrictEqual(grid.getScrollState(), {
      left: 50,
      logicalTop: 40,
    });
    assert.partialDeepStrictEqual(grid.getViewportRect(), {
      left: 144,
      top: 70,
      width: 196,
      height: 80,
      viewportX: 44,
      viewportY: 20,
    });
    assert.partialDeepStrictEqual(grid.getCellRect(3, 1), {
      left: 254,
      top: 90,
      width: 160,
      height: 20,
      viewportX: 154,
      viewportY: 40,
      row: 3,
      windowRow: 3,
      column: 1,
      visible: true,
    });
    assert.partialDeepStrictEqual(grid.getColumnRect(1), {
      left: 254,
      top: 50,
      height: 20,
    });
    assert.partialDeepStrictEqual(grid.getRowRect(3), {
      left: 100,
      top: 90,
      width: 44,
    });
    assert.equal(grid.getCellRect(-1, 0), null);
    assert.equal(grid.measureText("abc").width, 18);
    assert.deepEqual(grid.getFontMetrics(), {
      css: "12px monospace",
      size: 12,
      family: "monospace",
      lineHeight: 14,
    });

    subscription.dispose();
    grid.setScrollState({ left: 0, logicalTop: 0 });
    assert.equal(scrollStates.length, 1);
    grid.setRows({ rows: [], columns: grid.columns });
    assert.notEqual(grid.getColumnRect(0), null);
  });

  it("reports one handled navigation even when a boundary does not move or scroll", (t) => {
    current = createGrid({ windowRows: [{ a: 1, b: 2 }], totalRows: 1 });
    const { grid } = current;
    grid.moveActiveSelectionTo(0, 1);
    const navigation = t.mock.fn();
    const subscription = grid.onDidNavigate(navigation);
    const before = grid.getScrollState();
    grid.moveActiveSelection(1, 0);
    assert.equal(navigation.mock.callCount(), 1);
    assert.deepEqual(grid.getScrollState(), before);
    grid.navigate(0, -1);
    assert.equal(navigation.mock.callCount(), 2);
    grid.revealCell({ row: 0, column: 0 });
    assert.equal(navigation.mock.callCount(), 3);
    grid.selectCells([{ row: 0, column: 0 }]);
    assert.equal(navigation.mock.callCount(), 4);
    grid.selectAll();
    assert.equal(navigation.mock.callCount(), 5);
    subscription.dispose();
    grid.revealCell({ row: 0, column: 0 });
    assert.equal(navigation.mock.callCount(), 5);
  });

  it("reports repeated pending keyset navigation without waiting for another row window", (t) => {
    current = createGrid({
      windowRows: [{ a: 1, b: 2 }],
      totalRows: 2,
      hasNext: true,
      onNeedNext: () => undefined,
    });
    const { grid } = current;
    const navigation = t.mock.fn();
    grid.onDidNavigate(navigation);
    grid.moveActiveSelection(1, 0);
    grid.moveActiveSelection(1, 0);
    assert.equal(navigation.mock.callCount(), 2);
    assert.equal(grid.requestedNext, true);
  });

  it("does not report focus, drawing, resizing or restored state as navigation", (t) => {
    current = createGrid({ windowRows: [{ a: 1, b: 2 }], totalRows: 1 });
    const { grid, frames } = current;
    const navigation = t.mock.fn();
    grid.onDidNavigate(navigation);
    grid.focus();
    grid.resize(240, 100);
    grid.restoreState(grid.captureState());
    grid.setWindow({ rows: [{ a: 1, b: 2 }], baseRow: 0, totalRows: 1 });
    grid.scheduleDraw();
    frames.flush();
    assert.equal(navigation.mock.callCount(), 0);
    grid.destroy();
    assert.equal(grid.navigationCallbacks.size, 0);
    grid.navigate(1, 0);
    assert.equal(navigation.mock.callCount(), 0);
  });

  it("owns row metrics and column widths through explicit facade methods", () => {
    current = createGrid({
      windowRows: [
        { a: "one", b: "two" },
        { a: "three", b: "four" },
      ],
      totalRows: 2,
    });
    const { grid } = current;
    const metrics = new AxisMetrics({
      count: 2,
      defaultSize: 30,
      sizes: [31, 32],
    });

    assert.equal(grid.setRowMetrics(metrics), metrics);
    assert.equal(grid.rowMetrics, metrics);
    assert.equal(grid.rowSize(1), 32);
    assert.deepEqual(grid.setColumnWidths([91, null]), [91, 70]);
    assert.equal(grid.setColumnWidth(1, 20), true);
    assert.deepEqual(grid.getColumnWidths(), [91, 24]);
    assert.equal(grid.setColumnWidth(0, null), true);
    assert.deepEqual(grid.getColumnWidths(), [60, 24]);
    assert.deepEqual(grid.resetColumnWidths(), [60, 70]);
    assert.equal(grid.setRowHeaderWidth(55), 55);
    assert.equal(grid.setRowHeaderWidth(null), 44);
    assert.throws(() => grid.setRowMetrics({}), TypeError);
    assert.throws(() => grid.setColumnWidths("91,70"), TypeError);
  });

  it("can disable column resizing without disabling row resizing", () => {
    current = createGrid({
      windowRows: [{ a: "one", b: "two" }],
      totalRows: 1,
      resizableColumns: false,
      resizableRows: true,
    });
    const { grid } = current;

    assert.equal(grid.resizeHit(104, 10), null);
    assert.deepEqual(grid.resizeHit(10, 40), { row: 0 });
    assert.deepEqual(grid.setResizable({ columns: true }), {
      columns: true,
      rows: true,
    });
    assert.deepEqual(grid.resizeHit(104, 10), { column: 0 });
  });

  it("updates host callbacks and interaction options without replacing the bag", (t) => {
    current = createGrid({
      windowRows: [{ a: "one", b: "two" }],
      totalRows: 1,
    });
    const { grid } = current;
    const options = grid.options;
    const onSort = t.mock.fn();
    const onError = t.mock.fn();
    const clipboard = { write: t.mock.fn() };

    assert.equal(
      grid.updateOptions({
        ariaLabel: "Workbook cells",
        busy: true,
        clipboard,
        onError,
        onSort,
        resizableColumns: false,
      }),
      grid,
    );
    assert.equal(grid.options, options);
    assert.equal(grid.element.getAttribute("aria-label"), "Workbook cells");
    assert.equal(grid.element.getAttribute("aria-busy"), "true");
    assert.equal(grid.clipboard, clipboard);
    assert.equal(grid.requestSort(0, "ascending", "api"), true);
    assert.deepEqual(
      onSort.mock.calls.map((call) => call.arguments),
      [
        [
          grid.columns[0],
          0,
          {
            direction: "ascending",
            source: "api",
          },
        ],
      ],
    );
    assert.equal(grid.resizeHit(104, 10), null);
    const cacheError = new Error("updated callback");
    grid.cache.onDidError(cacheError, { pageIndex: 3 });
    assert.deepEqual(
      onError.mock.calls.map((call) => call.arguments),
      [[cacheError, { pageIndex: 3 }]],
    );
    assert.throws(() => grid.updateOptions(null), TypeError);
  });

  it("cancels scheduled work and observers on idempotent destroy", () => {
    current = createGrid();
    const { grid, commands, resizeWasDisconnected } = current;
    grid.scheduleDraw();
    assert.doesNotThrow(() => grid.destroy());
    assert.doesNotThrow(() => grid.destroy());
    assert.equal(commands.disposed, true);
    assert.equal(resizeWasDisconnected(), true);
    current = null;
  });
});
