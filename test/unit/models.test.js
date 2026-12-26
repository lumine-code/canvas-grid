const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  AxisMetrics,
  PagedRowCache,
  MAX_CACHED_PAGES,
  formatCell,
  lowerBound,
} = require("../../lib/canvas-grid");

describe("AxisMetrics", () => {
  it("updates variable sizes and finds items through prefix sums", () => {
    const metrics = new AxisMetrics({ count: 4, defaultSize: 20 });
    assert.equal(metrics.totalSize, 80);
    assert.equal(metrics.offsetAt(3), 60);
    assert.equal(metrics.indexAt(59), 2);
    assert.equal(metrics.indexAt(60), 3);

    metrics.setSize(1, 35);
    assert.deepEqual(
      [...metrics.toArray()],
      [undefined, 35, undefined, undefined],
    );
    assert.equal(metrics.offsetAt(2), 55);
    assert.equal(metrics.totalSize, 95);
    assert.equal(metrics.indexAt(54), 1);
    assert.equal(metrics.indexAt(55), 2);
  });

  it("rebuilds deterministically across insert, delete, reorder, and default changes", () => {
    const metrics = new AxisMetrics({
      count: 3,
      defaultSize: 10,
      sizes: [12, null, 18],
    });
    metrics.insert(1, 2, [7, null]);
    assert.deepEqual(
      Array.from({ length: metrics.count }, (_, index) =>
        metrics.sizeAt(index),
      ),
      [12, 7, 10, 10, 18],
    );
    assert.deepEqual(metrics.delete(2, 1), [undefined]);
    metrics.reorder([3, 0, 2, 1]);
    assert.deepEqual(
      Array.from({ length: metrics.count }, (_, index) =>
        metrics.sizeAt(index),
      ),
      [18, 12, 10, 7],
    );
    metrics.setDefaultSize(16);
    assert.equal(metrics.sizeAt(2), 16);
    assert.equal(metrics.totalSize, 53);
  });

  it("matches a direct model through randomized point updates and lookups", () => {
    let seed = 0x5eed;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const expected = new Array(256).fill(24);
    const metrics = new AxisMetrics({
      count: expected.length,
      defaultSize: 24,
    });
    for (let operation = 0; operation < 1000; operation++) {
      const index = Math.floor(random() * expected.length);
      const size = 8 + Math.floor(random() * 64);
      expected[index] = size;
      metrics.setSize(index, size);
      const probe = random() * expected.reduce((sum, value) => sum + value, 0);
      let directIndex = 0;
      let offset = expected[0];
      while (directIndex < expected.length - 1 && offset <= probe) {
        directIndex++;
        offset += expected[directIndex];
      }
      assert.equal(metrics.indexAt(probe), directIndex);
    }
    assert.equal(
      metrics.totalSize,
      expected.reduce((sum, value) => sum + value, 0),
    );
  });
});

describe("PagedRowCache", () => {
  it("does not start a retired request on the replacement loader", async (t) => {
    const first = t.mock.fn(() => [[1]]);
    const second = t.mock.fn(() => [[2]]);
    const cache = new PagedRowCache({ rowCount: 1, fetchRows: first });
    t.after(() => cache.destroy());
    const retired = cache.row(0);
    cache.configure({ fetchRows: second });
    assert.deepEqual(await cache.row(0), [2]);
    assert.equal(await retired, undefined);
    assert.equal(first.mock.callCount(), 0);
    assert.equal(second.mock.callCount(), 1);
  });

  it("does not adopt a newer copy of the same page or report a retired error", async (t) => {
    const page = Promise.withResolvers();
    const started = Promise.withResolvers();
    const onDidError = t.mock.fn();
    let first = true;
    const cache = new PagedRowCache({
      rowCount: 3,
      pageSize: 1,
      onDidError,
      fetchRows({ signal }) {
        if (!first) return [["current"]];
        first = false;
        started.resolve(signal);
        return page.promise;
      },
    });
    t.after(() => cache.destroy());
    const previous = cache.row(0);
    const signal = await started.promise;
    cache.retainPages([]);
    assert.equal(signal.aborted, true);
    assert.deepEqual(await cache.row(0), ["current"]);
    assert.equal(await previous, undefined);
    page.reject(new Error("late"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(onDidError.mock.callCount(), 0);
    assert.deepEqual(cache.stateForRow(0).row, ["current"]);
  });

  it("keeps at most three requested pages", async () => {
    const calls = [];
    const cache = new PagedRowCache({
      rowCount: 100,
      pageSize: 5,
      fetchRows: ({ offset, limit, pageIndex }) => {
        calls.push({ offset, limit, pageIndex });
        return Array.from({ length: limit }, (_, index) => [offset + index]);
      },
    });

    await cache.retainPages([0, 1, 2, 3, 4]);
    assert.equal(cache.size, MAX_CACHED_PAGES);
    assert.deepEqual(
      calls.map((call) => call.pageIndex),
      [0, 1, 2],
    );

    await cache.retainPages([8, 9, 10]);
    assert.equal(cache.size, MAX_CACHED_PAGES);
    assert.equal(cache.stateForRow(0).status, "missing");
    assert.deepEqual(cache.stateForRow(45).row, [45]);
    cache.destroy();
  });

  it("ignores a page that resolves after its generation was cleared", async () => {
    let resolvePage;
    const cache = new PagedRowCache({
      rowCount: 20,
      pageSize: 5,
      fetchRows: () => new Promise((resolve) => (resolvePage = resolve)),
    });
    const loading = cache.loadPage(0);
    await Promise.resolve();
    cache.clear();
    resolvePage([["stale"]]);
    await loading;

    assert.equal(cache.stateForRow(0).status, "missing");
    cache.destroy();
  });
});

describe("canvas-grid helpers", () => {
  it("keeps standalone models identical to the entrypoint exports", () => {
    assert.equal(require("../../lib/axis-metrics"), AxisMetrics);
    assert.equal(require("../../lib/paged-row-cache"), PagedRowCache);
  });

  it("formats nulls and binary values without expanding them", () => {
    assert.equal(formatCell(null), "NULL");
    assert.equal(formatCell(Buffer.from([1, 2, 3])), "[BLOB 3 bytes]");
  });

  it("finds insertion points in prefix offsets", () => {
    assert.equal(lowerBound([40, 100, 180], 39), 0);
    assert.equal(lowerBound([40, 100, 180], 100), 1);
    assert.equal(lowerBound([40, 100, 180], 181), 3);
  });
});
