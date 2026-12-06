'use strict';

// Cork zlib module — Node-compatible zlib (gzip/deflate/inflate + raw + unzip,
// brotli, zstd, crc32) on top of internalBinding('zlib').

const { Transform } = require('stream');
const { Buffer, constants: bufferConstants } = require('buffer');
const { validateFunction, validateObject, validateUint32 } = require('internal/validators');
const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_OUT_OF_RANGE,
  },
} = require('internal/errors');

const binding = internalBinding('zlib');

// Binding mode ids (must match binding_zlib.cpp).
const MODE_DEFLATE = 0;
const MODE_INFLATE = 1;
const MODE_GZIP = 2;
const MODE_GUNZIP = 3;
const MODE_DEFLATE_RAW = 4;
const MODE_INFLATE_RAW = 5;
const MODE_UNZIP = 6;

const constants = Object.freeze({ ...binding.constants });

const {
  Z_NO_FLUSH, Z_FINISH, Z_SYNC_FLUSH, Z_FULL_FLUSH, Z_PARTIAL_FLUSH, Z_BLOCK,
  Z_BEST_SPEED, Z_BEST_COMPRESSION, Z_DEFAULT_COMPRESSION,
  Z_DEFAULT_STRATEGY, Z_FILTERED, Z_HUFFMAN_ONLY, Z_RLE, Z_FIXED,
  Z_NO_COMPRESSION, Z_DEFAULT_LEVEL, Z_DEFAULT_CHUNK,
  Z_DEFAULT_WINDOWBITS, Z_DEFAULT_MEMLEVEL,
  Z_MIN_LEVEL, Z_MAX_LEVEL, Z_MIN_CHUNK, Z_MAX_CHUNK,
  Z_MIN_WINDOWBITS, Z_MAX_WINDOWBITS, Z_MIN_MEMLEVEL, Z_MAX_MEMLEVEL,
  Z_OK, Z_STREAM_END, Z_STREAM_ERROR, Z_DATA_ERROR, Z_MEM_ERROR,
  Z_BINARY, Z_TEXT, Z_UNKNOWN,
} = constants;

const MAX_LENGTH = (bufferConstants && bufferConstants.MAX_LENGTH) || 0x7fffffff;

const VALID_FLUSH_MODES = new Set([
  Z_NO_FLUSH,
  Z_PARTIAL_FLUSH,
  Z_SYNC_FLUSH,
  Z_FULL_FLUSH,
  Z_FINISH,
  Z_BLOCK,
  5, // Z_TREES
].filter((v) => typeof v === 'number'));

const VALID_STRATEGIES = new Set([
  Z_DEFAULT_STRATEGY,
  Z_FILTERED,
  Z_HUFFMAN_ONLY,
  Z_RLE,
  Z_FIXED,
].filter((v) => typeof v === 'number'));

function makeBufferTooLargeError(maxOutputLength) {
  const err = new RangeError(
    `Cannot create final Buffer. It would be larger than 0x${maxOutputLength.toString(16)} bytes.`
  );
  err.code = 'ERR_BUFFER_TOO_LARGE';
  return err;
}

