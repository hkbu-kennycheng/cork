'use strict';

// Cork stream/iter — Node-compatible experimental pull/push iterator streams
// (--experimental-stream-iter).

const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_INVALID_STATE,
    ERR_OUT_OF_RANGE,
    ERR_INVALID_RETURN_VALUE,
    ERR_STREAM_WRITE_AFTER_END,
  },
} = require('internal/errors');
const { validateAbortSignal,
  validateInteger, validateObject } = require('internal/validators');

const kDispose = typeof Symbol.dispose === 'symbol' ? Symbol.dispose : Symbol.for('Symbol.dispose');
const kAsyncDispose = typeof Symbol.asyncDispose === 'symbol' ? Symbol.asyncDispose : Symbol.for('Symbol.asyncDispose');
if (typeof Symbol.dispose !== 'symbol') Object.defineProperty(Symbol, 'dispose', { value: kDispose, configurable: true });
if (typeof Symbol.asyncDispose !== 'symbol') Object.defineProperty(Symbol, 'asyncDispose', { value: kAsyncDispose, configurable: true });

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const fatalDecoder = new TextDecoder('utf-8', { fatal: true });

// Protocol symbols (registered in global Symbol registry per spec/tests)
const toStreamable = Symbol.for('Stream.toStreamable');
const toAsyncStreamable = Symbol.for('Stream.toAsyncStreamable');
const broadcastProtocol = Symbol.for('Stream.broadcastProtocol');
const shareProtocol = Symbol.for('Stream.shareProtocol');
const shareSyncProtocol = Symbol.for('Stream.shareSyncProtocol');
const drainableProtocol = Symbol.for('Stream.drainableProtocol');

function makeAbortError(signal) {
  if (signal && signal.reason !== undefined) return signal.reason;
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function _isAnyArrayBuffer(v) {
  if (!v || typeof v !== 'object') return false;
  if (v instanceof ArrayBuffer) return true;
  if (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer) return true;
  const tag = Object.prototype.toString.call(v);
  return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
}

function toUint8Array(chunk) {
  if (chunk instanceof Uint8Array) {
    return chunk;
  }
  if (typeof chunk === 'string') {
    return encoder.encode(chunk);
  }
  if (_isAnyArrayBuffer(chunk)) {
    return new Uint8Array(chunk);
  }
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw new ERR_INVALID_ARG_TYPE(
    'chunk',
    ['string', 'Uint8Array', 'ArrayBuffer', 'ArrayBufferView'],
    chunk
  );
}

function isPrimitiveChunk(item) {
  return (
    typeof item === 'string' ||
    item instanceof Uint8Array ||
    _isAnyArrayBuffer(item) ||
    ArrayBuffer.isView(item)
  );
}

function flattenSync(item, out) {
  if (item === null || item === undefined) {
    throw new ERR_INVALID_ARG_TYPE('source', ['Iterable', 'string', 'Uint8Array', 'ArrayBuffer'], item);
  }
  if (isPrimitiveChunk(item)) {
    const u8 = toUint8Array(item);
    if (u8.byteLength > 0) out.push(u8);
    return;
  }
  if (typeof item === 'object' && typeof item[toStreamable] === 'function') {
    flattenSync(item[toStreamable](), out);
    return;
  }
  if (typeof item === 'object' && typeof item[Symbol.iterator] === 'function') {
    for (const sub of item) {
      flattenSync(sub, out);
    }
    return;
  }
  throw new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Uint8Array', 'ArrayBuffer', 'Iterable'], item);
}

function fromSync(source) {
  if (source === null || source === undefined) {
    throw new ERR_INVALID_ARG_TYPE('source', ['Iterable', 'string', 'Uint8Array', 'ArrayBuffer'], source);
  }
  if (isPrimitiveChunk(source)) {
    const u8 = toUint8Array(source);
    return (function* () { if (u8.byteLength > 0) yield [u8]; })();
  }
  if (typeof source === 'object' && typeof source[toStreamable] === 'function') {
    return fromSync(source[toStreamable]());
  }
  if (Array.isArray(source)) {
    return (function* () {
      const batch = [];
      for (const item of source) flattenSync(item, batch);
      for (let i = 0; i < batch.length; i += 128) yield batch.slice(i, i + 128);
    })();
  }
  if (typeof source === 'object' && typeof source[Symbol.iterator] === 'function') {
    return (function* () {
      let batch = [];
      for (const item of source) {
        if (Array.isArray(item) && item.length > 0 && item.every((c) => c instanceof Uint8Array)) {
          if (batch.length > 0) { yield batch; batch = []; }
          const nonEmpty = item.filter((c) => c.byteLength > 0);
          if (nonEmpty.length > 0) yield nonEmpty;
        } else {
          flattenSync(item, batch);
          while (batch.length >= 128) {
            yield batch.splice(0, 128);
          }
        }
      }
      if (batch.length > 0) yield batch;
    })();
  }
  throw new ERR_INVALID_ARG_TYPE('source', ['Iterable', 'string', 'Uint8Array', 'ArrayBuffer'], source);
}

async function flattenAsync(item, out, allowAsync = true) {
  if (item !== null && item !== undefined && typeof item === 'object' && typeof item.then === 'function') {
    item = await item;
  }
  if (item === null || item === undefined) {
    throw new ERR_INVALID_ARG_TYPE('source', ['AsyncIterable', 'Iterable', 'string', 'Uint8Array', 'ArrayBuffer'], item);
  }
  if (isPrimitiveChunk(item)) {
    const u8 = toUint8Array(item);
    if (u8.byteLength > 0) out.push(u8);
    return;
  }
  if (typeof item === 'object' && typeof item[toAsyncStreamable] === 'function') {
    if (!allowAsync) {
      throw new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Uint8Array', 'ArrayBuffer', 'Iterable'], item);
    }
    const res = await item[toAsyncStreamable]();
    await flattenAsync(res, out, true);
    return;
  }
  if (typeof item === 'object' && typeof item[toStreamable] === 'function') {
    await flattenAsync(item[toStreamable](), out, allowAsync);
    return;
  }
  if (typeof item === 'object' && typeof item[Symbol.asyncIterator] === 'function') {
    if (!allowAsync) {
      throw new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Uint8Array', 'ArrayBuffer', 'Iterable'], item);
    }
    for await (const sub of item) {
      await flattenAsync(sub, out, true);
    }
    return;
  }
  if (typeof item === 'object' && typeof item[Symbol.iterator] === 'function') {
    for (const sub of item) {
      await flattenAsync(sub, out, allowAsync);
    }
    return;
  }
  throw new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Uint8Array', 'ArrayBuffer', 'Iterable', 'AsyncIterable'], item);
}

function isStreamableSource(source) {
  if (source === null || source === undefined) return false;
  if (isPrimitiveChunk(source)) return true;
  if (typeof source === 'object' || typeof source === 'function') {
    return typeof source[toAsyncStreamable] === 'function' ||
           typeof source[toStreamable] === 'function' ||
           typeof source[Symbol.asyncIterator] === 'function' ||
           typeof source[Symbol.iterator] === 'function';
  }
  return false;
}

function from(source) {
  if (source && typeof source === 'object' && source.stream && typeof source[Symbol.asyncIterator] === 'function') {
    return source;
  }
  if (!isStreamableSource(source)) {
    throw new ERR_INVALID_ARG_TYPE('source', ['AsyncIterable', 'Iterable', 'string', 'Uint8Array', 'ArrayBuffer'], source);
  }
  if (source && typeof source === 'object' && typeof source[toAsyncStreamable] === 'function') {
    if (source.readable !== undefined && typeof source.read === 'function') {
      const res = source[toAsyncStreamable]();
      if (res && typeof res === 'object' && res.stream === source) return res;
    }
    let p;
    try {
      p = Promise.resolve(source[toAsyncStreamable]());
    } catch (e) {
      p = Promise.reject(e);
    }
    p.catch(() => {});
    return _fromAsyncResolved(p);
  }
  if (source && typeof source === 'object' && typeof source[toStreamable] === 'function') {
    const resolved = source[toStreamable]();
    return _fromAsync(resolved);
  }
  if (source && typeof source === 'object' && typeof source[Symbol.asyncIterator] === 'function') {
    return _fromAsyncIterable(source);
  }
  return _fromAsync(source);
}

function _fromAsyncIterable(source) {
  return {
    [Symbol.asyncIterator]() {
      const stack = [source[Symbol.asyncIterator]()];
      return {
        async next() {
          const batch = [];
          while (stack.length > 0) {
            const top = stack[stack.length - 1];
            const step = await top.next();
            if (step.done) {
              stack.pop();
              if (batch.length > 0) return { value: batch, done: false };
              continue;
            }
            const item = step.value;
            if (item === null || item === undefined) {
              throw new ERR_INVALID_ARG_TYPE('source', ['AsyncIterable', 'Iterable', 'string', 'Uint8Array', 'ArrayBuffer'], item);
            }
            if (isPrimitiveChunk(item)) {
              const u8 = toUint8Array(item);
              if (u8.byteLength > 0) {
                batch.push(u8);
                if (batch.length >= 128 || stack.length === 1) return { value: batch, done: false };
              }
            } else if (Array.isArray(item) && item.length > 0 && item.every((c) => c instanceof Uint8Array)) {
              for (const c of item) {
                if (c.byteLength > 0) batch.push(c);
              }
              if (batch.length > 0) return { value: batch, done: false };
            } else if (typeof item === 'object' && typeof item[Symbol.asyncIterator] === 'function' && typeof item[toAsyncStreamable] !== 'function' && typeof item[toStreamable] !== 'function') {
              stack.push(item[Symbol.asyncIterator]());
            } else {
              await flattenAsync(item, batch);
              if (batch.length > 0) return { value: batch, done: false };
            }
          }
          return batch.length > 0 ? { value: batch, done: false } : { value: undefined, done: true };
        },
        async return(v) {
          let firstErr;
          let hasErr = false;
          while (stack.length > 0) {
            const top = stack.pop();
            if (typeof top.return === 'function') {
              try {
                await top.return(v);
              } catch (e) {
                if (!hasErr) { firstErr = e; hasErr = true; }
              }
            }
          }
          if (hasErr) throw firstErr;
          return { value: v, done: true };
        },
        throw(e) {
          const top = stack[stack.length - 1];
          if (top && typeof top.throw === 'function') return top.throw(e);
          return Promise.reject(e);
        },
      };
    },
  };
}

async function* _fromAsyncResolved(promise) {
  const resolved = await promise;
  yield* from(resolved);
}

async function* _fromAsync(source) {
  if (isPrimitiveChunk(source)) {
    const u8 = toUint8Array(source);
    if (u8.byteLength > 0) yield [u8];
    return;
  }
  if (typeof source === 'object' && typeof source[toAsyncStreamable] === 'function') {
    const resolved = await source[toAsyncStreamable]();
    yield* from(resolved);
    return;
  }
  if (typeof source === 'object' && typeof source[toStreamable] === 'function') {
    yield* from(source[toStreamable]());
    return;
  }
  if (typeof source === 'object' && typeof source[Symbol.asyncIterator] === 'function') {
    for await (const item of source) {
      if (Array.isArray(item) && item.length > 0 && item.every((c) => c instanceof Uint8Array)) {
        const nonEmpty = item.filter((c) => c.byteLength > 0);
        if (nonEmpty.length > 0) yield nonEmpty;
      } else {
        const batch = [];
        await flattenAsync(item, batch);
        if (batch.length > 0) yield batch;
      }
    }
    return;
  }
  if (typeof source === 'object' && typeof source[Symbol.iterator] === 'function') {
    const batch = [];
    for (const item of source) {
      await flattenAsync(item, batch, false);
      while (batch.length >= 128) {
        yield batch.splice(0, 128);
      }
    }
    for (let i = 0; i < batch.length; i += 128) {
      yield batch.slice(i, i + 128);
    }
    return;
  }
  throw new ERR_INVALID_ARG_TYPE('source', ['AsyncIterable', 'Iterable', 'string', 'Uint8Array', 'ArrayBuffer'], source);
}

// Race an async operation against an AbortSignal.
function withSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      }
    );
  });
}

