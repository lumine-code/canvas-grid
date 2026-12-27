"use strict";

const PROBE_LENGTH = 128;
let segmenter;

function boundary(text, index) {
  if (index === 0 || index === text.length) return index;
  const before = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  if (before < 128 && next < 128) {
    return before === 13 && next === 10 ? index - 1 : index;
  }

  // Include the complete code point to the right of a possible boundary.
  // Keep the prefix so flags, joiners and combining marks retain their context.
  segmenter ??= new Intl.Segmenter("und", { granularity: "grapheme" });
  return segmenter.segment(text.slice(0, index + 2)).containing(index).index;
}

// Layout and hover need an exact width only up to the column's limit. Once
// a prefix overflows, the rest of a long value need not be sent to Canvas.
function measurePrefix(ctx, text, limit) {
  for (let size = PROBE_LENGTH; size < text.length; size *= 2) {
    const end = boundary(text, size);
    if (!end) continue;
    const width = ctx.measureText(text.slice(0, end)).width;
    if (width > limit) return { width, end };
  }
  return { width: ctx.measureText(text).width, end: text.length };
}

function widthUpTo(ctx, text, limit) {
  return text.length <= PROBE_LENGTH
    ? ctx.measureText(text).width
    : measurePrefix(ctx, text, limit).width;
}

function fitText(ctx, text, limit) {
  const { width, end } = measurePrefix(ctx, text, limit);
  if (width <= limit) return text;
  const ellipsis = "…";
  let low = 0;
  let high = end;
  let fitted = 0;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const stop = boundary(text, middle);
    if (
      stop === 0 ||
      ctx.measureText(text.slice(0, stop) + ellipsis).width <= limit
    ) {
      fitted = stop;
      low = middle;
    } else {
      high = stop - 1;
    }
  }
  return text.slice(0, fitted) + ellipsis;
}

module.exports = { fitText, widthUpTo };
