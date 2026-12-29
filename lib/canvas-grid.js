const AxisMetrics = require("./axis-metrics");
const {
  CELL_PADDING_X,
  DEFAULT_PAGE_SIZE,
  MAX_CACHED_PAGES,
  MAX_COLUMN_WIDTH,
  MAX_COPY_BYTES,
  MAX_COPY_CELLS,
  MAX_FIT_CACHE,
  MAX_SCROLL_HEIGHT,
  MIN_COLUMN_WIDTH,
  MIN_RESIZED_COLUMN_WIDTH,
  SAMPLE_ROWS,
} = require("./constants");
const GridGeometry = require("./grid-geometry");
const installGridRenderer = require("./grid-renderer");
const {
  clamp,
  disposable,
  formatCell,
  lowerBound,
  normalizeColumns,
  normalizeInteger,
  normalizeNullableCount,
  rowValue,
  setHiddenAccessibleStyle,
  utf8ByteLength,
} = require("./grid-utils");
const PagedRowCache = require("./paged-row-cache");
const {
  clampCell,
  clampSelection,
  normalizeSelection,
  orientSelectionToActive,
  selectionFromHit,
} = require("./selection");
const { contextSortColumn, isSortDirection } = require("./sort");
const createThemeValueResolver = require("./theme-value-resolver");
const { fitText, widthUpTo } = require("./text-fit");

let nextGridId = 1;
const COPY_BATCH_CELLS = 4096;
const MAX_CACHED_TEXT_UNITS = 2048;
const DRAG_FRAME_MS = 1000 / 60;

// Computed colors serialize translucent RGB as rgba() and other color
// spaces with a slash. Leave unknown formats and layered backgrounds alone.
function solidBackground(style) {
  const color = style?.backgroundColor;
  return style?.backgroundImage === "none" &&
    /^(?:rgb|color|oklch|oklab|lch|lab)\([^/]+\)$/.test(color)
    ? color
    : null;
}

class CanvasGrid {
  constructor(options = {}) {
    this.options = options;
    this.columns = normalizeColumns(options.columns);
    this.pageSize = normalizeInteger(options.pageSize, DEFAULT_PAGE_SIZE, 1);
    const initialRows = options.windowRows ?? options.rows;
    this.memoryMode = options.windowRows == null && Array.isArray(options.rows);
    this.windowMode =
      this.memoryMode || options.rowCount == null || Array.isArray(initialRows);
    this.windowRows = Array.isArray(initialRows)
      ? options.copyRows === false
        ? initialRows
        : initialRows.slice()
      : [];
    if (
      !this.memoryMode &&
      this.windowRows.length > this.pageSize * MAX_CACHED_PAGES
    ) {
      throw new RangeError(
        `A CanvasGrid window may hold at most ${MAX_CACHED_PAGES} pages`,
      );
    }
    this.baseRow = this.memoryMode
      ? 0
      : this.windowMode
        ? normalizeInteger(options.baseRow, 0)
        : 0;
    this.totalRows = this.memoryMode
      ? this.windowRows.length
      : this.windowMode
        ? normalizeNullableCount(options.totalRows)
        : normalizeInteger(options.rowCount, 0);
    this.rowCount = this.windowMode ? this.windowRows.length : this.totalRows;
    this.hasPrevious = this.windowMode && Boolean(options.hasPrevious);
    this.hasNext = this.windowMode && Boolean(options.hasNext);
    this.readController = null;
    this.windowRevision = 0;
    this.resetWindowRequests();
    this.selections = [];
    this.selection = null;
    this.selectionMode = "cell";
    this.activeOverride = null;
    this.highlights = [];
    this.currentHighlight = null;
    this.highlightRow = null;
    this.focused = false;
    this.destroyed = false;
    this.columnWidthOverrides = new Map();
    this.textFitCache = new Map();
    this.autoColumnWidths = [];
    this.rowHeaderWidthOverride = null;
    this.resizeState = null;
    this.dragging = false;
    this.dragScrollHandle = null;
    this.lastDragPoint = null;
    this.framePending = false;
    this.frameHandle = null;
    this.drawRevision = 0;
    this.lastLogicalScrollTop = 0;
    this.scrollEndInset = 0;
    this.selectionCallbacks = new Set();
    this.scrollCallbacks = new Set();
    this.navigationCallbacks = new Set();
    this.navigationDepth = 0;
    this.disposables = [];
    this.requestFrame =
      options.requestAnimationFrame ||
      ((callback) => this.presentationWindow.requestAnimationFrame(callback));
    this.cancelFrame =
      options.cancelAnimationFrame ||
      ((handle) => this.presentationWindow.cancelAnimationFrame(handle));
    this.getStyle =
      options.getComputedStyle ||
      ((element) =>
        element.ownerDocument.defaultView.getComputedStyle(element));
    this.getDpr =
      options.getDevicePixelRatio ||
      (() => this.presentationWindow.devicePixelRatio || 1);
    this.clipboard =
      options.clipboard ||
      globalThis.lumine?.clipboard ||
      globalThis.navigator?.clipboard;
    this.maxCopyCells = Math.min(
      MAX_COPY_CELLS,
      normalizeInteger(options.maxCopyCells, MAX_COPY_CELLS, 1),
    );
    this.maxCopyBytes = Math.min(
      MAX_COPY_BYTES,
      normalizeInteger(options.maxCopyBytes, MAX_COPY_BYTES, 1),
    );
    this.columnOverscan = normalizeInteger(options.columnOverscan, 2);

    this.buildElement();
    this.presentationWindow = this.element.ownerDocument.defaultView;
    this.ctx = options.context;
    this.overlayCtx =
      options.overlayContext || this.overlayCanvas.getContext("2d");
    this.cache = new PagedRowCache({
      fetchRows: options.fetchRows,
      rowCount: this.rowCount,
      pageSize: this.pageSize,
      onDidChange: () => this.handleCacheChange(),
      onDidError: (error, page) => this.options.onError?.(error, page),
    });
    this.readTheme();
    const ownsRowMetrics = !(options.rowMetrics instanceof AxisMetrics);
    const rowMetrics =
      options.rowMetrics ||
      new AxisMetrics({
        count: this.rowCount,
        defaultSize: this.rowHeight,
        sizes: options.rowHeights,
      });
    this.geometry = new GridGeometry(this);
    this.setRowMetrics(rowMetrics, { owned: ownsRowMetrics });
    if (options.rowHeights) this.syncRowMetrics(options.rowHeights);
    this.computeLayout();
    this.bindEvents();
    this.bindCommands(
      options.commands === false
        ? null
        : options.commands || globalThis.lumine?.commands,
    );
    this.observeResize(options.resizeObserverFactory);
    if (options.observeTheme !== false) this.observeTheme();
    this.resize(options.width, options.height);
    this.updateAria();
  }

  buildElement() {
    const document = this.options.document ?? globalThis.document;
    this.element = document.createElement("div");
    this.element.className = this.options.className || "canvas-grid";
    this.element.tabIndex = 0;
    this.element.setAttribute("role", "grid");
    this.element.setAttribute(
      "aria-label",
      this.options.ariaLabel || "Data grid",
    );
    this.element.setAttribute("aria-multiselectable", "true");
    this.element.setAttribute(
      "aria-busy",
      this.options.busy ? "true" : "false",
    );
    Object.assign(this.element.style, {
      position: "relative",
      overflow: "hidden",
      minWidth: "0",
      minHeight: "0",
      outline: "none",
    });

    this.scrollElement = document.createElement("div");
    this.scrollElement.className = "canvas-grid-scroll";
    this.scrollElement.setAttribute("data-scrollbar", "auto");
    Object.assign(this.scrollElement.style, {
      position: "absolute",
      right: "0",
      bottom: "0",
      overflow: "auto",
      zIndex: "1",
    });

    this.sizer = document.createElement("div");
    this.sizer.className = "canvas-grid-sizer";
    this.sizer.setAttribute("aria-hidden", "true");
    Object.assign(this.sizer.style, {
      position: "absolute",
      top: "0",
      left: "0",
      pointerEvents: "none",
    });
    this.scrollElement.appendChild(this.sizer);

    this.viewport = document.createElement("div");
    this.viewport.className = "canvas-grid-viewport";
    this.viewport.setAttribute("aria-hidden", "true");
    Object.assign(this.viewport.style, {
      position: "absolute",
      top: "0",
      left: "0",
      display: "block",
      pointerEvents: "none",
      zIndex: "0",
    });

    this.canvas = document.createElement("canvas");
    this.canvas.className = "canvas-grid-canvas";
    this.canvas.setAttribute("aria-hidden", "true");
    Object.assign(this.canvas.style, {
      position: "absolute",
      top: "0",
      left: "0",
      display: "block",
    });

    this.overlayCanvas = document.createElement("canvas");
    this.overlayCanvas.className = "canvas-grid-overlay";
    this.overlayCanvas.setAttribute("aria-hidden", "true");
    Object.assign(this.overlayCanvas.style, {
      position: "absolute",
      top: "0",
      left: "0",
      display: "block",
    });
    this.viewport.append(this.canvas, this.overlayCanvas);

    const id = `canvas-grid-active-${nextGridId++}`;
    this.ariaRow = document.createElement("div");
    this.ariaRow.setAttribute("role", "row");
    setHiddenAccessibleStyle(this.ariaRow);
    this.ariaCell = document.createElement("div");
    this.ariaCell.id = id;
    this.ariaCell.setAttribute("role", "gridcell");
    this.ariaCell.setAttribute("aria-selected", "true");
    this.ariaRow.appendChild(this.ariaCell);
    this.element.setAttribute("aria-activedescendant", id);

    this.liveRegion = document.createElement("div");
    this.liveRegion.className = "canvas-grid-live";
    this.liveRegion.setAttribute("role", "status");
    this.liveRegion.setAttribute("aria-live", "polite");
    this.liveRegion.setAttribute("aria-atomic", "true");
    setHiddenAccessibleStyle(this.liveRegion);

    this.element.append(
      this.scrollElement,
      this.viewport,
      this.ariaRow,
      this.liveRegion,
    );
  }

  /** Rebind native resources after adopting this grid into another document. */
  bindDocument(document = this.element.ownerDocument) {
    if (this.destroyed) throw new Error("Cannot move a destroyed canvas grid");
    if (this.presentationWindow === document.defaultView) return;
    const scroll = this.getScrollState();
    this.handleWindowMouseUp();
    this.handleResizeUp();
    if (this.frameHandle != null) this.cancelFrame(this.frameHandle);
    this.drawRevision++;
    this.framePending = false;
    this.frameHandle = null;
    this.resizeObserver?.disconnect?.();
    if (this.element.ownerDocument !== document)
      document.adoptNode(this.element);
    this.presentationWindow = document.defaultView;
    this.focused = this.element.contains(document.activeElement);
    this.observeResize(this.options.resizeObserverFactory);
    this.readTheme();
    this.computeLayout();
    this.resize();
    this.setScrollState(scroll);
    this.flushDraw();
  }