function concatChunks(chunks, totalBytes) {
  if (chunks.length > 0 && chunks.every((c) => Buffer.isBuffer(c))) {
    const out = Buffer.allocUnsafe(totalBytes);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].byteLength;
    }
    return out;
  }
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out;
}

// =============================================================================
// Sync Consumers
// =============================================================================

function bytesSync(source, options) {
  if (options !== undefined) validateObject(options, 'options');
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  const limit = options?.limit;
  if (limit !== undefined) {
    validateInteger(limit, 'options.limit', 0, Number.MAX_SAFE_INTEGER);
  }
  const chunks = [];
  let total = 0;
  for (const batch of fromSync(source)) {
    for (const chunk of batch) {
      total += chunk.byteLength;
      if (limit !== undefined && total > limit) {
        throw new ERR_OUT_OF_RANGE('limit', `<= ${limit}`, total);
      }
      chunks.push(chunk);
    }
  }
  return concatChunks(chunks, total);
}

function textSync(source, options) {
  if (options !== undefined) validateObject(options, 'options');
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  if (options?.encoding !== undefined && typeof options.encoding !== 'string') throw new ERR_INVALID_ARG_TYPE('options.encoding', 'string', options.encoding);
  const enc = options?.encoding ?? 'utf-8';
  const fatal = options?.fatal !== false;
  let dec;
  if ((enc === 'utf-8' || enc === 'utf8') && fatal && !options?.ignoreBOM) {
    dec = fatalDecoder;
  } else {
    try {
      dec = new TextDecoder(enc, { fatal, ignoreBOM: Boolean(options?.ignoreBOM) });
    } catch {
      const err = new RangeError(`The encoding "${enc}" is not supported`); err.code = 'ERR_INVALID_ARG_VALUE'; throw err;
    }
  }
  return dec.decode(bytesSync(source, options));
}

function arrayBufferSync(source, options) {
  if (options !== undefined) validateObject(options, 'options');
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  return bytesSync(source, options).buffer;
}

function arraySync(source, options) {
  if (options !== undefined) validateObject(options, 'options');
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  const limit = options?.limit;
  if (limit !== undefined) {
    validateInteger(limit, 'options.limit', 0, Number.MAX_SAFE_INTEGER);
  }
  const chunks = [];
  let total = 0;
  for (const batch of fromSync(source)) {
    for (const chunk of batch) {
      total += chunk.byteLength;
      if (limit !== undefined && total > limit) {
        throw new ERR_OUT_OF_RANGE('limit', `<= ${limit}`, total);
      }
      chunks.push(chunk);
    }
  }
  return chunks;
}

// =============================================================================
// Async Consumers
// =============================================================================

async function bytes(source, options) {
  if (options !== undefined) validateObject(options, 'options');
  const signal = options?.signal;
  if (signal !== undefined) validateAbortSignal(signal, 'options.signal');
  if (signal?.aborted) throw makeAbortError(signal);
  const limit = options?.limit;
  if (limit !== undefined) {
    validateInteger(limit, 'options.limit', 0, Number.MAX_SAFE_INTEGER);
  }

  const chunks = [];
  let total = 0;
  const iter = from(source)[Symbol.asyncIterator]();
  try {
    while (true) {
      const step = await withSignal(iter.next(), signal);
      if (step.done) break;
      for (const chunk of step.value) {
        total += chunk.byteLength;
        if (limit !== undefined && total > limit) {
          throw new ERR_OUT_OF_RANGE('limit', `<= ${limit}`, total);
        }
        chunks.push(chunk);
      }
    }
  } finally {
    if (typeof iter.return === 'function') {
      if (signal?.aborted) {
        try { Promise.resolve(iter.return()).catch(() => {}); } catch {}
      } else {
        try { await iter.return(); } catch {}
      }
    }
  }
  return concatChunks(chunks, total);
}

async function text(source, options) {
  if (options !== undefined) validateObject(options, 'options');
  if (options?.encoding !== undefined && typeof options.encoding !== 'string') throw new ERR_INVALID_ARG_TYPE('options.encoding', 'string', options.encoding);
  const enc = options?.encoding ?? 'utf-8';
  const fatal = options?.fatal !== false;
  let dec;
  if ((enc === 'utf-8' || enc === 'utf8') && fatal && !options?.ignoreBOM) {
    dec = fatalDecoder;
  } else {
    try {
      dec = new TextDecoder(enc, { fatal, ignoreBOM: Boolean(options?.ignoreBOM) });
    } catch {
      const err = new RangeError(`The encoding "${enc}" is not supported`); err.code = 'ERR_INVALID_ARG_VALUE'; throw err;
    }
  }
  return dec.decode(await bytes(source, options));
}

async function arrayBuffer(source, options) {
  if (options !== undefined) validateObject(options, 'options');
  return (await bytes(source, options)).buffer;
}

async function array(source, options) {
  if (options !== undefined) validateObject(options, 'options');
  const signal = options?.signal;
  if (signal !== undefined) validateAbortSignal(signal, 'options.signal');
  if (signal?.aborted) throw makeAbortError(signal);
  const limit = options?.limit;
  if (limit !== undefined) {
    validateInteger(limit, 'options.limit', 0, Number.MAX_SAFE_INTEGER);
  }

  const chunks = [];
  let total = 0;
  const iter = from(source)[Symbol.asyncIterator]();
  try {
    while (true) {
      const step = await withSignal(iter.next(), signal);
      if (step.done) break;
      for (const chunk of step.value) {
        total += chunk.byteLength;
        if (limit !== undefined && total > limit) {
          throw new ERR_OUT_OF_RANGE('limit', `<= ${limit}`, total);
        }
        chunks.push(chunk);
      }
    }
  } finally {
    if (typeof iter.return === 'function') {
      if (signal?.aborted) {
        try { Promise.resolve(iter.return()).catch(() => {}); } catch {}
      } else {
        try { await iter.return(); } catch {}
      }
    }
  }
  return chunks;
}

// =============================================================================
// Transforms & Pipelines (pull / pullSync / pipeTo / pipeToSync)
// =============================================================================

function applyTransformSync(source, transform) {
  if (typeof transform === 'function') {
    return (function* () {
      for (const batch of source) {
        const res = transform(batch, {});
        if (res !== undefined && res !== null) yield* fromSync(res);
      }
      const tail = transform(null, {});
      if (tail !== undefined && tail !== null) yield* fromSync(tail);
    })();
  }
  if (transform && typeof transform.transform === 'function') {
    const withFlush = (function* () {
      yield* source;
      yield null;
    })();
    const out = transform.transform(withFlush, {});
    if (out === undefined || out === null) return fromSync([]);
    return (function* () {
      for (const item of out) {
        if (item === null || item === undefined) continue;
        if (Array.isArray(item) && item.length > 0 && item.every((c) => c instanceof Uint8Array)) {
          yield item;
        } else {
          const batch = [];
          flattenSync(item, batch);
          if (batch.length > 0) yield batch;
        }
      }
    })();
  }
  throw new ERR_INVALID_ARG_TYPE('transform', ['Function', 'TransformObject'], transform);
}

