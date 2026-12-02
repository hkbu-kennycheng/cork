'use strict';

// Cork zlib module — Node-compatible zlib (gzip/deflate/inflate + raw + unzip)
// on top of the x32 system zlib via internalBinding('zlib').
//
// Sync APIs are thin wrappers over the binding's *Sync entry points.
// Streaming APIs (createGzip, ...) are Transform streams: _transform feeds
// one zlib step (Z_NO_FLUSH) and pushes the produced bytes; _flush finishes
// the stream with Z_FINISH and pushes the tail. The binding's process() is
// pure CPU work and completes synchronously, so no libuv request is needed.

const { Transform } = require('stream');
const { Buffer } = require('buffer');
const { validateFunction, validateObject } = require('internal/validators');
const { codes: { ERR_INVALID_ARG_TYPE } } = require('internal/errors');

const binding = internalBinding('zlib');

// Binding mode ids (must match binding_zlib.cpp).
const MODE_DEFLATE = 0;
const MODE_INFLATE = 1;
const MODE_GZIP = 2;
const MODE_GUNZIP = 3;
const MODE_DEFLATE_RAW = 4;
const MODE_INFLATE_RAW = 5;
const MODE_UNZIP = 6;

const {
  Z_NO_FLUSH, Z_FINISH, Z_SYNC_FLUSH, Z_FULL_FLUSH, Z_PARTIAL_FLUSH,
  Z_BEST_SPEED, Z_BEST_COMPRESSION, Z_DEFAULT_COMPRESSION,
  Z_DEFAULT_STRATEGY, Z_FILTERED, Z_HUFFMAN_ONLY, Z_RLE, Z_FIXED,
  Z_NO_COMPRESSION, Z_DEFAULT_LEVEL, Z_DEFAULT_CHUNK,
  Z_DEFAULT_WINDOWBITS, Z_DEFAULT_MEMLEVEL,
  Z_MIN_LEVEL, Z_MAX_LEVEL, Z_MIN_CHUNK, Z_MAX_CHUNK,
  Z_MIN_WINDOWBITS, Z_MAX_WINDOWBITS, Z_MIN_MEMLEVEL, Z_MAX_MEMLEVEL,
  Z_OK, Z_STREAM_END, Z_STREAM_ERROR, Z_DATA_ERROR, Z_MEM_ERROR,
  Z_BINARY, Z_TEXT, Z_UNKNOWN,
} = binding.constants;

// ---------------------------------------------------------------------------
// Options validation (mirrors Node's zlib.js checks).
// ---------------------------------------------------------------------------

function normalizeOptions(options) {
  if (options === undefined || options === null) return {};
  validateObject(options, 'options');
  const o = { ...options };
  const out = {};
  if (o.level !== undefined) {
    if (typeof o.level !== 'number' || o.level < Z_MIN_LEVEL || o.level > Z_MAX_LEVEL) {
      throw new RangeError('The value of "options.level" is out of range.');
    }
    out.level = o.level;
  }
  if (o.windowBits !== undefined) {
    const wb = Math.abs(o.windowBits);
    if (typeof o.windowBits !== 'number' || wb < Z_MIN_WINDOWBITS || wb > Z_MAX_WINDOWBITS) {
      throw new RangeError('The value of "options.windowBits" is out of range.');
    }
    out.windowBits = o.windowBits;
  }
  if (o.memLevel !== undefined) {
    if (typeof o.memLevel !== 'number' || o.memLevel < Z_MIN_MEMLEVEL || o.memLevel > Z_MAX_MEMLEVEL) {
      throw new RangeError('The value of "options.memLevel" is out of range.');
    }
    out.memLevel = o.memLevel;
  }
  if (o.strategy !== undefined) out.strategy = o.strategy;
  if (o.chunkLength !== undefined) {
    if (typeof o.chunkLength !== 'number' || o.chunkLength < Z_MIN_CHUNK || o.chunkLength > Z_MAX_CHUNK) {
      throw new RangeError('The value of "options.chunkLength" is out of range.');
    }
    out.chunkLength = o.chunkLength;
  }
  return out;
}

function toBuffer(data, asString) {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data, 0, data.byteLength);
  if (data && typeof data === 'object' && typeof data.length === 'number') {
    return Buffer.from(data);
  }
  throw new TypeError('invalid data: ' + typeof data);
}

// ---------------------------------------------------------------------------
// Streaming (Transform) family.
// ---------------------------------------------------------------------------

class ZlibTransform extends Transform {
  constructor(mode, options) {
    super(options);
    this._zlibMode = mode;
    this._zlibCtx = binding.createContext({ ...normalizeOptions(options), mode });
    this._zlibFinished = false;
  }

  bytesWritten = 0;
  bytesRead = 0;

  _transform(chunk, encoding, callback) {
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, encoding ?? 'utf8');
    this.bytesRead += chunk.length;
    binding.process(this._zlibCtx, chunk, Z_NO_FLUSH, (err, out) => {
      if (err) { callback(err); return; }
      if (out && out.length > 0) {
        this.bytesWritten += out.length;
        this.push(out);
      }
      callback();
    });
  }

  _flush(callback) {
    binding.process(this._zlibCtx, new Uint8Array(0), Z_FINISH, (err, out) => {
      this._zlibFinished = true;
      const ctx = this._zlibCtx;
      this._zlibCtx = null;
      if (ctx !== null) binding.destroy(ctx);
      if (err) { callback(err); return; }
      if (out && out.length > 0) {
        this.bytesWritten += out.length;
        this.push(out);
      }
      callback();
    });
  }

  _destroy(err, callback) {
    if (this._zlibCtx !== null && this._zlibCtx !== undefined) {
      binding.destroy(this._zlibCtx);
      this._zlibCtx = null;
    }
    callback(err);
  }
}