  observeResize(factory) {
    const create =
      factory ||
      ((callback) => new this.presentationWindow.ResizeObserver(callback));
    if (typeof create !== "function") return;
    try {
      const observer = create(() => {
        if (this.destroyed || this.resizeObserver !== observer) return;
        // Resizing clears both backing stores after this frame's rAF. Finish
        // their pending paint before the browser presents the empty buffers.
        this.resize();
        this.flushDraw();
      });
      this.resizeObserver = observer;
      this.resizeObserver?.observe?.(this.element);
    } catch {
      this.resizeObserver = null;
    }
  }

  observeTheme() {
    const update = () => {
      if (this.destroyed || !this.element.isConnected) return;
      this.readTheme();
      this.computeLayout();
      this.resize();
      // Variable changes are already coalesced by core in a microtask. Paint
      // before a View Transition snapshots the new state; resize clears both
      // buffers, so waiting for the scheduled frame would capture a blank grid.
      this.flushDraw();
    };
    const variables = globalThis.lumine?.themes?.onDidChangeVariables?.(update);
    if (variables) this.disposables.push(variables);
  }

  bindEvents() {
    this.handlers = {
      scroll: () => {
        const painted = this.paintedScroll;
        this.paintedScroll = null;
        const current =
          painted &&
          painted.top === this.scrollElement.scrollTop &&
          painted.left === this.scrollElement.scrollLeft;
        this.handleScroll(current);
      },
      focus: () => {
        this.focused = true;
        this.scheduleDraw("overlay");
      },
      blur: () => {
        this.focused = false;
        this.handleWindowMouseUp();
        this.scheduleDraw("overlay");
      },
      mousedown: (event) => this.handleMouseDown(event),
      mousemove: (event) => this.handleMouseMove(event),
      dblclick: (event) => this.handleDoubleClick(event),
      contextmenu: (event) => {
        const hit = this.hit(event.clientX, event.clientY, false);
        this.contextTarget = hit;
        this.options.onContextMenu?.(hit, event);
      },
      keydown: (event) => this.handleKeyDown(event),
      contextlost: (event) => event.preventDefault(),
      contextrestored: () => {
        if (!this.options.context) this.ctx = this.baseContext();
        if (!this.options.overlayContext)
          this.overlayCtx = this.overlayCanvas.getContext("2d");
        this.textFitCache.clear();
        this.scheduleDraw();
      },
      windowMousemove: (event) => this.handleWindowMouseMove(event),
      windowMouseup: (event) => this.handleWindowMouseUp(event),
      dragWheel: (event) => {
        if (!event.ctrlKey && !event.metaKey && (event.deltaX || event.deltaY))
          this.cancelDragScroll();
      },
      resizeMousemove: (event) => this.handleResizeMove(event),
      resizeMouseup: (event) => this.handleResizeUp(event),
    };
    this.scrollElement.addEventListener("scroll", this.handlers.scroll);
    this.element.addEventListener("focus", this.handlers.focus);
    this.element.addEventListener("blur", this.handlers.blur);
    this.element.addEventListener("mousedown", this.handlers.mousedown);
    this.element.addEventListener("mousemove", this.handlers.mousemove);
    this.element.addEventListener("dblclick", this.handlers.dblclick);
    this.element.addEventListener("contextmenu", this.handlers.contextmenu);
    this.element.addEventListener("keydown", this.handlers.keydown);
    this.bindBaseCanvas();
    this.overlayCanvas.addEventListener(
      "contextlost",
      this.handlers.contextlost,
    );
    this.overlayCanvas.addEventListener(
      "contextrestored",
      this.handlers.contextrestored,
    );
  }

  bindCommands(commands) {
    if (!commands?.add) return;
    const prefix = this.options.commandPrefix || "canvas-grid";
    const command = (callback) => (event) => {
      event?.stopImmediatePropagation?.();
      event?.stopPropagation?.();
      event?.preventDefault?.();
      callback();
    };
    const move = (row, column, extend = false) =>
      command(() => this.moveActiveSelection(row, column, extend));
    const moveTo = (row, column, extend = false) =>
      command(() => this.moveActiveSelectionTo(row, column, extend));
    const page = (direction, extend = false) =>
      command(() =>
        this.moveActiveSelection(direction * this.pageRowCount(), 0, extend),
      );
    const described = (description, callback) => ({
      description,
      didDispatch: callback,
    });
    const map = {
      "core:move-up": command(() => this.navigate(-1, 0)),
      "core:move-down": command(() => this.navigate(1, 0)),
      "core:move-left": command(() => this.navigate(0, -1)),
      "core:move-right": command(() => this.navigate(0, 1)),
      "core:select-up": move(-1, 0, true),
      "core:select-down": move(1, 0, true),
      "core:select-left": move(0, -1, true),
      "core:select-right": move(0, 1, true),
      "core:move-to-top": moveTo(0, 0),
      "core:move-to-bottom": command(() => this.moveToEnd(false)),
      "core:select-to-top": moveTo(0, 0, true),
      "core:select-to-bottom": command(() => this.moveToEnd(true)),
      "core:confirm": command(() => this.confirmActiveCell()),
      [`${prefix}:grid-page-up`]: described(
        "Move a screenful up through the result.",
        page(-1),
      ),
      [`${prefix}:grid-page-down`]: described(
        "Move a screenful down through the result.",
        page(1),
      ),
      [`${prefix}:grid-select-page-up`]: described(
        "Extend the selection a screenful up.",
        page(-1, true),
      ),
      [`${prefix}:grid-select-page-down`]: described(
        "Extend the selection a screenful down.",
        page(1, true),
      ),
      [`${prefix}:grid-move-to-row-start`]: described(
        "Move to the first cell of the row.",
        moveTo(null, 0),
      ),
      [`${prefix}:grid-move-to-row-end`]: described(
        "Move to the last cell of the row.",
        command(() =>
          this.moveActiveSelectionTo(null, this.columns.length - 1),
        ),
      ),
      [`${prefix}:grid-select-to-row-start`]: described(
        "Extend the selection to the first cell of the row.",
        moveTo(null, 0, true),
      ),
      [`${prefix}:grid-select-to-row-end`]: described(
        "Extend the selection to the last cell of the row.",
        command(() =>
          this.moveActiveSelectionTo(null, this.columns.length - 1, true),
        ),
      ),
      [`${prefix}:grid-select-row`]: described(
        "Select the current row.",
        command(() => this.selectActiveRow()),
      ),
      [`${prefix}:grid-select-column`]: described(
        "Select the current column.",
        command(() => this.selectActiveColumn()),
      ),
      [`${prefix}:grid-sort-ascending`]: described(
        "Sort the current column in ascending order.",
        command(() => this.requestContextSort("ascending", "command")),
      ),
      [`${prefix}:grid-sort-descending`]: described(
        "Sort the current column in descending order.",
        command(() => this.requestContextSort("descending", "command")),
      ),
      [`${prefix}:grid-clear-sort`]: described(
        "Clear the current sort order.",
        command(() => this.requestContextSort("clear", "command")),
      ),
    };
    this.commandDisposable = commands.add(this.element, map);
  }