function applyTransformAsync(source, transform, signal) {
  const opts = signal ? { signal } : {};
  if (typeof transform === 'function') {
    return {
      [Symbol.asyncIterator]() {
        const srcIter = source[Symbol.asyncIterator]();
        let started = false;
        const gen = (async function* () {
          started = true;
          try {
            while (true) {
              const step = await srcIter.next();
              if (step.done) break;
              if (signal?.aborted) throw makeAbortError(signal);
              const res = await transform(step.value, opts);
              if (res !== undefined && res !== null) yield* from(res);
            }
            if (signal?.aborted) throw makeAbortError(signal);
            const tail = await transform(null, opts);
            if (tail !== undefined && tail !== null) yield* from(tail);
          } finally {
            if (typeof srcIter.return === 'function') {
              try { await srcIter.return(); } catch {}
            }
          }
        })();
        return {
          next() { return gen.next(); },
          async return() {
            if (!started && typeof srcIter.return === 'function') {
              try { await srcIter.return(); } catch {}
            }
            return gen.return();
          },
          async throw(err) {
            if (!started && typeof srcIter.throw === 'function') {
              try { await srcIter.throw(err); } catch {}
            }
            return gen.throw(err);
          },
        };
      },
    };
  }
  if (transform && typeof transform.transform === 'function') {
    const ac = new AbortController();
    if (signal) {
      if (signal.aborted) ac.abort(signal.reason);
      else signal.addEventListener('abort', () => ac.abort(signal.reason), { once: true });
    }
    const withFlush = (async function* () {
      yield* source;
      yield null;
    })();
    const out = transform.transform(withFlush, { signal: ac.signal });
    const base = out === undefined || out === null ? from([]) : (async function* () {
      const resolved = await out;
      if (resolved === undefined || resolved === null) return;
      for await (const item of resolved) {
        if (item === null || item === undefined) continue;
        yield* from(item);
      }
    })();
    return {
      [Symbol.asyncIterator]() {
        const inner = base[Symbol.asyncIterator]();
        return {
          next() { return inner.next(); },
          async return(v) {
            ac.abort();
            if (typeof inner.return === 'function') return inner.return(v);
            return { value: v, done: true };
          },
          async throw(e) {
            ac.abort(e);
            if (typeof inner.throw === 'function') return inner.throw(e);
            throw e;
          },
        };
      },
    };
  }
  throw new ERR_INVALID_ARG_TYPE('transform', ['Function', 'TransformObject'], transform);
}

function pullSync(source, ...args) {
  let current = fromSync(source);
  for (const arg of args) {
    if (arg && typeof arg === 'object' && typeof arg !== 'function' && typeof arg.transform !== 'function') {
      continue; // options
    }
    current = applyTransformSync(current, arg);
  }
  return current;
}

function pull(source, ...args) {
  let options;
  if (args.length > 0) {
    const last = args[args.length - 1];
    if (last && typeof last === 'object' && typeof last !== 'function' && typeof last.transform !== 'function') {
      options = args.pop();
    }
  }
  const signal = options?.signal;
  if (signal !== undefined) validateAbortSignal(signal, 'options.signal');
  let current = from(source);
  if (signal?.aborted) throw makeAbortError(signal);
  const ac = new AbortController();
  if (signal) {
    signal.addEventListener('abort', () => ac.abort(signal.reason), { once: true });
  }
  for (const t of args) {
    current = applyTransformAsync(current, t, ac.signal);
  }
  return {
    [Symbol.asyncIterator]() {
      const iter = current[Symbol.asyncIterator]();
      let closedByConsumer = false;
      let pendingNext = 0;
      return {
        async next() {
          if (signal?.aborted) throw makeAbortError(signal);
          if (closedByConsumer) return { value: undefined, done: true };
          pendingNext++;
          try {
            return await withSignal(iter.next(), ac.signal);
          } catch (e) {
            if (!ac.signal.aborted) {
              try { ac.abort(e); } catch (err) { process.nextTick(() => { throw err; }); }
            }
            throw e;
          } finally {
            pendingNext--;
          }
        },
        async return(v) {
          closedByConsumer = true;
          ac.abort(makeAbortError(ac.signal));
          if (typeof iter.return === 'function') {
            if (pendingNext > 0) {
              try { Promise.resolve(iter.return(v)).catch(() => {}); } catch {}
              return { value: v, done: true };
            }
            try { return await iter.return(v); } catch {}
          }
          return { value: v, done: true };
        },
        async throw(e) {
          closedByConsumer = true;
          ac.abort(e);
          if (typeof iter.throw === 'function') {
            if (pendingNext > 0) {
              try { Promise.resolve(iter.throw(e)).catch(() => {}); } catch {}
              throw e;
            }
            return iter.throw(e);
          }
          throw e;
        },
      };
    },
  };
}

function pipeToSync(source, ...args) {
  if (args.length === 0) {
    throw new ERR_INVALID_ARG_TYPE('writer', 'Writer', undefined);
  }
  let options;
  const last = args[args.length - 1];
  if (last && typeof last === 'object' && typeof last.writeSync !== 'function' && typeof last.transform !== 'function') {
    options = args.pop();
  }
  const writer = args.pop();
  if (!writer || typeof writer.writeSync !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('writer', 'Writer', writer);
  }
  const preventClose = Boolean(options?.preventClose);
  const preventAbort = Boolean(options?.preventFail ?? options?.preventAbort);
  let current = fromSync(source);
  for (const t of args) {
    current = applyTransformSync(current, t);
  }
  let totalBytes = 0;
  try {
    for (const batch of current) {
      for (const c of batch) totalBytes += c.byteLength;
      if (batch.length === 1) {
        if (writer.writeSync(batch[0]) === false) {
          const err = new RangeError('Writer backpressure limit exceeded');
          err.code = 'ERR_OUT_OF_RANGE';
          throw err;
        }
      } else if (typeof writer.writevSync === 'function') {
        if (writer.writevSync(batch) === false) {
          const err = new RangeError('Writer backpressure limit exceeded');
          err.code = 'ERR_OUT_OF_RANGE';
          throw err;
        }
      } else {
        for (const chunk of batch) {
          if (writer.writeSync(chunk) === false) {
            const err = new RangeError('Writer backpressure limit exceeded');
            err.code = 'ERR_OUT_OF_RANGE';
            throw err;
          }
        }
      }
    }
    if (!preventClose) {
      if (typeof writer.endSync === 'function') {
        const res = writer.endSync();
        if (typeof res === 'number' && res < 0 && typeof writer.end === 'function') {
          writer.end();
        }
      } else if (typeof writer.end === 'function') {
        writer.end();
      }
    }
    return totalBytes;
  } catch (err) {
    if (!preventAbort && typeof writer.fail === 'function') {
      try { writer.fail(err); } catch {}
    }
    throw err;
  }
}

async function pipeTo(source, ...args) {
  if (args.length === 0) {
    throw new ERR_INVALID_ARG_TYPE('writer', 'Writer', undefined);
  }
  let options;
  const last = args[args.length - 1];
  if (last && typeof last === 'object' && typeof last.write !== 'function' && typeof last.writeSync !== 'function' && typeof last.transform !== 'function') {
    options = args.pop();
  }
  const writer = args.pop();
  if (!writer || (typeof writer.write !== 'function' && typeof writer.writeSync !== 'function')) {
    throw new ERR_INVALID_ARG_TYPE('writer', 'Writer', writer);
  }
  const signal = options?.signal;
  if (signal !== undefined) validateAbortSignal(signal, 'options.signal');
  if (signal?.aborted) {
    const err = makeAbortError(signal);
    if (!(options?.preventFail ?? options?.preventAbort) && typeof writer.fail === 'function') {
      try { await writer.fail(err); } catch {}
    }
    throw err;
  }
  const preventClose = Boolean(options?.preventClose);
  const preventAbort = Boolean(options?.preventFail ?? options?.preventAbort);
  let current = from(source);
  for (const t of args) {
    current = applyTransformAsync(current, t, signal);
  }
  const iter = current[Symbol.asyncIterator]();
  let totalBytes = 0;
  try {
    while (true) {
      const step = await withSignal(iter.next(), signal);
      if (step.done) break;
      const batch = step.value;
      for (const c of batch) totalBytes += c.byteLength;
      if (batch.length === 1) {
        if (typeof writer.writeSync === 'function' && writer.writeSync(batch[0])) {
          // sync fast-path succeeded
        } else if (typeof writer.write === 'function') {
          await withSignal(Promise.resolve(writer.write(batch[0], { signal })), signal);
        } else {
          while (!writer.writeSync(batch[0])) {
            const drained = await ondrain(writer);
            if (!drained) throw new ERR_INVALID_STATE('Writer closed');
          }
        }
      } else if (typeof writer.writevSync === 'function' && writer.writevSync(batch)) {
        // sync fast-path succeeded
      } else if (typeof writer.writev === 'function') {
        await withSignal(Promise.resolve(writer.writev(batch, { signal })), signal);
      } else {
        for (const chunk of batch) {
          if (typeof writer.writeSync === 'function' && writer.writeSync(chunk)) {
            continue;
          }
          if (typeof writer.write === 'function') {
            await withSignal(Promise.resolve(writer.write(chunk, { signal })), signal);
          } else {
            while (!writer.writeSync(chunk)) {
              const drained = await ondrain(writer);
              if (!drained) throw new ERR_INVALID_STATE('Writer closed');
            }
          }
        }
      }
    }
    if (!preventClose && typeof writer.end === 'function') {
      await writer.end({ signal });
    }
    return totalBytes;
  } catch (err) {
    if (typeof iter.return === 'function') {
      try { await iter.return(); } catch {}
    }
    if (!preventAbort && typeof writer.fail === 'function') {
      try { await writer.fail(err); } catch {}
    }
    throw err;
  }
}

// =============================================================================
// push()
// =============================================================================

