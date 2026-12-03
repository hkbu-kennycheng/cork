'use strict';

// Cork — port of Node's lib/internal/util/types predicate helpers.

const {
  getPrototypeOf,
} = Object;

const toString = Object.prototype.toString;
const abByteLengthGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;
const sabByteLengthGet = typeof SharedArrayBuffer === 'function'
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get
  : undefined;
const dvByteLengthGet = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')?.get;
const typedArrayTagGet = Object.getOwnPropertyDescriptor(
  getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag
)?.get;
const regExpSourceGet = Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')?.get;
const regExpDotAllGet = Object.getOwnPropertyDescriptor(RegExp.prototype, 'dotAll')?.get;

function isTypedArrayNamed(val, tag) {
  if (!ArrayBuffer.isView(val)) return false;
  if (typedArrayTagGet) {
    try { return typedArrayTagGet.call(val) === tag; } catch { return false; }
  }
  return !isDataView(val) && toString.call(val) === `[object ${tag}]`;
}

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
  if (val === null || typeof val !== 'object') return false;
  try { Date.prototype.getTime.call(val); return true; } catch { return false; }
}

function isRegExp(val) {
  if (val === null || typeof val !== 'object') return false;
  if (regExpSourceGet && regExpDotAllGet) {
    try {
      return regExpSourceGet.call(val) !== undefined &&
        typeof regExpDotAllGet.call(val) === 'boolean';
    } catch {
      return false;
    }
  }
  return val instanceof RegExp;
}

function isNativeError(val) {
  if (typeof Error.isError === 'function') return Error.isError(val);
  return val instanceof Error;
}

// Cross-realm-safe predicates: `instanceof` fails for objects from other JSC
// realms (vm contexts), so check internal slots via prototype methods/getters.
function isPromise(val) {
  return val instanceof Promise || (val !== null && typeof val === 'object' && toString.call(val) === '[object Promise]');
}

function isMap(val) {
  if (val === null || typeof val !== 'object') return false;
  try { Map.prototype.has.call(val); return true; } catch { return false; }
}

function isSet(val) {
  if (val === null || typeof val !== 'object') return false;
  try { Set.prototype.has.call(val); return true; } catch { return false; }
}

function isWeakMap(val) {
  if (val === null || typeof val !== 'object') return false;
  try { WeakMap.prototype.has.call(val); return true; } catch { return false; }
}

function isWeakSet(val) {
  if (val === null || typeof val !== 'object') return false;
  try { WeakSet.prototype.has.call(val); return true; } catch { return false; }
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
  return ArrayBuffer.isView(val) && !isDataView(val);
}

function isUint8Array(val) { return isTypedArrayNamed(val, 'Uint8Array'); }
function isUint8ClampedArray(val) { return isTypedArrayNamed(val, 'Uint8ClampedArray'); }
function isUint16Array(val) { return isTypedArrayNamed(val, 'Uint16Array'); }
function isUint32Array(val) { return isTypedArrayNamed(val, 'Uint32Array'); }
function isInt8Array(val) { return isTypedArrayNamed(val, 'Int8Array'); }
function isInt16Array(val) { return isTypedArrayNamed(val, 'Int16Array'); }
function isInt32Array(val) { return isTypedArrayNamed(val, 'Int32Array'); }
function isFloat16Array(val) {
  return typeof Float16Array === 'function' && isTypedArrayNamed(val, 'Float16Array');
}
function isFloat32Array(val) { return isTypedArrayNamed(val, 'Float32Array'); }
function isFloat64Array(val) { return isTypedArrayNamed(val, 'Float64Array'); }
function isBigInt64Array(val) { return isTypedArrayNamed(val, 'BigInt64Array'); }
function isBigUint64Array(val) { return isTypedArrayNamed(val, 'BigUint64Array'); }

function isArrayBuffer(val) {
  if (val === null || typeof val !== 'object') return false;
  if (abByteLengthGet) {
    try { abByteLengthGet.call(val); return true; } catch { return false; }
  }
  return val instanceof ArrayBuffer;
}

function isSharedArrayBuffer(val) {
  if (typeof SharedArrayBuffer !== 'function' || val === null || typeof val !== 'object') {
    return false;
  }
  if (sabByteLengthGet) {
    try { sabByteLengthGet.call(val); return true; } catch { return false; }
  }
  return val instanceof SharedArrayBuffer;
}

function isAnyArrayBuffer(val) {
  return isArrayBuffer(val) || isSharedArrayBuffer(val);
}

function isArrayBufferView(val) {
  return ArrayBuffer.isView(val);
}

function isDataView(val) {
  if (val === null || typeof val !== 'object') return false;
  if (dvByteLengthGet) {
    try { dvByteLengthGet.call(val); return true; } catch { return false; }
  }
  return val instanceof DataView;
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

const kWasmMemoryId = Symbol.for('cork.wasm.memoryId');
const kWasmGlobalId = Symbol.for('cork.wasm.globalId');
const kWasmInstanceId = Symbol.for('cork.wasm.instanceId');
const kWasmModuleId = Symbol.for('cork.wasm.moduleId');
const kWasmTableId = Symbol.for('cork.wasm.tableId');
function isWebAssemblyMemory(v) { return Boolean(v && typeof v === 'object' && typeof v[kWasmMemoryId] === 'number'); }
function isWebAssemblyGlobal(v) { return Boolean(v && typeof v === 'object' && typeof v[kWasmGlobalId] === 'number'); }
function isWebAssemblyInstance(v) { return Boolean(v && typeof v === 'object' && typeof v[kWasmInstanceId] === 'number'); }
function isWebAssemblyModule(v) { return Boolean(v && typeof v === 'object' && typeof v[kWasmModuleId] === 'number'); }
function isWebAssemblyTable(v) { return Boolean(v && typeof v === 'object' && typeof v[kWasmTableId] === 'number'); }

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