  updateOptions(patch = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new TypeError("CanvasGrid options patch must be an object");
    }
    Object.assign(this.options, patch);
    if (Object.hasOwn(patch, "ariaLabel")) {
      this.element.setAttribute("aria-label", patch.ariaLabel || "Data grid");
    }
    if (Object.hasOwn(patch, "busy")) this.setBusy(patch.busy);
    if (Object.hasOwn(patch, "clipboard")) {
      this.clipboard =
        patch.clipboard ||
        globalThis.lumine?.clipboard ||
        globalThis.navigator?.clipboard;
    }
    if (Object.hasOwn(patch, "maxCopyCells")) {
      this.maxCopyCells = Math.min(
        MAX_COPY_CELLS,
        normalizeInteger(patch.maxCopyCells, MAX_COPY_CELLS, 1),
      );
    }
    if (Object.hasOwn(patch, "maxCopyBytes")) {
      this.maxCopyBytes = Math.min(
        MAX_COPY_BYTES,
        normalizeInteger(patch.maxCopyBytes, MAX_COPY_BYTES, 1),
      );
    }
    if (Object.hasOwn(patch, "columnOverscan")) {
      this.columnOverscan = normalizeInteger(patch.columnOverscan, 2);
      this.lastVisibleColumnsKey = null;
      this.notifyVisibleColumns();
    }
    this.updateAria();
    this.scheduleDraw();
    return this;
  }

  setResizable({ columns, rows } = {}) {
    if (columns != null) this.options.resizableColumns = Boolean(columns);
    if (rows != null) this.options.resizableRows = Boolean(rows);
    if (this.resizeState) this.handleResizeUp();
    return {
      columns: this.options.resizableColumns !== false,
      rows: Boolean(this.options.resizableRows),
    };
  }

  bindBaseCanvas() {
    this.canvas.addEventListener("contextlost", this.handlers.contextlost);
    this.canvas.addEventListener(
      "contextrestored",
      this.handlers.contextrestored,
    );
  }

  unbindBaseCanvas() {
    this.canvas.removeEventListener("contextlost", this.handlers.contextlost);
    this.canvas.removeEventListener(
      "contextrestored",
      this.handlers.contextrestored,
    );
  }

  baseContext() {
    return this.canvas.getContext("2d", { alpha: !this.opaqueBackground });
  }

  updateBaseCanvas(style) {
    if (this.options.context) return;
    const background = solidBackground(style);
    const changeAlpha = Boolean(background) !== Boolean(this.opaqueBackground);
    this.opaqueBackground = background;
    // An opaque surface lets Chromium use LCD text. Alpha is immutable on
    // an existing context, so replace only the base when opacity changes.
    if (this.ctx && changeAlpha) {
      const next = this.canvas.cloneNode(false);
      this.unbindBaseCanvas();
      this.canvas.replaceWith(next);
      this.canvas = next;
      this.bindBaseCanvas();
    }
    if (!this.ctx || changeAlpha) this.ctx = this.baseContext();
  }

  readTheme() {
    const previousFont = this.font;
    const style = this.getStyle(this.element);
    this.updateBaseCanvas(style);
    const value = (name, fallback) =>
      style?.getPropertyValue?.(name)?.trim() || fallback;
    const gridValue = (name, fallback) =>
      value(`--canvas-grid-${name}`, value(`--data-grid-${name}`, fallback));
    this.fontSize = Number.parseFloat(style?.fontSize) || 12;
    this.fontFamily = style?.fontFamily || "monospace";
    this.font = `${this.fontSize}px ${this.fontFamily}`;
    if (previousFont && previousFont !== this.font) {
      this.autoColumnWidths = [];
      this.textFitCache.clear();
    }
    const resolver = createThemeValueResolver(this.element, this.fontSize);
    const gridColor = (name, fallback) =>
      resolver.color(gridValue(name, fallback), fallback);
    try {
      this.rowHeight = resolver.pixels(gridValue("row-height", ""), 24);
      this.headerHeight = resolver.pixels(gridValue("header-height", ""), 24);
      this.colorText = gridColor(
        "text-color",
        value("--text-color", style?.color || "#ccc"),
      );
      this.colorMuted = gridColor(
        "muted-color",
        value("--text-color-subtle", this.colorText),
      );
      this.colorNull = gridColor("null-color", this.colorMuted);
      this.colorBorder = gridColor(
        "border-color",
        value("--base-border-color", "rgba(128,128,128,0.35)"),
      );
      this.scrollElement.style.borderTop = `1px solid ${this.colorBorder}`;
      this.scrollElement.style.borderLeft = `1px solid ${this.colorBorder}`;
      this.colorHeader = gridColor(
        "header-color",
        value("--background-color-highlight", "#2a2a2a"),
      );
      this.colorAccent = gridColor(
        "accent-color",
        value("--accent-indicator-color", "#4b9cff"),
      );
      this.colorHighlight = gridColor("highlight-color", this.colorAccent);
      this.colorCurrentHighlight = gridColor(
        "current-highlight-color",
        this.colorAccent,
      );
    } finally {
      resolver.destroy();
    }
    if (this.ownsRowMetrics) this.rowMetrics?.setDefaultSize(this.rowHeight);
  }

  valueText(row, column, rowIndex, resolvedValue) {
    const value = arguments.length >= 4 ? resolvedValue : rowValue(row, column);
    if (column.formatCell)
      return String(column.formatCell(value, row, rowIndex));
    return formatCell(value);
  }

  syncRowMetrics(sizes = this.options.rowHeights) {
    if (!this.rowMetrics) return;
    if (this.rowMetrics.count !== this.rowCount || sizes) {
      this.rowMetrics.setItems(
        this.rowCount,
        sizes || this.rowMetrics.toArray(),
      );
    }
  }

  setRowMetrics(metrics, { owned = false } = {}) {
    if (!(metrics instanceof AxisMetrics)) {
      throw new TypeError("CanvasGrid row metrics must be an AxisMetrics");
    }
    this.rowMetrics = metrics;
    this.ownsRowMetrics = Boolean(owned);
    if (this.ownsRowMetrics && this.rowHeight != null) {
      this.rowMetrics.setDefaultSize(this.rowHeight);
    }
    if (this.rowMetrics.count !== this.rowCount) {
      this.rowMetrics.setItems(this.rowCount, this.rowMetrics.toArray());
    }
    if (this.columnWidths) this.applyColumnWidths();
    return this.rowMetrics;
  }

  rowOffset(row) {
    return this.rowMetrics.offsetAt(row);
  }

  rowSize(row) {
    return this.rowMetrics.sizeAt(row);
  }

  setRowSize(row, size) {
    const changed = this.rowMetrics.setSize(row, size);
    if (changed) {
      this.applyColumnWidths();
      this.options.onRowResize?.({
        row: this.absoluteRow(row),
        windowRow: row,
        height: this.rowSize(row),
      });
    }
    return changed;
  }

  getColumnWidths() {
    return (this.columnWidths || []).slice();
  }

  setColumnWidth(column, width) {
    if (
      !Number.isInteger(column) ||
      column < 0 ||
      column >= this.columns.length
    )
      return false;
    if (width == null) {
      this.columnWidthOverrides.delete(column);
      this.autoColumnWidths[column] = 0;
      this.computeLayout();
    } else {
      const value = Number(width);
      if (!Number.isFinite(value))
        throw new TypeError("CanvasGrid column width must be a finite number");
      const normalized = Math.max(MIN_RESIZED_COLUMN_WIDTH, value);
      this.columnWidthOverrides.set(column, normalized);
      if (this.columnWidths) {
        this.columnWidths[column] = normalized;
        this.applyColumnWidths();
      } else this.computeLayout();
    }
    return true;
  }

  setColumnWidths(widths = []) {
    if (!Array.isArray(widths)) {
      throw new TypeError("CanvasGrid column widths must be an array");
    }
    const normalized = widths.slice(0, this.columns.length).map((width) => {
      if (width == null) return null;
      const value = Number(width);
      if (!Number.isFinite(value)) {
        throw new TypeError("CanvasGrid column widths must be finite numbers");
      }
      return Math.max(MIN_RESIZED_COLUMN_WIDTH, value);
    });
    this.columnWidthOverrides.clear();
    for (let column = 0; column < normalized.length; column++) {
      const width = normalized[column];
      if (width == null) continue;
      this.columnWidthOverrides.set(column, width);
    }
    this.autoColumnWidths = [];
    this.computeLayout();
    return this.getColumnWidths();
  }

  resetColumnWidths() {
    this.clearColumnWidthState();
    this.computeLayout();
    return this.getColumnWidths();
  }

  setRowHeaderWidth(width = null) {
    if (width == null) {
      this.rowHeaderWidthOverride = null;
      this.computeLayout();
    } else {
      const value = Number(width);
      if (!Number.isFinite(value)) {
        throw new TypeError(
          "CanvasGrid row header width must be a finite number",
        );
      }
      this.rowHeaderWidthOverride = Math.max(MIN_RESIZED_COLUMN_WIDTH, value);
      this.rowHeaderWidth = this.rowHeaderWidthOverride;
      if (this.columnWidths) this.applyColumnWidths();
      else this.computeLayout();
    }
    return this.rowHeaderWidth;
  }

  measureText(text) {
    if (!this.ctx) return { width: 0 };
    this.ctx.font = this.font;
    return this.ctx.measureText(String(text));
  }

  getFontMetrics() {
    return {
      css: this.font,
      size: this.fontSize,
      family: this.fontFamily,
      lineHeight: this.fontSize + 2,
    };
  }

  computeLayout() {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.font = this.font;
    const largestRow =
      this.totalRows ??
      (this.windowMode ? this.baseRow + this.rowCount : this.rowCount);
    const rowDigits = Math.max(1, String(Math.max(1, largestRow)).length);
    const measuredRowHeader =
      ctx.measureText("9".repeat(rowDigits)).width + CELL_PADDING_X * 2;
    this.rowHeaderWidth =
      this.rowHeaderWidthOverride ?? Math.max(44, Math.ceil(measuredRowHeader));
    const sample = this.windowMode
      ? this.windowRows.slice(0, SAMPLE_ROWS)
      : this.cache?.loadedRows(SAMPLE_ROWS) || [];
    this.columnWidths = this.columns.map((column, columnIndex) => {
      const override = this.columnWidthOverrides.get(columnIndex);
      if (override != null) return override;
      if (column.width != null) return column.width;
      if (this.autoColumnWidths[columnIndex] === MAX_COLUMN_WIDTH)
        return MAX_COLUMN_WIDTH;
      const limit = MAX_COLUMN_WIDTH - CELL_PADDING_X * 2;
      let width = widthUpTo(ctx, column.label, limit);
      for (let rowIndex = 0; rowIndex < sample.length; rowIndex++) {
        if (width >= limit) break;
        width = Math.max(
          width,
          widthUpTo(
            ctx,
            this.valueText(sample[rowIndex], column, rowIndex),
            limit,
          ),
        );
      }
      const measured = clamp(
        Math.ceil(width) + CELL_PADDING_X * 2,
        MIN_COLUMN_WIDTH,
        MAX_COLUMN_WIDTH,
      );
      this.autoColumnWidths[columnIndex] = Math.max(
        this.autoColumnWidths[columnIndex] || 0,
        measured,
      );
      return this.autoColumnWidths[columnIndex];
    });
    this.applyColumnWidths();
  }

  applyColumnWidths() {
    this.columnStarts = [this.rowHeaderWidth];
    let x = this.rowHeaderWidth;
    for (const width of this.columnWidths || []) {
      x += width;
      this.columnStarts.push(x);
    }
    this.totalWidth = x;
    this.logicalHeight = this.headerHeight + this.rowMetrics.totalSize;
    this.physicalHeight = Math.min(this.logicalHeight, MAX_SCROLL_HEIGHT);
    this.scrollElement.style.left = `${this.rowHeaderWidth}px`;
    this.scrollElement.style.top = `${this.headerHeight}px`;
    this.sizer.style.width = `${Math.max(1, this.totalWidth - this.rowHeaderWidth)}px`;
    this.sizer.style.height = `${Math.max(1, this.physicalHeight - this.headerHeight + this.scrollEndInset)}px`;
    this.lastVisibleColumnsKey = null;
    this.notifyVisibleColumns();
    this.scheduleDraw();
  }

  replaceColumns(columns) {
    const normalized = normalizeColumns(columns);
    const keysChanged =
      normalized.length !== this.columns.length ||
      normalized.some(
        (column, index) => column.key !== this.columns[index].key,
      );
    const shapeChanged =
      keysChanged ||
      normalized.some(
        (column, index) => column.label !== this.columns[index].label,
      );
    if (keysChanged) this.retireSource();
    this.columns = normalized;
    if (shapeChanged) this.clearColumnWidthState();
    return shapeChanged;
  }

  clearColumnWidthState() {
    this.columnWidthOverrides.clear();
    this.autoColumnWidths = [];
  }

  reconcileSelection(reset = false) {
    if (reset || !this.rowCount || !this.columns.length) {
      this.clearSelection(false);
      return;
    }
    if (!this.selection) return;
    this.selections = this.selections.map((selection) =>
      this.clampSelection(selection),
    );
    this.selection = this.selections.at(-1) || null;
  }

  retireSource({ keepDrag = false } = {}) {
    if (!keepDrag) this.handleWindowMouseUp();
    if (this.resizeState) this.handleResizeUp(null, false);
    this.readController?.abort();
    this.readController = null;
    this.resetWindowRequests();
  }

  resetWindowRequests() {
    this.windowRevision++;
    this.pendingNavigation = null;
    this.requestedPrevious = false;
    this.requestedNext = false;
    this.requestedEnd = false;
  }

  // A resolver can outlive its table or ignore cancellation. Race once per
  // action, not once per cell, and recheck ownership at every continuation.
  readSource(read, cancelled) {
    if (this.destroyed) return Promise.resolve(cancelled);
    const { signal } = (this.readController ??= new AbortController());
    const stop = Promise.withResolvers();
    const abort = () => stop.resolve(cancelled);
    signal.addEventListener("abort", abort, { once: true });
    return Promise.race([read(signal), stop.promise]).finally(() =>
      signal.removeEventListener("abort", abort),
    );
  }

  setData({
    columns = this.columns,
    rowCount = this.rowCount,
    fetchRows = this.cache.fetchRows,
    pageSize = this.pageSize,
  } = {}) {
    this.retireSource();
    this.memoryMode = false;
    this.windowMode = false;
    this.windowRows = [];
    this.baseRow = 0;
    this.hasPrevious = false;
    this.hasNext = false;
    const shapeChanged = this.replaceColumns(columns);
    this.rowCount = normalizeInteger(rowCount, 0);
    this.totalRows = this.rowCount;
    this.syncRowMetrics();
    this.pageSize = normalizeInteger(pageSize, DEFAULT_PAGE_SIZE, 1);
    if (!shapeChanged && (this.rowCount === 0 || this.columns.length === 0)) {
      this.clearColumnWidthState();
    }
    this.reconcileSelection(shapeChanged);
    const generation = this.cache.generation;
    this.cache.configure({
      fetchRows,
      rowCount: this.rowCount,
      pageSize: this.pageSize,
    });
    if (generation === this.cache.generation) this.cache.clear();
    this.computeLayout();
    this.updateAria();
    this.requestVisiblePages();
  }

  setRows({ columns = this.columns, rows = [], rowHeights } = {}) {
    if (!Array.isArray(rows))
      throw new TypeError("CanvasGrid rows must be an array");
    this.retireSource();
    this.memoryMode = true;
    this.windowMode = true;
    this.windowRows = this.options.copyRows === false ? rows : rows.slice();
    this.baseRow = 0;
    this.totalRows = rows.length;
    this.rowCount = rows.length;
    this.hasPrevious = false;
    this.hasNext = false;
    this.cache.clear();
    const shapeChanged = this.replaceColumns(columns);
    this.syncRowMetrics(rowHeights);
    this.reconcileSelection(shapeChanged);
    this.computeLayout();
    this.updateAria();
    this.scheduleDraw();
  }

  setColumns(columns) {
    const shapeChanged = this.replaceColumns(columns);
    this.reconcileSelection(shapeChanged);
    this.computeLayout();
    this.updateAria();
  }

  /** Replace the keyset-backed logical window. `rows` is capped at three pages. */
  setWindow({
    baseRow = this.baseRow,
    rows = [],
    hasPrevious = false,
    hasNext = false,
    totalRows = this.totalRows,
    columns,
  } = {}) {
    if (!Array.isArray(rows))
      throw new TypeError("CanvasGrid window rows must be an array");
    if (rows.length > this.pageSize * MAX_CACHED_PAGES) {
      throw new RangeError(
        `A CanvasGrid window may hold at most ${MAX_CACHED_PAGES} pages`,
      );
    }
    const oldBaseRow = this.baseRow;
    const oldActive = this.selection ? this.activeCell() : null;
    const oldActiveRow = oldActive ? oldBaseRow + oldActive.row : null;
    let oldSelections = this.selections.map((selection) => ({
      r0: oldBaseRow + selection.r0,
      c0: selection.c0,
      r1: oldBaseRow + selection.r1,
      c1: selection.c1,
    }));
    const oldSelectionMode = this.selectionMode;
    const shapeChanged = columns ? this.replaceColumns(columns) : false;
    const pending = this.pendingNavigation;
    if (shapeChanged) oldSelections = [];
    // A tile publication or an appended page can retain the original rows
    // at exactly the same coordinates. A replacement or rebase cannot.
    const nextBase = normalizeInteger(baseRow, 0);
    const sameRange =
      oldBaseRow === nextBase && rows.length === this.windowRows.length;
    const sameRows =
      this.windowMode &&
      !this.memoryMode &&
      oldBaseRow === nextBase &&
      rows.length >= this.windowRows.length &&
      this.windowRows.every((row, index) => row === rows[index]);
    if (!sameRows) {
      // A prepended page can move the selection's anchor within this window.
      // A replacement data set must not inherit the previous pointer gesture.
      const anchor = this.selection?.r0;
      const nextAnchor = oldBaseRow + anchor - nextBase;
      const keepDrag =
        this.dragging &&
        anchor != null &&
        !shapeChanged &&
        nextAnchor >= 0 &&
        nextAnchor < rows.length &&
        this.windowRows[anchor] === rows[nextAnchor];
      this.retireSource({ keepDrag });
    }
    this.memoryMode = false;
    this.windowMode = true;
    this.cache.clear();
    this.baseRow = nextBase;
    this.windowRows = rows.slice();
    this.rowCount = this.windowRows.length;
    this.totalRows = normalizeNullableCount(totalRows);
    this.syncRowMetrics();
    this.hasPrevious = Boolean(hasPrevious);
    this.hasNext = Boolean(hasNext);
    let requestedRow;
    if (pending?.end) {
      requestedRow =
        this.totalRows != null
          ? this.totalRows - 1
          : this.hasNext
            ? null
            : this.baseRow + this.rowCount - 1;
    } else {
      requestedRow = pending?.absoluteRow ?? oldActiveRow;
    }
    const targetInWindow =
      requestedRow != null &&
      requestedRow >= this.baseRow &&
      requestedRow < this.baseRow + this.rowCount;
    const waitingForTarget =
      Boolean(pending) &&
      !(sameRange && !sameRows) &&
      !targetInWindow &&
      ((pending.direction < 0 &&
        requestedRow < this.baseRow &&
        this.hasPrevious) ||
        (pending.direction > 0 &&
          requestedRow >= this.baseRow + this.rowCount &&
          this.hasNext) ||
        (pending.end && this.hasNext));
    // Keep an absolute keyboard destination across an intermediate host
    // window. Its previous loader no longer owns the new request flags.
    const sameScrollEdges =
      !pending &&
      sameRange &&
      (!this.requestedPrevious || this.hasPrevious) &&
      (!this.requestedNext || this.hasNext);
    if (!waitingForTarget && !sameScrollEdges) this.resetWindowRequests();
    this.pendingNavigation = waitingForTarget ? pending : null;

    if (this.rowCount === 0 || this.columns.length === 0) {
      this.ariaCell.setAttribute("role", "gridcell");
      this.ariaCell.setAttribute("aria-selected", "false");
      this.clearSelection(false);
    } else if (!pending && targetInWindow && oldSelections.length) {
      this.setSelections(
        oldSelections.map((selection) => ({
          ...selection,
          r0: selection.r0 - this.baseRow,
          r1: selection.r1 - this.baseRow,
        })),
        {
          row: oldActiveRow - this.baseRow,
          column: oldActive.column,
        },
        { mode: oldSelectionMode },
      );
    } else if (requestedRow != null || waitingForTarget) {
      let localRow = requestedRow == null ? -1 : requestedRow - this.baseRow;
      if (localRow < 0 || localRow >= this.rowCount) {
        const oldLocal =
          oldActiveRow == null ? -1 : oldActiveRow - this.baseRow;
        localRow =
          oldLocal >= 0 && oldLocal < this.rowCount
            ? oldLocal
            : pending?.direction < 0
              ? 0
              : this.rowCount - 1;
      }
      const column = clamp(
        pending?.column ?? this.activeCell().column,
        0,
        this.columns.length - 1,
      );
      this.startSelection(
        { zone: "body", row: localRow, column },
        false,
        false,
      );
      this.scrollCellIntoView(localRow, column);
    }
    this.computeLayout();
    this.updateAria();
    this.scheduleDraw();
  }

  refresh() {
    if (this.windowMode) {
      this.options.onRefreshWindow?.({
        baseRow: this.baseRow,
        rows: this.windowRows.slice(),
        hasPrevious: this.hasPrevious,
        hasNext: this.hasNext,
      });
      return;
    }
    this.retireSource();
    this.cache.clear();
    this.requestVisiblePages();
  }

  handleCacheChange() {
    if (this.destroyed) return;
    this.element.setAttribute(
      "aria-busy",
      this.cache.loading ? "true" : "false",
    );
    this.computeLayout();
    this.updateAria();
    this.scheduleDraw();
  }

  resize(width, height) {
    if (this.destroyed) return;
    const nextWidth = normalizeInteger(width, this.element.clientWidth);
    const nextHeight = normalizeInteger(height, this.element.clientHeight);
    if (nextWidth <= 0 || nextHeight <= 0) {
      this.handleWindowMouseUp();
      if (this.resizeState) this.handleResizeUp();
      return;
    }
    if (!this.ctx || !this.overlayCtx) return;
    if (!this.themeReadAttached && this.element.isConnected) {
      this.themeReadAttached = true;
      this.readTheme();
      this.computeLayout();
    }
    this.viewWidth = nextWidth;
    this.viewHeight = nextHeight;
    this.dpr = Math.max(1, Number(this.getDpr()) || 1);
    // Assigning even the same canvas extent clears its backing store.
    const pixelWidth = Math.round(nextWidth * this.dpr);
    const pixelHeight = Math.round(nextHeight * this.dpr);
    for (const canvas of [this.canvas, this.overlayCanvas]) {
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      canvas.style.width = `${nextWidth}px`;
      canvas.style.height = `${nextHeight}px`;
    }
    this.viewport.style.width = `${nextWidth}px`;
    this.viewport.style.height = `${nextHeight}px`;
    this.requestVisiblePages();
    this.notifyVisibleColumns();
    this.scheduleDraw();
  }

  bodyViewportWidth() {
    return this.geometry.bodyViewportWidth();
  }

  bodyViewportHeight() {
    return this.geometry.bodyViewportHeight();
  }

  safeBodyViewportHeight() {
    return this.geometry.safeBodyViewportHeight();
  }

  // The host supplies the portion covered by an overlay rail. The absolute
  // sizer owns the physical tail; ordinary parent padding cannot extend it.
  setScrollEndInset(value = 0) {
    if (this.destroyed) return false;
    const requested = Number(value);
    const next = Number.isFinite(requested) ? Math.max(0, requested) : 0;
    if (next === this.scrollEndInset) return false;
    const top = this.logicalScrollTop();
    const maximum = this.logicalMaxScroll();
    const wasAtEnd = maximum > 0 && top >= maximum - 1;
    this.scrollEndInset = next;
    this.sizer.style.height = `${Math.max(1, this.physicalHeight - this.headerHeight + next)}px`;
    this.geometry.setScrollState({
      logicalTop: wasAtEnd ? this.logicalMaxScroll() : top,
    });
    this.handleScroll();
    return true;
  }

  logicalMaxScroll() {
    return this.geometry.logicalMaxScroll();
  }

  physicalMaxScroll() {
    return this.geometry.physicalMaxScroll();
  }

  logicalScrollTop() {
    return this.geometry.logicalScrollTop();
  }

  physicalScrollTop(logicalTop) {
    return this.geometry.physicalScrollTop(logicalTop);
  }

  getScrollState() {
    return this.geometry.scrollState();
  }

  setScrollState(state) {
    const previousLeft = this.scrollElement.scrollLeft;
    const previousTop = this.scrollElement.scrollTop;
    const result = this.geometry.setScrollState(state);
    if (
      previousLeft !== this.scrollElement.scrollLeft ||
      previousTop !== this.scrollElement.scrollTop
    ) {
      this.handleScroll();
    }
    return result;
  }

  getViewportRect() {
    return this.geometry.viewportRect();
  }

  getCellRect(row, column) {
    return this.geometry.cellRect(row, column);
  }

  getColumnRect(column) {
    return this.geometry.columnRect(column);
  }

  getRowRect(row) {
    return this.geometry.rowRect(row);
  }

  visibleRange() {
    return this.geometry.visibleRows();
  }

  desiredPages() {
    if (this.windowMode) return [];
    const { firstRow, lastRow } = this.visibleRange();
    if (lastRow < firstRow || this.rowCount === 0) return [];
    const firstPage = Math.floor(firstRow / this.pageSize);
    const lastPage = Math.floor(lastRow / this.pageSize);
    const pages = [];
    for (
      let page = firstPage;
      page <= lastPage && pages.length < MAX_CACHED_PAGES;
      page++
    )
      pages.push(page);
    const direction =
      this.logicalScrollTop() >= this.lastLogicalScrollTop ? 1 : -1;
    for (let distance = 1; pages.length < MAX_CACHED_PAGES; distance++) {
      const after = lastPage + distance;
      const before = firstPage - distance;
      const page = direction >= 0 ? after : before;
      const fallback = direction >= 0 ? before : after;
      const maxPage = Math.floor((this.rowCount - 1) / this.pageSize);
      if (page >= 0 && page <= maxPage && !pages.includes(page))
        pages.push(page);
      else if (
        fallback >= 0 &&
        fallback <= maxPage &&
        !pages.includes(fallback)
      )
        pages.push(fallback);
      else break;
    }
    return pages;
  }

  requestVisiblePages() {
    if (this.windowMode) return Promise.resolve([]);
    if (!this.cache || !this.viewHeight) return Promise.resolve([]);
    const pages = this.desiredPages();
    this.lastLogicalScrollTop = this.logicalScrollTop();
    return this.cache.retainPages(pages);
  }

  whenIdle() {
    return this.windowMode ? Promise.resolve([]) : this.cache.whenIdle();
  }

  // A host can publish a wheel offset in its own animation frame. Move
  // floating editors with those pixels. The following native notification
  // drives fetching without publishing or painting that offset twice.
  paintScrollFrame() {
    if (this.dragging) this.updateDragSelection(this.lastDragPoint);
    if (this.destroyed) return;
    this.draw();
    this.paintedScroll = {
      top: this.scrollElement.scrollTop,
      left: this.scrollElement.scrollLeft,
    };
    this.notifyScroll();
  }

  handleScroll(alreadyPainted = false) {
    if (this.dragging && !alreadyPainted)
      this.updateDragSelection(this.lastDragPoint);
    if (this.destroyed) return;
    if (this.windowMode) this.maybeRequestWindow();
    else this.requestVisiblePages();
    this.notifyVisibleColumns();
    if (alreadyPainted || this.destroyed) return;
    this.scheduleDraw();
    this.notifyScroll();
  }

  notifyScroll() {
    if (!this.scrollCallbacks.size && !this.options.onScroll) return;
    const state = this.getScrollState();
    for (const callback of this.scrollCallbacks) callback(state);
    if (!this.destroyed) this.options.onScroll?.(state);
  }

  onDidScroll(callback) {
    if (typeof callback !== "function") {
      throw new TypeError("CanvasGrid scroll callback must be a function");
    }
    this.scrollCallbacks.add(callback);
    return disposable(() => this.scrollCallbacks.delete(callback));
  }

  onDidNavigate(callback) {
    if (typeof callback !== "function") {
      throw new TypeError("CanvasGrid navigation callback must be a function");
    }
    this.navigationCallbacks.add(callback);
    return disposable(() => this.navigationCallbacks.delete(callback));
  }

  runNavigation(callback) {
    if (this.destroyed || this.rowCount === 0 || this.columns.length === 0)
      return;
    this.navigationDepth++;
    try {
      return callback();
    } finally {
      if (--this.navigationDepth === 0 && !this.destroyed)
        for (const listener of this.navigationCallbacks) listener();
    }
  }

  rowState(rowIndex) {
    if (rowIndex < 0 || rowIndex >= this.rowCount)
      return { status: "missing", row: undefined };
    if (this.windowMode)
      return { status: "loaded", row: this.windowRows[rowIndex] };
    return this.cache.stateForRow(rowIndex);
  }

  async rowAt(rowIndex) {
    if (this.windowMode) return this.windowRows[rowIndex];
    return this.cache.row(rowIndex);
  }

  absoluteRow(rowIndex) {
    return this.windowMode ? this.baseRow + rowIndex : rowIndex;
  }

  maybeApplyWindow(result) {
    if (!this.destroyed && Array.isArray(result?.rows)) this.setWindow(result);
    return result;
  }

  requestWindow(key, load, details) {
    const revision = this.windowRevision;
    this[key] = true;
    const current = () =>
      !this.destroyed && this.windowRevision === revision && this[key];
    const apply = (result) => {
      if (current()) this.maybeApplyWindow(result);
    };
    const fail = (error) => {
      if (!current()) return;
      this[key] = false;
      this.pendingNavigation = null;
      this.options.onError?.(error, details);
    };
    try {
      const result = load();
      if (result?.then) Promise.resolve(result).then(apply).catch(fail);
      else apply(result);
    } catch (error) {
      fail(error);
    }
  }

  requestBoundary(direction, reason = "keyboard", extend = false) {
    if (this.destroyed || !this.windowMode) return false;
    const previous = direction < 0;
    if ((previous && !this.hasPrevious) || (!previous && !this.hasNext))
      return false;
    const callback = previous
      ? this.options.onNeedPrevious
      : this.options.onNeedNext;
    if (typeof callback !== "function") return false;
    const requestedKey = previous ? "requestedPrevious" : "requestedNext";
    if (this[requestedKey] && this.pendingNavigation) return true;
    const active = this.activeCell();
    if (reason === "keyboard") {
      if (!this[requestedKey]) this.resetWindowRequests();
      else this[previous ? "requestedNext" : "requestedPrevious"] = false;
      this.pendingNavigation = {
        absoluteRow: previous ? this.baseRow - 1 : this.baseRow + this.rowCount,
        column: active.column,
        direction,
        extend,
      };
    } else if (this.pendingNavigation) return true;
    if (this[requestedKey]) return true;
    const context = {
      direction,
      reason,
      baseRow: this.baseRow,
      rows: this.windowRows.slice(),
      pageSize: this.pageSize,
      activeRow: this.absoluteRow(active.row),
      activeColumn: active.column,
    };
    this.requestWindow(requestedKey, () => callback(context), {
      direction,
      reason,
    });
    return true;
  }

  maybeRequestWindow() {
    if (!this.windowMode || !this.viewHeight || this.rowCount === 0) return;
    const logicalTop = this.logicalScrollTop();
    const bodyHeight = this.bodyViewportHeight();
    const logicalBottom = logicalTop + bodyHeight;
    if (logicalTop <= this.rowSize(0)) this.requestBoundary(-1, "scroll");
    if (
      logicalBottom >=
      this.rowMetrics.totalSize - this.rowSize(this.rowCount - 1)
    ) {
      this.requestBoundary(1, "scroll");
    }
  }

  scheduleDraw(layer = "all") {
    if (layer === "overlay") this.overlayDirty = true;
    else {
      this.baseDirty = true;
      this.overlayDirty = true;
    }
    if (this.destroyed || this.framePending || !this.ctx || !this.overlayCtx)
      return;
    this.framePending = true;
    const revision = ++this.drawRevision;
    this.frameHandle = this.requestFrame(() => {
      if (this.destroyed || revision !== this.drawRevision) return;
      this.framePending = false;
      this.frameHandle = null;
      if (this.baseDirty) this.drawBase();
      if (this.overlayDirty) this.drawOverlay();
      this.baseDirty = false;
      this.overlayDirty = false;
    });
  }

  // Paint every dirty layer immediately. Theme changes use this while the
  // View Transition update callback is still live; ordinary interaction stays
  // coalesced onto animation frames through `scheduleDraw`.
  flushDraw() {
    if (this.destroyed || !this.ctx || !this.overlayCtx) return;
    if (this.frameHandle != null) this.cancelFrame(this.frameHandle);
    this.drawRevision++;
    this.framePending = false;
    this.frameHandle = null;
    if (this.baseDirty) this.drawBase();
    if (this.overlayDirty) this.drawOverlay();
    this.baseDirty = false;
    this.overlayDirty = false;
  }

  invalidate(layer = "all") {
    this.scheduleDraw(layer);
  }

  fitText(text, maximumWidth) {
    if (maximumWidth <= 0) return "";
    // Cache short labels without retaining entire large cells as map keys.
    if (text.length > MAX_CACHED_TEXT_UNITS)
      return fitText(this.ctx, text, maximumWidth);
    const key = `${maximumWidth}\0${text}`;
    if (this.textFitCache.has(key)) {
      const cached = this.textFitCache.get(key);
      this.textFitCache.delete(key);
      this.textFitCache.set(key, cached);
      return cached;
    }
    const fitted = fitText(this.ctx, text, maximumWidth);
    this.textFitCache.set(key, fitted);
    if (this.textFitCache.size > MAX_FIT_CACHE) {
      this.textFitCache.delete(this.textFitCache.keys().next().value);
    }
    return fitted;
  }

  visibleColumns() {
    return this.geometry.visibleColumns();
  }

  notifyVisibleColumns() {
    if (
      typeof this.options.onVisibleColumnsChange !== "function" ||
      !this.viewWidth
    )
      return;
    const { firstColumn, lastColumn } = this.visibleColumns();
    if (lastColumn < firstColumn) return;
    const start = Math.max(0, firstColumn - this.columnOverscan);
    const end = Math.min(
      this.columns.length,
      lastColumn + this.columnOverscan + 1,
    );
    const key = `${start}:${end}:${firstColumn}:${lastColumn}`;
    if (key === this.lastVisibleColumnsKey) return;
    this.lastVisibleColumnsKey = key;
    this.options.onVisibleColumnsChange({
      start,
      end,
      visibleStart: firstColumn,
      visibleEnd: lastColumn + 1,
      columns: this.columns.slice(start, end),
    });
  }

  gridSize() {
    return { rows: this.rowCount, columns: this.columns.length };
  }

  clampCell(row, column) {
    return clampCell(row, column, this.rowCount, this.columns.length);
  }

  clampSelection(selection) {
    return clampSelection(selection, this.rowCount, this.columns.length);
  }

  activeCell() {
    if (this.activeOverride)
      return this.clampCell(
        this.activeOverride.row,
        this.activeOverride.column,
      );
    if (!this.selection) return { row: 0, column: 0 };
    if (this.selectionMode === "row")
      return this.clampCell(this.selection.r1, 0);
    if (this.selectionMode === "column")
      return this.clampCell(0, this.selection.c1);
    if (this.selectionMode === "all") return { row: 0, column: 0 };
    return this.clampCell(this.selection.r1, this.selection.c1);
  }

  normalizedSelections() {
    return this.selections.map(normalizeSelection);
  }

  selectionFromHit(hit) {
    return selectionFromHit(hit, this.rowCount, this.columns.length);
  }

  startSelection(hit, append = false, announce = true) {
    if (this.rowCount === 0 || this.columns.length === 0) return;
    if (announce && this.pendingNavigation) this.resetWindowRequests();
    const result = this.selectionFromHit(hit);
    this.activeOverride = null;
    this.selectionMode = result.mode;
    this.selection = result.selection;
    this.selections = append
      ? [...this.selections, this.selection]
      : [this.selection];
    this.selectionChanged(announce);
  }

  extendSelection(hit, announce = true) {
    if (announce && this.pendingNavigation) this.resetWindowRequests();
    if (!this.selection) return this.startSelection(hit, false, announce);
    this.activeOverride = null;
    if (this.selectionMode === "row") {
      this.selection.r1 = hit.row;
      this.selection.c0 = 0;
      this.selection.c1 = this.columns.length - 1;
    } else if (this.selectionMode === "column") {
      this.selection.c1 = hit.column;
      this.selection.r0 = 0;
      this.selection.r1 = this.rowCount - 1;
    } else if (this.selectionMode !== "all") {
      this.selection.r1 = hit.row;
      this.selection.c1 = hit.column;
    }
    this.selectionChanged(announce);
  }

  clearSelection(announce = true) {
    this.activeOverride = null;
    this.selection = null;
    this.selections = [];
    if (announce) this.liveRegion.textContent = "Selection cleared";
    this.selectionChanged(false);
  }

  selectionChanged(announce = true) {
    this.updateAria();
    if (announce) this.announceSelection();
    const snapshot = this.normalizedSelections().map((selection) => ({
      ...selection,
      r0: this.absoluteRow(selection.r0),
      r1: this.absoluteRow(selection.r1),
      windowR0: selection.r0,
      windowR1: selection.r1,
    }));
    const active = this.publicActiveCell();
    for (const callback of this.selectionCallbacks) callback(snapshot, active);
    if (this.destroyed) return;
    this.options.onSelectionChange?.(snapshot, active);
    this.scheduleDraw("overlay");
  }

  setSelections(
    selections = [],
    active = null,
    { mode = "cell", announce = false } = {},
  ) {
    this.selectionMode = mode;
    this.selections = selections.map((selection) =>
      this.clampSelection({
        r0: selection.r0,
        c0: selection.c0,
        r1: selection.r1,
        c1: selection.c1,
      }),
    );
    this.selection = this.selections.at(-1) || null;
    this.activeOverride = active
      ? this.orientSelectionToActive(
          this.selection,
          this.clampCell(active.row, active.column),
        )
      : null;
    this.updateAria();
    if (announce) this.announceSelection();
    this.scheduleDraw("overlay");
  }

  orientSelectionToActive(selection, active) {
    return orientSelectionToActive(selection, active);
  }

  setHighlights(highlights = [], current = null) {
    this.highlights = highlights.map((cell) => ({
      row: cell.row ?? cell.r,
      column: cell.column ?? cell.c,
    }));
    this.currentHighlight = current
      ? { row: current.row ?? current.r, column: current.column ?? current.c }
      : null;
    this.scheduleDraw("overlay");
  }

  setHighlightRow(row = null) {
    this.highlightRow = row;
    this.scheduleDraw("overlay");
  }

  selectCells(cells = []) {
    if (!cells.length) return;
    return this.runNavigation(() => {
      const selections = cells.map((cell) => ({
        r0: cell.row ?? cell.r,
        c0: cell.column ?? cell.c,
        r1: cell.row ?? cell.r,
        c1: cell.column ?? cell.c,
      }));
      const last = selections.at(-1);
      this.setSelections(selections, { row: last.r1, column: last.c1 });
      const first = selections[0];
      this.scrollCellIntoView(first.r0, first.c0);
    });
  }

  revealCell(cell) {
    if (!cell) return;
    const row = cell.row ?? cell.r;
    const column = cell.column ?? cell.c;
    this.moveActiveSelectionTo(row, column);
  }

  captureState() {
    return {
      selection: this.selection ? { ...this.selection } : null,
      selections: this.selections.map((selection) => ({ ...selection })),
      selectionMode: this.selectionMode,
      active: this.activeOverride ? { ...this.activeOverride } : null,
      scrollTop: this.scrollElement.scrollTop,
      scrollLeft: this.scrollElement.scrollLeft,
    };
  }

  restoreState(state) {
    if (!state) return;
    this.selections = (state.selections || []).map((selection) =>
      this.clampSelection(selection),
    );
    if (state.selection) {
      const last = Math.max(0, this.selections.length - 1);
      this.selections[last] = this.clampSelection(state.selection);
    }
    this.selection = this.selections.at(-1) ?? null;
    this.selectionMode = state.selectionMode || "cell";
    this.activeOverride = state.active
      ? this.clampCell(state.active.row, state.active.column)
      : null;
    this.scrollElement.scrollTop = Number(state.scrollTop) || 0;
    this.scrollElement.scrollLeft = Number(state.scrollLeft) || 0;
    this.updateAria();
    this.scheduleDraw();
  }

  onDidChangeSelection(callback) {
    this.selectionCallbacks.add(callback);
    return disposable(() => this.selectionCallbacks.delete(callback));
  }

  announceSelection() {
    if (!this.selection) return;
    const selection = this.normalizedSelections().at(-1);
    const firstRow = this.absoluteRow(selection.r0);
    const lastRow = this.absoluteRow(selection.r1);
    const rows =
      firstRow === lastRow
        ? `row ${firstRow + 1}`
        : `rows ${firstRow + 1} to ${lastRow + 1}`;
    const columns =
      selection.c0 === selection.c1
        ? `column ${this.columns[selection.c0]?.label || selection.c0 + 1}`
        : `columns ${this.columns[selection.c0]?.label || selection.c0 + 1} to ${this.columns[selection.c1]?.label || selection.c1 + 1}`;
    this.liveRegion.textContent = `Selected ${rows}, ${columns}`;
  }

  updateAria() {
    this.element.setAttribute("aria-rowcount", String(this.totalRows ?? -1));
    this.element.setAttribute("aria-colcount", String(this.columns.length));
    const active = this.activeCell();
    if (this.rowCount === 0 || this.columns.length === 0) {
      this.ariaCell.removeAttribute("aria-rowindex");
      this.ariaCell.removeAttribute("aria-colindex");
      this.ariaCell.textContent = "No rows";
      return;
    }
    const column = this.columns[active.column];
    const state = this.rowState(active.row);
    const text =
      column && state.status === "loaded"
        ? this.valueText(state.row, column, active.row)
        : "Loading";
    const absoluteRow = this.absoluteRow(active.row);
    this.ariaCell.setAttribute(
      "aria-selected",
      this.selection ? "true" : "false",
    );
    if (this.selectionMode === "column") {
      this.ariaCell.setAttribute("role", "columnheader");
      this.ariaCell.removeAttribute("aria-rowindex");
      this.ariaCell.setAttribute("aria-colindex", String(active.column + 1));
      this.ariaCell.textContent = `Column ${column?.label || active.column + 1}`;
      return;
    }
    if (this.selectionMode === "row") {
      this.ariaCell.setAttribute("role", "rowheader");
      this.ariaCell.setAttribute("aria-rowindex", String(absoluteRow + 1));
      this.ariaCell.removeAttribute("aria-colindex");
      this.ariaCell.textContent = `Row ${absoluteRow + 1}`;
      return;
    }
    this.ariaCell.setAttribute("role", "gridcell");
    this.ariaCell.setAttribute("aria-rowindex", String(absoluteRow + 1));
    this.ariaCell.setAttribute("aria-colindex", String(active.column + 1));
    const total = this.totalRows == null ? "an unknown total" : this.totalRows;
    this.ariaCell.textContent = `${column?.label || `Column ${active.column + 1}`}, row ${absoluteRow + 1} of ${total}: ${text}`;
  }

  publicActiveCell() {
    const active = this.activeCell();
    return {
      row: this.absoluteRow(active.row),
      column: active.column,
      windowRow: active.row,
    };
  }

  pageRowCount() {
    const top = this.logicalScrollTop();
    const firstRow = this.rowMetrics.indexAt(top);
    const lastRow = Math.min(
      this.rowCount - 1,
      this.rowMetrics.indexAt(top + this.safeBodyViewportHeight()),
    );
    return Math.max(1, lastRow - firstRow);
  }

  moveActiveSelection(deltaRow, deltaColumn, extend = false) {
    return this.runNavigation(() => {
      const active = this.activeCell();
      const targetRow = active.row + deltaRow;
      if (targetRow < 0 && this.requestBoundary(-1, "keyboard", extend)) return;
      if (
        targetRow >= this.rowCount &&
        this.requestBoundary(1, "keyboard", extend)
      )
        return;
      this.moveActiveSelectionTo(
        active.row + deltaRow,
        active.column + deltaColumn,
        extend,
      );
    });
  }

  moveToEnd(extend = false) {
    return this.runNavigation(() => {
      if (
        this.windowMode &&
        typeof this.options.onRequestEnd === "function" &&
        (this.totalRows == null ||
          this.baseRow + this.rowCount < this.totalRows)
      ) {
        if (this.requestedEnd) return;
        this.resetWindowRequests();
        const active = this.activeCell();
        this.pendingNavigation = {
          absoluteRow: this.totalRows == null ? null : this.totalRows - 1,
          column: this.columns.length - 1,
          direction: 1,
          extend,
          end: true,
        };
        const context = {
          baseRow: this.baseRow,
          rows: this.windowRows.slice(),
          pageSize: this.pageSize,
          totalRows: this.totalRows,
          activeRow: this.absoluteRow(active.row),
          activeColumn: active.column,
        };
        this.requestWindow(
          "requestedEnd",
          () => this.options.onRequestEnd(context),
          { reason: "end" },
        );
        return;
      }
      this.moveActiveSelectionTo(
        this.rowCount - 1,
        this.columns.length - 1,
        extend,
      );
    });
  }

  moveActiveSelectionTo(row, column, extend = false) {
    return this.runNavigation(() => {
      const active = this.activeCell();
      const target = this.clampCell(
        row == null ? active.row : row,
        column == null ? active.column : column,
      );
      const hit = { zone: "body", row: target.row, column: target.column };
      if (extend && this.selection) this.extendSelection(hit);
      else this.startSelection(hit);
      this.scrollCellIntoView(target.row, target.column);
      this.requestVisiblePages();
    });
  }

  navigate(deltaRow, deltaColumn) {
    return this.runNavigation(() => {
      if (!this.selection)
        return this.moveActiveSelection(deltaRow, deltaColumn);
      const active = this.activeCell();
      if (this.selectionMode === "all") {
        if (deltaColumn > 0) this.selectColumnAt(0);
        else if (deltaRow > 0) this.selectRowAt(0);
        return;
      }
      if (this.selectionMode === "row") {
        if (deltaRow < 0 && active.row === 0) this.selectAll();
        else if (deltaRow !== 0) this.selectRowAt(active.row + deltaRow);
        else if (deltaColumn > 0) this.moveActiveSelectionTo(active.row, 0);
        return;
      }
      if (this.selectionMode === "column") {
        if (deltaColumn < 0 && active.column === 0) this.selectAll();
        else if (deltaColumn !== 0)
          this.selectColumnAt(active.column + deltaColumn);
        else if (deltaRow > 0) this.moveActiveSelectionTo(0, active.column);
        return;
      }
      if (deltaColumn < 0 && active.column === 0) this.selectRowAt(active.row);
      else if (deltaRow < 0 && active.row === 0)
        this.selectColumnAt(active.column);
      else this.moveActiveSelection(deltaRow, deltaColumn);
    });
  }

  selectRowAt(row) {
    return this.runNavigation(() => {
      if (row < 0 && this.requestBoundary(-1, "keyboard")) return;
      if (row >= this.rowCount && this.requestBoundary(1, "keyboard")) return;
      const target = this.clampCell(row, 0);
      this.startSelection({ zone: "row", row: target.row, column: 0 });
      this.scrollRowIntoView(target.row);
    });
  }

  selectColumnAt(column) {
    return this.runNavigation(() => {
      const target = this.clampCell(0, column);
      this.startSelection({ zone: "column", row: 0, column: target.column });
      this.scrollColumnIntoView(target.column);
    });
  }

  selectAll() {
    return this.runNavigation(() => {
      this.startSelection({ zone: "corner", row: 0, column: 0 });
    });
  }

  selectActiveRow() {
    this.selectRowAt(this.activeCell().row);
  }

  selectActiveColumn() {
    this.selectColumnAt(this.activeCell().column);
  }

  scrollRowIntoView(row) {
    if (!this.viewHeight) return;
    const top = this.logicalScrollTop();
    const cellTop = this.rowOffset(row);
    const cellBottom = cellTop + this.rowSize(row);
    const bodyHeight = this.safeBodyViewportHeight();
    let target = top;
    if (cellTop < top) target = cellTop;
    else if (cellBottom > top + bodyHeight) target = cellBottom - bodyHeight;
    this.scrollElement.scrollTop = this.physicalScrollTop(target);
  }

  scrollColumnIntoView(column) {
    if (!this.viewWidth || !this.columnStarts) return;
    const left = this.columnStarts[column];
    const right = this.columnStarts[column + 1];
    if (left - this.scrollElement.scrollLeft < this.rowHeaderWidth) {
      this.scrollElement.scrollLeft = Math.max(0, left - this.rowHeaderWidth);
    } else if (
      right - this.scrollElement.scrollLeft >
      this.rowHeaderWidth + this.bodyViewportWidth()
    ) {
      this.scrollElement.scrollLeft =
        right - this.rowHeaderWidth - this.bodyViewportWidth();
    }
  }

  scrollCellIntoView(row, column) {
    this.scrollRowIntoView(row);
    this.scrollColumnIntoView(column);
  }

  columnAtContentX(contentX) {
    return this.geometry.columnAtContentX(contentX);
  }

  pointInScrollbar(clientX, clientY) {
    return this.geometry.pointInScrollbar(clientX, clientY);
  }

  hit(clientX, clientY, shouldClamp = false) {
    return this.geometry.hit(clientX, clientY, shouldClamp);
  }

  resizeHit(clientX, clientY) {
    return this.geometry.resizeHit(clientX, clientY);
  }

  handleMouseMove(event) {
    if (this.resizeState || this.dragging) return;
    // Both probes use the same local coordinates. Finish all reads before
    // updating the cursor or the tooltip, including over resize grips.
    const scrollbar = this.pointInScrollbar(event.clientX, event.clientY);
    let cursor = "default",
      title = "";
    if (!scrollbar) {
      const { left, top } = this.element.getBoundingClientRect();
      const x = event.clientX - left;
      const y = event.clientY - top;
      const resize = this.geometry.resizeHitAt(x, y);
      cursor = resize?.row != null ? "row-resize" : resize ? "col-resize" : "";
      if (!resize) title = this.cellTitle(this.geometry.hitAt(x, y));
    }
    this.element.style.cursor = cursor;
    this.scrollElement.style.cursor = scrollbar ? "default" : "";
    if (this.element.getAttribute("title") !== title)
      this.element.title = title;
  }

  cellTitle(hit) {
    if (hit?.zone !== "body") return "";
    const state = this.rowState(hit.row);
    if (state.status !== "loaded") return "";
    const text = this.valueText(state.row, this.columns[hit.column], hit.row);
    this.ctx.font = this.font;
    const limit = this.columnWidths[hit.column] - CELL_PADDING_X * 2;
    return widthUpTo(this.ctx, text, limit) > limit ? text : "";
  }

  handleMouseDown(event) {
    if (
      event.button !== 0 ||
      this.dragging ||
      this.resizeState ||
      this.destroyed
    )
      return;
    if (this.pointInScrollbar(event.clientX, event.clientY)) return;
    const resize = this.resizeHit(event.clientX, event.clientY);
    if (resize) {
      this.resizeState = {
        hit: resize,
        startX: event.clientX,
        startY: event.clientY,
        startSize:
          resize.row != null
            ? this.rowSize(resize.row)
            : resize.rowHeader
              ? this.rowHeaderWidth
              : this.columnWidths[resize.column],
      };
      this.presentationWindow.addEventListener(
        "mousemove",
        this.handlers.resizeMousemove,
      );
      this.presentationWindow.addEventListener(
        "mouseup",
        this.handlers.resizeMouseup,
      );
      this.presentationWindow.addEventListener(
        "blur",
        this.handlers.resizeMouseup,
      );
      event.preventDefault();
      return;
    }
    const owner = this.presentationWindow;
    this.element.focus({ preventScroll: true });
    if (this.destroyed || owner !== this.presentationWindow) return;
    const hit = this.hit(event.clientX, event.clientY, false);
    if (!hit) return this.clearSelection();
    if (this.options.onPointerDown?.(hit, event) === false) {
      event.preventDefault();
      return;
    }
    if (this.destroyed || owner !== this.presentationWindow) return;
    if (
      hit.zone === "column" &&
      event.altKey &&
      this.requestSort(hit.column, "cycle", "alt-click")
    ) {
      event.preventDefault();
      return;
    }
    this.dragging = true;
    this.lastDragPoint = { clientX: event.clientX, clientY: event.clientY };
    this.element.addEventListener("wheel", this.handlers.dragWheel, {
      passive: true,
    });
    this.presentationWindow.addEventListener(
      "mousemove",
      this.handlers.windowMousemove,
    );
    this.presentationWindow.addEventListener(
      "mouseup",
      this.handlers.windowMouseup,
    );
    this.presentationWindow.addEventListener(
      "blur",
      this.handlers.windowMouseup,
    );
    event.preventDefault();
    // Publication can replace the source, reparent the grid or destroy it.
    // Install the gesture first so teardown can retire all its listeners.
    if (event.shiftKey && this.selection) this.extendSelection(hit);
    else
      this.startSelection(
        hit,
        Boolean((event.ctrlKey || event.metaKey) && this.selections.length),
      );
  }

  handleWindowMouseMove(event) {
    if (!this.dragging) return;
    if (!(event.buttons & 1)) return this.handleWindowMouseUp();
    // Scrolling can dispatch another mousemove at exactly the held point.
    // Wait for a real move before resuming edge motion after a wheel pulse.
    if (
      this.lastDragPoint?.clientX === event.clientX &&
      this.lastDragPoint?.clientY === event.clientY
    )
      return;
    this.lastDragPoint = { clientX: event.clientX, clientY: event.clientY };
    this.scheduleDragScroll();
    this.updateDragSelection(this.lastDragPoint);
  }

  updateDragSelection(point) {
    if (
      !point ||
      !this.selection ||
      this.destroyed ||
      this.selectionMode === "all"
    )
      return;
    const hit = this.hit(point.clientX, point.clientY, true);
    if (!hit) return;
    if (
      (this.selectionMode === "column" || this.selection.r1 === hit.row) &&
      (this.selectionMode === "row" || this.selection.c1 === hit.column)
    )
      return;
    this.extendSelection(hit, false);
  }

  handleWindowMouseUp(event) {
    if (!this.dragging || (event?.type === "mouseup" && event.button !== 0))
      return;
    this.dragging = false;
    this.lastDragPoint = null;
    this.cancelDragScroll();
    this.element.removeEventListener("wheel", this.handlers.dragWheel);
    this.presentationWindow.removeEventListener(
      "mousemove",
      this.handlers.windowMousemove,
    );
    this.presentationWindow.removeEventListener(
      "mouseup",
      this.handlers.windowMouseup,
    );
    this.presentationWindow.removeEventListener(
      "blur",
      this.handlers.windowMouseup,
    );
    // A native scroll can have changed both offsets before its notification.
    if (event?.type === "mouseup") this.updateDragSelection(event);
    if (!this.destroyed) this.announceSelection();
  }

  cancelDragScroll() {
    this.dragScroll = null;
    if (this.dragScrollHandle != null) {
      this.cancelFrame(this.dragScrollHandle);
      this.dragScrollHandle = null;
    }
  }

  scheduleDragScroll() {
    if (!this.dragging || !this.lastDragPoint) return;
    const rect = this.scrollElement.getBoundingClientRect();
    const threshold = Math.max(16, this.options.dragScrollThreshold || 32);
    const speed = Math.max(1, this.options.dragScrollSpeed || 20);
    const axisDelta = (position, start, end) => {
      if (position < start + threshold)
        return -speed * Math.min(1, (start + threshold - position) / threshold);
      if (position > end - threshold)
        return speed * Math.min(1, (position - (end - threshold)) / threshold);
      return 0;
    };
    const deltaX = axisDelta(this.lastDragPoint.clientX, rect.left, rect.right);
    const deltaY = axisDelta(this.lastDragPoint.clientY, rect.top, rect.bottom);
    if (!deltaX && !deltaY) return this.cancelDragScroll();
    const state = (this.dragScroll ??= {
      time: this.presentationWindow.performance.now(),
      dx: 0,
      dy: 0,
      remainderX: 0,
      remainderY: 0,
    });
    if (Math.sign(deltaX) !== Math.sign(state.dx)) state.remainderX = 0;
    if (Math.sign(deltaY) !== Math.sign(state.dy)) state.remainderY = 0;
    state.dx = deltaX;
    state.dy = deltaY;
    this.requestDragScroll(state);
  }

  requestDragScroll(state) {
    if (this.dragScrollHandle != null) return;
    this.dragScrollHandle = this.requestFrame((timestamp) => {
      if (this.dragScroll !== state) return;
      this.dragScrollHandle = null;
      // Preserve the original 60 Hz speed and accumulate subpixel steps.
      // A delayed frame should not jump an entire suspended interval.
      const time = Number.isFinite(timestamp)
        ? Math.max(timestamp, state.time)
        : state.time + DRAG_FRAME_MS;
      const frames = Math.min(3, (time - state.time) / DRAG_FRAME_MS);
      state.time = time;
      const oldLeft = this.scrollElement.scrollLeft;
      const oldTop = this.scrollElement.scrollTop;
      const maxLeft = Math.max(
        0,
        this.totalWidth - this.rowHeaderWidth - this.bodyViewportWidth(),
      );
      const maxTop = this.physicalMaxScroll();
      const canMove = (delta, position, max) =>
        delta < 0 ? position > 0 : delta > 0 && position < max;
      if (
        !canMove(state.dx, oldLeft, maxLeft) &&
        !canMove(state.dy, oldTop, maxTop)
      )
        return this.cancelDragScroll();
      const x = clamp(
        oldLeft + state.remainderX + state.dx * frames,
        0,
        maxLeft,
      );
      const dy =
        Math.sign(state.dy) *
        this.physicalScrollTop(Math.abs(state.dy) * frames);
      const y = clamp(oldTop + state.remainderY + dy, 0, maxTop);
      if (x !== oldLeft) this.scrollElement.scrollLeft = x;
      if (y !== oldTop) this.scrollElement.scrollTop = y;
      const { scrollLeft, scrollTop } = this.scrollElement;
      state.remainderX = x - scrollLeft;
      state.remainderY = y - scrollTop;
      // Fractional zoom can clamp the physical port a fraction of a CSS
      // pixel before its reported maximum. Stop once we requested that end.
      if (!canMove(state.dx, x, maxLeft) && !canMove(state.dy, y, maxTop))
        this.cancelDragScroll();
      if (scrollLeft !== oldLeft || scrollTop !== oldTop)
        this.paintScrollFrame();
      if (this.dragScroll === state) this.requestDragScroll(state);
    });
  }

  handleResizeMove(event) {
    if (!this.resizeState) return;
    if (event.buttons != null && !(event.buttons & 1))
      return this.handleResizeUp();
    if (this.resizeState.hit.row != null) {
      const height = Math.max(
        this.options.minimumRowHeight || 8,
        this.resizeState.startSize + event.clientY - this.resizeState.startY,
      );
      this.rowMetrics.setSize(this.resizeState.hit.row, height);
      this.applyColumnWidths();
      return;
    }
    const width = Math.max(
      MIN_RESIZED_COLUMN_WIDTH,
      this.resizeState.startSize + event.clientX - this.resizeState.startX,
    );
    if (this.resizeState.hit.rowHeader) {
      this.setRowHeaderWidth(width);
    } else {
      this.setColumnWidth(this.resizeState.hit.column, width);
    }
  }

  handleResizeUp(event, commit = true) {
    const completed = this.resizeState;
    if (!completed || (event?.type === "mouseup" && event.button !== 0)) return;
    if (event?.type === "mouseup") {
      this.handleResizeMove({ clientX: event.clientX, clientY: event.clientY });
      if (this.resizeState !== completed) return;
    }
    this.resizeState = null;
    this.presentationWindow.removeEventListener(
      "mousemove",
      this.handlers.resizeMousemove,
    );
    this.presentationWindow.removeEventListener(
      "mouseup",
      this.handlers.resizeMouseup,
    );
    this.presentationWindow.removeEventListener(
      "blur",
      this.handlers.resizeMouseup,
    );
    if (!commit || this.destroyed) return;
    if (completed.hit.row != null) {
      const row = completed.hit.row;
      this.options.onRowResize?.({
        row: this.absoluteRow(row),
        windowRow: row,
        height: this.rowSize(row),
      });
    } else if (completed.hit.rowHeader) {
      this.options.onColumnResize?.({
        rowHeader: true,
        width: this.rowHeaderWidth,
      });
    } else if (completed.hit.column != null) {
      const index = completed.hit.column;
      this.options.onColumnResize?.({
        index,
        column: this.columns[index],
        width: this.columnWidths[index],
      });
    }
  }

  handleDoubleClick(event) {
    const hit = this.hit(event.clientX, event.clientY, false);
    if (hit && typeof this.options.onDoubleClick === "function") {
      this.options.onDoubleClick(hit, event);
      return;
    }
    if (hit?.zone === "column") {
      this.startSelection(hit);
      this.confirmActiveCell();
    } else if (hit?.zone === "body") {
      this.startSelection(hit);
      this.confirmActiveCell();
    }
  }

  handleKeyDown(event) {
    if (
      (process.platform === "darwin"
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      String(event.key).toLowerCase() === "c" &&
      this.selections.length
    ) {
      this.copySelection();
      event.preventDefault();
      event.stopImmediatePropagation?.();
    }
  }

  async confirmActiveCell() {
    if (this.destroyed || !this.selection) return;
    const active = this.activeCell();
    if (this.selectionMode === "column") {
      this.requestSort(active.column, "cycle", "keyboard");
      return;
    }
    const absoluteRow = this.absoluteRow(active.row);
    const column = this.columns[active.column];
    return this.readSource(async (signal) => {
      let row;
      try {
        row = await this.rowAt(active.row);
      } catch (error) {
        if (!signal.aborted)
          this.options.onError?.(error, {
            operation: "confirm",
            row: absoluteRow,
          });
        return;
      }
      if (signal.aborted || (!this.windowMode && row === undefined)) return;
      const value = rowValue(row, column);
      if (signal.aborted) return;
      this.options.onConfirm?.({
        row: absoluteRow,
        windowRow: active.row,
        column: active.column,
        columnDefinition: column,
        value,
        record: row,
      });
    });
  }

  requestContextSort(direction, source) {
    const column = contextSortColumn(this.contextTarget, this.activeCell());
    return this.requestSort(column, direction, source);
  }

  requestSort(column, direction = "cycle", source = "api") {
    if (
      typeof this.options.onSort !== "function" ||
      !isSortDirection(direction) ||
      column < 0 ||
      column >= this.columns.length
    )
      return false;
    this.options.onSort(this.columns[column], column, { direction, source });
    return true;
  }

  reportCopyLimit(reason, details) {
    const information = {
      reason,
      maxCells: this.maxCopyCells,
      maxBytes: this.maxCopyBytes,
      ...details,
    };
    this.liveRegion.textContent = "The selection is too large to copy";
    if (typeof this.options.onCopyLimit === "function") {
      this.options.onCopyLimit(information);
    } else {
      const error = new RangeError(
        reason === "cells"
          ? `The selection exceeds the ${this.maxCopyCells}-cell copy limit`
          : `The selection exceeds the ${this.maxCopyBytes}-byte copy limit`,
      );
      if (typeof this.options.onError === "function") {
        this.options.onError(error, { operation: "copy", ...information });
      } else {
        globalThis.lumine?.notifications?.addWarning?.(
          "Selection is too large to copy",
          {
            detail: error.message,
          },
        );
      }
    }
  }

  copySelection() {
    return this.readSource((signal) => this.copySelectedRows(signal), null);
  }

  async copySelectedRows(signal) {
    const selections = this.normalizedSelections();
    if (!selections.length) return null;
    const { columns, baseRow, clipboard } = this;
    const { resolveCell } = this.options;
    const cellCount = selections.reduce(
      (count, selection) =>
        count +
        (selection.r1 - selection.r0 + 1) * (selection.c1 - selection.c0 + 1),
      0,
    );
    if (cellCount > this.maxCopyCells) {
      this.reportCopyLimit("cells", { cells: cellCount, bytes: 0 });
      return null;
    }
    const finish = (result = null) => {
      if (!signal.aborted) this.requestVisiblePages();
      return result;
    };
    const lines = [];
    let byteCount = 0;
    let copied = 0;
    for (const selection of selections) {
      for (let rowIndex = selection.r0; rowIndex <= selection.r1; rowIndex++) {
        let row;
        try {
          row = await this.rowAt(rowIndex);
        } catch (error) {
          if (signal.aborted) return null;
          this.options.onError?.(error, {
            operation: "copy",
            row: baseRow + rowIndex,
          });
          return finish();
        }
        if (signal.aborted || (!this.windowMode && row === undefined))
          return finish();
        const cells = [];
        for (
          let columnIndex = selection.c0;
          columnIndex <= selection.c1;
          columnIndex++
        ) {
          const column = columns[columnIndex];
          let value = rowValue(row, column);
          if (signal.aborted) return null;
          if (typeof resolveCell === "function") {
            try {
              value = await resolveCell.call(this.options, {
                absoluteRow: baseRow + rowIndex,
                windowRow: rowIndex,
                column,
                columnIndex,
                record: row,
                value,
              });
            } catch (error) {
              if (signal.aborted) return null;
              this.options.onError?.(error, {
                operation: "copy",
                row: baseRow + rowIndex,
                column: columnIndex,
              });
              return finish();
            }
            if (signal.aborted) return null;
          }
          const text = this.valueText(row, column, rowIndex, value);
          if (signal.aborted) return null;
          byteCount += utf8ByteLength(text) + (cells.length ? 1 : 0);
          if (byteCount > this.maxCopyBytes) {
            this.reportCopyLimit("bytes", {
              cells: cellCount,
              bytes: byteCount,
            });
            return finish();
          }
          cells.push(text);
          // Resolved row and cell promises resume in microtasks. Let input
          // and teardown run even for a single very wide in-memory row.
          if (++copied % COPY_BATCH_CELLS === 0 && copied < cellCount) {
            await new Promise((resolve) =>
              (globalThis.setImmediate ?? globalThis.setTimeout)(resolve),
            );
            if (signal.aborted) return null;
          }
        }
        if (lines.length) byteCount += 1;
        if (byteCount > this.maxCopyBytes) {
          this.reportCopyLimit("bytes", { cells: cellCount, bytes: byteCount });
          return finish();
        }
        lines.push(cells.join("\t"));
      }
    }
    const text = lines.join("\n");
    if (signal.aborted || clipboard !== this.clipboard) return finish();
    if (typeof clipboard?.write === "function") clipboard.write(text);
    else await clipboard?.writeText?.(text);
    return finish(text);
  }

  focus() {
    this.element.focus({ preventScroll: true });
  }

  setBusy(busy) {
    this.element.setAttribute("aria-busy", busy ? "true" : "false");
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.retireSource();
    if (this.frameHandle != null) this.cancelFrame(this.frameHandle);
    this.resizeObserver?.disconnect?.();
    this.commandDisposable?.dispose?.();
    for (const item of this.disposables) item.dispose?.();
    this.cache.destroy();
    this.scrollElement.removeEventListener("scroll", this.handlers.scroll);
    this.element.removeEventListener("focus", this.handlers.focus);
    this.element.removeEventListener("blur", this.handlers.blur);
    this.element.removeEventListener("mousedown", this.handlers.mousedown);
    this.element.removeEventListener("mousemove", this.handlers.mousemove);
    this.element.removeEventListener("dblclick", this.handlers.dblclick);
    this.element.removeEventListener("contextmenu", this.handlers.contextmenu);
    this.element.removeEventListener("keydown", this.handlers.keydown);
    this.unbindBaseCanvas();
    this.overlayCanvas.removeEventListener(
      "contextlost",
      this.handlers.contextlost,
    );
    this.overlayCanvas.removeEventListener(
      "contextrestored",
      this.handlers.contextrestored,
    );
    this.selectionCallbacks.clear();
    this.scrollCallbacks.clear();
    this.navigationCallbacks.clear();
    this.textFitCache.clear();
    this.element.remove();
  }
}

installGridRenderer(CanvasGrid.prototype);

module.exports = {
  AxisMetrics,
  CanvasGrid,
  PagedRowCache,
  MAX_CACHED_PAGES,
  MAX_COPY_CELLS,
  MAX_COPY_BYTES,
  formatCell,
  lowerBound,
};