function push(...args) {
  let options = {};
  const transforms = [];
  if (args.length > 0) {
    const last = args[args.length - 1];
    if (last && typeof last === 'object' && typeof last !== 'function' && typeof last.transform !== 'function') {
      options = args.pop();
    }
    for (const a of args) transforms.push(a);
  }
  if (options !== undefined) validateObject(options, 'options');
  for (const t of transforms) {
    if (typeof t !== 'function' && (!t || typeof t !== 'object' || typeof t.transform !== 'function')) {
      throw new ERR_INVALID_ARG_TYPE('transforms', ['Function', 'TransformObject'], t);
    }
  }
  if (options.budget !== undefined) {
    validateInteger(options.budget, 'options.budget', 16384, Number.MAX_SAFE_INTEGER);
  }
  const budget = options.budget ?? options.highWaterMark ?? 65536;
  const singleChunk = Boolean(options._singleChunk);
  const backpressure = options.backpressure ?? 'strict';
  if (backpressure !== 'strict' && backpressure !== 'block' && backpressure !== 'unbounded' && backpressure !== 'drop-oldest' && backpressure !== 'drop-newest') {
    throw new ERR_INVALID_ARG_VALUE('options.backpressure', backpressure);
  }
  const signal = options.signal;
  if (signal !== undefined) validateAbortSignal(signal, 'options.signal');

  const queue = [];
  let queuedBytes = 0;
  let totalWritten = 0;
  let closed = false;
  let consumerCancelled = false;
  let failed = false;
  let failureReason = null;
  let consumerWaiter = null;
  const drainWaiters = [];
  const emptyWaiters = [];

  function notifyEmpty() {
    if (queue.length === 0) {
      while (emptyWaiters.length > 0) emptyWaiters.shift().resolve();
    }
  }

  function notifyDrain() {
    while (drainWaiters.length > 0 && queuedBytes < budget && !closed && !failed) {
      const w = drainWaiters.shift();
      w.resolve(true);
    }
    notifyEmpty();
  }

  function wakeConsumer() {
    if (consumerWaiter) {
      const w = consumerWaiter;
      consumerWaiter = null;
      w.resolve();
    }
  }

  function abortAll(err) {
    if (failed) return;
    failed = true;
    failureReason = err;
    queue.length = 0;
    queuedBytes = 0;
    wakeConsumer();
    while (drainWaiters.length > 0) {
      drainWaiters.shift().reject(err);
    }
    while (emptyWaiters.length > 0) emptyWaiters.shift().reject(err);
  }

  if (signal) {
    if (signal.aborted) {
      abortAll(makeAbortError(signal));
    } else {
      signal.addEventListener('abort', () => abortAll(makeAbortError(signal)), { once: true });
    }
  }

  function enqueueChunk(chunk) {
    const u8 = toUint8Array(chunk);
    if (u8.byteLength === 0) return true;
    if (queuedBytes + u8.byteLength > budget) {
      if (backpressure === 'drop-newest') {
        return true;
      }
      if (backpressure === 'drop-oldest') {
        while (queue.length > 0 && queuedBytes + u8.byteLength > budget) {
          const dropped = queue.shift();
          queuedBytes -= dropped.byteLength;
        }
      }
    }
    queue.push(u8);
    queuedBytes += u8.byteLength;
    totalWritten += u8.byteLength;
    wakeConsumer();
    return queuedBytes < budget;
  }

  const writer = {
    get canWrite() {
      if (closed || consumerCancelled || failed) return null;
      return queuedBytes < budget;
    },
    get desiredSize() {
      if (closed || consumerCancelled || failed) return null;
      return Math.max(0, budget - queuedBytes);
    },
    writeSync(chunk) {
      if (failed || consumerCancelled || closed) return false;
      if (queuedBytes >= budget && backpressure !== 'drop-oldest' && backpressure !== 'drop-newest') {
        return false;
      }
      enqueueChunk(chunk);
      return true;
    },
    writevSync(chunks) {
      if (!Array.isArray(chunks)) throw new ERR_INVALID_ARG_TYPE('chunks', 'Array', chunks);
      if (failed) throw failureReason;
      if (closed) throw new ERR_INVALID_STATE('Writer is closed');
      for (const c of chunks) {
        if (queuedBytes >= budget && backpressure === 'strict') {
          throw new ERR_INVALID_STATE('Backpressure limit exceeded');
        }
        enqueueChunk(c);
      }
      return queuedBytes < budget;
    },
    write(chunk, writeOpts) {
      const wSig = writeOpts?.signal;
      if (wSig !== undefined) validateAbortSignal(wSig, 'options.signal');
      return (async () => {
      if (wSig?.aborted) throw makeAbortError(wSig);
      if (failed) throw failureReason;
      if (closed) throw new ERR_INVALID_STATE('Writer is closed');
      if (queuedBytes >= budget) {
        if (backpressure === 'strict' && drainWaiters.length >= 1) {
          const err = new RangeError('Pending write queue limit exceeded');
          err.code = 'ERR_INVALID_STATE';
          throw err;
        }
        if (backpressure !== 'drop-oldest' && backpressure !== 'drop-newest') {
          await withSignal(new Promise((resolve, reject) => {
            drainWaiters.push({ resolve, reject });
          }), wSig);
          if (failed) throw failureReason;
          if (closed) throw new ERR_INVALID_STATE('Writer is closed');
        }
      }
      enqueueChunk(chunk);
      })();
    },
    writev(chunks, writeOpts) {
      if (!Array.isArray(chunks)) throw new ERR_INVALID_ARG_TYPE('chunks', 'Array', chunks);
      const wSig = writeOpts?.signal;
      if (wSig !== undefined) validateAbortSignal(wSig, 'options.signal');
      return (async () => {
        if (wSig?.aborted) throw makeAbortError(wSig);
        if (failed) throw failureReason;
        if (closed || consumerCancelled) throw new ERR_INVALID_STATE('Writer is closed');
        if (queuedBytes >= budget && backpressure !== 'drop-oldest' && backpressure !== 'drop-newest') {
          await withSignal(new Promise((resolve, reject) => {
            drainWaiters.push({ resolve, reject });
          }), wSig);
          if (failed) throw failureReason;
          if (closed || consumerCancelled) throw new ERR_INVALID_STATE('Writer is closed');
        }
        for (const c of chunks) enqueueChunk(c);
      })();
    },
    endSync() {
      if (failed) throw failureReason;
      if (!closed) {
        closed = true;
        wakeConsumer();
        while (drainWaiters.length > 0) drainWaiters.shift().resolve(false);
      }
      return queue.length > 0 ? -1 : totalWritten;
    },
    end(endOpts) {
      const eSig = endOpts?.signal;
      if (eSig !== undefined) validateAbortSignal(eSig, 'options.signal');
      if (eSig?.aborted) return Promise.reject(makeAbortError(eSig));
      if (failed) return Promise.reject(failureReason);
      if (consumerCancelled && !closed) return Promise.reject(new ERR_INVALID_STATE('Writer is closed'));
      if (!closed) {
        closed = true;
        wakeConsumer();
        while (drainWaiters.length > 0) drainWaiters.shift().resolve(false);
      }
      return waitForEmpty(eSig).then(() => {
        if (failed) throw failureReason;
        return totalWritten;
      });
    },
    fail(err) {
      abortAll(err === undefined ? new Error('Stream failed') : err);
    },
    [drainableProtocol]() {
      if (closed || consumerCancelled || failed) return null;
      if (queuedBytes < budget) return Promise.resolve(true);
      return new Promise((resolve, reject) => {
        drainWaiters.push({ resolve, reject });
      });
    },
    [Symbol.asyncDispose]() {
      if (closed) return writer.end().then(() => undefined);
      if (!failed && !consumerCancelled) writer.fail();
      return Promise.resolve();
    },
    [Symbol.dispose]() {
      if (!closed && !failed && !consumerCancelled) writer.fail();
    },
  };

  let readable = {
    [Symbol.asyncIterator]() {
      let activeNext = null;
      async function doNext() {
        while (queue.length === 0) {
          if (failed) throw failureReason;
          if (closed || consumerCancelled) return { __proto__: null, value: undefined, done: true };
          await new Promise((resolve) => { consumerWaiter = { resolve }; });
        }
        const batch = singleChunk ? [queue.shift()] : queue.splice(0, queue.length);
        queuedBytes = singleChunk ? Math.max(0, queuedBytes - batch[0].byteLength) : 0;
        notifyDrain();
        return { value: batch, done: false };
      }
      return {
        next() {
          const p = activeNext ? activeNext.then(doNext, doNext) : doNext();
          activeNext = p.catch(() => {});
          return p;
        },
        async return() {
          consumerCancelled = true;
          queue.length = 0;
          queuedBytes = 0;
          wakeConsumer();
          while (drainWaiters.length > 0) drainWaiters.shift().resolve(false);
          while (emptyWaiters.length > 0) emptyWaiters.shift().resolve();
          return { value: undefined, done: true };
        },
        async throw(err) {
          abortAll(err);
          throw err;
        },
      };
    },
  };

  for (const t of transforms) {
    readable = applyTransformAsync(readable, t, signal);
  }

  function waitForEmpty(sig) {
    if (failed) return Promise.reject(failureReason);
    if (queue.length === 0 || consumerCancelled) return Promise.resolve();
    const p = new Promise((resolve, reject) => emptyWaiters.push({ resolve, reject }));
    return sig ? withSignal(p, sig) : p;
  }

  return { writer, readable, _waitForEmpty: waitForEmpty };
}

