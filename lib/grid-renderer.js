const { CELL_PADDING_X } = require("./constants");
const { rowValue } = require("./grid-utils");
const { sortIndicator } = require("./sort");

// Keep layout and hit testing in CSS pixels. Round shared edges, never
// independent widths, so adjacent cells meet even after fractional scrolling.
function edge(value, dpr) {
  return Math.round(value * dpr) / dpr;
}

function fillBox(ctx, dpr, x, y, width, height) {
  const left = edge(x, dpr);
  const top = edge(y, dpr);
  ctx.fillRect(
    left,
    top,
    edge(x + width, dpr) - left,
    edge(y + height, dpr) - top,
  );
}

function clipBox(ctx, dpr, x, y, width, height) {
  const left = edge(x, dpr);
  const top = edge(y, dpr);
  ctx.beginPath();
  ctx.rect(left, top, edge(x + width, dpr) - left, edge(y + height, dpr) - top);
  ctx.clip();
}

function clipBody(grid, ctx) {
  const viewport = grid.geometry.bodyRect();
  clipBox(
    ctx,
    grid.dpr,
    viewport.x,
    viewport.y,
    viewport.width,
    viewport.height,
  );
}

function selectionContainsRow(selections, row) {
  return selections.some(
    (selection) => row >= selection.r0 && row <= selection.r1,
  );
}

function selectionContainsColumn(selections, column) {
  return selections.some(
    (selection) => column >= selection.c0 && column <= selection.c1,
  );
}

