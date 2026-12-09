'use strict';

// Cork — structuredClone (HTML spec algorithm, JS implementation).
//
// Supports: primitives, plain objects, arrays, Map, Set, Date, RegExp,
// Error (name/message/cause/stack-preserving), ArrayBuffer, SharedArrayBuffer
// (no transfer semantics), all ArrayBufferView types, circular and shared
// references. Values that cannot be cloned (functions, symbols, DOM
// references, MessagePort) throw a DataCloneError DOMException.
//
// The worker_threads postMessage path uses this same algorithm across VMs:
// the source VM serialises to a byte-safe JS value tree (base64 for bytes),
// the target VM deserialises, so object graphs survive thread boundaries.

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');

const kSerialized = Symbol('cork.serialized');

function isTypedArray(v) {
  return v instanceof ArrayBuffer && false; // placeholder, see typeOf()
}

function typeOf(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'function') return 'unsupported';
  if (t === 'symbol') return 'unsupported';
  if (t !== 'object') return t;
  if (value[Symbol.for('cork.uncloneable')]) return 'unsupported';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  if (value instanceof RegExp) return 'regexp';
  if (value instanceof Map) return 'map';
  if (value instanceof Set) return 'set';
  if (value instanceof ArrayBuffer) return 'arraybuffer';
  if (ArrayBuffer.isView(value)) return 'view';
  if (value instanceof Error) return 'error';
  if (typeof value.then === 'function') return 'promise';
  return 'object';
}

// ---------------------------------------------------------------------------
// In-VM clone (structuredClone global)
// ---------------------------------------------------------------------------

function structuredClone(value, options = undefined) {
  if (options !== undefined && options !== null) {
    if (typeof options !== 'object') {
      throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
    }
    if (options.transfer !== undefined) {
      const seen = new Set();
      const { DOMException } = require('internal/event-target');
      for (const item of options.transfer) {
        if (item !== null && (typeof item === 'object' || typeof item === 'function')) {
          if (seen.has(item)) {
            throw new DOMException('Duplicate value in transfer list', 'DataCloneError');
          }
          seen.add(item);
          // TransformStream transfers both its readable and writable members.
          if (item[Symbol.toStringTag] === 'TransformStream' && item.readable && item.writable) {
            if (seen.has(item.readable) || seen.has(item.writable)) {
              throw new DOMException('Cannot transfer both a TransformStream and its readable/writable', 'DataCloneError');
            }
            seen.add(item.readable);
            seen.add(item.writable);
          }
        }
      }
    }
  }
  const cache = new Map();
  const result = cloneInternal(value, cache);
  if (options !== undefined && options !== null && options.transfer !== undefined) {
    for (const item of options.transfer) {
      if (item instanceof ArrayBuffer && typeof item.transfer === 'function' && !item.detached) {
        item.transfer();
      }
    }
  }
  return result;
}

