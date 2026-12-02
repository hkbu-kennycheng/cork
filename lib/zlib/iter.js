'use strict';

// Cork zlib/iter — Node-compatible streaming iterator compression transforms
// (--experimental-stream-iter) backed by internalBinding('zlib').

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');
const { validateObject } = require('internal/validators');
const binding = internalBinding('zlib');

const MODE_DEFLATE = 0;
const MODE_INFLATE = 1;
const MODE_GZIP = 2;
const MODE_GUNZIP = 3;
const MODE_DEFLATE_RAW = 4;
const MODE_INFLATE_RAW = 5;
const MODE_UNZIP = 6;
const MODE_BROTLI_COMPRESS = 7;
const MODE_BROTLI_DECOMPRESS = 8;
const MODE_ZSTD_COMPRESS = 9;
const MODE_ZSTD_DECOMPRESS = 10;

const {
  Z_NO_FLUSH, Z_FINISH,
  Z_MIN_LEVEL, Z_MAX_LEVEL, Z_MIN_CHUNK, Z_MAX_CHUNK,
  Z_MIN_WINDOWBITS, Z_MAX_WINDOWBITS, Z_MIN_MEMLEVEL, Z_MAX_MEMLEVEL,
} = binding.constants;

function makeCodedRangeError(code, msg) {
  const err = new RangeError(msg);
  err.code = code;
  return err;
}

function normalizeZlibOptions(options, mode) {
  if (options === undefined || options === null) return {};
  validateObject(options, 'options');
  const out = {};
  if (options.level !== undefined) {
    if (typeof options.level !== 'number') {
      throw new ERR_INVALID_ARG_TYPE('options.level', 'number', options.level);
    }
    if (options.level < Z_MIN_LEVEL || options.level > Z_MAX_LEVEL) {
      throw makeCodedRangeError('ERR_OUT_OF_RANGE', 'The value of "options.level" is out of range.');
    }
    out.level = options.level;
  }
  if (options.windowBits !== undefined) {
    if (typeof options.windowBits !== 'number') {
      throw new ERR_INVALID_ARG_TYPE('options.windowBits', 'number', options.windowBits);
    }
    const wb = Math.abs(options.windowBits);
    if (wb < Z_MIN_WINDOWBITS || wb > Z_MAX_WINDOWBITS) {
      throw makeCodedRangeError('ERR_OUT_OF_RANGE', 'The value of "options.windowBits" is out of range.');
    }
    out.windowBits = options.windowBits;
  }
  if (options.memLevel !== undefined) {
    if (typeof options.memLevel !== 'number') {
      throw new ERR_INVALID_ARG_TYPE('options.memLevel', 'number', options.memLevel);
    }
    if (options.memLevel < Z_MIN_MEMLEVEL || options.memLevel > Z_MAX_MEMLEVEL) {
      throw makeCodedRangeError('ERR_OUT_OF_RANGE', 'The value of "options.memLevel" is out of range.');
    }
    out.memLevel = options.memLevel;
  }
  if (options.strategy !== undefined) {
    if (typeof options.strategy !== 'number') {
      throw new ERR_INVALID_ARG_TYPE('options.strategy', 'number', options.strategy);
    }
    if (options.strategy < 0 || options.strategy > 4) {
      throw makeCodedRangeError('ERR_OUT_OF_RANGE', 'The value of "options.strategy" is out of range.');
    }
    out.strategy = options.strategy;
  }
  for (const ck of ['chunkLength', 'chunkSize']) {
    if (options[ck] !== undefined) {
      if (typeof options[ck] !== 'number') {
        throw new ERR_INVALID_ARG_TYPE(`options.${ck}`, 'number', options[ck]);
      }
      if (options[ck] < Z_MIN_CHUNK || options[ck] > Z_MAX_CHUNK) {
        throw makeCodedRangeError('ERR_OUT_OF_RANGE', `The value of "options.${ck}" is out of range.`);
      }
      out[ck] = options[ck];
    }
  }
  if (options.dictionary !== undefined) {
    if (!ArrayBuffer.isView(options.dictionary) && !(options.dictionary instanceof ArrayBuffer)) {
      throw new ERR_INVALID_ARG_TYPE('options.dictionary', ['Buffer', 'TypedArray', 'DataView', 'ArrayBuffer'], options.dictionary);
    }
    out.dictionary = options.dictionary;
  }
  if (options.params !== undefined) {
    validateObject(options.params, 'options.params', { allowArray: true });
    const isBrotli = mode === MODE_BROTLI_COMPRESS || mode === MODE_BROTLI_DECOMPRESS;
    const isZstd = mode === MODE_ZSTD_COMPRESS || mode === MODE_ZSTD_DECOMPRESS;
    for (const [k, v] of Object.entries(options.params)) {
      const key = Number(k);
      if (isBrotli) {
        if (!Number.isInteger(key) || key < 0 || key > 10) {
          throw makeCodedRangeError('ERR_BROTLI_INVALID_PARAM', `${k} is not a valid Brotli parameter`);
        }
        if (typeof v !== 'number' && typeof v !== 'boolean') {
          throw new ERR_INVALID_ARG_TYPE(`options.params[${k}]`, ['number', 'boolean'], v);
        }
      } else if (isZstd) {
        if (!Number.isInteger(key) || key < 0) {
          throw makeCodedRangeError('ERR_ZSTD_INVALID_PARAM', `${k} is not a valid Zstd parameter`);
        }
        if (typeof v !== 'number' && typeof v !== 'boolean') {
          throw new ERR_INVALID_ARG_TYPE(`options.params[${k}]`, ['number', 'boolean'], v);
        }
      }
    }
    out.params = options.params;
  }
  if (options.pledgedSrcSize !== undefined) {
    if (typeof options.pledgedSrcSize !== 'number') {
      throw new ERR_INVALID_ARG_TYPE('options.pledgedSrcSize', 'number', options.pledgedSrcSize);
    }
    if (!Number.isInteger(options.pledgedSrcSize) || options.pledgedSrcSize < 0 || options.pledgedSrcSize > Number.MAX_SAFE_INTEGER) {
      throw makeCodedRangeError('ERR_OUT_OF_RANGE', 'The value of "options.pledgedSrcSize" is out of range.');
    }
    out.pledgedSrcSize = options.pledgedSrcSize;
  }
  return out;
}