class Deflate extends ZlibTransform {
  constructor(options) { super(MODE_DEFLATE, options); }
}
class Inflate extends ZlibTransform {
  constructor(options) { super(MODE_INFLATE, options); }
}
class Gzip extends ZlibTransform {
  constructor(options) { super(MODE_GZIP, options); }
}
class Gunzip extends ZlibTransform {
  constructor(options) { super(MODE_GUNZIP, options); }
}
class DeflateRaw extends ZlibTransform {
  constructor(options) { super(MODE_DEFLATE_RAW, options); }
}
class InflateRaw extends ZlibTransform {
  constructor(options) { super(MODE_INFLATE_RAW, options); }
}
class Unzip extends ZlibTransform {
  constructor(options) { super(MODE_UNZIP, options); }
}

function createDeflate(options) { return new Deflate(options); }
function createInflate(options) { return new Inflate(options); }
function createGzip(options) { return new Gzip(options); }
function createGunzip(options) { return new Gunzip(options); }
function createDeflateRaw(options) { return new DeflateRaw(options); }
function createInflateRaw(options) { return new InflateRaw(options); }
function createUnzip(options) { return new Unzip(options); }

// ---------------------------------------------------------------------------
// Synchronous one-shot family.
// ---------------------------------------------------------------------------

function gzipSync(buffer, options) {
  return toBuffer(binding.gzipSync(toBuffer(buffer), normalizeOptions(options)));
}
function gunzipSync(buffer, options) {
  return toBuffer(binding.gunzipSync(toBuffer(buffer), normalizeOptions(options)));
}
function deflateSync(buffer, options) {
  return toBuffer(binding.deflateSync(toBuffer(buffer), normalizeOptions(options)));
}
function inflateSync(buffer, options) {
  return toBuffer(binding.inflateSync(toBuffer(buffer), normalizeOptions(options)));
}
function deflateRawSync(buffer, options) {
  return toBuffer(binding.deflateRawSync(toBuffer(buffer), normalizeOptions(options)));
}
function inflateRawSync(buffer, options) {
  return toBuffer(binding.inflateRawSync(toBuffer(buffer), normalizeOptions(options)));
}
function unzipSync(buffer, options) {
  return toBuffer(binding.unzipSync(toBuffer(buffer), normalizeOptions(options)));
}

// ---------------------------------------------------------------------------
// Callback family (Node defers via the thread pool; we use nextTick).
// ---------------------------------------------------------------------------

function cbWrap(syncFn) {
  return function (buffer, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    if (typeof callback !== 'function') {
      throw new ERR_INVALID_ARG_TYPE('callback', 'function', callback);
    }
    process.nextTick(() => {
      let result;
      let err = null;
      try {
        result = syncFn(buffer, options);
      } catch (e) {
        err = e;
      }
      callback(err, result);
    });
  };
}

const gzip = cbWrap(gzipSync);
const gunzip = cbWrap(gunzipSync);
const deflate = cbWrap(deflateSync);
const inflate = cbWrap(inflateSync);
const deflateRaw = cbWrap(deflateRawSync);
const inflateRaw = cbWrap(inflateRawSync);
const unzip = cbWrap(unzipSync);
const _asBuf = (r) => (r instanceof Uint8Array && !Buffer.isBuffer(r)) ? Buffer.from(r.buffer, r.byteOffset, r.byteLength) : r;
const brotliCompressSync = (data, opts) => _asBuf(binding.brotliCompressSync(data, opts));
const brotliDecompressSync = (data, opts) => _asBuf(binding.brotliDecompressSync(data, opts));
const zstdCompressSync = (data, opts) => _asBuf(binding.zstdCompressSync(data, opts));
const zstdDecompressSync = (data, opts) => _asBuf(binding.zstdDecompressSync(data, opts));
const brotliCompress = cbWrap(brotliCompressSync);
const brotliDecompress = cbWrap(brotliDecompressSync);
const zstdCompress = cbWrap(zstdCompressSync);
const zstdDecompress = cbWrap(zstdDecompressSync);

module.exports = {
  // Streaming
  createGzip, createGunzip,
  createDeflate, createInflate,
  createDeflateRaw, createInflateRaw,
  createUnzip,
  Gzip, Gunzip, Deflate, Inflate, DeflateRaw, InflateRaw, Unzip,
  Zlib: ZlibTransform,
  // Callback
  gzip, gunzip, deflate, inflate, deflateRaw, inflateRaw, unzip,
  // Sync
  gzipSync, gunzipSync, deflateSync, inflateSync,
  deflateRawSync, inflateRawSync, unzipSync,
  brotliCompress, brotliDecompress, brotliCompressSync, brotliDecompressSync,
  zstdCompress, zstdDecompress, zstdCompressSync, zstdDecompressSync,
  // Constants (Node's zlib.constants).
  constants: binding.constants,
};

// Node re-exports the constants at top level as well (zlib.Z_OK etc.).
Object.assign(module.exports, binding.constants);