function duplex(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  }
  if (options.a !== undefined && (options.a === null || typeof options.a !== 'object' || Array.isArray(options.a))) {
    throw new ERR_INVALID_ARG_TYPE('options.a', 'Object', options.a);
  }
  if (options.b !== undefined && (options.b === null || typeof options.b !== 'object' || Array.isArray(options.b))) {
    throw new ERR_INVALID_ARG_TYPE('options.b', 'Object', options.b);
  }
  const optsA = options.a ? { ...options, ...options.a } : options;
  const optsB = options.b ? { ...options, ...options.b } : options;
  const chA = push(optsA);
  const chB = push(optsB);
  let aClosePromise = null;
  let bClosePromise = null;
  const a = {
    writer: chA.writer,
    readable: chB.readable,
    close() {
      if (!aClosePromise) {
        aClosePromise = Promise.all([
          chA.writer.end(),
          chB.writer.end().catch(() => {}),
        ]).then(() => undefined);
      }
      return aClosePromise;
    },
    [Symbol.asyncDispose]() { return this.close(); },
  };
  const b = {
    writer: chB.writer,
    readable: chA.readable,
    close() {
      if (!bClosePromise) {
        bClosePromise = Promise.all([
          chB.writer.end(),
          chA.writer.end().catch(() => {}),
        ]).then(() => undefined);
      }
      return bClosePromise;
    },
    [Symbol.asyncDispose]() { return this.close(); },
  };
  const pair = [a, b];
  pair.a = a;
  pair.b = b;
  return pair;
}

// =============================================================================
// Combining & Utilities
// =============================================================================

async function* merge(...sources) {
  let options;
  if (sources.length > 0) {
    const last = sources[sources.length - 1];
    if (last && typeof last === 'object' && typeof last[Symbol.asyncIterator] !== 'function' && typeof last[Symbol.iterator] !== 'function' && typeof last[toStreamable] !== 'function' && typeof last[toAsyncStreamable] !== 'function' && !isPrimitiveChunk(last)) {
      options = sources.pop();
    }
  }
  const signal = options?.signal;
  if (signal !== undefined) validateAbortSignal(signal, 'options.signal');
  if (signal?.aborted) throw makeAbortError(signal);

  const iters = sources.map((s) => from(s)[Symbol.asyncIterator]());
  const pending = new Map();
  for (let i = 0; i < iters.length; i++) {
    pending.set(i, iters[i].next().then((res) => ({ i, res })));
  }
  let bodyErrored = false;
  try {
    while (pending.size > 0) {
      const { i, res } = await withSignal(Promise.race(pending.values()), signal);
      pending.delete(i);
      if (!res.done) {
        yield res.value;
        pending.set(i, iters[i].next().then((r) => ({ i, res: r })));
      }
    }
  } catch (err) {
    bodyErrored = true;
    throw err;
  } finally {
    for (const p of pending.values()) p.catch(() => {});
    let cleanupErr;
    let hasCleanupErr = false;
    const returnPromises = [];
    for (const it of iters) {
      if (typeof it.return === 'function') {
        try {
          const rp = Promise.resolve(it.return()).catch((e) => {
            if (!hasCleanupErr) {
              cleanupErr = e;
              hasCleanupErr = true;
            }
          });
          returnPromises.push(rp);
        } catch (e) {
          if (!hasCleanupErr) {
            cleanupErr = e;
            hasCleanupErr = true;
          }
        }
      }
    }
    if (!bodyErrored && returnPromises.length > 0) {
      await Promise.race([
        Promise.all(returnPromises),
        (async () => { for (let k = 0; k < 5; k++) await Promise.resolve(); })(),
      ]);
      if (hasCleanupErr) throw cleanupErr;
    }
  }
}

class Broadcast {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
    }
    if (options.budget !== undefined) {
      validateInteger(options.budget, 'options.budget', 16384, Number.MAX_SAFE_INTEGER);
    }
    if (options.signal !== undefined) {
      validateAbortSignal(options.signal, 'options.signal');
    }
    if (options.backpressure !== undefined &&
        options.backpressure !== 'strict' && options.backpressure !== 'block' &&
        options.backpressure !== 'unbounded' && options.backpressure !== 'drop-oldest' &&
        options.backpressure !== 'drop-newest') {
      throw new ERR_INVALID_ARG_VALUE('options.backpressure', options.backpressure);
    }
    this._options = options;
    this._subs = new Set();
    this._drainWaiters = [];
    this._buffer = [];
    this._bufferBytes = 0;
    this._closed = false;
    this._failed = false;
    this._reason = null;
    this._totalWritten = 0;
    this._onCancel = null;
  }
  get consumerCount() { return this._subs.size; }
  [Symbol.dispose]() { this.cancel(); }
  [Symbol.asyncDispose]() { this.cancel(); return Promise.resolve(); }
  cancel(reason) {
    if (this._closed || this._failed) return;
    if (reason !== undefined) {
      this._failed = true;
      this._reason = reason;
      for (const w of this._subs) {
        try { w.fail(reason); } catch {}
      }
    } else {
      this._closed = true;
      for (const w of this._subs) {
        try { w.endSync(); } catch {}
      }
    }
    this._subs.clear();
    if (this._onCancel) {
      const fn = this._onCancel;
      this._onCancel = null;
      fn(reason);
    }
  }
  push(...args) {
    let pushOpts = this._options;
    const transforms = args;
    if (transforms.length > 0) {
      const last = transforms[transforms.length - 1];
      if (last && typeof last === 'object' && typeof last.transform !== 'function') {
        const opt = transforms.pop();
        if (opt.signal !== undefined) validateAbortSignal(opt.signal, 'options.signal');
        pushOpts = { ...this._options, ...opt };
      }
    }
    for (const t of transforms) {
      if (typeof t !== 'function' && (!t || typeof t !== 'object' || typeof t.transform !== 'function')) {
        throw new ERR_INVALID_ARG_TYPE('transforms', ['Function', 'TransformObject'], t);
      }
    }
    const ch = push({ ...pushOpts, _singleChunk: true });
    for (const u8 of this._buffer) {
      ch.writer.writeSync(u8);
    }
    if (this._failed) ch.writer.fail(this._reason);
    else if (this._closed) ch.writer.endSync();
    else if (ch.writer.canWrite !== null) {
      this._subs.add(ch.writer);
      if (pushOpts?.signal) {
        pushOpts.signal.addEventListener('abort', () => this._subs.delete(ch.writer), { once: true });
      }
    }
    let readable = ch.readable;
    for (const t of transforms) readable = applyTransformAsync(readable, t, pushOpts?.signal);
    let resolveDone;
    ch.writer._donePromise = new Promise((r) => { resolveDone = r; });
    const markDone = () => {
      subs.delete(ch.writer);
      resolveDone();
    };
    const origFail = ch.writer.fail.bind(ch.writer);
    ch.writer.fail = (err) => {
      markDone();
      return origFail(err);
    };
    const subs = this._subs;
    const drainWaiters = this._drainWaiters;
    const notifyBroadcastDrain = () => {
      if (drainWaiters.length > 0 && [...subs].every((w) => w.canWrite !== false)) {
        drainWaiters.shift().resolve();
      }
    };
    const baseReadable = readable;
    return {
      [Symbol.asyncIterator]() {
        const inner = baseReadable[Symbol.asyncIterator]();
        return {
          async next() {
            try {
              const step = await inner.next();
              if (step.done) markDone();
              notifyBroadcastDrain();
              return step;
            } catch (e) {
              markDone();
              notifyBroadcastDrain();
              throw e;
            }
          },
          async return() {
            markDone();
            notifyBroadcastDrain();
            if (typeof inner.return === 'function') return inner.return();
            return { value: undefined, done: true };
          },
          async throw(err) {
            markDone();
            notifyBroadcastDrain();
            if (typeof inner.throw === 'function') return inner.throw(err);
            throw err;
          },
        };
      },
    };
  }
  get writer() {
    const self = this;
    return {
      get canWrite() {
        if (self._closed || self._ending || self._failed) return null;
        for (const w of self._subs) {
          if (w.canWrite === false) return false;
        }
        return true;
      },
      get desiredSize() {
        if (self._closed || self._ending || self._failed) return null;
        let min = self._options.budget ?? 65536;
        for (const w of self._subs) {
          if (w.desiredSize !== null && w.desiredSize < min) min = w.desiredSize;
        }
        return min;
      },
      write(chunk, writeOpts) {
        if (writeOpts?.signal !== undefined) validateAbortSignal(writeOpts.signal, 'options.signal');
        return (async () => {
          if (writeOpts?.signal?.aborted) throw makeAbortError(writeOpts.signal);
          if (self._failed) throw self._reason;
          if (self._closed || self._ending) throw new ERR_INVALID_STATE('Broadcast is closed');
          const budget = self._options.budget ?? 65536;
          const bp = self._options.backpressure ?? 'strict';
          const blocked = self._subs.size === 0 ? (self._bufferBytes >= budget) : [...self._subs].some((w) => w.canWrite === false);
          if (blocked) {
            if (bp === 'strict' && self._drainWaiters.length >= 1) {
              const err = new RangeError('Pending write queue limit exceeded');
              err.code = 'ERR_INVALID_STATE';
              throw err;
            }
            if (bp !== 'drop-oldest' && bp !== 'drop-newest') {
              let waiter;
              try {
                await withSignal(new Promise((resolve, reject) => {
                  waiter = { resolve, reject };
                  self._drainWaiters.push(waiter);
                }), writeOpts?.signal);
              } catch (err) {
                const idx = self._drainWaiters.indexOf(waiter);
                if (idx !== -1) self._drainWaiters.splice(idx, 1);
                if (self._onPendingWriteDone) self._onPendingWriteDone();
                throw err;
              }
              if (self._failed) throw self._reason;
              if (self._closed) throw new ERR_INVALID_STATE('Broadcast is closed');
            }
          }
          const u8 = toUint8Array(chunk);
          self._totalWritten += u8.byteLength;
          if (u8.byteLength > 0) {
            self._buffer.push(u8);
            self._bufferBytes += u8.byteLength;
            const maxBuf = self._options.budget ?? 65536;
            while (self._buffer.length > 0 && self._bufferBytes > maxBuf) {
              const d = self._buffer.shift();
              self._bufferBytes -= d.byteLength;
            }
          }
          for (const w of [...self._subs]) {
            if (w.canWrite === null) { self._subs.delete(w); continue; }
            await w.write(u8, writeOpts);
          }
          if (self._onPendingWriteDone) self._onPendingWriteDone();
        })();
      },
      writev(chunks, writeOpts) {
        if (!Array.isArray(chunks)) throw new ERR_INVALID_ARG_TYPE('chunks', 'Array', chunks);
        if (writeOpts?.signal !== undefined) validateAbortSignal(writeOpts.signal, 'options.signal');
        return (async () => {
          for (const c of chunks) await this.write(c, writeOpts);
        })();
      },
      writeSync(chunk) {
        if (self._failed || self._closed || self._ending) return false;
        const u8 = toUint8Array(chunk);
        self._totalWritten += u8.byteLength;
        if (u8.byteLength > 0) {
          self._buffer.push(u8);
          self._bufferBytes += u8.byteLength;
          const maxBuf = self._options.budget ?? 65536;
          while (self._buffer.length > 0 && self._bufferBytes > maxBuf) {
            const d = self._buffer.shift();
            self._bufferBytes -= d.byteLength;
          }
        }
        let ok = true;
        for (const w of [...self._subs]) {
          if (w.canWrite === null) { self._subs.delete(w); continue; }
          if (!w.writeSync(u8)) ok = false;
        }
        return ok;
      },
      writevSync(chunks) {
        if (!Array.isArray(chunks)) throw new ERR_INVALID_ARG_TYPE('chunks', 'Array', chunks);
        for (const c of chunks) this.writeSync(c);
        return true;
      },
      end(endOpts) {
        if (endOpts?.signal !== undefined) validateAbortSignal(endOpts.signal, 'options.signal');
        if (endOpts?.signal?.aborted) return Promise.reject(makeAbortError(endOpts.signal));
        if (self._failed) return Promise.reject(self._reason);
        if (!self._closed && !self._ending) {
          self._ending = true;
          if (self._drainWaiters.length > 0) {
            self._endPromiseChain = new Promise((resolve) => {
              self._onPendingWriteDone = () => {
                if (self._drainWaiters.length === 0) {
                  self._onPendingWriteDone = null;
                  resolve();
                }
              };
            }).then(() => {
              if (self._failed) throw self._reason;
              self._endPromises = [...self._subs].map((w) => Promise.all([w.end(), w._donePromise]));
              return Promise.all(self._endPromises);
            }).then(() => {
              if (!self._failed) self._closed = true;
              self._ending = false;
            }, (err) => {
              self._ending = false;
              throw err;
            });
          } else {
            self._endPromises = [...self._subs].map((w) => Promise.all([w.end(), w._donePromise]));
            self._endPromiseChain = Promise.all(self._endPromises).then(() => {
              if (!self._failed) self._closed = true;
              self._ending = false;
            }, (err) => {
              self._ending = false;
              throw err;
            });
          }
        }
        const waitAll = (self._endPromiseChain || Promise.resolve()).then(() => {
          if (self._failed) throw self._reason;
          return self._totalWritten;
        });
        return endOpts?.signal ? withSignal(waitAll, endOpts.signal) : waitAll;
      },
      endSync() {
        if (self._drainWaiters.length > 0) {
          if (!self._ending && !self._closed) {
            this.end();
          }
          return -1;
        }
        if (self._ending) return -1;
        self._closed = true;
        let hasBuffered = false;
        for (const w of self._subs) {
          try {
            if (w.endSync() === -1) hasBuffered = true;
          } catch {}
        }
        return hasBuffered ? -1 : self._totalWritten;
      },
      fail(err) {
        if (self._failed || self._closed) return;
        const reason = err === undefined ? Object.assign(new TypeError('Invalid state: Failed'), { code: 'ERR_INVALID_STATE' }) : err;
        self._failed = true;
        self._reason = reason;
        for (const w of self._subs) {
          try { w.fail(reason); } catch {}
        }
        self._subs.clear();
        while (self._drainWaiters.length > 0) {
          self._drainWaiters.shift().reject(reason);
        }
      },
      [drainableProtocol]() {
        if (self._closed || self._ending || self._failed) return null;
        const budget = self._options.budget ?? 65536;
        const blocked = self._subs.size === 0 ? (self._bufferBytes >= budget) : [...self._subs].some((w) => w.canWrite === false);
        if (!blocked) return Promise.resolve(true);
        return new Promise((resolve, reject) => {
          self._drainWaiters.push({ resolve: () => resolve(true), reject });
        });
      },
    };
  }
  static from(source, options) {
    if (source && typeof source === 'object' && typeof source[broadcastProtocol] === 'function') {
      const b = source[broadcastProtocol](options);
      if (!b || typeof b !== 'object' || typeof b.push !== 'function') {
        throw new ERR_INVALID_RETURN_VALUE('Broadcast', 'Stream.broadcastProtocol', b);
      }
      return b;
    }
    const b = new Broadcast(options);
    let cancelled = false;
    let cancelResolve;
    const cancelPromise = new Promise((resolve) => { cancelResolve = resolve; });
    const srcIter = from(source)[Symbol.asyncIterator]();
    b._onCancel = () => {
      cancelled = true;
      cancelResolve({ done: true, value: undefined });
      if (typeof srcIter.return === 'function') {
        try { Promise.resolve(srcIter.return()).catch(() => {}); } catch {}
      }
    };
    (async () => {
      try {
        while (!cancelled) {
          const step = await Promise.race([srcIter.next(), cancelPromise]);
          if (cancelled || step.done) break;
          for (const chunk of step.value) {
            if (cancelled) break;
            await b.writer.write(chunk);
          }
        }
        if (!cancelled) await b.writer.end();
      } catch (err) {
        if (!cancelled) b.writer.fail(err);
      }
    })();
    return { writer: b.writer, broadcast: b };
  }
}

