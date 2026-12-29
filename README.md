# canvas-grid

Render large tabular datasets in an interactive canvas grid.

The grid keeps its DOM fixed while drawing only the visible rows and columns. It supports in-memory rows, offset-backed paging and explicit keyset windows without coupling the renderer to an application framework.

## Features

- **Bounded rendering**: an inset scrollport and two fixed canvases cover arbitrarily large logical grids without creating one element per cell or placing scrollbars over pinned headers.
- **Flexible data**: use an in-memory row array, an asynchronous offset loader or a keyset window managed by the host.
- **Fast geometry**: prefix-sum axis metrics provide variable item sizes, offset queries and hit-testing without scanning an axis.
- **Interaction**: spreadsheet-style anchor and active-cell navigation, row and column header selection, optional Alt-click sorting, resizing and bounded clipboard export are available through a host-neutral API.
- **Accessible focus**: an active-descendant mirror and live region expose the focused cell while the canvases remain hidden from assistive technology.
- **Host adapters**: commands, clipboard, theme events, notifications and animation scheduling can be injected by the consumer.

## Installation

```sh
npm install @lumine-code/canvas-grid
```

## Usage

```js
const { CanvasGrid } = require("@lumine-code/canvas-grid");

const grid = new CanvasGrid({
  columns: ["Name", "Value"],
  rows: [
    ["alpha", 1],
    ["beta", 2],
  ],
  ariaLabel: "Values",
});

document.body.appendChild(grid.element);
```

Call `destroy()` before discarding a grid. Consumers that use paged data should also treat every `fetchRows` signal as authoritative and stop work when it is aborted.

Replacing a source or destroying the grid retires pending reads. If this happens while rows or cells are loading, `copySelection()` resolves to `null` without writing to the clipboard. Late confirmations, page results and navigation errors are ignored. Updating column widths or labels preserves pending reads when column keys stay in the same order. A window can append rows or update metadata during a read if it keeps the original row objects at the same positions and the same base row.

Pass `rowCount` with `fetchRows({offset, limit, signal})` for offset paging, or `baseRow`, `windowRows`, `hasPrevious`, `hasNext` and boundary callbacks for a host-managed keyset window. An ordinary `rows` array selects the unbounded in-memory mode. Set `copyRows: false` only when the host owns the outer array and keeps its row objects stable.

Columns may define `formatCell(value, row, rowIndex)` for plain text or `paintCell(context, details)` for custom synchronous drawing. Painters receive a clipped context and must not retain it. Use `rowMetrics` to share an `AxisMetrics` instance with a model that owns variable row heights.

Hosts can update callbacks and interaction flags with `updateOptions(patch)`, replace shared row geometry with `setRowMetrics(metrics)`, and manage widths through `setColumnWidth`, `setColumnWidths`, `resetColumnWidths` and `setRowHeaderWidth`. `setResizable({columns, rows})` controls resize hit-testing without reaching into renderer state.

`getViewportRect()`, `getCellRect(row, column)`, `getColumnRect(column)` and `getRowRect(row)` return DOMRect-like client coordinates; item rects also include `viewportX`, `viewportY` and `visible`. Use `onDidScroll`, `getScrollState` and `setScrollState` to synchronize an editor or another overlay, and use `measureText` with `getFontMetrics` instead of accessing the canvas context.

When the host calls `paintScrollFrame()`, scroll observers run in the same frame as the canvas paint. A native scroll notification at that offset only refreshes data requests. An overlay can therefore stay aligned without waiting another frame or updating twice.

`onDidNavigate(callback)` reports a handled navigation or reveal attempt, including a target already visible or clamped at a boundary. Nested navigation methods emit once; focus, drawing, resizing and state restoration do not emit. Dispose the returned subscription with the host view. A host can use this signal to briefly reveal its scrollbar without coupling the grid to a particular scrollbar implementation.

Call `setScrollEndInset(pixels)` with the height of an overflowing horizontal overlay scrollbar so the final row can scroll above it. The grid extends its own physical scroll range and uses the unobscured height for cell reveal while keeping the full canvas viewport. Pass zero when horizontal overflow ends or the scrollbar already occupies a reserved gutter.

In Lumine, the renderer inherits the shared `--data-grid-*` theme tokens for dimensions and semantic colors. A host can override one grid locally with the corresponding `--canvas-grid-*` token without changing the editor-wide table style. Dimensions accept CSS lengths, including `em`, `rem`, and `calc()`; the attached grid resolves them to pixels. Colors are resolved through CSS too, including relative colors and `currentColor`.

Set a solid CSS background color on the grid element to allow subpixel text smoothing where available. The grid paints that color on an opaque base canvas and keeps selections on a transparent overlay. Transparent backgrounds and background images keep the base transparent. Custom cell painters should fill their own backgrounds when erasing content on an opaque surface.

When moving a grid between documents, call `grid.bindDocument(targetDocument)` to rebind resize observation, drawing, pointer capture and DPI while retaining rows, selection and scroll state. The constructor also accepts `document` for a grid created directly in another window.

## Exports

- `CanvasGrid`: the canvas surface, interaction state and optional row cache.
- `AxisMetrics`: variable-size axis geometry backed by prefix sums.
- `PagedRowCache`: a generation-safe three-page offset cache.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