function processChunkSync(ctx, chunk, flush) {
  let result = null;
  let error = null;
  binding.process(ctx, chunk, flush, (err, out) => {
    if (err) error = err;
    else if (out && out.byteLength > 0) result = Buffer.from(out.buffer, out.byteOffset, out.byteLength);
  });
  if (error) {
    const bm = /brotli failed with code ((?:ERR_|ZSTD_error_)\S+)/.exec(error.message || '');
    if (bm) {
      error.code = bm[1];
    }
    const m = /zlib code (-?\d+)/.exec(error.message || '');
    if (m) {
      const c = Number(m[1]);
      if (c === -3) error.code = 'Z_DATA_ERROR';
      else if (c === -2) error.code = 'Z_STREAM_ERROR';
      else if (c === 2) error.code = 'Z_NEED_DICT';
      else if (c === -4) error.code = 'Z_MEM_ERROR';
      else if (c === -1) error.code = 'Z_ERRNO';
    }
    throw error;
  }
  return result;
}

function makeSyncTransform(mode, options) {
  if (options !== undefined) validateObject(options, 'options');
  return { transform(source) {
    return (function* () {
      const opts = normalizeZlibOptions(options, mode);
      const ctx = binding.createContext({ ...opts, mode });
      for (const batch of source) {
        if (batch === null || batch === undefined) continue;
        if (batch instanceof Uint8Array) {
          const out = processChunkSync(ctx, batch, Z_NO_FLUSH);
          if (out) yield out;
        } else if (Array.isArray(batch)) {
          for (let i = 0; i < batch.length; i++) {
            const out = processChunkSync(ctx, batch[i], Z_NO_FLUSH);
            if (out) yield out;
          }
        } else {
          throw new ERR_INVALID_ARG_TYPE('chunk', 'Uint8Array', batch);
        }
      }
      const tail = processChunkSync(ctx, new Uint8Array(0), Z_FINISH);
      if (tail) yield tail;
    })();
  } };
}

