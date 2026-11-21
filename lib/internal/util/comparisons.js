'use strict';

// Cork — port of Node's lib/internal/util/comparisons.js deep-equality
// engine (isDeepEqual / isDeepStrictEqual), covering the object types the
// upstream assert suite exercises: Date, RegExp, Error, Map, Set, WeakMap,
// WeakSet, ArrayBuffer, SharedArrayBuffer, TypedArray, DataView, boxed
// primitives, symbols, prototypes and circular references.

const {
  isBoxedPrimitive,
  isDate,
  isRegExp,
  isTypedArray,
  isUint8Array,
  isNativeError,
} = require('internal/util/types');

function getCtx() { return undefined; }
void getCtx;

const getPrototypeOf = Object.getPrototypeOf;
const objectProto = Object.prototype;
const getOwnEnum = Object.prototype.hasOwnProperty;
const enumSymbolKeys = Object.getOwnPropertySymbols;
const getOwnEnumPropSymbols = (obj) => {
  const symbols = enumSymbolKeys(obj);
  const keys = [];
  for (const sym of symbols) {
    const desc = Object.getOwnPropertyDescriptor(obj, sym);
    if (desc && desc.enumerable) keys.push(sym);
  }
  return keys;
};

function getKeys(val) {
  const keys = [];
  const symbols = [];
  for (const key of Object.keys(val)) keys.push(key);
  for (const sym of getOwnEnumPropSymbols(val)) symbols.push(sym);
  return { keys, symbols };
}

function isTypedArrayWrapper(val) {
  return val !== null && typeof val === 'object' && isTypedArray(val);
}

// Compare two ArrayBuffers byte-by-byte (Node's areSameTypedArrayContents).
function arrayBufferEquals(a, b, byteOffset, length) {
  const va = new Uint8Array(a, byteOffset, length);
  const vb = new Uint8Array(b, 0, length);
  for (let i = 0; i < length; i++) {
    if (va[i] !== vb[i]) return false;
  }
  return true;
}

function typedArrayEquals(a, b) {
  const ta = a.constructor;
  if (ta !== b.constructor) return false;
  if (a.byteLength !== b.byteLength) return false;
  const ba = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const bb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < ba.length; i++) {
    if (ba[i] !== bb[i]) return false;
  }
  return true;
}

function dataViewEquals(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  return arrayBufferEquals(a.buffer, b.buffer, a.byteOffset, a.byteLength);
}

function arrayBufferContentEquals(a, b) {
  // a and b are ArrayBuffer/SharedArrayBuffer instances.
  if (a.byteLength !== b.byteLength) return false;
  const ua = new Uint8Array(a);
  const ub = new Uint8Array(b);
  for (let i = 0; i < ua.length; i++) {
    if (ua[i] !== ub[i]) return false;
  }
  return true;
}

function mapEquals(a, b, strict, memo) {
  if (a.size !== b.size) return false;
  for (const [key, val] of a) {
    if (!b.has(key)) {
      // Node's deepStrictEqual compares Map keys by identity first, then
      // by deep equality for object keys.
      let found = false;
      for (const [otherKey, otherVal] of b) {
        if (innerDeepEqual(key, otherKey, strict, memo) &&
            innerDeepEqual(val, otherVal, strict, memo)) {
          found = true;
          b.delete === undefined; // no-op; Map key iteration is fine
          break;
        }
      }
      if (!found) return false;
    } else if (!innerDeepEqual(val, b.get(key), strict, memo)) {
      return false;
    }
  }
  return true;
}

function setEquals(a, b, strict, memo) {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) {
      let found = false;
      for (const other of b) {
        if (innerDeepEqual(value, other, strict, memo)) {
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
  }
  return true;
}

function boxedPrimitiveEquals(a, b) {
  const ta = typeof a;
  const tb = typeof b;
  // Same boxed type with equal primitives:
  if (ta === tb) {
    if (a === b) {
      if (a === 0) return true;
      return true;
    }
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Object.is(a.valueOf(), b.valueOf());
  }
  // Boxed vs unboxed (loose comparison handles it via ==).
  return null; // caller decides
}

function keysCheck(a, b, strict, memo) {
  // Own enumerable string keys + symbols, then values.
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(b, keysA[i]) ||
        !innerDeepEqual(a[keysA[i]], b[keysA[i]], strict, memo)) {
      return false;
    }
  }
  const symbolsA = getOwnEnumPropSymbols(a);
  const symbolsB = getOwnEnumPropSymbols(b);
  if (symbolsA.length !== symbolsB.length) return false;
  for (let i = 0; i < symbolsA.length; i++) {
    const sym = symbolsA[i];
    if (!Object.prototype.propertyIsEnumerable.call(b, sym) ||
        !innerDeepEqual(a[sym], b[sym], strict, memo)) {
      return false;
    }
  }
  return true;
}

function areSimilarRegExps(a, b) {
  return a.source === b.source && a.flags === b.flags;
}

function areSimilarErrors(a, b) {
  // Node: same name, same message; cause compared deeply when present.
  return a.name === b.name && a.message === b.message;
}

function dateEquals(a, b) {
  const aTime = a.getTime();
  const bTime = b.getTime();
  // NaN time (Invalid Date): equal if both are Invalid.
  return Number.isNaN(aTime) ? Number.isNaN(bTime) : aTime === bTime;
}

// Node's valueFromPrimitive / primitive comparison fast path.
function primitiveEqual(a, b, strict) {
  if (a === b) {
    if (a === 0) return strict ? Object.is(a, b) : true;
    return true;
  }
  if (strict) return Object.is(a, b);
  // eslint-disable-next-line eqeqeq
  return a == b;
}