function broadcast(options) {
  const b = new Broadcast(options);
  return { writer: b.writer, broadcast: b };
}

function validateShareOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  }
  if (options.budget !== undefined) {
    validateInteger(options.budget, 'options.budget', 16384, Number.MAX_SAFE_INTEGER);
  }
  if (options.signal !== undefined) {
    validateAbortSignal(options.signal, 'options.signal');
  }
  if (options.backpressure !== undefined &&
      options.backpressure !== 'strict' && options.backpressure !== 'block' &&
      options.backpressure !== 'unbounded' && options.backpressure !== 'drop-oldest' &&
      options.backpressure !== 'drop-newest') {
    throw new ERR_INVALID_ARG_VALUE('options.backpressure', options.backpressure);
  }
}

class Share {
  constructor(source, options = {}) {
    validateShareOptions(options);
    this._iter = from(source)[Symbol.asyncIterator]();
    this._options = options;
    this._buffer = [];
    this._trimmedOffset = 0;
    this._done = false;
    this._cancelled = false;
    this._cancelReason = undefined;
    this._error = null;
    this._reading = null;
    this._cancelPromise = new Promise((r) => { this._cancelResolve = r; });
    this._drainWaiters = [];
    this._cursors = new Map();
  }
  static from(source, options) {
    if (source && typeof source === 'object' && typeof source[shareProtocol] === 'function') {
      const s = source[shareProtocol](options);
      if (!s || typeof s !== 'object' || typeof s.pull !== 'function') {
        throw new ERR_INVALID_RETURN_VALUE('Share', 'Stream.shareProtocol', s);
      }
      return s;
    }
    return new Share(source, options);
  }
  get consumerCount() { return this._cursors.size; }
  [Symbol.dispose]() { this.cancel(); }
  cancel(reason) {
    if (this._cancelled) return;
    this._cancelled = true;
    this._cancelReason = reason;
    this._done = true;
    this._cursors.clear();
    this._cancelResolve();
    while (this._drainWaiters.length > 0) this._drainWaiters.shift().resolve();
    if (typeof this._iter.return === 'function') {
      try { Promise.resolve(this._iter.return()).catch(() => {}); } catch {}
    }
  }
  _updateTrim() {
    if (this._cursors.size === 0) {
      this._trimmedOffset = this._buffer.length;
      return;
    }
    let minIdx = this._buffer.length;
    for (const c of this._cursors.values()) {
      if (c < minIdx) minIdx = c;
    }
    if (minIdx > this._trimmedOffset) this._trimmedOffset = minIdx;
  }
  _bufferByteSize() {
    let minIdx = Infinity;
    for (const c of this._cursors.values()) {
      if (c < minIdx) minIdx = c;
    }
    if (minIdx === Infinity) minIdx = 0;
    let total = 0;
    for (let i = minIdx; i < this._buffer.length; i++) {
      for (const ch of this._buffer[i]) total += ch.byteLength;
    }
    return total;
  }
  async _ensureIndex(idx) {
    if (this._options?.signal?.aborted) {
      throw makeAbortError(this._options.signal);
    }
    while (idx >= this._buffer.length && !this._done && !this._error) {
      const budget = this._options?.budget ?? 65536;
      const bp = this._options?.backpressure ?? 'strict';
      if (bp === 'strict' && this._bufferByteSize() >= budget) {
        const err = new RangeError('Share buffer limit exceeded');
        err.code = 'ERR_OUT_OF_RANGE';
        throw err;
      }
      if (bp === 'drop-oldest') {
        while (this._bufferByteSize() >= budget) {
          let minIdx = Infinity;
          for (const c of this._cursors.values()) {
            if (c < minIdx) minIdx = c;
          }
          if (minIdx >= this._buffer.length) break;
          for (const [cid, c] of this._cursors.entries()) {
            if (c === minIdx) this._cursors.set(cid, minIdx + 1);
          }
        }
      }
      if (bp === 'drop-newest' && this._bufferByteSize() >= budget) {
        if (!this._droppedWhileFull) {
          this._droppedWhileFull = true;
          if (!this._reading) {
            const nextPromise = this._iter.next();
            const sig = this._options?.signal;
            this._reading = (sig ? withSignal(nextPromise, sig) : nextPromise).then(
              (res) => {
                this._reading = null;
                if (res.done) this._done = true;
                // drop res.value
              },
              (err) => {
                this._reading = null;
                this._error = err instanceof Error ? err : Object.assign(new Error(String(err)), { code: 'ERR_OPERATION_FAILED', cause: err });
              }
            );
          }
          await this._reading;
          continue;
        }
        await new Promise((resolve) => { this._drainWaiters.push({ resolve }); });
        this._droppedWhileFull = false;
        continue;
      }
      this._droppedWhileFull = false;
      if (!this._reading) {
        const nextPromise = this._iter.next();
        const sig = this._options?.signal;
        this._reading = (sig ? withSignal(nextPromise, sig) : nextPromise).then(
          (res) => {
            this._reading = null;
            if (res.done) this._done = true;
            else this._buffer.push(res.value);
          },
          (err) => {
            this._reading = null;
            this._error = err instanceof Error ? err : Object.assign(new Error(String(err)), { code: 'ERR_OPERATION_FAILED', cause: err });
          }
        );
      }
      await Promise.race([this._reading, this._cancelPromise]);
      if (this._cancelled) return;
    }
    if (this._error && idx >= this._buffer.length) throw this._error;
  }
  pull(...args) {
    let options;
    if (args.length > 0) {
      const last = args[args.length - 1];
      if (last && typeof last === 'object' && typeof last !== 'function' && typeof last.transform !== 'function') {
        options = args.pop();
      }
    }
    const sig = options?.signal;
    if (sig !== undefined) validateAbortSignal(sig, 'options.signal');
    if (sig?.aborted) {
      return {
        [Symbol.asyncIterator]() {
          return {
            next() { return Promise.reject(makeAbortError(sig)); },
            return() { return Promise.resolve({ value: undefined, done: true }); },
          };
        },
      };
    }
    const self = this;
    const id = Symbol('cursor');
    this._cursors.set(id, this._trimmedOffset);
    let detached = false;
    let readable = {
      [Symbol.asyncIterator]() {
        let activeNext = null;
        async function doNext() {
          if (sig?.aborted) {
            self._cursors.delete(id);
            throw makeAbortError(sig);
          }
          if (detached) return { value: undefined, done: true };
          if (self._cancelled) {
            if (self._cancelReason !== undefined) throw self._cancelReason;
            return { value: undefined, done: true };
          }
          const idx = self._cursors.get(id);
          if (idx === undefined) return { value: undefined, done: true };
          try {
            await (sig ? withSignal(self._ensureIndex(idx), sig) : self._ensureIndex(idx));
          } catch (err) {
            if (err && err.code === 'ERR_OUT_OF_RANGE') {
              detached = true;
              self._cursors.delete(id);
            }
            throw err;
          }
          if (self._cancelled) {
            if (self._cancelReason !== undefined) throw self._cancelReason;
            return { value: undefined, done: true };
          }
          if (idx >= self._buffer.length) {
            self._cursors.delete(id);
            self._updateTrim();
            return { value: undefined, done: true };
          }
          self._cursors.set(id, idx + 1);
          self._updateTrim();
          const budget = self._options?.budget ?? 65536;
          if (self._drainWaiters.length > 0 && self._bufferByteSize() < budget) {
            while (self._drainWaiters.length > 0) self._drainWaiters.shift().resolve();
          }
          return { value: self._buffer[idx], done: false };
        }
        return {
          next() {
            const p = activeNext ? activeNext.then(doNext, doNext) : doNext();
            activeNext = p.catch(() => {});
            return p;
          },
          async return() {
            detached = true;
            self._cursors.delete(id);
            self._updateTrim();
            const budget = self._options?.budget ?? 65536;
            if (self._drainWaiters.length > 0 && self._bufferByteSize() < budget) {
              while (self._drainWaiters.length > 0) self._drainWaiters.shift().resolve();
            }
            return { value: undefined, done: true };
          },
          async throw() {
            detached = true;
            self._cursors.delete(id);
            self._updateTrim();
            return { value: undefined, done: true };
          },
        };
      },
    };
    for (const t of args) readable = applyTransformAsync(readable, t, sig);
    return readable;
  }
}

