'use strict';

// Cork — port of Node's lib/internal/util/types predicate helpers.

const {
  getPrototypeOf,
} = Object;

const toString = Object.prototype.toString;

function isStringObject(val) {
  if (val === null || typeof val !== 'object') return false;
  try { String.prototype.valueOf.call(val); return true; } catch { return false; }
}

function isNumberObject(val) {
  if (val === null || typeof val !== 'object') return false;
  try { Number.prototype.valueOf.call(val); return true; } catch { return false; }
}

function isBooleanObject(val) {
  if (val === null || typeof val !== 'object') return false;
  try { Boolean.prototype.valueOf.call(val); return true; } catch { return false; }
}

function isSymbolObject(val) {
  if (val === null || typeof val !== 'object') return false;
  try { Symbol.prototype.valueOf.call(val); return true; } catch { return false; }
}

function isBigIntObject(val) {
  if (val === null || typeof val !== 'object') return false;
  try { BigInt.prototype.valueOf.call(val); return true; } catch { return false; }
}

function isBoxedPrimitive(val) {
  return isStringObject(val) ||
         isNumberObject(val) ||
         isBooleanObject(val) ||
         isSymbolObject(val) ||
         isBigIntObject(val);
}

function isDate(val) {
  return val instanceof Date || (val !== null && typeof val === 'object' && toString.call(val) === '[object Date]');
}

function isRegExp(val) {
  return val instanceof RegExp || (val !== null && typeof val === 'object' && toString.call(val) === '[object RegExp]');
}

function isNativeError(val) {
  return val instanceof Error || (val !== null && typeof val === 'object' && toString.call(val) === '[object Error]');
}

// Cross-realm-safe predicates: `instanceof` fails for objects from other JSC
// realms (vm contexts), so fall back to Symbol.toStringTag /
// Object.prototype.toString, exactly as Node's native (V8) predicates do
// across contexts.
function isPromise(val) {
  return val instanceof Promise || (val !== null && typeof val === 'object' && toString.call(val) === '[object Promise]');
}

function isMap(val) {
  return val instanceof Map || (val !== null && typeof val === 'object' && toString.call(val) === '[object Map]');
}

function isSet(val) {
  return val instanceof Set || (val !== null && typeof val === 'object' && toString.call(val) === '[object Set]');
}

function isWeakMap(val) {
  return val instanceof WeakMap || (val !== null && typeof val === 'object' && toString.call(val) === '[object WeakMap]');
}

function isWeakSet(val) {
  return val instanceof WeakSet || (val !== null && typeof val === 'object' && toString.call(val) === '[object WeakSet]');
}

function isMapIterator(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object Map Iterator]';
}

function isSetIterator(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object Set Iterator]';
}

function isArgumentsObject(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object Arguments]';
}

function isGeneratorFunction(val) {
  return typeof val === 'function' && toString.call(val) === '[object GeneratorFunction]';
}

function isAsyncFunction(val) {
  return typeof val === 'function' && toString.call(val) === '[object AsyncFunction]';
}

function isGeneratorObject(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object Generator]';
}

function isTypedArray(val) {
  return ArrayBuffer.isView(val) && !(val instanceof DataView);
}

function isUint8Array(val) {
  return val instanceof Uint8Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Uint8Array');
}

function isUint8ClampedArray(val) {
  return val instanceof Uint8ClampedArray || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Uint8ClampedArray');
}

function isUint16Array(val) {
  return val instanceof Uint16Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Uint16Array');
}

function isUint32Array(val) {
  return val instanceof Uint32Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Uint32Array');
}

function isInt8Array(val) {
  return val instanceof Int8Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Int8Array');
}

function isInt16Array(val) {
  return val instanceof Int16Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Int16Array');
}

function isInt32Array(val) {
  return val instanceof Int32Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Int32Array');
}

function isFloat16Array(val) {
  return typeof Float16Array === 'function' &&
    (val instanceof Float16Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Float16Array'));
}

function isFloat32Array(val) {
  return val instanceof Float32Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Float32Array');
}

function isFloat64Array(val) {
  return val instanceof Float64Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Float64Array');
}

function isBigInt64Array(val) {
  return val instanceof BigInt64Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'BigInt64Array');
}

function isBigUint64Array(val) {
  return val instanceof BigUint64Array || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'BigUint64Array');
}

function isArrayBuffer(val) {
  return val instanceof ArrayBuffer || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'ArrayBuffer');
}

function isSharedArrayBuffer(val) {
  return typeof SharedArrayBuffer === 'function' &&
    (val instanceof SharedArrayBuffer || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'SharedArrayBuffer'));
}

function isAnyArrayBuffer(val) {
  return isArrayBuffer(val) || isSharedArrayBuffer(val);
}

const kTypedArrayTags = new Set([
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
  'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float16Array', 'Float32Array', 'Float64Array',
  'BigInt64Array', 'BigUint64Array', 'DataView',
]);

function isArrayBufferView(val) {
  if (ArrayBuffer.isView(val)) return true;
  return val !== null && typeof val === 'object' &&
    kTypedArrayTags.has(val[Symbol.toStringTag]);
}

function isDataView(val) {
  return val instanceof DataView || (val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'DataView');
}

// KeyObject lives in lib/crypto.js; lazy-require to avoid load-order cycles.
let KeyObjectClass;
function isKeyObject(val) {
  if (KeyObjectClass === undefined) {
    try {
      KeyObjectClass = require('crypto').KeyObject || null;
    } catch {
      KeyObjectClass = null;
    }
  }
  return KeyObjectClass !== null && val instanceof KeyObjectClass;
}

function isCryptoKey() { return false; }
function isExternalValue() { return false; }
function isModuleNamespaceObject(val) {
  return val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'Module';
}

function isWebAssemblyMemory() { return false; }
function isWebAssemblyGlobal() { return false; }
function isWebAssemblyInstance() { return false; }
function isWebAssemblyModule() { return false; }
function isWebAssemblyTable() { return false; }

// WHATWG URL (lib/url.js exposes Symbol.toStringTag 'URL'; the symbol is realm
// shared, so this is cross-realm safe like Node's internal/url isURL).
function isURL(val) {
  return val !== null && typeof val === 'object' && val[Symbol.toStringTag] === 'URL';
}

function isProxy(val) {
  void val;
  return false;
}

module.exports = {
  isStringObject,
  isNumberObject,
  isBooleanObject,
  isSymbolObject,
  isBigIntObject,
  isBoxedPrimitive,
  isDate,
  isRegExp,
  isNativeError,
  isPromise,
  isMap,
  isSet,
  isWeakMap,
  isWeakSet,
  isMapIterator,
  isSetIterator,
  isArgumentsObject,
  isGeneratorFunction,
  isAsyncFunction,
  isGeneratorObject,
  isTypedArray,
  isUint8Array,
  isUint8ClampedArray,
  isUint16Array,
  isUint32Array,
  isInt8Array,
  isInt16Array,
  isInt32Array,
  isFloat32Array,
  isFloat64Array,
  isBigInt64Array,
  isBigUint64Array,
  isArrayBuffer,
  isSharedArrayBuffer,
  isAnyArrayBuffer,
  isArrayBufferView,
  isDataView,
  isURL,
  isFloat16Array,
  isKeyObject,
  isCryptoKey,
  isExternal: isExternalValue,
  isExternalValue,
  isModuleNamespaceObject,
  isWebAssemblyMemory,
  isWebAssemblyGlobal,
  isWebAssemblyInstance,
  isWebAssemblyModule,
  isWebAssemblyTable,
  isProxy,
};
void getPrototypeOf;
