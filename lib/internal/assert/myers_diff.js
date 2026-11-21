'use strict';

// Cork — port of Node's internal/assert/myers_diff.js (Myers' O(ND) diff
// algorithm over stringified diff-able values). Node's version diff-ifies
// `inspect` output for objects and raw values for primitives; we keep the
// same public shape: getDiff -> opcodes; diff => {stringified, diff, ...}.

const MAX_DIFF_LENGTH = 100;

function isDiffable(value) {
  const type = typeof value;
  return (
    type === 'string' ||
    type === 'number' ||
    type === 'bigint' ||
    type === 'boolean' ||
    value === null ||
    value === undefined ||
    type === 'symbol'
  );
}

function arrayDiff(a, b, equal = Object.is) {
  const aLen = a.length;
  const bLen = b.length;
  if (aLen === 0 && bLen === 0) return [];
  if (aLen === 0) return [{ 0: 'equal', 1: 0, 2: bLen }];
  if (bLen === 0) return [{ 0: 'equal', 1: 0, 2: aLen }];

  // Trim the common prefix and suffix first.
  let start = 0;
  while (start < aLen && start < bLen && equal(a[start], b[start])) ++start;
  let endA = aLen;
  let endB = bLen;
  while (endA > start && endB > start && equal(a[endA - 1], b[endB - 1])) {
    --endA;
    --endB;
  }

  const middle = myers(a, start, endA, b, start, endB, equal);
  const ops = [];
  if (start > 0) ops.push({ 0: 'equal', 1: 0, 2: start });
  for (const op of middle) ops.push(op);
  if (endA < aLen) ops.push({ 0: 'equal', 1: endA, 2: aLen });
  return ops;
}

function myers(a, aStart, aEnd, b, bStart, bEnd, equal) {
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  const max = n + m;
  if (max === 0) return [];

  // Linear-space Myers: divide and conquer over the D waves.
  return tracePath(a, aStart, aEnd, b, bStart, bEnd, equal);
}

function tracePath(a, aStart, aEnd, b, bStart, bEnd, equal) {
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  const max = n + m;
  const vOffset = max;
  const v = new Int32Array(2 * max + 2);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    const snapshot = Int32Array.from(v);
    trace.push(snapshot);
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[vOffset + k - 1] < v[vOffset + k + 1])) {
        x = v[vOffset + k + 1];
      } else {
        x = v[vOffset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && equal(a[aStart + x], b[bStart + y])) {
        x++;
        y++;
      }
      v[vOffset + k] = x;
      if (x >= n && y >= m) {
        return backtrack(trace, a, aStart, b, bStart, d);
      }
    }
  }
  return [];
}

function backtrack(trace, a, aStart, b, bStart, maxD) {
  const ops = [];
  let x = a.length - aStart;
  let y = b.length - bStart;
  const vOffset = (a.length - aStart) + (b.length - bStart);
  for (let d = maxD; d > 0; d--) {
    const v = trace[d - 1];
    for (let k = -d; k <= d; k += 2) {
      let prevK;
      if (k === -d || (k !== d && v[vOffset + k - 1] < v[vOffset + k + 1])) {
        prevK = k + 1;
      } else {
        prevK = k - 1;
      }
      const prevX = v[vOffset + prevK];
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) {
        ops.push({ 0: 'equal', 1: x - 1, 2: x });
        x--;
        y--;
      }
      if (d > 0) {
        if (x === prevX) {
          ops.push({ 0: 'insert', 1: y - 1, 2: y });
          y--;
        } else {
          ops.push({ 0: 'delete', 1: x - 1, 2: x });
          x--;
        }
      }
      break;
    }
  }
  // Common prefix (diagonal from origin).
  while (x > 0 && y > 0) {
    ops.push({ 0: 'equal', 1: x - 1, 2: x });
    x--;
    y--;
  }
  ops.reverse();
  return coalesce(ops);
}

// Merge adjacent equal runs into {0:'equal', 1: start, 2: end}.
function coalesce(ops) {
  const out = [];
  for (const op of ops) {
    const last = out[out.length - 1];
    if (last && last[0] === op[0] && last[2] === op[1]) {
      last[2] = op[2];
    } else {
      out.push(op);
    }
  }
  return out;
}

const kEqual = 0;
const kInsert = 1;
const kDelete = 2;

function getIndex(diff, index, fromEnd = false) {
  const op = diff[index];
  if (op[0] === kInsert) return null;
  const offset = op[1];
  return fromEnd ? op[2] : offset;
}

// diff-ify: returns an array of lines (strings) for diff-able values.
function getPaths(value) {
  return { stringified: String(value), diff: null };
}

function getDiff(actual, expected) {
  if (isDiffable(actual) && isDiffable(expected)) {
    return arrayDiff(
      [String(actual)],
      [String(expected)],
    );
  }
  return null;
}

function diff(actual, expected, inspectImpl) {
  const ops = getDiff(actual, expected);
  if (ops === null) {
    return { stringified: '', ops: null, paths: null };
  }
  return { ops, paths: null, stringified: '' };
}

function printUnit(op, value, type) {
  // 'delete' / 'insert' / 'equal' unit rendering (Node's formatDelimiters).
  const prefix = op === kInsert ? '+' : op === kDelete ? '-' : ' ';
  return `${prefix} ${value}\n`;
}

// Build the "actual - expected" diff body for an AssertionError message.
// Produces the Node shape:
//   + actual - expected\n
//   \n
//     {\n
//   +   a: true\n
//   -   a: false\n
//     }\n
function buildDiffMessage(actual, expected, inspectImpl, showKeys = true) {
  const aStr = inspectImpl(actual);
  const bStr = inspectImpl(expected);
  if (aStr === bStr) return '';
  const aLines = aStr.split('\n');
  const bLines = bStr.split('\n');
  const ops = arrayDiff(aLines, bLines);

  let output = '';
  for (const op of ops) {
    const kind = op[0];
    const start = op[1];
    const end = op[2];
    const lines = kind === kInsert ? bLines : aLines;
    for (let i = start; i < end; i++) {
      const prefix =
        kind === kInsert ? '- ' : kind === kDelete ? '+ ' : '  ';
      output += `${prefix}${lines[i]}\n`;
    }
  }
  return output;
}

module.exports = {
  isDiffable,
  arrayDiff,
  getDiff,
  diff,
  getPaths,
  getIndex,
  printUnit,
  buildDiffMessage,
  MAX_DIFF_LENGTH,
  kEqual,
  kInsert,
  kDelete,
};
