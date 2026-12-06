'use strict';

// Structured-clone-style cyclic IPC codec for child_process.fork({ serialization: 'advanced' }).
// Preserves cyclic object/array graphs, undefined, NaN, +/-Infinity, -0, BigInt,
// Date, RegExp, Map, Set, Error, Buffer/TypedArray/ArrayBuffer.

const PREFIX = '__CORK_ADV__';

function encodeAdvanced(value) {
  const seen = new Map();
  const nodes = [];

  function walk(v) {
    if (v === null) return null;
    const t = typeof v;
    if (t === 'boolean' || t === 'string') return v;
    if (t === 'undefined') return { $t: 'u' };
    if (t === 'number') {
      if (Number.isNaN(v)) return { $t: 'n', v: 'NaN' };
      if (v === Infinity) return { $t: 'n', v: 'Inf' };
      if (v === -Infinity) return { $t: 'n', v: '-Inf' };
      if (Object.is(v, -0)) return { $t: 'n', v: '-0' };
      return v;
    }
    if (t === 'bigint') return { $t: 'bi', v: v.toString() };
    if (t === 'function' || t === 'symbol') return { $t: 'u' };

    if (seen.has(v)) return { $r: seen.get(v) };
    const id = nodes.length;
    seen.set(v, id);
    nodes.push(null);

    if (v instanceof Date) {
      nodes[id] = { $t: 'd', v: v.getTime() };
    } else if (v instanceof RegExp) {
      nodes[id] = { $t: 're', s: v.source, f: v.flags };
    } else if (v instanceof Error) {
      const extra = {};
      for (const k of Object.keys(v)) extra[k] = walk(v[k]);
      nodes[id] = { $t: 'e', n: v.name, m: v.message, st: v.stack, x: extra };
    } else if (v instanceof ArrayBuffer) {
      nodes[id] = { $t: 'ab', v: Buffer.from(v).toString('base64') };
    } else if (ArrayBuffer.isView(v)) {
      const ctorName = Buffer.isBuffer(v) ? 'Buffer' : v.constructor.name;
      const buf = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
      nodes[id] = { $t: 'ta', c: ctorName, v: buf.toString('base64') };
    } else if (v instanceof Map) {
      const entries = [];
      for (const [k, val] of v.entries()) entries.push([walk(k), walk(val)]);
      nodes[id] = { $t: 'm', v: entries };
    } else if (v instanceof Set) {
      const vals = [];
      for (const val of v.values()) vals.push(walk(val));
      nodes[id] = { $t: 's', v: vals };
    } else if (Array.isArray(v)) {
      const arr = new Array(v.length);
      for (let i = 0; i < v.length; i++) arr[i] = walk(v[i]);
      nodes[id] = { $t: 'a', v: arr };
    } else {
      const obj = {};
      for (const k of Object.keys(v)) {
        const val = v[k];
        if (typeof val === 'function' || typeof val === 'symbol') continue;
        obj[k] = walk(val);
      }
      nodes[id] = { $t: 'o', v: obj };
    }
    return { $r: id };
  }

  const root = walk(value);
  return PREFIX + JSON.stringify({ r: root, n: nodes });
}

const TYPED_ARRAYS = {
  Int8Array, Uint8Array, Uint8ClampedArray,
  Int16Array, Uint16Array, Int32Array, Uint32Array,
  Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView,
};

function decodeAdvanced(line) {
  const payload = JSON.parse(line.slice(PREFIX.length));
  const rawNodes = payload.n;
  const instances = new Array(rawNodes.length);

  // Pass 1: allocate containers for cyclic references
  for (let i = 0; i < rawNodes.length; i++) {
    const nd = rawNodes[i];
    switch (nd.$t) {
      case 'a': instances[i] = new Array(nd.v.length); break;
      case 'o': instances[i] = {}; break;
      case 'm': instances[i] = new Map(); break;
      case 's': instances[i] = new Set(); break;
      case 'd': instances[i] = new Date(nd.v); break;
      case 're': instances[i] = new RegExp(nd.s, nd.f); break;
      case 'ab': {
        const b = Buffer.from(nd.v, 'base64');
        const ab = new ArrayBuffer(b.length);
        new Uint8Array(ab).set(b);
        instances[i] = ab;
        break;
      }
      case 'ta': {
        const b = Buffer.from(nd.v, 'base64');
        if (nd.c === 'Buffer') {
          instances[i] = b;
        } else {
          const Ctor = TYPED_ARRAYS[nd.c] || Uint8Array;
          const ab = new ArrayBuffer(b.length);
          new Uint8Array(ab).set(b);
          instances[i] = new Ctor(ab);
        }
        break;
      }
      case 'e': {
        const err = new Error(nd.m);
        err.name = nd.n || 'Error';
        if (nd.st !== undefined) err.stack = nd.st;
        instances[i] = err;
        break;
      }
      default: instances[i] = null; break;
    }
  }

  function resolve(val) {
    if (val === null || typeof val !== 'object') return val;
    if ('$r' in val) return instances[val.$r];
    if ('$t' in val) {
      if (val.$t === 'u') return undefined;
      if (val.$t === 'n') {
        if (val.v === 'NaN') return NaN;
        if (val.v === 'Inf') return Infinity;
        if (val.v === '-Inf') return -Infinity;
        if (val.v === '-0') return -0;
      }
      if (val.$t === 'bi') return BigInt(val.v);
    }
    return val;
  }

  // Pass 2: populate container contents
  for (let i = 0; i < rawNodes.length; i++) {
    const nd = rawNodes[i];
    const inst = instances[i];
    if (nd.$t === 'a') {
      for (let j = 0; j < nd.v.length; j++) inst[j] = resolve(nd.v[j]);
    } else if (nd.$t === 'o') {
      for (const k of Object.keys(nd.v)) inst[k] = resolve(nd.v[k]);
    } else if (nd.$t === 'm') {
      for (const [k, v] of nd.v) inst.set(resolve(k), resolve(v));
    } else if (nd.$t === 's') {
      for (const v of nd.v) inst.add(resolve(v));
    } else if (nd.$t === 'e' && nd.x) {
      for (const k of Object.keys(nd.x)) inst[k] = resolve(nd.x[k]);
    }
  }

  return resolve(payload.r);
}

function serializeIpc(message, advanced) {
  if (advanced) return encodeAdvanced(message);
  try {
    return JSON.stringify(message);
  } catch (err) {
    if (err && err.name === 'TypeError') return encodeAdvanced(message);
    throw err;
  }
}

function deserializeIpc(line) {
  if (typeof line === 'string' && line.startsWith(PREFIX)) {
    return decodeAdvanced(line);
  }
  return JSON.parse(line);
}

module.exports = { serializeIpc, deserializeIpc };
