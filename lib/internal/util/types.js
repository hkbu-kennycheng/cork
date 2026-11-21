'use strict';

// Cork — port of Node's lib/internal/util/types predicate helpers.

const {
  getPrototypeOf,
} = Object;

const toString = Object.prototype.toString;

function isStringObject(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object String]';
}

function isNumberObject(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object Number]';
}

function isBooleanObject(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object Boolean]';
}

function isSymbolObject(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object Symbol]';
}

function isBigIntObject(val) {
  return val !== null && typeof val === 'object' && toString.call(val) === '[object BigInt]';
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

function isPromise(val) {
  return val instanceof Promise;
}

function isMap(val) {
  return val instanceof Map;
}

function isSet(val) {
  return val instanceof Set;
}

function isWeakMap(val) {
  return val instanceof WeakMap;
}

function isWeakSet(val) {
  return val instanceof WeakSet;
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
  return val instanceof Uint8Array;
}

function isUint8ClampedArray(val) {
  return val instanceof Uint8ClampedArray;
}

function isUint16Array(val) {
  return val instanceof Uint16Array;
}

function isUint32Array(val) {
  return val instanceof Uint32Array;
}

function isInt8Array(val) {
  return val instanceof Int8Array;
}

function isInt16Array(val) {
  return val instanceof Int16Array;
}

function isInt32Array(val) {
  return val instanceof Int32Array;
}

function isFloat32Array(val) {
  return val instanceof Float32Array;
}

function isFloat64Array(val) {
  return val instanceof Float64Array;
}

function isBigInt64Array(val) {
  return val instanceof BigInt64Array;
}

function isBigUint64Array(val) {
  return val instanceof BigUint64Array;
}

function isArrayBuffer(val) {
  return val instanceof ArrayBuffer;
}

function isSharedArrayBuffer(val) {
  return typeof SharedArrayBuffer !== 'undefined' && val instanceof SharedArrayBuffer;
}

function isAnyArrayBuffer(val) {
  return isArrayBuffer(val) || isSharedArrayBuffer(val);
}

function isArrayBufferView(val) {
  return ArrayBuffer.isView(val);
}

function isDataView(val) {
  return val instanceof DataView;
}

function isKeyObject() { return false; }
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
  isKeyObject,
  isCryptoKey,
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