function makeAsyncTransform(mode, options) {
  if (options !== undefined) validateObject(options, 'options');
  return { transform(source, transformOpts) {
    const signal = transformOpts?.signal;
    return (async function* () {
      const opts = normalizeZlibOptions(options, mode);
      const ctx = binding.createContext({ ...opts, mode });
      for await (const batch of source) {
        if (batch === null || batch === undefined) continue;
        if (signal?.aborted) {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          err.code = 'ABORT_ERR';
          throw signal.reason !== undefined ? signal.reason : err;
        }
        if (batch instanceof Uint8Array) {
          const out = processChunkSync(ctx, batch, Z_NO_FLUSH);
          if (out) yield out;
        } else if (Array.isArray(batch)) {
          for (let i = 0; i < batch.length; i++) {
            const out = processChunkSync(ctx, batch[i], Z_NO_FLUSH);
            if (out) yield out;
          }
        } else {
          throw new ERR_INVALID_ARG_TYPE('chunk', 'Uint8Array', batch);
        }
      }
      const tail = processChunkSync(ctx, new Uint8Array(0), Z_FINISH);
      if (tail) yield tail;
    })();
  } };
}

function notSupported(name) {
  return function unsupportedTransform(options) {
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
    }
    const err = new Error(`${name} is not supported in this Cork build`);
    err.code = 'ERR_NOT_IMPLEMENTED';
    throw err;
  };
}

module.exports = {
  compressGzip: (options) => makeAsyncTransform(MODE_GZIP, options),
  decompressGzip: (options) => makeAsyncTransform(MODE_GUNZIP, options),
  compressDeflate: (options) => makeAsyncTransform(MODE_DEFLATE, options),
  decompressDeflate: (options) => makeAsyncTransform(MODE_INFLATE, options),
  compressDeflateRaw: (options) => makeAsyncTransform(MODE_DEFLATE_RAW, options),
  decompressDeflateRaw: (options) => makeAsyncTransform(MODE_INFLATE_RAW, options),
  decompressUnzip: (options) => makeAsyncTransform(MODE_UNZIP, options),

  compressGzipSync: (options) => makeSyncTransform(MODE_GZIP, options),
  decompressGzipSync: (options) => makeSyncTransform(MODE_GUNZIP, options),
  compressDeflateSync: (options) => makeSyncTransform(MODE_DEFLATE, options),
  decompressDeflateSync: (options) => makeSyncTransform(MODE_INFLATE, options),
  compressDeflateRawSync: (options) => makeSyncTransform(MODE_DEFLATE_RAW, options),
  decompressDeflateRawSync: (options) => makeSyncTransform(MODE_INFLATE_RAW, options),
  decompressUnzipSync: (options) => makeSyncTransform(MODE_UNZIP, options),

  compressBrotli: binding.hasBrotli ? (options) => makeAsyncTransform(MODE_BROTLI_COMPRESS, options) : notSupported('compressBrotli'),
  decompressBrotli: binding.hasBrotli ? (options) => makeAsyncTransform(MODE_BROTLI_DECOMPRESS, options) : notSupported('decompressBrotli'),
  compressBrotliSync: binding.hasBrotli ? (options) => makeSyncTransform(MODE_BROTLI_COMPRESS, options) : notSupported('compressBrotliSync'),
  decompressBrotliSync: binding.hasBrotli ? (options) => makeSyncTransform(MODE_BROTLI_DECOMPRESS, options) : notSupported('decompressBrotliSync'),
  compressZstd: binding.hasZstd ? (options) => makeAsyncTransform(MODE_ZSTD_COMPRESS, options) : notSupported('compressZstd'),
  decompressZstd: binding.hasZstd ? (options) => makeAsyncTransform(MODE_ZSTD_DECOMPRESS, options) : notSupported('decompressZstd'),
  compressZstdSync: binding.hasZstd ? (options) => makeSyncTransform(MODE_ZSTD_COMPRESS, options) : notSupported('compressZstdSync'),
  decompressZstdSync: binding.hasZstd ? (options) => makeSyncTransform(MODE_ZSTD_DECOMPRESS, options) : notSupported('decompressZstdSync'),
};
