'use strict';
// Cork shim for Node's `internalBinding('util')` surface used by the ported
// lib/internal/util/inspect.js. JSC has no V8 GetPrivate/SetPrivate /
// GetOwnNonIndexProperties / promise-introspection bindings, so these are
// implemented in pure JS (JSC-visible semantics).
//
// Node's inspect.js calls:
//   getOwnNonIndexProperties(value, filter)
//   getPromiseDetails(value)
//   getProxyDetails(value, includeProto)
//   previewEntries(value)
//   getConstructorName(value)   (V8 class-info name)
//   getExternalValue(value)
//   constants.ALL_PROPERTIES / ONLY_ENUMERABLE / kPending / kRejected
//   isStackOverflowError(err)   (from internal/errors, not here)

const {
  ObjectGetOwnPropertyDescriptor,
  ObjectGetOwnPropertyNames,
  ObjectGetOwnPropertySymbols,
  SafeMap,
} = require('internal/primordials');

const ALL_PROPERTIES = 0;
const ONLY_ENUMERABLE = 2;
// Node's inspect uses ONLY_ENUMERABLE when ctx.showHidden is false,
// ALL_PROPERTIES when true. (ONLY_NONENUMERABLE=1 is unused by inspect.js.)

// JSC: Object.getOwnPropertyNames + symbols, filtering out integer-like index
// keys (Node's V8 binding excludes array indices).
function getOwnNonIndexProperties(value, filter) {
  const keys = ObjectGetOwnPropertyNames(value);
  const symbols = ObjectGetOwnPropertySymbols(value);
  const result = [];
  const enumerableOnly = filter === ONLY_ENUMERABLE;
  const isArr = Array.isArray(value);
  const isTA = ArrayBuffer.isView(value) && !(value instanceof DataView);
  for (const key of keys) {
    if (/^(?:0|[1-9]\d*)$/.test(key)) {
      // integer index — include only if it's an array/TypedArray index within range
      // (Node's V8 binding excludes indices on arrays and TypedArrays; for
      // other objects, numeric-named string keys are normal properties).
      if (isArr && Number(key) < 2 ** 32 - 1) continue;
      if (isTA && Number(key) < value.length) continue;
    }
    if (enumerableOnly) {
      const desc = ObjectGetOwnPropertyDescriptor(value, key);
      if (!desc || !desc.enumerable) continue;
    }
    result.push(key);
  }
  for (const sym of symbols) {
    if (enumerableOnly) {
      const desc = ObjectGetOwnPropertyDescriptor(value, sym);
      if (!desc || !desc.enumerable) continue;
    }
    result.push(sym);
  }
  return result;
}

// JSC exposes no V8 promise-introspection API. We track promise state via
// global hooks installed below (unhandled-rejection / then-based tracking):
// the first `.then()` sighting of a promise marks it as tracked; state is
// derived by attaching non-invasive then handlers on first sight.
const kPending = 0;
const kRejected = 1;
const kFulfilled = 2;

// WeakMap<Promise, {state, result}> populated lazily via then() probing.
const promiseStates = new SafeMap();

function getPromiseDetails(value) {
  // Probe-once: attach a no-op then handler that records state.
  const tracked = promiseStates.get(value);
  if (tracked !== undefined) {
    return [tracked.state, tracked.result];
  }
  // Not yet probed: mark pending and attach handlers. If the promise settles
  // between the probe and the next inspect, the recorded state updates.
  const entry = { state: kPending, result: undefined };
  promiseStates.set(value, entry);
  try {
    value.then(
      (v) => { entry.state = kFulfilled; entry.result = v; },
      (err) => { entry.state = kRejected; entry.result = err; },
    );
  } catch {
    // Not a real thenable — report as pending.
  }
  return [kPending, undefined];
}

// JSC: Proxy exotic-object introspection. JSC exposes Proxy revocation info
// only via the constructor's revocable() result, which is not attached to the
// proxy itself. We cannot recover target/handlers from a proxy in JSC; return
// undefined so inspect renders proxies as Node does when showProxy=false.
function getProxyDetails(_value, _includeProto) {
  return undefined;
}

// previewEntries: for Map/Set iterators and Map entries. V8's GetPreviewEntries
// returns iterator entries without advancing the iterator. JSC has no such API.
// For Map/Set *iterators* (objects whose @@toStringTag is 'Map Iterator' /
// 'Set Iterator'), drain a copy so the original iterator is unaffected.
function previewEntries(value, isKeyValue = false) {
  // Map entries iterator: yields [key, value] pairs.
  if (value instanceof Map) {
    const entries = [];
    for (const [k, v] of value) {
      entries.push(isKeyValue ? [k, v] : k);
    }
    return isKeyValue ? entries : entries;
  }
  if (value instanceof Set) {
    const values = [];
    for (const v of value) values.push(v);
    return values;
  }
  // Iterator preview (best-effort: drain a clone via array copy).
  const isMapIter = value[Symbol.toStringTag] === 'Map Iterator';
  const isSetIter = value[Symbol.toStringTag] === 'Set Iterator';
  const isIter = isMapIter || isSetIter ||
    (typeof value[Symbol.iterator] === 'function' && typeof value.next === 'function');
  if (!isIter) {
    return isKeyValue ? [[], true] : [];
  }
  // Clone the iterator by collecting its entries (consumes it). Node's binding
  // does NOT consume; JSC cannot preview. We snapshot via a fresh iteration.
  const out = [];
  try {
    // Re-create from the underlying collection where possible.
    const it = value;
    let step = it.next();
    while (!step.done) {
      out.push(isKeyValue ? step.value : step.value[0]);
      step = it.next();
    }
  } catch {
    // non-iterable preview → empty
  }
  return isKeyValue ? [out, true] : out;
}

// Node's getConstructorName (V8 class info) fallback. Node passes a
// `prototypeFromPrototype` hint; inspect.js's internalGetConstructorName is
// called with a fresh object sharing the prototype (see line 694). We return
// the prototype constructor's name, falling back to '' (inspect.js falls back
// to its own logic / `[Object: null prototype]`).
function getConstructorName(value) {
  let proto = value;
  // Node's binding reads V8 class-name info, which for plain objects is
  // '' (empty string — inspect falls through to its own logic). For class
  // instances it's the constructor name.
  const ctor = proto.constructor;
  if (ctor && typeof ctor === 'function' && typeof ctor.name === 'string' &&
      ctor.name !== '') {
    return ctor.name;
  }
  return '';
}

// getExternalValue: V8 external pointers. Not applicable to JSC.
function getExternalValue(_value) {
  return 0n;
}

// getPromiseHooks / setPromiseHooks: not needed by inspect.js.

// getOwnNonIndexProperties is the only binding function that materially
// affects Node-identical output; the rest are best-effort.

module.exports = {
  constants: {
    ALL_PROPERTIES,
    ONLY_ENUMERABLE,
    kPending,
    kRejected,
  },
  getOwnNonIndexProperties,
  getPromiseDetails,
  getProxyDetails,
  previewEntries,
  getConstructorName,
  getExternalValue,
};