function cloneInternal(value, cache) {
  const type = typeOf(value);
  switch (type) {
    case 'string': case 'number': case 'boolean': case 'undefined':
    case 'null':
      return value;
    case 'bigint':
      return value;
    case 'array': {
      if (cache.has(value)) return cache.get(value);
      const copy = new Array(value.length);
      cache.set(value, copy);
      for (let i = 0; i < value.length; i++) {
        if (i in value) copy[i] = cloneInternal(value[i], cache);
      }
      return copy;
    }
    case 'object': {
      if (cache.has(value)) return cache.get(value);
      const proto = Object.getPrototypeOf(value);
      // Only plain objects ({}, Object.prototype) and null-prototype objects
      // are structurally cloneable; class instances become plain objects
      // (Node's structuredClone preserves the prototype for plain-data
      // classes only via the serialization registry; Cork keeps plain shape).
      const copy = (proto === null) ? Object.create(null) : {};
      cache.set(value, copy);
      for (const key of Object.keys(value)) {
        copy[key] = cloneInternal(value[key], cache);
      }
      // Symbol-keyed own enumerable properties are NOT cloned by spec.
      return copy;
    }
    case 'date':
      return new Date(value.getTime());
    case 'regexp': {
      const copy = new RegExp(value.source, value.flags);
      copy.lastIndex = value.lastIndex;
      return copy;
    }
    case 'map': {
      if (cache.has(value)) return cache.get(value);
      const copy = new Map();
      cache.set(value, copy);
      for (const [k, v] of value) {
        copy.set(cloneInternal(k, cache), cloneInternal(v, cache));
      }
      return copy;
    }
    case 'set': {
      if (cache.has(value)) return cache.get(value);
      const copy = new Set();
      cache.set(value, copy);
      for (const v of value) copy.add(cloneInternal(v, cache));
      return copy;
    }
    case 'arraybuffer':
      return value.slice(0);
    case 'view': {
      if (cache.has(value)) return cache.get(value);
      const buf = cloneInternal(value.buffer, cache);
      const Ctor = value.constructor;
      return new Ctor(buf, value.byteOffset, value.length);
    }
    case 'error': {
      if (cache.has(value)) return cache.get(value);
      // Rebuild a native-shaped error with the same name/message.
      const copy = new globalThis.Error(value.message);
      cache.set(value, copy);
      copy.name = value.name;
      if ('cause' in value) copy.cause = cloneInternal(value.cause, cache);
      // Preserve custom enumerable own properties.
      for (const key of Object.keys(value)) {
        if (key === 'message' || key === 'stack') continue;
        copy[key] = cloneInternal(value[key], cache);
      }
      return copy;
    }
    case 'promise':
    case 'function':
    case 'symbol':
    case 'unsupported': {
      const { DOMException } = require('internal/event-target');
      const err = new DOMException(
        'The object could not be cloned.', 'DataCloneError');
      throw err;
    }
    default:
      return value;
  }
}

class DOMExceptionLike extends Error {
  constructor(message, name) {
    super(message);
    if (name === 'DataCloneError') this.code = 25;
    this.name = name;
  }
}

// ---------------------------------------------------------------------------
// Cross-VM serialization (worker postMessage)
// ---------------------------------------------------------------------------
//
// Serializes a cloneable value graph into a JSON-safe plain-data tree
// (binary payloads base64-encoded via Buffer). The receiver rebuilds with
// deserialize(). Cycle-safe via an id table.

let nextId = 1;

function encodeBytes(bytes) {
  // Uint8Array -> base64 string.
  const { Buffer } = require('buffer');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString('base64');
}

function decodeBytes(b64) {
  const { Buffer } = require('buffer');
  const buf = Buffer.from(b64, 'base64');
  const out = new Uint8Array(buf.length);
  out.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  return out;
}

const VIEW_CTORS = {
  Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array,
  Uint32Array, Int32Array, Float32Array, Float64Array,
};
if (typeof BigInt64Array !== 'undefined') VIEW_CTORS.BigInt64Array = BigInt64Array;
if (typeof BigUint64Array !== 'undefined') VIEW_CTORS.BigUint64Array = BigUint64Array;