function innerDeepEqual(val1, val2, strict, memo) {
  // Primitives fast path.
  if (typeof val1 !== 'object' || val1 === null ||
      typeof val2 !== 'object' || val2 === null) {
    // Boxed primitive vs primitive: strict compares boxed valueOf equality.
    if (strict) {
      const b1 = isBoxedPrimitive(val1);
      const b2 = isBoxedPrimitive(val2);
      if (b1 && !b2) return Object.is(val1.valueOf(), val2);
      if (b2 && !b1) return Object.is(val1, val2.valueOf());
    }
    return primitiveEqual(val1, val2, strict);
  }

  // Both are objects from here.
  if (val1 === val2) return true;

  // Circular-reference memo: a === b pair already assumed equal.
  if (memo && memo.has(val1)) return memo.get(val1) === val2;

  // Boxed primitives: strict requires same prototype and value equality.
  const boxed1 = isBoxedPrimitive(val1);
  const boxed2 = isBoxedPrimitive(val2);
  if (boxed1 || boxed2) {
    if (boxed1 !== boxed2) {
      if (strict) return false;
      // Loose: boxed 5 == primitive 5
      // eslint-disable-next-line eqeqeq
      return val1 == val2;
    }
    if (getPrototypeOf(val1) !== getPrototypeOf(val2)) return false;
    return Object.is(val1.valueOf(), val2.valueOf());
  }

  if (strict && getPrototypeOf(val1) !== getPrototypeOf(val2)) {
    return false;
  }

  // Type-specific checks.
  if (isDate(val1)) {
    if (!isDate(val2)) return false;
    return dateEquals(val1, val2);
  }
  if (isRegExp(val1)) {
    if (!isRegExp(val2)) return false;
    return areSimilarRegExps(val1, val2);
  }
  if (isNativeError(val1)) {
    if (!isNativeError(val2)) return false;
    // Node compares name, message, and cause.
    if (!areSimilarErrors(val1, val2)) return false;
    if (!Object.is(val1.cause, val2.cause)) {
      if (val1.cause === undefined && val2.cause === undefined) {
        // fall through
      } else if (!innerDeepEqual(val1.cause, val2.cause, strict, memo)) {
        return false;
      }
    }
    // Additional own enumerable properties.
    return keysCheck(val1, val2, strict, memo);
  }
  if (isTypedArray(val1)) {
    if (!isTypedArray(val2)) return false;
    return typedArrayEquals(val1, val2);
  }
  if (ArrayBuffer.isView(val1)) {
    if (!ArrayBuffer.isView(val2)) return false;
    if (getPrototypeOf(val1) !== getPrototypeOf(val2)) return false;
    return dataViewEquals(val1, val2);
  }
  if (val1 instanceof ArrayBuffer || val1 instanceof SharedArrayBuffer) {
    if (!(val2 instanceof ArrayBuffer) && !(val2 instanceof SharedArrayBuffer)) return false;
    return arrayBufferContentEquals(val1, val2);
  }
  if (val1 instanceof Map) {
    if (!(val2 instanceof Map)) return false;
    if (memo && memo.has(val1)) return memo.get(val1) === val2;
    if (memo) memo.set(val1, val2);
    return mapEquals(val1, val2, strict, memo);
  }
  if (val1 instanceof Set) {
    if (!(val2 instanceof Set)) return false;
    return setEquals(val1, val2, strict, memo);
  }
  if (val1 instanceof WeakMap) {
    // Weak containers compare by identity only (Node: ===, already handled).
    return false;
  }
  if (val1 instanceof WeakSet) {
    return false;
  }
  if (typeof val1 === 'function' || typeof val2 === 'function') {
    // Functions compare by identity only (handled above).
    return false;
  }

  // Plain objects, arrays, and class instances.
  if (Array.isArray(val1)) {
    if (!Array.isArray(val2)) return false;
    if (val1.length !== val2.length) return false;
  }

  if (memo) memo.set(val1, val2);
  return keysCheck(val1, val2, strict, memo);
}

function isDeepEqual(a, b) {
  return innerDeepEqual(a, b, false, new Map());
}

function isDeepStrictEqual(a, b) {
  return innerDeepEqual(a, b, true, new Map());
}

// Node's partial deep-equality: every key present in `expected` must
// deep-equal the corresponding key in `actual` (recursively).
function partialDeepEqual(actual, expected, strict) {
  function walk(a, b, memo) {
    if (typeof b !== 'object' || b === null) {
      return strict ? Object.is(a, b) : (a === b || (Number.isNaN(a) && Number.isNaN(b)));
    }
    if (typeof a !== 'object' || a === null) return false;
    if (memo.has(b)) return true;
    memo.set(b, a);
    if (Array.isArray(b)) {
      if (!Array.isArray(a)) return false;
      for (let i = 0; i < b.length; i++) {
        if (i in b && !walk(a[i], b[i], memo)) return false;
      }
      return true;
    }
    for (const key of Object.keys(b)) {
      const bv = b[key];
      const av = a[key];
      if (typeof bv === 'object' && bv !== null) {
        if (!walk(av, bv, memo)) return false;
      } else if (strict ? !Object.is(av, bv) : !(av === bv)) {
        return false;
      }
    }
    for (const sym of getOwnEnumPropSymbols(b)) {
      if (!Object.is(a[sym], b[sym])) return false;
    }
    return true;
  }
  return walk(actual, expected, new Map());
}

module.exports = {
  isDeepEqual,
  isDeepStrictEqual,
  partialDeepEqual,
  getKeys,
  getOwnEnumPropSymbols,
  typedArrayEquals,
  dataViewEquals,
  arrayBufferContentEquals,
  isTypedArrayWrapper,
};