function share(source, options) {
  return Share.from(source, options);
}

class SyncShare {
  constructor(source, options = {}) {
    validateShareOptions(options);
    this._iter = fromSync(source)[Symbol.iterator]();
    this._options = options;
    this._buffer = [];
    this._done = false;
    this._error = null;
    this._cancelled = false;
    this._cancelReason = undefined;
    this._cursors = new Set();
  }
  get consumerCount() { return this._cursors.size; }
  [Symbol.dispose]() { this.cancel(); }
  cancel(reason) {
    if (this._cancelled) return;
    this._cancelled = true;
    this._cancelReason = reason;
    this._done = true;
    this._cursors.clear();
    if (typeof this._iter.return === 'function') {
      try { this._iter.return(); } catch {}
    }
  }
  static fromSync(source, options) {
    if (source && typeof source === 'object' && typeof source[shareSyncProtocol] === 'function') {
      const s = source[shareSyncProtocol](options);
      if (!s || typeof s !== 'object' || typeof s.pull !== 'function') {
        throw new ERR_INVALID_RETURN_VALUE('SyncShare', 'Stream.shareSyncProtocol', s);
      }
      return s;
    }
    return new SyncShare(source, options);
  }
  pull(...transforms) {
    const self = this;
    const id = Symbol('cursor');
    this._cursors.add(id);
    let idx = 0;
    let readable = {
      [Symbol.iterator]() {
        return {
          next() {
            if (self._cancelled) { if (self._cancelReason !== undefined) throw self._cancelReason; return { value: undefined, done: true }; }
            while (idx >= self._buffer.length && !self._done) {
              try {
                const step = self._iter.next();
                if (step.done) self._done = true;
                else self._buffer.push(step.value);
              } catch (err) {
                self._error = err instanceof Error ? err : Object.assign(new Error(String(err)), { code: 'ERR_OPERATION_FAILED', cause: err });
                self._done = true;
              }
            }
            if (idx >= self._buffer.length) {
              if (self._error) throw self._error;
              self._cursors.delete(id);
              return { value: undefined, done: true };
            }
            return { value: self._buffer[idx++], done: false };
          },
          return() {
            self._cursors.delete(id);
            return { value: undefined, done: true };
          },
          throw() {
            self._cursors.delete(id);
            return { value: undefined, done: true };
          },
        };
      },
    };
    for (const t of transforms) readable = applyTransformSync(readable, t);
    return readable;
  }
}

function shareSync(source, options) {
  return SyncShare.fromSync(source, options);
}

function tap(fn) {
  if (typeof fn !== 'function') throw new ERR_INVALID_ARG_TYPE('fn', 'Function', fn);
  return async (chunks) => {
    await fn(chunks);
    return chunks;
  };
}

function tapSync(fn) {
  if (typeof fn !== 'function') throw new ERR_INVALID_ARG_TYPE('fn', 'Function', fn);
  return (chunks) => {
    fn(chunks);
    return chunks;
  };
}

function ondrain(writer) {
  if (!writer || (typeof writer !== 'object' && typeof writer !== 'function') || typeof writer[drainableProtocol] !== 'function') {
    return null;
  }
  const res = writer[drainableProtocol]();
  return res == null ? null : Promise.resolve(res);
}


// =============================================================================
// Classic Stream Interop (toReadable, toReadableSync, toWritable, fromWritable)
// =============================================================================

function toReadable(source, options = {}) {
  if (source === null || typeof source !== 'object') {
    throw new ERR_INVALID_ARG_TYPE('source', ['AsyncIterable', 'Iterable'], source);
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  }
  if (options.highWaterMark !== undefined) {
    validateInteger(options.highWaterMark, 'options.highWaterMark', 0, Number.MAX_SAFE_INTEGER);
  }
  if (options.signal !== undefined) {
    validateAbortSignal(options.signal, 'options.signal');
  }
  const { Readable } = require('stream');
  const iter = from(source)[Symbol.asyncIterator]();
  let reading = false;
  let ended = false;
  const readable = new Readable({
    ...options,
    objectMode: false,
    read() {
      if (reading || ended) return;
      reading = true;
      (async () => {
        try {
          while (true) {
            const step = await iter.next();
            if (step.done) {
              ended = true;
              readable.push(null);
              break;
            }
            let wantMore = true;
            for (const chunk of step.value) {
              if (!readable.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))) {
                wantMore = false;
              }
            }
            if (!wantMore) break;
          }
        } catch (err) {
          ended = true;
          readable.destroy(err);
        } finally {
          reading = false;
        }
      })();
    },
    destroy(err, cb) {
      ended = true;
      if (typeof iter.return === 'function') {
        Promise.resolve(iter.return()).then(() => cb(err), () => cb(err));
      } else {
        cb(err);
      }
    },
  });
  return readable;
}