// ---------------------------------------------------------------------------
// IEEE 802.3 CRC-32 (Node.js v22.2+ / v24 zlib.crc32)
// ---------------------------------------------------------------------------

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(data, value = 0) {
  let bytes;
  if (typeof data === 'string') {
    bytes = Buffer.from(data, 'utf8');
  } else if (Buffer.isBuffer(data)) {
    bytes = data;
  } else if (ArrayBuffer.isView(data)) {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } else {
    throw new ERR_INVALID_ARG_TYPE('data', ['Buffer', 'TypedArray', 'DataView', 'string'], data);
  }
  validateUint32(value, 'value');
  let crc = (value ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Options validation (mirrors Node's zlib.js checks).
// ---------------------------------------------------------------------------

function checkFiniteNumber(val, name) {
  if (typeof val !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', val);
  }
  if (Number.isNaN(val)) {
    throw new ERR_OUT_OF_RANGE(name, 'not NaN', val);
  }
}

function normalizeOptions(options, mode) {
  if (options === undefined || options === null) return {};
  validateObject(options, 'options');
  const o = { ...options };
  const out = {};

  if (o.flush !== undefined) {
    checkFiniteNumber(o.flush, 'options.flush');
    if (!VALID_FLUSH_MODES.has(o.flush)) {
      throw new ERR_OUT_OF_RANGE('options.flush', 'valid flush mode', o.flush);
    }
    out.flush = o.flush;
  }

  if (o.finishFlush !== undefined) {
    checkFiniteNumber(o.finishFlush, 'options.finishFlush');
    if (!VALID_FLUSH_MODES.has(o.finishFlush)) {
      throw new ERR_OUT_OF_RANGE('options.finishFlush', 'valid flush mode', o.finishFlush);
    }
    out.finishFlush = o.finishFlush;
  }

  if (o.chunkSize !== undefined) {
    checkFiniteNumber(o.chunkSize, 'options.chunkSize');
    if (o.chunkSize < Z_MIN_CHUNK || !Number.isFinite(o.chunkSize)) {
      throw new ERR_OUT_OF_RANGE('options.chunkSize', `>= ${Z_MIN_CHUNK}`, o.chunkSize);
    }
    out.chunkSize = o.chunkSize;
  } else if (o.chunkLength !== undefined) {
    checkFiniteNumber(o.chunkLength, 'options.chunkLength');
    if (o.chunkLength < Z_MIN_CHUNK || o.chunkLength > Z_MAX_CHUNK) {
      throw new ERR_OUT_OF_RANGE('options.chunkLength', `>= ${Z_MIN_CHUNK} and <= ${Z_MAX_CHUNK}`, o.chunkLength);
    }
    out.chunkLength = o.chunkLength;
  }

  if (o.level !== undefined) {
    checkFiniteNumber(o.level, 'options.level');
    if (o.level < Z_MIN_LEVEL || o.level > Z_MAX_LEVEL) {
      throw new ERR_OUT_OF_RANGE('options.level', `>= ${Z_MIN_LEVEL} and <= ${Z_MAX_LEVEL}`, o.level);
    }
    out.level = o.level;
  }

  if (o.windowBits !== undefined) {
    checkFiniteNumber(o.windowBits, 'options.windowBits');
    const isInflate = mode === MODE_INFLATE || mode === MODE_GUNZIP || mode === MODE_UNZIP;
    if (o.windowBits === 0 && isInflate) {
      out.windowBits = 0;
    } else {
      const wb = Math.abs(o.windowBits);
      if (wb < Z_MIN_WINDOWBITS || wb > Z_MAX_WINDOWBITS) {
        throw new ERR_OUT_OF_RANGE('options.windowBits', `>= ${Z_MIN_WINDOWBITS} and <= ${Z_MAX_WINDOWBITS}`, o.windowBits);
      }
      out.windowBits = o.windowBits;
    }
  }

  if (o.memLevel !== undefined) {
    checkFiniteNumber(o.memLevel, 'options.memLevel');
    if (o.memLevel < Z_MIN_MEMLEVEL || o.memLevel > Z_MAX_MEMLEVEL) {
      throw new ERR_OUT_OF_RANGE('options.memLevel', `>= ${Z_MIN_MEMLEVEL} and <= ${Z_MAX_MEMLEVEL}`, o.memLevel);
    }
    out.memLevel = o.memLevel;
  }

  if (o.strategy !== undefined) {
    checkFiniteNumber(o.strategy, 'options.strategy');
    if (!VALID_STRATEGIES.has(o.strategy)) {
      throw new ERR_OUT_OF_RANGE('options.strategy', 'valid strategy', o.strategy);
    }
    out.strategy = o.strategy;
  }

  if (o.maxOutputLength !== undefined) {
    checkFiniteNumber(o.maxOutputLength, 'options.maxOutputLength');
    if (!Number.isInteger(o.maxOutputLength) || o.maxOutputLength < 0 || o.maxOutputLength > MAX_LENGTH) {
      throw new ERR_OUT_OF_RANGE('options.maxOutputLength', `>= 0 and <= ${MAX_LENGTH}`, o.maxOutputLength);
    }
    out.maxOutputLength = o.maxOutputLength;
  }

  if (o.info !== undefined) {
    if (typeof o.info !== 'boolean') {
      throw new ERR_INVALID_ARG_TYPE('options.info', 'boolean', o.info);
    }
    out.info = o.info;
  }

  if (o.dictionary !== undefined) {
    if (!ArrayBuffer.isView(o.dictionary) && !(o.dictionary instanceof ArrayBuffer)) {
      throw new ERR_INVALID_ARG_TYPE('options.dictionary', ['Buffer', 'TypedArray', 'DataView', 'ArrayBuffer'], o.dictionary);
    }
    out.dictionary = Buffer.isBuffer(o.dictionary)
      ? o.dictionary
      : (o.dictionary instanceof ArrayBuffer
          ? Buffer.from(o.dictionary)
          : Buffer.from(o.dictionary.buffer, o.dictionary.byteOffset, o.dictionary.byteLength));
  }

  return out;
}

function toBuffer(data) {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (Buffer.isBuffer(data)) return data;
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data, 0, data.byteLength);
  throw new ERR_INVALID_ARG_TYPE('buffer', ['string', 'Buffer', 'TypedArray', 'DataView', 'ArrayBuffer'], data);
}

const _asBuf = (r) => (r instanceof Uint8Array && !Buffer.isBuffer(r))
  ? Buffer.from(r.buffer, r.byteOffset, r.byteLength)
  : r;

// ---------------------------------------------------------------------------
// Streaming (Transform) family.
// ---------------------------------------------------------------------------

class ZlibTransform extends Transform {
  constructor(mode, options) {
    const norm = normalizeOptions(options, mode);
    super(options);
    this._zlibMode = mode;
    this._zlibOpts = norm;
    this._defaultFlushFlag = norm.flush ?? Z_NO_FLUSH;
    this._finishFlushFlag = norm.finishFlush ?? Z_FINISH;
    this._maxOutputLength = norm.maxOutputLength ?? MAX_LENGTH;
    this._zlibCtx = binding.createContext({ ...norm, mode });
    this._zlibFinished = false;
    this._closed = false;
    this._hadError = false;
    this.bytesWritten = 0;
    this.bytesRead = 0;
    this._outputBytes = 0;
  }

  close(callback) {
    if (callback !== undefined) {
      validateFunction(callback, 'callback');
    }
    if (this._closed) {
      if (callback) process.nextTick(callback);
      return;
    }
    this._closed = true;
    const ctx = this._zlibCtx;
    this._zlibCtx = null;
    if (ctx !== null && ctx !== undefined) {
      binding.destroy(ctx);
    }
    if (callback) {
      this.once('close', callback);
    }
    this.destroy();
  }

  flush(kind, callback) {
    if (typeof kind === 'function') {
      callback = kind;
      kind = Z_FULL_FLUSH;
    } else if (kind === undefined) {
      kind = Z_FULL_FLUSH;
    } else {
      checkFiniteNumber(kind, 'kind');
      if (!VALID_FLUSH_MODES.has(kind)) {
        throw new ERR_OUT_OF_RANGE('kind', 'valid flush mode', kind);
      }
    }
    if (callback !== undefined) {
      validateFunction(callback, 'callback');
    }
    if (this._closed || this._zlibFinished || this._zlibCtx === null) {
      if (callback) process.nextTick(callback);
      return;
    }
    const doFlush = () => {
      if (this._closed || this._zlibFinished || this._zlibCtx === null) {
        if (callback) callback();
        return;
      }
      binding.process(this._zlibCtx, new Uint8Array(0), kind, (err, out) => {
        if (err) {
          this._hadError = true;
          this.destroy(err);
          if (callback) callback(err);
          return;
        }
        if (out && out.length > 0) {
          this._outputBytes += out.length;
          if (this._outputBytes > this._maxOutputLength) {
            const e = makeBufferTooLargeError(this._maxOutputLength);
            this.destroy(e);
            if (callback) callback(e);
            return;
          }
          this.push(_asBuf(out));
        }
        if (callback) callback();
      });
    };
    if (this.writableFinished || this.writableEnded) {
      process.nextTick(doFlush);
    } else {
      this.write(Buffer.alloc(0), () => {
        doFlush();
      });
    }
  }

  reset() {
    if (this._closed) return;
    if (this._zlibCtx !== null && this._zlibCtx !== undefined) {
      if (typeof binding.reset === 'function') {
        binding.reset(this._zlibCtx);
      } else {
        binding.destroy(this._zlibCtx);
        this._zlibCtx = binding.createContext({ ...this._zlibOpts, mode: this._zlibMode });
      }
    } else {
      this._zlibCtx = binding.createContext({ ...this._zlibOpts, mode: this._zlibMode });
    }
    this._zlibFinished = false;
  }

  params(level, strategy, callback) {
    checkFiniteNumber(level, 'level');
    if (level < Z_MIN_LEVEL || level > Z_MAX_LEVEL) {
      throw new ERR_OUT_OF_RANGE('level', `>= ${Z_MIN_LEVEL} and <= ${Z_MAX_LEVEL}`, level);
    }
    checkFiniteNumber(strategy, 'strategy');
    if (!VALID_STRATEGIES.has(strategy)) {
      throw new ERR_OUT_OF_RANGE('strategy', 'valid strategy', strategy);
    }
    if (callback !== undefined) {
      validateFunction(callback, 'callback');
    }
    this._zlibOpts = { ...this._zlibOpts, level, strategy };
    if (callback) process.nextTick(callback);
  }

  _processChunk(chunk, flushFlag) {
    const buf = toBuffer(chunk);
    const flag = flushFlag === undefined ? this._finishFlushFlag : flushFlag;
    let outBuf = Buffer.alloc(0);
    let caught = null;
    if (this._zlibCtx === null || this._zlibCtx === undefined) {
      this._zlibCtx = binding.createContext({ ...this._zlibOpts, mode: this._zlibMode });
    }
    binding.process(this._zlibCtx, buf, flag, (err, out) => {
      if (err) caught = err;
      else if (out) outBuf = _asBuf(out);
    });
    if (caught) throw caught;
    if (outBuf.length > this._maxOutputLength) {
      throw makeBufferTooLargeError(this._maxOutputLength);
    }
    return outBuf;
  }

  _transform(chunk, encoding, callback) {
    if (this._closed || this._zlibCtx === null) {
      callback();
      return;
    }
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, encoding ?? 'utf8');
    else if (!Buffer.isBuffer(chunk) && !ArrayBuffer.isView(chunk)) {
      callback(new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Buffer', 'TypedArray', 'DataView'], chunk));
      return;
    }
    this.bytesRead += chunk.length;
    this.bytesWritten += chunk.length;
    binding.process(this._zlibCtx, chunk, this._defaultFlushFlag, (err, out) => {
      if (err) {
        this._hadError = true;
        callback(err);
        return;
      }
      if (out && out.length > 0) {
        this._outputBytes += out.length;
        if (this._outputBytes > this._maxOutputLength) {
          callback(makeBufferTooLargeError(this._maxOutputLength));
          return;
        }
        this.push(_asBuf(out));
      }
      callback();
    });
  }

  _flush(callback) {
    if (this._closed || this._zlibCtx === null) {
      callback();
      return;
    }
    binding.process(this._zlibCtx, new Uint8Array(0), this._finishFlushFlag, (err, out) => {
      this._zlibFinished = true;
      const ctx = this._zlibCtx;
      this._zlibCtx = null;
      if (ctx !== null) binding.destroy(ctx);
      if (err) {
        this._hadError = true;
        callback(err);
        return;
      }
      if (out && out.length > 0) {
        this._outputBytes += out.length;
        if (this._outputBytes > this._maxOutputLength) {
          callback(makeBufferTooLargeError(this._maxOutputLength));
          return;
        }
        this.push(_asBuf(out));
      }
      callback();
    });
  }

  _destroy(err, callback) {
    this._closed = true;
    if (this._zlibCtx !== null && this._zlibCtx !== undefined) {
      binding.destroy(this._zlibCtx);
      this._zlibCtx = null;
    }
    callback(err);
  }
}

function makeZlibCtor(mode, name) {
  function Ctor(options) {
    if (!(this instanceof Ctor)) return new Ctor(options);
    const inst = Reflect.construct(ZlibTransform, [mode, options], new.target || Ctor);
    return inst;
  }
  Object.defineProperty(Ctor, 'name', { value: name });
  Object.setPrototypeOf(Ctor.prototype, ZlibTransform.prototype);
  Object.setPrototypeOf(Ctor, ZlibTransform);
  return Ctor;
}

const Deflate = makeZlibCtor(MODE_DEFLATE, 'Deflate');
const Inflate = makeZlibCtor(MODE_INFLATE, 'Inflate');
const Gzip = makeZlibCtor(MODE_GZIP, 'Gzip');
const Gunzip = makeZlibCtor(MODE_GUNZIP, 'Gunzip');
const DeflateRaw = makeZlibCtor(MODE_DEFLATE_RAW, 'DeflateRaw');
const InflateRaw = makeZlibCtor(MODE_INFLATE_RAW, 'InflateRaw');
const Unzip = makeZlibCtor(MODE_UNZIP, 'Unzip');

function createDeflate(options) { return new Deflate(options); }
function createInflate(options) { return new Inflate(options); }
function createGzip(options) { return new Gzip(options); }
function createGunzip(options) { return new Gunzip(options); }
function createDeflateRaw(options) { return new DeflateRaw(options); }
function createInflateRaw(options) { return new InflateRaw(options); }
function createUnzip(options) { return new Unzip(options); }

// ---------------------------------------------------------------------------
// Brotli & Zstd streaming Transform wrappers over binding.*Sync
// ---------------------------------------------------------------------------

class OneShotTransform extends Transform {
  constructor(syncFn, options) {
    if (options !== undefined && options !== null) {
      validateObject(options, 'options');
      if (options.maxOutputLength !== undefined) {
        checkFiniteNumber(options.maxOutputLength, 'options.maxOutputLength');
        if (!Number.isInteger(options.maxOutputLength) || options.maxOutputLength < 0 || options.maxOutputLength > MAX_LENGTH) {
          throw new ERR_OUT_OF_RANGE('options.maxOutputLength', `>= 0 and <= ${MAX_LENGTH}`, options.maxOutputLength);
        }
      }
    }
    super(options);
    this._syncFn = syncFn;
    this._opts = options || {};
    this._maxOutputLength = (options && options.maxOutputLength) ?? MAX_LENGTH;
    this._chunks = [];
    this._closed = false;
    this.bytesWritten = 0;
    this.bytesRead = 0;
  }

  close(callback) {
    if (callback !== undefined) validateFunction(callback, 'callback');
    if (this._closed) {
      if (callback) process.nextTick(callback);
      return;
    }
    this._closed = true;
    this._chunks = [];
    if (callback) this.once('close', callback);
    this.destroy();
  }

  flush(kind, callback) {
    if (typeof kind === 'function') {
      callback = kind;
      kind = undefined;
    }
    if (kind !== undefined) {
      checkFiniteNumber(kind, 'kind');
      if (!Number.isInteger(kind) || kind < 0 || kind > 3) {
        throw new ERR_OUT_OF_RANGE('kind', '>= 0 and <= 3', kind);
      }
    }
    if (callback !== undefined) validateFunction(callback, 'callback');
    if (callback) process.nextTick(callback);
  }

  reset() {
    this._chunks = [];
  }

  _transform(chunk, encoding, callback) {
    if (this._closed) { callback(); return; }
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, encoding ?? 'utf8');
    else if (!Buffer.isBuffer(chunk) && !ArrayBuffer.isView(chunk)) {
      callback(new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Buffer', 'TypedArray', 'DataView'], chunk));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.bytesRead += buf.length;
    this.bytesWritten += buf.length;
    this._chunks.push(buf);
    callback();
  }

  _flush(callback) {
    if (this._closed) { callback(); return; }
    try {
      const input = this._chunks.length === 1 ? this._chunks[0] : Buffer.concat(this._chunks);
      this._chunks = [];
      const out = _asBuf(this._syncFn(input, this._opts));
      if (out.length > this._maxOutputLength) {
        callback(makeBufferTooLargeError(this._maxOutputLength));
        return;
      }
      if (out.length > 0) this.push(out);
      callback();
    } catch (err) {
      callback(err);
    }
  }
}

function makeOneShotCtor(syncFn, name) {
  function Ctor(options) {
    if (!(this instanceof Ctor)) return new Ctor(options);
    return Reflect.construct(OneShotTransform, [syncFn, options], new.target || Ctor);
  }
  Object.defineProperty(Ctor, 'name', { value: name });
  Object.setPrototypeOf(Ctor.prototype, OneShotTransform.prototype);
  Object.setPrototypeOf(Ctor, OneShotTransform);
  return Ctor;
}

const BrotliCompress = makeOneShotCtor(binding.brotliCompressSync, 'BrotliCompress');
const BrotliDecompress = makeOneShotCtor(binding.brotliDecompressSync, 'BrotliDecompress');
const ZstdCompress = makeOneShotCtor(binding.zstdCompressSync, 'ZstdCompress');
const ZstdDecompress = makeOneShotCtor(binding.zstdDecompressSync, 'ZstdDecompress');

function createBrotliCompress(options) { return new BrotliCompress(options); }
function createBrotliDecompress(options) { return new BrotliDecompress(options); }
function createZstdCompress(options) { return new ZstdCompress(options); }
function createZstdDecompress(options) { return new ZstdDecompress(options); }

// ---------------------------------------------------------------------------
// Synchronous one-shot family.
// ---------------------------------------------------------------------------

function runSyncZlib(bindingFn, EngineCtor, mode, buffer, options) {
  const norm = normalizeOptions(options, mode);
  const input = toBuffer(buffer);
  const out = _asBuf(bindingFn(input, norm));
  const maxLen = norm.maxOutputLength ?? MAX_LENGTH;
  if (out.length > maxLen) {
    throw makeBufferTooLargeError(maxLen);
  }
  if (norm.info) {
    const engine = new EngineCtor(options);
    engine.bytesWritten = input.length;
    engine.close();
    return { buffer: out, engine };
  }
  return out;
}

function gzipSync(buffer, options) {
  return runSyncZlib(binding.gzipSync, Gzip, MODE_GZIP, buffer, options);
}
function gunzipSync(buffer, options) {
  return runSyncZlib(binding.gunzipSync, Gunzip, MODE_GUNZIP, buffer, options);
}
function deflateSync(buffer, options) {
  return runSyncZlib(binding.deflateSync, Deflate, MODE_DEFLATE, buffer, options);
}
function inflateSync(buffer, options) {
  return runSyncZlib(binding.inflateSync, Inflate, MODE_INFLATE, buffer, options);
}
function deflateRawSync(buffer, options) {
  return runSyncZlib(binding.deflateRawSync, DeflateRaw, MODE_DEFLATE_RAW, buffer, options);
}
function inflateRawSync(buffer, options) {
  return runSyncZlib(binding.inflateRawSync, InflateRaw, MODE_INFLATE_RAW, buffer, options);
}
function unzipSync(buffer, options) {
  return runSyncZlib(binding.unzipSync, Unzip, MODE_UNZIP, buffer, options);
}

function runSyncOther(bindingFn, EngineCtor, data, options) {
  let maxLen = MAX_LENGTH;
  let info = false;
  if (options !== undefined && options !== null) {
    validateObject(options, 'options');
    if (options.maxOutputLength !== undefined) {
      checkFiniteNumber(options.maxOutputLength, 'options.maxOutputLength');
      if (!Number.isInteger(options.maxOutputLength) || options.maxOutputLength < 0 || options.maxOutputLength > MAX_LENGTH) {
        throw new ERR_OUT_OF_RANGE('options.maxOutputLength', `>= 0 and <= ${MAX_LENGTH}`, options.maxOutputLength);
      }
      maxLen = options.maxOutputLength;
    }
    if (options.info !== undefined) {
      if (typeof options.info !== 'boolean') {
        throw new ERR_INVALID_ARG_TYPE('options.info', 'boolean', options.info);
      }
      info = options.info;
    }
  }
  const input = toBuffer(data);
  const out = _asBuf(bindingFn(input, options));
  if (out.length > maxLen) {
    throw makeBufferTooLargeError(maxLen);
  }
  if (info) {
    const engine = new EngineCtor(options);
    engine.bytesWritten = input.length;
    engine.close();
    return { buffer: out, engine };
  }
  return out;
}

function brotliCompressSync(data, opts) {
  return runSyncOther(binding.brotliCompressSync, BrotliCompress, data, opts);
}
function brotliDecompressSync(data, opts) {
  return runSyncOther(binding.brotliDecompressSync, BrotliDecompress, data, opts);
}
function zstdCompressSync(data, opts) {
  return runSyncOther(binding.zstdCompressSync, ZstdCompress, data, opts);
}
function zstdDecompressSync(data, opts) {
  return runSyncOther(binding.zstdDecompressSync, ZstdDecompress, data, opts);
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
    // Validate input and options synchronously like Node.js does where appropriate
    const input = toBuffer(buffer);
    process.nextTick(() => {
      let result;
      let err = null;
      try {
        result = syncFn(input, options);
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
const brotliCompress = cbWrap(brotliCompressSync);
const brotliDecompress = cbWrap(brotliDecompressSync);
const zstdCompress = cbWrap(zstdCompressSync);
const zstdDecompress = cbWrap(zstdDecompressSync);

// Node's frozen zlib.codes bidirectional map.
const _codes = {
  Z_OK: constants.Z_OK ?? 0,
  Z_STREAM_END: constants.Z_STREAM_END ?? 1,
  Z_NEED_DICT: constants.Z_NEED_DICT ?? 2,
  Z_ERRNO: constants.Z_ERRNO ?? -1,
  Z_STREAM_ERROR: constants.Z_STREAM_ERROR ?? -2,
  Z_DATA_ERROR: constants.Z_DATA_ERROR ?? -3,
  Z_MEM_ERROR: constants.Z_MEM_ERROR ?? -4,
  Z_BUF_ERROR: constants.Z_BUF_ERROR ?? -5,
  Z_VERSION_ERROR: constants.Z_VERSION_ERROR ?? -6,
};
for (const [k, v] of Object.entries(_codes)) {
  _codes[v] = k;
}
const codes = Object.freeze(_codes);

module.exports = {
  // Streaming
  createGzip, createGunzip,
  createDeflate, createInflate,
  createDeflateRaw, createInflateRaw,
  createUnzip,
  createBrotliCompress, createBrotliDecompress,
  createZstdCompress, createZstdDecompress,
  Gzip, Gunzip, Deflate, Inflate, DeflateRaw, InflateRaw, Unzip,
  BrotliCompress, BrotliDecompress, ZstdCompress, ZstdDecompress,
  Zlib: ZlibTransform,
  ZlibBase: ZlibTransform,
  // Callback
  gzip, gunzip, deflate, inflate, deflateRaw, inflateRaw, unzip,
  // Sync
  gzipSync, gunzipSync, deflateSync, inflateSync,
  deflateRawSync, inflateRawSync, unzipSync,
  brotliCompress, brotliDecompress, brotliCompressSync, brotliDecompressSync,
  zstdCompress, zstdDecompress, zstdCompressSync, zstdDecompressSync,
  // CRC-32
  crc32,
  // Constants (Node's frozen zlib.constants & zlib.codes).
  constants,
  codes,
};

// Node re-exports the constants at top level as well (zlib.Z_OK etc.).
Object.assign(module.exports, constants);