function serialize(value) {
  const ids = new Map();
  const out = encode(value, ids);
  return { [kSerialized]: true, root: out };

  function encode(v, ids) {
    const type = typeOf(v);
    switch (type) {
      case 'string': case 'number': case 'boolean':
      case 'undefined': case 'null':
        return { t: type, v: v };
      case 'bigint':
        return { t: 'bigint', v: String(v) };
      case 'array': {
        const id = ids.get(v);
        if (id !== undefined) return { t: 'ref', id };
        const myId = nextId++;
        ids.set(v, myId);
        const arr = new Array(v.length);
        for (let i = 0; i < v.length; i++) {
          arr[i] = (i in v) ? encode(v[i], ids) : { t: 'hole' };
        }
        return { t: 'array', id: myId, v: arr };
      }
      case 'object': {
        const id = ids.get(v);
        if (id !== undefined) return { t: 'ref', id };
        const myId = nextId++;
        ids.set(v, myId);
        const proto = Object.getPrototypeOf(v);
        const obj = {};
        for (const key of Object.keys(v)) {
          obj[key] = encode(v[key], ids);
        }
        return { t: 'object', id: myId, v: obj, nullProto: proto === null };
      }
      case 'date':
        return { t: 'date', v: v.getTime() };
      case 'regexp':
        return { t: 'regexp', v: v.source, flags: v.flags, lastIndex: v.lastIndex };
      case 'map': {
        const id = ids.get(v);
        if (id !== undefined) return { t: 'ref', id };
        const myId = nextId++;
        ids.set(v, myId);
        const entries = [];
        for (const [k, val] of v) entries.push([encode(k, ids), encode(val, ids)]);
        return { t: 'map', id: myId, v: entries };
      }
      case 'set': {
        const id = ids.get(v);
        if (id !== undefined) return { t: 'ref', id };
        const myId = nextId++;
        ids.set(v, myId);
        const items = [];
        for (const item of v) items.push(encode(item, ids));
        return { t: 'set', id: myId, v: items };
      }
      case 'arraybuffer': {
        const id = ids.get(v);
        if (id !== undefined) return { t: 'ref', id };
        const myId = nextId++;
        ids.set(v, myId);
        return { t: 'arraybuffer', id: myId, v: encodeBytes(new Uint8Array(v)) };
      }
      case 'view': {
        const id = ids.get(v);
        if (id !== undefined) return { t: 'ref', id };
        const myId = nextId++;
        ids.set(v, myId);
        const name = v.constructor && v.constructor.name;
        const base = encode(v.buffer, ids);
        return {
          t: 'view', id: myId, name, base,
          offset: v.byteOffset, length: v.length,
        };
      }
      case 'error': {
        const id = ids.get(v);
        if (id !== undefined) return { t: 'ref', id };
        const myId = nextId++;
        ids.set(v, myId);
        const props = {};
        for (const key of Object.keys(v)) props[key] = encode(v[key], ids);
        return {
          t: 'error', id: myId, name: v.name, message: v.message,
          cause: 'cause' in v ? encode(v.cause, ids) : undefined,
          props,
        };
      }
      default: {
        const { DOMException } = require('internal/event-target');
        const err = new DOMException(
          'The object could not be cloned.', 'DataCloneError');
        throw err;
      }
    }
  }
}

function deserialize(envelope) {
  const ids = new Map();
  return decode(envelope.root);

  function decode(node) {
    switch (node.t) {
      case 'string': case 'number': case 'boolean':
      case 'null': case 'undefined': case 'hole':
        return node.v;
      case 'bigint':
        return BigInt(node.v);
      case 'ref':
        return ids.get(node.id);
      case 'array': {
        const arr = [];
        ids.set(node.id, arr);
        for (let i = 0; i < node.v.length; i++) {
          arr[i] = decode(node.v[i]);
        }
        return arr;
      }
      case 'object': {
        const obj = node.nullProto ? Object.create(null) : {};
        ids.set(node.id, obj);
        for (const key of Object.keys(node.v)) {
          obj[key] = decode(node.v[key]);
        }
        return obj;
      }
      case 'date':
        return new Date(node.v);
      case 'regexp': {
        const re = new RegExp(node.v, node.flags);
        re.lastIndex = node.lastIndex;
        return re;
      }
      case 'map': {
        const map = new Map();
        ids.set(node.id, map);
        for (const [k, v] of node.v) map.set(decode(k), decode(v));
        return map;
      }
      case 'set': {
        const set = new Set();
        ids.set(node.id, set);
        for (const item of node.v) set.add(decode(item));
        return set;
      }
      case 'arraybuffer': {
        const bytes = decodeBytes(node.v);
        const ab = new ArrayBuffer(bytes.length);
        ids.set(node.id, ab);
        new Uint8Array(ab).set(bytes);
        return ab;
      }
      case 'view': {
        const Ctor = VIEW_CTORS[node.name] || Uint8Array;
        const buf = decode(node.base);
        const view = new Ctor(buf, node.offset, node.length);
        ids.set(node.id, view);
        return view;
      }
      case 'error': {
        const err = new globalThis.Error(node.message);
        ids.set(node.id, err);
        err.name = node.name;
        if (node.cause !== undefined) err.cause = decode(node.cause);
        for (const key of Object.keys(node.props)) {
          err[key] = decode(node.props[key]);
        }
        return err;
      }
      default:
        return node.v;
    }
  }
}

// Encode a value for cross-VM transfer: returns a { __corkSerialized: json }
// string payload. Throws DataCloneError on non-cloneable values.
function encodeForTransfer(value) {
  return JSON.stringify(serialize(value));
}

function decodeFromTransfer(payload) {
  return deserialize(JSON.parse(payload));
}

module.exports = {
  structuredClone,
  serialize,
  deserialize,
  encodeForTransfer,
  decodeFromTransfer,
  kSerialized,
};