const rendererMethods = {
  draw() {
    this.drawBase();
    this.drawOverlay();
    this.baseDirty = false;
    this.overlayDirty = false;
  },

  drawBase() {
    if (!this.ctx || !this.viewWidth || !this.viewHeight) return;
    const ctx = this.ctx;
    const width = this.viewWidth;
    const height = this.viewHeight;
    const scrollLeft = this.scrollElement.scrollLeft;
    const scrollTop = this.logicalScrollTop();
    const { firstRow, lastRow } = this.visibleRange();
    const { firstColumn, lastColumn } = this.visibleColumns();

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (this.opaqueBackground) {
      ctx.fillStyle = this.opaqueBackground;
      fillBox(ctx, this.dpr, 0, 0, width, height);
    } else {
      ctx.clearRect(0, 0, edge(width, this.dpr), edge(height, this.dpr));
    }
    ctx.font = this.font;
    ctx.textBaseline = "middle";

    ctx.save();
    clipBody(this, ctx);
    for (let rowIndex = firstRow; rowIndex <= lastRow; rowIndex++) {
      const rowHeight = this.rowSize(rowIndex);
      const y = this.headerHeight + this.rowOffset(rowIndex) - scrollTop;
      const state = this.rowState(rowIndex);
      for (
        let columnIndex = firstColumn;
        columnIndex <= lastColumn;
        columnIndex++
      ) {
        const x = this.columnStarts[columnIndex] - scrollLeft;
        const cellWidth = this.columnWidths[columnIndex];
        const column = this.columns[columnIndex];
        const rawValue =
          state.status === "loaded" ? rowValue(state.row, column) : undefined;
        const text =
          state.status === "loaded"
            ? this.valueText(state.row, column, rowIndex)
            : state.status === "error"
              ? "Error"
              : "…";
        const painter = column.paintCell || this.options.paintCell;
        if (painter && state.status === "loaded") {
          ctx.save();
          clipBox(ctx, this.dpr, x, y, cellWidth, rowHeight);
          painter(ctx, {
            rect: { x, y, width: cellWidth, height: rowHeight },
            value: rawValue,
            text,
            record: state.row,
            row: this.absoluteRow(rowIndex),
            windowRow: rowIndex,
            column: columnIndex,
            columnDefinition: column,
          });
          ctx.restore();
        } else {
          ctx.fillStyle =
            rawValue == null && state.status === "loaded"
              ? this.colorNull
              : this.colorText;
          ctx.textAlign = column.align;
          const textX =
            column.align === "right"
              ? x + cellWidth - CELL_PADDING_X
              : column.align === "center"
                ? x + cellWidth / 2
                : x + CELL_PADDING_X;
          const lineHeight = this.fontSize + 2;
          const visibleLines = Math.max(
            1,
            Math.floor((rowHeight - 4) / lineHeight),
          );
          // Two lines distinguish a centered single line from a clipped block.
          const lines = String(text).split(
            /\r\n|\n|\r/,
            Math.max(2, visibleLines),
          );
          const firstLineY =
            lines.length === 1 ? y + rowHeight / 2 : y + lineHeight / 2 + 2;
          for (
            let line = 0;
            line < Math.min(lines.length, visibleLines);
            line++
          ) {
            ctx.fillText(
              this.fitText(lines[line], cellWidth - CELL_PADDING_X * 2),
              textX,
              firstLineY + line * lineHeight,
            );
          }
          ctx.textAlign = "left";
        }
      }
    }
    this.drawGridLines(
      ctx,
      firstRow,
      lastRow,
      firstColumn,
      lastColumn,
      scrollLeft,
      scrollTop,
      width,
      height,
    );
    ctx.restore();

    this.drawRowHeaders(ctx, firstRow, lastRow, scrollTop, width, height, []);
    this.drawColumnHeaders(ctx, firstColumn, lastColumn, scrollLeft, width, []);
    this.drawCorner(ctx);
  },

  drawOverlay() {
    if (!this.overlayCtx || !this.viewWidth || !this.viewHeight) return;
    const ctx = this.overlayCtx;
    const width = this.viewWidth;
    const height = this.viewHeight;
    const scrollLeft = this.scrollElement.scrollLeft;
    const scrollTop = this.logicalScrollTop();
    const selections = this.focused ? this.normalizedSelections() : [];
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, edge(width, this.dpr), edge(height, this.dpr));
    if (
      !selections.length &&
      !this.highlights.length &&
      this.highlightRow == null &&
      !this.resizeState
    )
      return;

    ctx.save();
    clipBody(this, ctx);
    if (this.highlightRow != null) {
      const windowRow = this.windowMode
        ? this.highlightRow - this.baseRow
        : this.highlightRow;
      if (windowRow >= 0 && windowRow < this.rowCount) {
        const top = this.headerHeight + this.rowOffset(windowRow) - scrollTop;
        ctx.save();
        ctx.globalAlpha = 0.24;
        ctx.fillStyle = this.colorHighlight;
        fillBox(
          ctx,
          this.dpr,
          this.rowHeaderWidth,
          top,
          width - this.rowHeaderWidth,
          this.rowSize(windowRow),
        );
        ctx.restore();
      }
    }
    for (const highlight of this.highlights) {
      if (
        highlight.row < 0 ||
        highlight.row >= this.rowCount ||
        highlight.column < 0 ||
        highlight.column >= this.columns.length
      )
        continue;
      const left = this.columnStarts[highlight.column] - scrollLeft;
      const top = this.headerHeight + this.rowOffset(highlight.row) - scrollTop;
      const current =
        this.currentHighlight?.row === highlight.row &&
        this.currentHighlight?.column === highlight.column;
      ctx.save();
      ctx.globalAlpha = current ? 0.5 : 0.28;
      ctx.fillStyle = current
        ? this.colorCurrentHighlight
        : this.colorHighlight;
      fillBox(
        ctx,
        this.dpr,
        left,
        top,
        this.columnWidths[highlight.column],
        this.rowSize(highlight.row),
      );
      ctx.restore();
    }
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = this.colorAccent;
    for (const selection of selections) {
      const left = this.columnStarts[selection.c0] - scrollLeft;
      const right = this.columnStarts[selection.c1 + 1] - scrollLeft;
      const top = this.headerHeight + this.rowOffset(selection.r0) - scrollTop;
      const bottom =
        this.headerHeight + this.rowOffset(selection.r1 + 1) - scrollTop;
      fillBox(ctx, this.dpr, left, top, right - left, bottom - top);
    }
    ctx.restore();

    if (this.resizeState) {
      ctx.save();
      ctx.strokeStyle = this.colorAccent;
      ctx.lineWidth = edge(1, this.dpr);
      ctx.beginPath();
      if (this.resizeState.hit.row != null) {
        const y =
          this.headerHeight +
          this.rowOffset(this.resizeState.hit.row + 1) -
          scrollTop;
        const center = edge(y, this.dpr) + ctx.lineWidth / 2;
        ctx.moveTo(0, center);
        ctx.lineTo(edge(width, this.dpr), center);
      } else {
        const x = this.resizeState.hit.rowHeader
          ? this.rowHeaderWidth
          : this.columnStarts[this.resizeState.hit.column + 1] - scrollLeft;
        const center = edge(x, this.dpr) + ctx.lineWidth / 2;
        ctx.moveTo(center, 0);
        ctx.lineTo(center, edge(height, this.dpr));
      }
      ctx.stroke();
      ctx.restore();
    }

    if (selections.length) {
      const { firstRow, lastRow } = this.visibleRange();
      this.drawSelectionHeaders(
        ctx,
        firstRow,
        lastRow,
        scrollTop,
        width,
        height,
        selections,
      );
      this.drawActiveOutline(ctx, scrollLeft, scrollTop);
    }
  },

  drawSelectionHeaders(
    ctx,
    firstRow,
    lastRow,
    scrollTop,
    width,
    height,
    selections,
  ) {
    ctx.save();
    ctx.globalAlpha = 0.15;
    ctx.fillStyle = this.colorAccent;
    clipBox(
      ctx,
      this.dpr,
      0,
      this.headerHeight,
      this.rowHeaderWidth,
      height - this.headerHeight,
    );
    for (let row = firstRow; row <= lastRow; row++) {
      if (!selectionContainsRow(selections, row)) continue;
      const top = this.headerHeight + this.rowOffset(row) - scrollTop;
      fillBox(ctx, this.dpr, 0, top, this.rowHeaderWidth, this.rowSize(row));
    }
    ctx.restore();

    const { firstColumn, lastColumn } = this.visibleColumns();
    ctx.save();
    ctx.globalAlpha = 0.15;
    ctx.fillStyle = this.colorAccent;
    clipBox(
      ctx,
      this.dpr,
      this.rowHeaderWidth,
      0,
      width - this.rowHeaderWidth,
      this.headerHeight,
    );
    for (let column = firstColumn; column <= lastColumn; column++) {
      if (!selectionContainsColumn(selections, column)) continue;
      const left = this.columnStarts[column] - this.scrollElement.scrollLeft;
      fillBox(
        ctx,
        this.dpr,
        left,
        0,
        this.columnWidths[column],
        this.headerHeight,
      );
    }
    ctx.restore();
  },

  drawGridLines(
    ctx,
    firstRow,
    lastRow,
    firstColumn,
    lastColumn,
    scrollLeft,
    scrollTop,
    width,
    height,
  ) {
    if (lastRow < firstRow || lastColumn < firstColumn) return;
    ctx.strokeStyle = this.colorBorder;
    ctx.lineWidth = edge(1, this.dpr);
    ctx.beginPath();
    for (
      let columnIndex = firstColumn;
      columnIndex <= lastColumn + 1;
      columnIndex++
    ) {
      const x =
        edge(this.columnStarts[columnIndex] - scrollLeft, this.dpr) +
        ctx.lineWidth / 2;
      ctx.moveTo(x, edge(this.headerHeight, this.dpr));
      ctx.lineTo(x, edge(height, this.dpr));
    }
    for (let rowIndex = firstRow; rowIndex <= lastRow + 1; rowIndex++) {
      const y =
        edge(
          this.headerHeight + this.rowOffset(rowIndex) - scrollTop,
          this.dpr,
        ) +
        ctx.lineWidth / 2;
      ctx.moveTo(edge(this.rowHeaderWidth, this.dpr), y);
      ctx.lineTo(edge(width, this.dpr), y);
    }
    ctx.stroke();
  },

  drawRowHeaders(
    ctx,
    firstRow,
    lastRow,
    scrollTop,
    _width,
    height,
    selections,
  ) {
    ctx.save();
    clipBox(
      ctx,
      this.dpr,
      0,
      this.headerHeight,
      this.rowHeaderWidth,
      height - this.headerHeight,
    );
    ctx.fillStyle = this.colorHeader;
    fillBox(
      ctx,
      this.dpr,
      0,
      this.headerHeight,
      this.rowHeaderWidth,
      height - this.headerHeight,
    );
    for (let rowIndex = firstRow; rowIndex <= lastRow; rowIndex++) {
      const rowHeight = this.rowSize(rowIndex);
      const y = this.headerHeight + this.rowOffset(rowIndex) - scrollTop;
      if (selectionContainsRow(selections, rowIndex)) {
        ctx.save();
        ctx.globalAlpha = 0.15;
        ctx.fillStyle = this.colorAccent;
        fillBox(ctx, this.dpr, 0, y, this.rowHeaderWidth, rowHeight);
        ctx.restore();
      }
      ctx.fillStyle = this.colorMuted;
      const state = this.rowState(rowIndex);
      const label = this.options.formatRowHeader
        ? this.options.formatRowHeader({
            row: this.absoluteRow(rowIndex),
            windowRow: rowIndex,
            record: state.row,
          })
        : this.absoluteRow(rowIndex) + 1;
      ctx.fillText(String(label), CELL_PADDING_X, y + rowHeight / 2);
    }
    ctx.restore();
  },

  drawColumnHeaders(
    ctx,
    firstColumn,
    lastColumn,
    scrollLeft,
    width,
    selections,
  ) {
    ctx.save();
    clipBox(
      ctx,
      this.dpr,
      this.rowHeaderWidth,
      0,
      width - this.rowHeaderWidth,
      this.headerHeight,
    );
    ctx.fillStyle = this.colorHeader;
    fillBox(
      ctx,
      this.dpr,
      this.rowHeaderWidth,
      0,
      width - this.rowHeaderWidth,
      this.headerHeight,
    );
    for (
      let columnIndex = firstColumn;
      columnIndex <= lastColumn;
      columnIndex++
    ) {
      const x = this.columnStarts[columnIndex] - scrollLeft;
      if (selectionContainsColumn(selections, columnIndex)) {
        ctx.save();
        ctx.globalAlpha = 0.15;
        ctx.fillStyle = this.colorAccent;
        fillBox(
          ctx,
          this.dpr,
          x,
          0,
          this.columnWidths[columnIndex],
          this.headerHeight,
        );
        ctx.restore();
      }
      ctx.fillStyle = this.colorText;
      const label = `${this.columns[columnIndex].label}${sortIndicator(
        this.columns[columnIndex].sortDirection,
      )}`;
      ctx.fillText(
        this.fitText(
          label,
          this.columnWidths[columnIndex] - CELL_PADDING_X * 2,
        ),
        x + CELL_PADDING_X,
        this.headerHeight / 2,
      );
    }
    ctx.restore();
  },

  drawCorner(ctx) {
    ctx.fillStyle = this.colorHeader;
    const x = edge(this.rowHeaderWidth, this.dpr);
    const y = edge(this.headerHeight, this.dpr);
    ctx.fillRect(0, 0, x, y);
    ctx.strokeStyle = this.colorBorder;
    ctx.lineWidth = edge(1, this.dpr);
    const offset = ctx.lineWidth / 2;
    ctx.beginPath();
    ctx.moveTo(x + offset, 0);
    ctx.lineTo(x + offset, edge(this.viewHeight, this.dpr));
    ctx.moveTo(0, y + offset);
    ctx.lineTo(edge(this.viewWidth, this.dpr), y + offset);
    ctx.stroke();
  },

  drawActiveOutline(ctx, scrollLeft, scrollTop) {
    if (!this.focused || !this.selection || this.selectionMode !== "cell")
      return;
    const active = this.activeCell();
    const x = this.columnStarts[active.column] - scrollLeft;
    const rowHeight = this.rowSize(active.row);
    const y = this.headerHeight + this.rowOffset(active.row) - scrollTop;
    ctx.save();
    clipBody(this, ctx);
    ctx.strokeStyle = this.colorAccent;
    ctx.lineWidth = edge(2, this.dpr);
    const left = edge(x, this.dpr);
    const top = edge(y, this.dpr);
    ctx.strokeRect(
      left + ctx.lineWidth / 2,
      top + ctx.lineWidth / 2,
      edge(x + this.columnWidths[active.column], this.dpr) -
        left -
        ctx.lineWidth,
      edge(y + rowHeight, this.dpr) - top - ctx.lineWidth,
    );
    ctx.restore();
  },
};

function installGridRenderer(prototype) {
  for (const [name, method] of Object.entries(rendererMethods)) {
    Object.defineProperty(prototype, name, {
      configurable: true,
      writable: true,
      value: method,
    });
  }
}

module.exports = installGridRenderer;