function toReadableSync(source, options = {}) {
  if (source === null || typeof source !== 'object') {
    throw new ERR_INVALID_ARG_TYPE('source', ['Iterable'], source);
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  }
  if (options.highWaterMark !== undefined) {
    validateInteger(options.highWaterMark, 'options.highWaterMark', 0, Number.MAX_SAFE_INTEGER);
  }
  if (options.signal !== undefined) {
    validateAbortSignal(options.signal, 'options.signal');
  }
  const { Readable } = require('stream');
  const iter = fromSync(source)[Symbol.iterator]();
  let ended = false;
  const readable = new Readable({
    ...options,
    objectMode: false,
    read() {
      if (ended) return;
      try {
        while (true) {
          const step = iter.next();
          if (step.done) {
            ended = true;
            readable.push(null);
            break;
          }
          let wantMore = true;
          for (const chunk of step.value) {
            if (!readable.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))) {
              wantMore = false;
            }
          }
          if (!wantMore) break;
        }
      } catch (err) {
        ended = true;
        readable.destroy(err);
      }
    },
    destroy(err, cb) {
      ended = true;
      if (typeof iter.return === 'function') {
        try { iter.return(); } catch {}
      }
      cb(err);
    },
  });
  return readable;
}

function toWritable(writer, options = {}) {
  if (!writer || (typeof writer.write !== 'function' && typeof writer.writeSync !== 'function')) {
    throw new ERR_INVALID_ARG_TYPE('writer', 'Writer', writer);
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  }
  const { Writable } = require('stream');
  const writable = new Writable({
    highWaterMark: Number.MAX_SAFE_INTEGER,
    ...options,
    objectMode: false,
    write(chunk, encoding, cb) {
      const u8 = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
      const failCb = (err) => {
        if (this.listenerCount('error') === 0) this.once('error', () => {});
        cb(err);
      };
      try {
        if (typeof writer.writeSync === 'function') {
          const accepted = writer.writeSync(u8);
          if (accepted !== false) {
            queueMicrotask(() => cb());
            return;
          }
        }
        if (typeof writer.write === 'function') {
          Promise.resolve(writer.write(u8)).then(() => cb(), failCb);
        } else {
          queueMicrotask(() => cb());
        }
      } catch (err) {
        queueMicrotask(() => failCb(err));
      }
    },
    writev: (typeof writer.writev === 'function' || typeof writer.writevSync === 'function') ? function(chunks, cb) {
      const u8s = chunks.map((c) => (typeof c.chunk === 'string' ? encoder.encode(c.chunk) : c.chunk));
      const failCb = (err) => {
        if (this.listenerCount('error') === 0) this.once('error', () => {});
        cb(err);
      };
      try {
        if (typeof writer.writevSync === 'function') {
          const accepted = writer.writevSync(u8s);
          if (accepted !== false) {
            queueMicrotask(() => cb());
            return;
          }
        }
        if (typeof writer.writev === 'function') {
          Promise.resolve(writer.writev(u8s)).then(() => cb(), failCb);
        } else {
          queueMicrotask(() => cb());
        }
      } catch (err) {
        queueMicrotask(() => failCb(err));
      }
    } : undefined,
    final(cb) {
      try {
        if (typeof writer.endSync === 'function') {
          const res = writer.endSync();
          if (typeof res === 'number' && res >= 0) {
            queueMicrotask(() => cb());
            return;
          }
        }
        if (typeof writer.end === 'function') {
          Promise.resolve(writer.end()).then(() => cb(), cb);
        } else {
          cb();
        }
      } catch (err) {
        queueMicrotask(() => cb(err));
      }
    },
    destroy(err, cb) {
      if (err && typeof writer.fail === 'function') {
        try {
          Promise.resolve(writer.fail(err)).then(() => cb(err), () => cb(err));
          return;
        } catch {}
      }
      cb(err);
    },
  });
  return writable;
}

const kFromWritableState = Symbol('kFromWritableState');
function fromWritable(writable, options = {}) {
  if (!writable || typeof writable.write !== 'function' || typeof writable.end !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('writable', 'Writable', writable);
  }
  if (writable.writableObjectMode) {
    throw new ERR_INVALID_STATE('Cannot wrap objectMode Writable');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new ERR_INVALID_ARG_TYPE('options', 'Object', options);
  }
  const bp = options.backpressure ?? 'strict';
  if (bp !== 'strict' && bp !== 'block' && bp !== 'unbounded' && bp !== 'drop-newest') {
    throw new ERR_INVALID_ARG_VALUE('options.backpressure', bp);
  }
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');

  let state = writable[kFromWritableState];
  if (state) {
    if (options.backpressure !== undefined) state.backpressure = bp;
    return state.writer;
  }
  state = {
    totalWritten: 0,
    pendingDrain: false,
    backpressure: bp,
    error: null,
    writer: null,
    waiters: new Set(),
  };
  writable.on('error', (err) => { state.error = err; });
  writable[kFromWritableState] = state;

  function waitDrain(sig) {
    return withSignal(new Promise((resolve, reject) => {
      const waiter = { reject: (e) => { cleanup(); reject(e); } };
      state.waiters.add(waiter);
      const onDrain = () => { cleanup(); resolve(true); };
      const onClose = () => { cleanup(); resolve(false); };
      const onErr = (e) => { cleanup(); reject(e); };
      const cleanup = () => {
        state.waiters.delete(waiter);
        writable.removeListener('drain', onDrain);
        writable.removeListener('close', onClose);
        writable.removeListener('error', onErr);
      };
      writable.once('drain', onDrain);
      writable.once('close', onClose);
      writable.once('error', onErr);
    }), sig);
  }

  state.writer = {
    get canWrite() {
      if (writable.destroyed || writable.writableEnded) return null;
      return !writable.writableNeedDrain;
    },
    get desiredSize() {
      if (writable.destroyed || writable.writableEnded) return null;
      return Math.max(0, (writable.writableHighWaterMark ?? 16384) - (writable.writableLength ?? 0));
    },
    write(chunk, writeOpts) {
      const sig = writeOpts?.signal;
      if (sig !== undefined) validateAbortSignal(sig, 'options.signal');
      return (async () => {
        if (sig?.aborted) throw makeAbortError(sig);
        if (writable.writableEnded) {
          throw new ERR_STREAM_WRITE_AFTER_END();
        }
        if (writable.destroyed) {
          throw new ERR_INVALID_STATE('Writable is closed');
        }
        const u8 = toUint8Array(chunk);
        const curBp = state.backpressure;
        if (writable.writableNeedDrain) {
          if (curBp === 'drop-newest') return;
          if (curBp === 'strict') {
            const err = new RangeError('Backpressure limit exceeded');
            err.code = 'ERR_INVALID_STATE';
            throw err;
          }
          if (curBp !== 'drop-oldest') {
            state.pendingDrain = true;
            try {
              const ok = await waitDrain(sig);
              if (!ok) throw new ERR_INVALID_STATE('Writable closed');
            } finally {
              state.pendingDrain = false;
            }
          }
        }
        if (state.error) throw state.error;
        state.totalWritten += u8.byteLength;
        const ok = writable.write(u8);
        if (!ok && (curBp === 'block' || curBp === 'unbounded')) {
          const drained = await waitDrain(sig);
          if (state.error) throw state.error;
          if (!drained) throw new ERR_INVALID_STATE('Writable closed');
        }
      })();
    },
    writev(chunks, writeOpts) {
      if (!Array.isArray(chunks)) throw new ERR_INVALID_ARG_TYPE('chunks', 'Array', chunks);
      const sig = writeOpts?.signal;
      if (sig !== undefined) validateAbortSignal(sig, 'options.signal');
      for (const c of chunks) toUint8Array(c);
      return (async () => {
        for (const c of chunks) await this.write(c, writeOpts);
      })();
    },
    writeSync(chunk) {
      toUint8Array(chunk);
      return false;
    },
    writevSync(chunks) {
      if (!Array.isArray(chunks)) throw new ERR_INVALID_ARG_TYPE('chunks', 'Array', chunks);
      return false;
    },
    end(endOpts) {
      const sig = endOpts?.signal;
      if (sig !== undefined) validateAbortSignal(sig, 'options.signal');
      if (sig?.aborted) return Promise.reject(makeAbortError(sig));
      return withSignal(new Promise((resolve, reject) => {
        if (writable.destroyed) return reject(new ERR_INVALID_STATE('Writable destroyed'));
        if (writable.writableFinished) return resolve(state.totalWritten);
        const onErr = (e) => reject(e);
        writable.once('error', onErr);
        writable.end(() => {
          writable.removeListener('error', onErr);
          resolve(state.totalWritten);
        });
      }), sig);
    },
    endSync() {
      return -1;
    },
    fail(err) {
      const e = err === undefined ? new Error('Stream failed') : err;
      for (const w of state.waiters) w.reject(e);
      state.waiters.clear();
      writable.destroy(e);
    },
    [kDispose]() {
      const e = makeAbortError();
      for (const w of state.waiters) w.reject(e);
      state.waiters.clear();
      writable.destroy();
    },
    [kAsyncDispose]() {
      this[kDispose]();
      return Promise.resolve();
    },
    [drainableProtocol]() {
      if (writable.destroyed || writable.writableEnded) return null;
      if (!writable.writableNeedDrain) return Promise.resolve(true);
      return waitDrain();
    },
  };
  return state.writer;
}

const Stream = Object.freeze({
  push,
  duplex,
  from,
  fromSync,
  pull,
  pullSync,
  pipeTo,
  pipeToSync,
  bytes,
  bytesSync,
  text,
  textSync,
  arrayBuffer,
  arrayBufferSync,
  array,
  arraySync,
  merge,
  broadcast,
  share,
  shareSync,
  tap,
  tapSync,
  ondrain,
  toReadable,
  toReadableSync,
  toWritable,
  fromWritable,
  toStreamable,
  toAsyncStreamable,
  broadcastProtocol,
  shareProtocol,
  shareSyncProtocol,
  drainableProtocol,
});

module.exports = {
  Stream,
  ...Stream,
  Broadcast,
  Share,
  SyncShare,
};
