'use strict';

// Cork — WHATWG Streams (web streams) implementation.
//
// A compact, spec-shaped implementation of the readable/writable/transform
// stream ecosystem:
//
//   ReadableStream + ReadableStreamDefaultReader + ReadableStreamDefaultController
//   WritableStream + WritableStreamDefaultWriter + WritableStreamDefaultController
//   TransformStream + TransformStreamDefaultController
//   ByteLengthQueuingStrategy, CountQueuingStrategy
//
// Semantics verified against Node v24:
//   * new ReadableStream({ start, pull, cancel }, { highWaterMark, size })
//   * reader.read() -> { value, done }; releaseLock; cancel; closed
//   * pipeThrough(transform) chains; pipeTo(dest, {preventClose,
//     preventAbort, preventCancel, signal})
//   * stream.tee()
//   * TransformStream { writable, readable } with transform/flush
//   * async iterator support
//   * backpressure via highWaterMark/size + writer.ready
//
// Promise-driven and single-threaded: every public method returns a native
// Promise, so all microtask ordering flows through the JS engine's own
// promise-job queue (which is drained by the libuv turn model).

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');

const kStream = Symbol('stream');
const _Promise = Promise;
const _PromiseThen = Promise.prototype.then;
const _PromiseResolve = Promise.resolve.bind(Promise);
const _PromiseReject = Promise.reject.bind(Promise);
function waitAllSettled(promises, cb) {
  if (promises.length === 0) {
    _PromiseThen.call(_PromiseResolve(), () => cb([]));
    return;
  }
  const out = new Array(promises.length);
  let remaining = promises.length;
  for (let i = 0; i < promises.length; i++) {
    _PromiseThen.call(
      _PromiseResolve(promises[i]),
      (value) => {
        out[i] = { status: 'fulfilled', value };
        if (--remaining === 0) cb(out);
      },
      (reason) => {
        out[i] = { status: 'rejected', reason };
        if (--remaining === 0) cb(out);
      });
  }
}
const kControllerInternal = Symbol('kControllerInternal');

// ---------------------------------------------------------------------------
// Queuing strategies
// ---------------------------------------------------------------------------

const countSize = ({ size() { return 1; } }).size;
const byteLengthSize = ({ size(chunk) { return chunk.byteLength; } }).size;

class CountQueuingStrategy {
  constructor(options) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('The "options" argument must be of type object');
    }
    if (!('highWaterMark' in options)) {
      throw new TypeError('highWaterMark is required');
    }
    this._highWaterMark = Number(options.highWaterMark);
  }
  get highWaterMark() { return this._highWaterMark; }
  get size() { return countSize; }
}

class ByteLengthQueuingStrategy {
  constructor(options) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('The "options" argument must be of type object');
    }
    if (!('highWaterMark' in options)) {
      throw new TypeError('highWaterMark is required');
    }
    this._highWaterMark = Number(options.highWaterMark);
  }
  get highWaterMark() { return this._highWaterMark; }
  get size() { return byteLengthSize; }
}

function strategyHWM(strategy, fallback) {
  if (strategy && strategy.highWaterMark !== undefined) {
    const hwm = Number(strategy.highWaterMark);
    if (Number.isNaN(hwm) || hwm < 0) {
      throw new RangeError('highWaterMark must be a non-negative number');
    }
    return hwm;
  }
  return fallback;
}

function strategySize(strategy) {
  if (strategy && strategy.size !== undefined) {
    if (typeof strategy.size !== 'function') {
      throw new TypeError('strategy.size must be a function');
    }
    const fn = strategy.size;
    return (chunk) => Number(Reflect.apply(fn, undefined, [chunk]));
  }
  return () => 1;
}

// ---------------------------------------------------------------------------
// ReadableStream
// ---------------------------------------------------------------------------

class ReadableStreamDefaultController {
  constructor(stream) {
    if (stream === undefined) {
      throw new TypeError('Illegal constructor');
    }
    this._stream = stream;
  }

  get desiredSize() { return this._stream._desiredSize(); }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `ReadableStreamDefaultController { state: '${this._stream._state}' }`;
  }

  enqueue(chunk = undefined) {
    const stream = this._stream;
    if (stream._state !== 'readable') {
      if (stream._state === 'closed') {
        throw new TypeError('The stream is closing/closed.');
      }
      throw new TypeError('The stream is errored.');
    }
    if (stream._closeRequested) {
      throw new TypeError('The stream is closing.');
    }
    if (stream._readRequests.length > 0) {
      const req = stream._readRequests.shift();
      req.resolve({ value: chunk, done: false });
    } else {
      let size;
      try {
        size = stream._size(chunk);
      } catch (e) {
        stream._error(e);
        throw e;
      }
      if (typeof size !== 'number' || Number.isNaN(size) || size < 0 || !Number.isFinite(size)) {
        const e = new RangeError('The size returned by strategy.size must be a finite non-negative number');
        stream._error(e);
        throw e;
      }
      if (stream._state !== 'readable') return;
      stream._queue.push({ value: chunk, size });
      stream._queueSize += size;
    }
    // Spec: pull if desiredSize > 0 or readers are pending.
    if (stream._readRequests.length > 0 || stream._desiredSize() > 0) stream._pullIfNeeded();
  }

  error(e = undefined) {
    this._stream._error(e);
  }

  close() {
    const stream = this._stream;
    if (stream._state !== 'readable' || stream._closeRequested) {
      throw new TypeError('The stream is not in a state that permits close');
    }
    stream._closeRequested = true;
    stream._resolveReadForEnqueue();
    if (stream._queue.length === 0) {
      stream._finishClose();
    }
  }
}

class ReadableStreamDefaultReader {
  constructor(stream) {
    if (!(stream instanceof ReadableStream)) {
      throw new TypeError('ReadableStreamDefaultReader constructor requires a ReadableStream');
    }
    if (stream._reader) {
      throw new TypeError('ReadableStream is already locked to a reader');
    }
    stream._reader = this;
    this._stream = stream;
    if (stream._state === 'closed') {
      this._closedSettled = true;
      this._closedPromise = Promise.resolve(undefined);
    } else if (stream._state === 'errored') {
      this._closedSettled = true;
      this._closedPromise = Promise.reject(stream._storedError);
      _PromiseThen.call(this._closedPromise, undefined, () => {});
    } else {
      this._closedSettled = false;
      this._closedPromise = new Promise((res, rej) => {
        this._closedResolve = res;
        this._closedReject = rej;
      });
      _PromiseThen.call(this._closedPromise, undefined, () => {});
    }
    this._readRequests = [];
  }

  get closed() { return this._closedPromise; }

  read() {
    const stream = this._stream;
    if (!stream) {
      return Promise.reject(new TypeError('Reader is disconnected'));
    }
    if (stream._state === 'closed') {
      return Promise.resolve({ value: undefined, done: true });
    }
    if (stream._state === 'errored') {
      return Promise.reject(stream._storedError);
    }
    if (stream._queue.length > 0) {
      const item = stream._queue.shift();
      const isEntry = !stream._isByteStream && item && typeof item === 'object' && 'value' in item && 'size' in item;
      const chunk = isEntry ? item.value : item;
      stream._queueSize -= isEntry ? item.size : stream._size(chunk);
      if (stream._queueSize < 0) stream._queueSize = 0;
      if (stream._closeRequested && stream._queue.length === 0) {
        stream._finishClose();
      } else {
        stream._pullIfNeeded();
      }
      return Promise.resolve({ value: chunk, done: false });
    }
    if (stream._closeRequested) {
      stream._finishClose();
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      stream._readRequests.push({
        stream,
        resolve: (value) => resolve(value),
        reject,
      });
      if (stream._isByteStream && stream._autoAllocateChunkSize !== undefined &&
          stream._pendingPullIntos.length === 0) {
        const buf = new ArrayBuffer(stream._autoAllocateChunkSize);
        stream._pendingPullIntos.push({
          buffer: buf,
          bufferByteLength: buf.byteLength,
          byteOffset: 0,
          byteLength: buf.byteLength,
          bytesFilled: 0,
          minimumFill: 1,
          elementSize: 1,
          viewConstructor: Uint8Array,
          readerType: 'default',
          resolve: null,
          reject: null,
        });
      }
      stream._pullIfNeeded();
    });
  }

  _readInternal(onChunk, onClose, onError) {
    const stream = this._stream;
    if (!stream) {
      _PromiseThen.call(_PromiseResolve(), () => onError(new TypeError('Reader is disconnected')));
      return;
    }
    if (stream._state === 'closed') {
      _PromiseThen.call(_PromiseResolve(), () => onClose());
      return;
    }
    if (stream._state === 'errored') {
      const err = stream._storedError;
      _PromiseThen.call(_PromiseResolve(), () => onError(err));
      return;
    }
    if (stream._queue.length > 0) {
      const item = stream._queue.shift();
      const isEntry = !stream._isByteStream && item && typeof item === 'object' && 'value' in item && 'size' in item;
      const chunk = isEntry ? item.value : item;
      stream._queueSize -= isEntry ? item.size : stream._size(chunk);
      if (stream._queueSize < 0) stream._queueSize = 0;
      if (stream._closeRequested && stream._queue.length === 0) {
        stream._finishClose();
      } else {
        stream._pullIfNeeded();
      }
      _PromiseThen.call(_PromiseResolve(), () => onChunk(chunk));
      return;
    }
    if (stream._closeRequested) {
      stream._finishClose();
      _PromiseThen.call(_PromiseResolve(), () => onClose());
      return;
    }
    stream._readRequests.push({
      stream,
      resolve: (res) => {
        _PromiseThen.call(_PromiseResolve(), () => {
          if (res.done) onClose();
          else onChunk(res.value);
        });
      },
      reject: (e) => {
        _PromiseThen.call(_PromiseResolve(), () => onError(e));
      },
    });
    stream._pullIfNeeded();
  }

  cancel(reason = undefined) {
    const stream = this._stream;
    if (!stream) {
      return Promise.reject(new TypeError('Reader is disconnected'));
    }
    return stream._cancel(reason);
  }

  releaseLock() {
    const stream = this._stream;
    if (!stream) return;
    this._stream = null;
    stream._detachReader(this);
    const err = new TypeError('This readable stream reader has been released and cannot be used to monitor the stream\'s state');
    if (!this._closedSettled) {
      this._closedSettled = true;
      this._closedReject(err);
    } else {
      this._closedPromise = Promise.reject(err);
      _PromiseThen.call(this._closedPromise, undefined, () => {});
    }
  }
}

class ReadableStream {
  constructor(underlyingSource = {}, queuingStrategy = undefined) {
    this._state = 'readable';
    this._reader = null;
    this._queue = [];
    this._queueSize = 0;
    this._closeRequested = false;
    this._started = false;
    this._pullPending = false;
    this._readRequests = [];
    this._storedError = undefined;
    if (underlyingSource === null) {
      throw new TypeError('underlyingSource cannot be null');
    }
    if (underlyingSource !== undefined && typeof underlyingSource !== 'object' && typeof underlyingSource !== 'function') {
      throw new TypeError('underlyingSource must be an object');
    }
    this._underlyingSource = underlyingSource || {};
    let srcType = this._underlyingSource.type;
    if (srcType !== undefined) {
      srcType = String(srcType);
      if (srcType !== 'bytes') {
        throw new TypeError(`Invalid ReadableStream type: ${srcType}`);
      }
    }
    this._isByteStream = srcType === 'bytes';
    this._pendingPullIntos = [];
    if (this._isByteStream) {
      if (queuingStrategy && queuingStrategy.size !== undefined) {
        throw new RangeError('The strategy for a byte stream cannot have a size function');
      }
      const aacs = this._underlyingSource.autoAllocateChunkSize;
      if (aacs !== undefined) {
        const n = Number(aacs);
        if (!Number.isInteger(n) || n <= 0) {
          throw new TypeError('autoAllocateChunkSize must be a positive integer');
        }
        this._autoAllocateChunkSize = n;
      } else {
        this._autoAllocateChunkSize = undefined;
      }
    }
    this._size = this._isByteStream
      ? (chunk) => chunk.byteLength
      : strategySize(queuingStrategy);
    this._highWaterMark = strategyHWM(queuingStrategy, this._isByteStream ? 0 : 1);
    this._controller = this._isByteStream
      ? new ReadableByteStreamController(this)
      : new ReadableStreamDefaultController(this);
    this._closedPromise = new _Promise((res, rej) => {
      this._closedFulfill = res;
      this._closedReject = rej;
    });
    _PromiseThen.call(this._closedPromise, undefined, () => {});

    const start = this._underlyingSource.start;
    if (start !== undefined && typeof start !== 'function') {
      throw new TypeError('underlyingSource.start must be a function');
    }
    const pullFn = this._underlyingSource.pull;
    if (pullFn !== undefined && typeof pullFn !== 'function') {
      throw new TypeError('underlyingSource.pull must be a function');
    }
    const cancelFn = this._underlyingSource.cancel;
    if (cancelFn !== undefined && typeof cancelFn !== 'function') {
      throw new TypeError('underlyingSource.cancel must be a function');
    }
    this._pullFn = pullFn;
    this._cancelFn = cancelFn;

    if (typeof start === 'function') {
      const startResult = Reflect.apply(start, this._underlyingSource, [this._controller]);
      _PromiseThen.call(_PromiseResolve(startResult),
        () => this._afterStart(),
        (e) => this._error(e));
      return;
    }
    _PromiseThen.call(_PromiseResolve(), () => this._afterStart());
  }

  _afterStart() {
    this._started = true;
    // Spec: always attempt an initial pull for a fresh stream.
    this._pullIfNeeded();
  }

  // Internal enqueue used by TransformStreamDefaultController and the tee
  // path (ReadableStreamDefaultController.enqueue goes through its own
  // copy). Mirrors the spec's EnqueueValueAndEnqueuePullIfNeeded.
  _enqueue(chunk) {
    if (this._state !== 'readable') return;
    if (this._closeRequested) {
      this._error(new TypeError('The stream is closing.'));
      return;
    }
    if (this._readRequests.length > 0) {
      const req = this._readRequests.shift();
      req.resolve({ value: chunk, done: false });
    } else {
      let size;
      try {
        size = this._size(chunk);
      } catch (e) {
        this._error(e);
        throw e;
      }
      if (typeof size !== 'number' || Number.isNaN(size) || size < 0 || !Number.isFinite(size)) {
        const e = new RangeError('The size returned by strategy.size must be a finite non-negative number');
        this._error(e);
        throw e;
      }
      if (this._state !== 'readable') return;
      this._queue.push({ value: chunk, size });
      this._queueSize += size;
    }
    if (this._readRequests.length > 0 || this._desiredSize() > 0) this._pullIfNeeded();
  }

  _pullIfNeeded() {
    const pull = this._pullFn;
    if (typeof pull !== 'function') return;
    if (!this._started) return;
    if (this._state !== 'readable') return;
    if (this._closeRequested) return;
    const desired = this._desiredSize();
    const hasPendingPullInto = this._pendingPullIntos && this._pendingPullIntos.length > 0;
    if (desired === null || (desired <= 0 && this._readRequests.length === 0 && !hasPendingPullInto)) return;
    if (this._isByteStream && this._autoAllocateChunkSize !== undefined &&
        this._readRequests.length > 0 && this._pendingPullIntos.length === 0) {
      const buf = new ArrayBuffer(this._autoAllocateChunkSize);
      this._pendingPullIntos.push({
        buffer: buf,
        bufferByteLength: buf.byteLength,
        byteOffset: 0,
        byteLength: buf.byteLength,
        bytesFilled: 0,
        minimumFill: 1,
        elementSize: 1,
        viewConstructor: Uint8Array,
        readerType: 'default',
        resolve: null,
        reject: null,
      });
    }
    if (this._pullPending) {
      this._pullAgain = true;
      return;
    }
    this._pullPending = true;
    this._pullAgain = false;
    let result;
    try {
      result = Reflect.apply(pull, this._underlyingSource, [this._controller]);
    } catch (e) {
      this._pullPending = false;
      this._pullAgain = false;
      this._error(e);
      return;
    }
    if (result && typeof result.then === 'function') {
      _PromiseThen.call(_PromiseResolve(result),
        () => {
          this._pullPending = false;
          if (this._pullAgain) {
            this._pullAgain = false;
            this._pullIfNeeded();
          }
        },
        (e) => {
          this._pullPending = false;
          this._pullAgain = false;
          this._error(e);
        });
    } else {
      this._pullPending = false;
      if (this._pullAgain) {
        this._pullAgain = false;
        _PromiseThen.call(_PromiseResolve(), () => this._pullIfNeeded());
      }
    }
  }

  _desiredSize() {
    if (this._state === 'errored') return null;
    if (this._state === 'closed') return 0;
    return this._highWaterMark - this._queueSize;
  }

  _resolveReadForEnqueue() {
    while (this._readRequests.length > 0 && this._queue.length > 0) {
      const item = this._queue.shift();
      const isEntry = !this._isByteStream && item && typeof item === 'object' && 'value' in item && 'size' in item;
      const chunk = isEntry ? item.value : item;
      this._queueSize -= isEntry ? item.size : this._size(chunk);
      if (this._queueSize < 0) this._queueSize = 0;
      const req = this._readRequests.shift();
      req.resolve({ value: chunk, done: false });
    }
  }

  get locked() { return this._reader !== null; }

  getReader(options = undefined) {
    if (options !== undefined && options !== null && typeof options !== 'object' && typeof options !== 'function') {
      throw new TypeError('options must be an object');
    }
    let mode = (options !== undefined && options !== null) ? options.mode : undefined;
    if (mode !== undefined) mode = String(mode);
    if (mode === 'byob') {
      if (!this._isByteStream) {
        throw new TypeError('The type of the stream is not "bytes".');
      }
      if (this._reader) {
        throw new TypeError('ReadableStream is locked to a reader');
      }
      return new ReadableStreamBYOBReader(this);
    }
    if (mode !== undefined && mode !== 'byob' && mode !== 'default') {
      throw new TypeError('The options.mode argument must be "byob" or "default".');
    }
    if (this._reader) {
      throw new TypeError('ReadableStream is locked to a reader');
    }
    return new ReadableStreamDefaultReader(this);
  }

  _finishClose() {
    this._state = 'closed';
    for (const req of this._readRequests) {
      req.resolve({ value: undefined, done: true });
    }
    this._readRequests.length = 0;
    if (this._pendingPullIntos && this._pendingPullIntos.length > 0) {
      const first = this._pendingPullIntos[0];
      if (first.readerType === 'byob' && first.bytesFilled > 0) {
        this._pendingPullIntos.shift();
        if (this._controller && this._controller._invalidateBYOBRequest) {
          this._controller._invalidateBYOBRequest();
        }
        const view = new first.viewConstructor(
          first.buffer, first.byteOffset, first.bytesFilled / first.elementSize);
        first.resolve({ value: view, done: false });
      }
      // Keep first descriptor if bytesFilled === 0 for respond(0), or resolve remaining if not in pull
      if (!this._pullPending) {
        const rest = this._pendingPullIntos.splice(0);
        if (this._controller && this._controller._invalidateBYOBRequest) {
          this._controller._invalidateBYOBRequest();
        }
        for (const desc of rest) {
          if (desc.readerType === 'byob' && desc.resolve) {
            const view = new desc.viewConstructor(desc.buffer, desc.byteOffset, 0);
            desc.resolve({ value: view, done: true });
          }
        }
      }
    }
    if (this._reader && !this._reader._closedSettled) {
      this._reader._closedSettled = true;
      this._reader._closedResolve(undefined);
    }
    this._closedFulfill();
  }

  _error(e) {
    if (this._state === 'closed' || this._state === 'errored') return;
    this._state = 'errored';
    this._storedError = e;
    if (this._reader && !this._reader._closedSettled) {
      this._reader._closedSettled = true;
      this._reader._closedReject(e);
    }
    this._closedReject(e);
    for (const req of this._readRequests) {
      req.reject(e);
    }
    this._readRequests.length = 0;
    if (this._pendingPullIntos && this._pendingPullIntos.length > 0) {
      const rest = this._pendingPullIntos.splice(0);
      if (this._controller && this._controller._invalidateBYOBRequest) {
        this._controller._invalidateBYOBRequest();
      }
      for (const desc of rest) {
        if (desc.reject) desc.reject(e);
      }
    }
  }

  _detachReader(reader) {
    if (this._reader === reader) {
      this._reader = null;
      const err = new TypeError('Reader was released');
      for (const req of this._readRequests) {
        req.reject(err);
      }
      this._readRequests.length = 0;
      if (this._pendingPullIntos && this._pendingPullIntos.length > 0) {
        const first = this._pendingPullIntos[0];
        if (first.reject) first.reject(err);
        first.resolve = null;
        first.reject = null;
        first.readerType = 'none';
        const extra = this._pendingPullIntos.splice(1);
        for (const desc of extra) {
          if (desc.reject) desc.reject(err);
        }
      }
    }
    for (const req of reader._readRequests) {
      req.reject(new TypeError('Reader was released'));
    }
    reader._readRequests.length = 0;
  }

  cancel(reason = undefined) {
    if (this._reader) {
      return Promise.reject(new TypeError('stream is locked'));
    }
    return this._cancel(reason);
  }

  _cancel(reason) {
    if (this._state === 'closed') return Promise.resolve();
    if (this._state === 'errored') return Promise.reject(this._storedError);
    const cancel = this._cancelFn;
    const hasCancelGetErr = false;
    const cancelGetErr = null;
    this._state = 'closed';
    this._queue.length = 0;
    this._queueSize = 0;
    for (const req of this._readRequests) {
      req.resolve({ value: undefined, done: true });
    }
    this._readRequests.length = 0;
    if (this._pendingPullIntos && this._pendingPullIntos.length > 0) {
      const rest = this._pendingPullIntos.splice(0);
      if (this._controller && this._controller._invalidateBYOBRequest) {
        this._controller._invalidateBYOBRequest();
      }
      for (const desc of rest) {
        if (desc.resolve) desc.resolve({ value: undefined, done: true });
      }
    }
    let result = Promise.resolve();
    if (hasCancelGetErr) {
      result = Promise.reject(cancelGetErr);
    } else if (typeof cancel === 'function') {
      try {
        const r = Reflect.apply(cancel, this._underlyingSource, [reason]);
        if (r && typeof r.then === 'function') result = _PromiseThen.call(_PromiseResolve(r), () => undefined);
      } catch (e) {
        result = Promise.reject(e);
      }
    }
    if (this._reader && !this._reader._closedSettled) {
      this._reader._closedSettled = true;
      this._reader._closedResolve(undefined);
    }
    this._closedFulfill();
    return result;
  }

  // ---- composition --------------------------------------------------------

  pipeThrough(transform, options = undefined) {
    if (!(this instanceof ReadableStream)) {
      throw new TypeError('Illegal invocation');
    }
    if (transform === null || (typeof transform !== 'object' && typeof transform !== 'function')) {
      throw new TypeError('pipeThrough requires a { readable, writable } transform');
    }
    const readable = transform.readable;
    if (!(readable instanceof ReadableStream) || typeof readable._state !== 'string') {
      throw new TypeError('transform.readable must be a ReadableStream');
    }
    const writable = transform.writable;
    if (!(writable instanceof WritableStream) || typeof writable._state !== 'string') {
      throw new TypeError('transform.writable must be a WritableStream');
    }
    let preventClose = false;
    let preventAbort = false;
    let preventCancel = false;
    let signal = undefined;
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' && typeof options !== 'function') {
        throw new TypeError('options must be an object');
      }
      preventAbort = Boolean(options.preventAbort);
      preventCancel = Boolean(options.preventCancel);
      preventClose = Boolean(options.preventClose);
      signal = options.signal;
      if (signal !== undefined) {
        const { AbortSignal } = require('internal/abort');
        if (!(signal instanceof AbortSignal) || typeof signal.aborted !== 'boolean') {
          throw new TypeError('options.signal must be an AbortSignal');
        }
      }
    }
    if (this.locked) {
      throw new TypeError('ReadableStream is locked');
    }
    if (writable.locked) {
      throw new TypeError('WritableStream is locked');
    }
    const promise = this._pipeTo(writable, {
      preventClose,
      preventAbort,
      preventCancel,
      signal,
    });
    _PromiseThen.call(promise, undefined, () => {});
    return readable;
  }

  pipeTo(destination, options = undefined) {
    if (!(this instanceof ReadableStream)) {
      return Promise.reject(new TypeError('Illegal invocation'));
    }
    return this._pipeTo(destination, options);
  }

  _pipeTo(destination, options = undefined) {
    let preventAbort = false;
    let preventCancel = false;
    let preventClose = false;
    let signal = undefined;
    try {
      if (options !== undefined && options !== null) {
        if (typeof options !== 'object' && typeof options !== 'function') {
          return Promise.reject(new TypeError('options must be an object'));
        }
        preventAbort = Boolean(options.preventAbort);
        preventCancel = Boolean(options.preventCancel);
        preventClose = Boolean(options.preventClose);
        signal = options.signal;
      }
    } catch (e) {
      return Promise.reject(e);
    }
    if (signal !== undefined) {
      const { AbortSignal } = require('internal/abort');
      if (!(signal instanceof AbortSignal) || typeof signal.aborted !== 'boolean') {
        return Promise.reject(new TypeError('options.signal must be an AbortSignal'));
      }
    }

    if (typeof this._state !== 'string') {
      return Promise.reject(new TypeError('Illegal invocation'));
    }
    if (!(destination instanceof WritableStream) || typeof destination._state !== 'string') {
      return Promise.reject(new TypeError('pipeTo destination must be a WritableStream'));
    }
    if (this._reader) {
      return Promise.reject(new TypeError('source stream is locked'));
    }
    if (destination._writer) {
      return Promise.reject(new TypeError('destination stream is locked'));
    }

    const source = this;
    const reader = new ReadableStreamDefaultReader(source);
    const writer = new WritableStreamDefaultWriter(destination);
    let done = false;
    let currentWrite = Promise.resolve();

    let fulfillPipeline, rejectPipeline;
    const pipeline = new Promise((resolve, reject) => {
      fulfillPipeline = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        source._detachReader(reader);
        destination._detachWriter(writer);
        resolve();
      };
      rejectPipeline = (err) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        source._detachReader(reader);
        destination._detachWriter(writer);
        reject(err);
      };
    });

    const runShutdownActions = (err, { abortDest, cancelSource, closeDest = false, isError = true }) => {
      const jobs = [];
      if (abortDest && (destination._state === 'writable' || (destination._state === 'erroring' && source._state === 'errored'))) {
        jobs.push(writer.abort(err));
      }
      if (cancelSource && source._state === 'readable') {
        jobs.push(reader.cancel(err));
      }
      if (closeDest && !abortDest && destination._state === 'writable' && !destination._closeRequested) {
        jobs.push(writer.close());
      }
      waitAllSettled(jobs, (results) => {
        for (const r of results) {
          if (r.status === 'rejected') {
            rejectPipeline(r.reason);
            return;
          }
        }
        if (isError) rejectPipeline(err);
        else fulfillPipeline();
      });
    };

    const shutdown = (err, opts) => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      const isErr = opts.isError !== false;
      if (destination._state === 'writable' && !destination._closeRequested) {
        _PromiseThen.call(currentWrite,
          () => runShutdownActions(err, opts),
          (writeErr) => {
            if (!isErr) rejectPipeline(writeErr);
            else runShutdownActions(err, opts);
          });
      } else {
        runShutdownActions(err, opts);
      }
    };

    const onAbort = () => {
      const reason = signal.reason !== undefined
        ? signal.reason : new DOMException('Aborted', 'AbortError');
      shutdown(reason, {
        abortDest: !preventAbort,
        cancelSource: !preventCancel,
      });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return pipeline;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // Spec order: source errored -> dest errored -> source closed -> dest closing/closed.
    if (source._state === 'errored') {
      shutdown(source._storedError, {
        abortDest: !preventAbort,
        cancelSource: false,
      });
      return pipeline;
    }
    if (destination._state === 'errored' || destination._state === 'erroring') {
      shutdown(destination._storedError, {
        abortDest: false,
        cancelSource: !preventCancel,
      });
      return pipeline;
    }
    if (source._state === 'closed') {
      shutdown(undefined, {
        isError: false,
        abortDest: false,
        cancelSource: false,
        closeDest: !preventClose,
      });
      return pipeline;
    }
    if (destination._state === 'closed' || destination._closeRequested) {
      shutdown(new TypeError('Cannot pipe to a closing/closed WritableStream'), {
        abortDest: false,
        cancelSource: !preventCancel,
      });
      return pipeline;
    }

    let readingChunk = false;
    _PromiseThen.call(reader.closed,
      () => {
        if (!done && !readingChunk) {
          shutdown(undefined, {
            isError: false,
            abortDest: false,
            cancelSource: false,
            closeDest: !preventClose,
          });
        }
      },
      (e) => {
        if (!done) {
          shutdown(e, {
            abortDest: !preventAbort,
            cancelSource: false,
          });
        }
      },
    );

    _PromiseThen.call(writer.closed,
      () => {
        if (!done && source._state === 'readable' && !source._closeRequested) {
          shutdown(new TypeError('Destination stream closed'), {
            abortDest: false,
            cancelSource: !preventCancel,
          });
        }
      },
      (e) => {
        if (!done) {
          shutdown(e, {
            abortDest: false,
            cancelSource: !preventCancel,
          });
        }
      },
    );

    const processReads = () => {
      if (done) return;
      _PromiseThen.call(writer.ready,
        () => {
          if (done) return;
          if (source._state === 'closed') {
            shutdown(undefined, {
              abortDest: false,
              cancelSource: false,
              closeDest: !preventClose,
              isError: false,
            });
            return;
          }
          readingChunk = true;
          reader._readInternal(
            (chunk) => {
              readingChunk = false;
              if (done) return;
              const writeP = writer.write(chunk);
              currentWrite = writeP;
              _PromiseThen.call(writeP, undefined, (e) => {
                if (!done) {
                  shutdown(e, {
                    abortDest: false,
                    cancelSource: !preventCancel,
                  });
                }
              });
              processReads();
            },
            () => {
              readingChunk = false;
              if (done) return;
              shutdown(undefined, {
                abortDest: false,
                cancelSource: false,
                closeDest: !preventClose,
                isError: false,
              });
            },
            (e) => {
              readingChunk = false;
              if (done) return;
              shutdown(e, {
                abortDest: !preventAbort,
                cancelSource: false,
              });
            });
        },
        (e) => {
          if (done) return;
          shutdown(e, {
            abortDest: false,
            cancelSource: !preventCancel,
          });
        });
    };

    processReads();
    return pipeline;
  }

  tee() {
    if (this._reader) {
      throw new TypeError('Cannot tee a locked stream');
    }
    const source = this;
    const isByte = this._isByteStream;
    let reader = new ReadableStreamDefaultReader(source);
    let readerIsBYOB = false;
    let reading = false;
    let pendingSourceError = null;
    let hasPendingSourceError = false;
    let readAgainForBranch1 = false;
    let readAgainForBranch2 = false;
    let canceled1 = false;
    let canceled2 = false;
    let reason1;
    let reason2;
    let resolveCancelPromise;
    let rejectCancelPromise;
    const cancelPromise = new Promise((res, rej) => {
      resolveCancelPromise = res;
      rejectCancelPromise = rej;
    });
    _PromiseThen.call(cancelPromise, undefined, () => {});

    const branches = [];

    function cloneByteChunk(chunk) {
      if (!ArrayBuffer.isView(chunk)) return chunk;
      const copy = new ArrayBuffer(chunk.byteLength);
      new Uint8Array(copy).set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      return new Uint8Array(copy);
    }

    function attachClosedWatcher(r) {
      _PromiseThen.call(r.closed, undefined, (e) => {
        if (r !== reader) return;
        if (!isByte && reading) {
          hasPendingSourceError = true;
          pendingSourceError = e;
          return;
        }
        if (!canceled1 && branches[0]) branches[0]._error(e);
        if (!canceled2 && branches[1]) branches[1]._error(e);
        if (!canceled1 || !canceled2) resolveCancelPromise(undefined);
      });
    }
    attachClosedWatcher(reader);

    function ensureReader(wantBYOB) {
      if (readerIsBYOB === wantBYOB) return reader;
      reader.releaseLock();
      reader = wantBYOB ? new ReadableStreamBYOBReader(source) : new ReadableStreamDefaultReader(source);
      readerIsBYOB = wantBYOB;
      attachClosedWatcher(reader);
      return reader;
    }

    function closeBranch(b) {
      if (!b || b._state !== 'readable' || b._closeRequested) return;
      b._controller.close();
    }

    function makeBranch(index) {
      const src = Object.assign(Object.create(null), {
        pull(controller) {
          if (isByte) {
            pumpByte(index);
          } else {
            pump();
          }
        },
        cancel(reason) {
          if (index === 0) {
            canceled1 = true;
            reason1 = reason;
          } else {
            canceled2 = true;
            reason2 = reason;
          }
          if (canceled1 && canceled2) {
            _PromiseThen.call(reader.cancel([reason1, reason2]), resolveCancelPromise, rejectCancelPromise);
          }
          return cancelPromise;
        },
      });
      if (isByte) src.type = 'bytes';
      const branch = new ReadableStream(src);
      branches[index] = branch;
      return branch;
    }

    function pumpByte(forIndex) {
      if (reading) {
        if (forIndex === 0) readAgainForBranch1 = true;
        else readAgainForBranch2 = true;
        return;
      }
      if (isDone()) return;
      const b1 = branches[0];
      const b2 = branches[1];
      const target = forIndex === 0 ? b1 : b2;
      const other = forIndex === 0 ? b2 : b1;
      const targetCanceled = forIndex === 0 ? canceled1 : canceled2;
      const byobReq = !targetCanceled && target ? target._controller.byobRequest : null;

      reading = true;
      readAgainForBranch1 = false;
      readAgainForBranch2 = false;

      if (byobReq !== null) {
        const r = ensureReader(true);
        const view = byobReq.view;
        _PromiseThen.call(r.read(view),
          (result) => {
            reading = false;
            if (done()) return;
            const byobCanceled = forIndex === 0 ? canceled1 : canceled2;
            const othCanceled = forIndex === 0 ? canceled2 : canceled1;
            if (result.done) {
              if (target._pendingPullIntos.length > 0 && result.value && ArrayBuffer.isView(result.value)) {
                target._pendingPullIntos[0].buffer = transferBuffer(result.value.buffer);
                target._controller._invalidateBYOBRequest();
              }
              if (!byobCanceled) closeBranch(target);
              if (!othCanceled) closeBranch(other);
              if (target._controller.byobRequest) {
                try { target._controller.byobRequest.respond(0); } catch {}
              }
              if (other._controller.byobRequest) {
                try { other._controller.byobRequest.respond(0); } catch {}
              }
              if (!canceled1 || !canceled2) resolveCancelPromise(undefined);
              return;
            }
            const chunk = result.value;
            const cloned = !othCanceled ? cloneByteChunk(chunk) : null;
            if (!byobCanceled && target._state === 'readable') {
              if (target._controller.byobRequest) {
                target._controller.byobRequest.respondWithNewView(chunk);
              } else {
                target._controller.enqueue(chunk);
              }
            }
            if (!othCanceled && other._state === 'readable' && cloned) {
              other._controller.enqueue(cloned);
            }
            const b1Wants = !canceled1 && b1 && b1._state === 'readable' && (b1._pendingPullIntos.length > 0 || b1._readRequests.length > 0 || b1._desiredSize() > 0);
            const b2Wants = !canceled2 && b2 && b2._state === 'readable' && (b2._pendingPullIntos.length > 0 || b2._readRequests.length > 0 || b2._desiredSize() > 0);
            if (readAgainForBranch1 && b1Wants) pumpByte(0);
            else if (readAgainForBranch2 && b2Wants) pumpByte(1);
          },
          (e) => {
            reading = false;
            if (done()) return;
            if (!canceled1) b1._error(e);
            if (!canceled2) b2._error(e);
          });
      } else {
        const r = ensureReader(false);
        _PromiseThen.call(r.read(),
          (result) => {
            reading = false;
            if (done()) return;
            if (result.done) {
              if (!canceled1) closeBranch(b1);
              if (!canceled2) closeBranch(b2);
              if (b1._controller.byobRequest) {
                try { b1._controller.byobRequest.respond(0); } catch {}
              }
              if (b2._controller.byobRequest) {
                try { b2._controller.byobRequest.respond(0); } catch {}
              }
              if (!canceled1 || !canceled2) resolveCancelPromise(undefined);
              return;
            }
            const v1 = result.value;
            const v2 = (!canceled1 && !canceled2) ? cloneByteChunk(v1) : v1;
            if (!canceled1 && b1._state === 'readable') b1._controller.enqueue(v1);
            if (!canceled2 && b2._state === 'readable') b2._controller.enqueue(v2);
            const b1Wants = !canceled1 && b1 && b1._state === 'readable' && (b1._pendingPullIntos.length > 0 || b1._readRequests.length > 0 || b1._desiredSize() > 0);
            const b2Wants = !canceled2 && b2 && b2._state === 'readable' && (b2._pendingPullIntos.length > 0 || b2._readRequests.length > 0 || b2._desiredSize() > 0);
            if (readAgainForBranch1 && b1Wants) pumpByte(0);
            else if (readAgainForBranch2 && b2Wants) pumpByte(1);
          },
          (e) => {
            reading = false;
            if (done()) return;
            if (!canceled1) b1._error(e);
            if (!canceled2) b2._error(e);
          });
      }
    }

    function pump() {
      if (reading) return;
      if (isDone()) return;
      const b1 = branches[0];
      const b2 = branches[1];
      const wants =
        (!canceled1 && b1 && (b1._desiredSize() > 0 || b1._readRequests.length > 0)) ||
        (!canceled2 && b2 && (b2._desiredSize() > 0 || b2._readRequests.length > 0));
      if (!wants && !reading) return;
      reading = true;
      reader._readInternal(
        (chunk) => {
          reading = false;
          if (done()) return;
          if (!canceled1) b1._enqueue(chunk);
          if (!canceled2) b2._enqueue(chunk);
          if (hasPendingSourceError) {
            const err = pendingSourceError;
            hasPendingSourceError = false;
            pendingSourceError = null;
            if (!canceled1 && b1) b1._error(err);
            if (!canceled2 && b2) b2._error(err);
            if (!canceled1 || !canceled2) resolveCancelPromise(undefined);
            return;
          }
          pump();
        },
        () => {
          reading = false;
          if (done()) return;
          if (!canceled1) closeBranch(b1);
          if (!canceled2) closeBranch(b2);
          if (!canceled1 || !canceled2) resolveCancelPromise(undefined);
        },
        (e) => {
          reading = false;
          hasPendingSourceError = false;
          pendingSourceError = null;
          if (done()) return;
          if (!canceled1) b1._error(e);
          if (!canceled2) b2._error(e);
          if (!canceled1 || !canceled2) resolveCancelPromise(undefined);
        });
    }

    function done() {
      const b1 = branches[0];
      const b2 = branches[1];
      return (canceled1 || !b1 || b1._state !== 'readable') &&
             (canceled2 || !b2 || b2._state !== 'readable');
    }

    function isDone() {
      return (canceled1 || (branches[0] && branches[0]._state !== 'readable')) &&
             (canceled2 || (branches[1] && branches[1]._state !== 'readable'));
    }

    const branch1 = makeBranch(0);
    const branch2 = makeBranch(1);
    pump();
    return [branch1, branch2];
  }

  values(options = undefined) {
    const signal = options && options.signal;
    const preventCancel = !!(options && options.preventCancel);
    const reader = new ReadableStreamDefaultReader(this);
    let isFinished = false;
    let ongoingPromise = null;

    const getNextSteps = () => {
      if (isFinished) {
        return Promise.resolve({ value: undefined, done: true });
      }
      if (signal && signal.aborted) {
        isFinished = true;
        _readerReleaseLock.call(reader);
        return Promise.reject(signal.reason);
      }
      return _PromiseThen.call(_readerRead.call(reader),
        (result) => {
          if (result.done) {
            isFinished = true;
            _readerReleaseLock.call(reader);
            return { value: undefined, done: true };
          }
          return { value: result.value, done: false };
        },
        (e) => {
          isFinished = true;
          _readerReleaseLock.call(reader);
          throw e;
        });
    };

    const returnSteps = (value) => {
      if (isFinished) {
        return Promise.resolve({ value, done: true });
      }
      isFinished = true;
      if (!preventCancel) {
        const cancelPromise = _readerCancel.call(reader, value);
        _readerReleaseLock.call(reader);
        return _PromiseThen.call(cancelPromise, () => ({ value, done: true }));
      }
      _readerReleaseLock.call(reader);
      return Promise.resolve({ value, done: true });
    };

    const AsyncIteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf(Object.getPrototypeOf((async function* () {})())));
    const iterProto = Object.create(AsyncIteratorPrototype);
    const iter = Object.create(iterProto);
    function next() {
      const nextPromise = ongoingPromise
        ? _PromiseThen.call(ongoingPromise, getNextSteps, getNextSteps)
        : getNextSteps();
      ongoingPromise = _PromiseThen.call(nextPromise, () => {}, () => {});
      return nextPromise;
    }
    function _return(value) {
      const retPromise = ongoingPromise
        ? _PromiseThen.call(ongoingPromise, () => returnSteps(value), () => returnSteps(value))
        : returnSteps(value);
      ongoingPromise = _PromiseThen.call(retPromise, () => {}, () => {});
      return retPromise;
    }
    Object.defineProperty(_return, 'name', { value: 'return', configurable: true });
    Object.defineProperties(iterProto, {
      next: { value: next, writable: true, enumerable: true, configurable: true },
      return: { value: _return, writable: true, enumerable: true, configurable: true },
    });
    return iter;
  }

  [Symbol.asyncIterator](options = undefined) {
    return this.values(options);
  }

  static from(source) {
    if (source === null || source === undefined) {
      throw new TypeError('ReadableStream.from requires an iterable');
    }
    let iterator;
    let isAsync = false;
    const asyncMethod = source[Symbol.asyncIterator];
    if (asyncMethod !== undefined && asyncMethod !== null) {
      if (typeof asyncMethod !== 'function') {
        throw new TypeError('Symbol.asyncIterator is not a function');
      }
      iterator = asyncMethod.call(source);
      isAsync = true;
    } else {
      const syncMethod = source[Symbol.iterator];
      if (syncMethod === undefined || syncMethod === null || typeof syncMethod !== 'function') {
        throw new TypeError('ReadableStream.from: value is not iterable');
      }
      iterator = syncMethod.call(source);
    }
    if (iterator === null || (typeof iterator !== 'object' && typeof iterator !== 'function')) {
      throw new TypeError('Iterator must be an object');
    }
    const nextMethod = iterator.next;
    if (typeof nextMethod !== 'function') {
      throw new TypeError('Iterator next is not a function');
    }
    return new ReadableStream({
      async pull(controller) {
        let result;
        if (isAsync) {
          result = await nextMethod.call(iterator);
        } else {
          result = nextMethod.call(iterator);
        }
        if (result === null || (typeof result !== 'object' && typeof result !== 'function')) {
          throw new TypeError('Iterator result must be an object');
        }
        if (result.done) {
          controller.close();
          return;
        }
        const value = isAsync ? result.value : await result.value;
        controller.enqueue(value);
      },
      async cancel(reason) {
        const returnMethod = iterator.return;
        if (returnMethod === undefined || returnMethod === null) {
          return undefined;
        }
        if (typeof returnMethod !== 'function') {
          throw new TypeError('Iterator return is not a function');
        }
        const result = await returnMethod.call(iterator, reason);
        if (result === null || (typeof result !== 'object' && typeof result !== 'function')) {
          throw new TypeError('Iterator return result must be an object');
        }
        return undefined;
      },
    }, { highWaterMark: 0 });
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `ReadableStream { state: '${this._state}', locked: ${this.locked} }`;
  }
}

// ---------------------------------------------------------------------------
// WritableStream
// ---------------------------------------------------------------------------

class WritableStreamDefaultController {
  constructor(internal, stream) {
    if (internal !== kControllerInternal) {
      throw new TypeError('Illegal constructor');
    }
    this._stream = stream;
  }
  get signal() { return this._stream._abortSignal; }
  get desiredSize() { return this._stream._desiredSize(); }
  get state() { return this._stream._state; }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `WritableStreamDefaultController { state: '${this._state}' }`;
  }
  error(e = undefined) {
    this._stream._startErroring(e);
  }
}

class WritableStreamDefaultWriter {
  constructor(stream) {
    if (!(stream instanceof WritableStream)) {
      throw new TypeError('WritableStreamDefaultWriter constructor requires a WritableStream');
    }
    if (stream._writer) {
      throw new TypeError('WritableStream is already locked to a writer');
    }
    stream._writer = this;
    this._stream = stream;
    this._closedSettled = false;
    this._closedPromise = new Promise((res, rej) => {
      this._closedResolve = res;
      this._closedReject = rej;
    });
    _PromiseThen.call(this._closedPromise, undefined, () => {});
    _PromiseThen.call(stream._closedPromise,
      () => {
        if (!this._closedSettled && this._stream === stream) {
          this._closedSettled = true;
          this._closedResolve(undefined);
        }
      },
      (e) => {
        if (!this._closedSettled && this._stream === stream) {
          this._closedSettled = true;
          this._closedReject(e);
        }
      });
    this._readyPromise = stream._makeReadyPromise();
  }

  get closed() { return this._closedPromise; }
  get ready() { return this._stream ? this._stream._ready() : this._readyPromise; }
  get desiredSize() {
    if (!this._stream) throw new TypeError('Writer is disconnected');
    return this._stream._desiredSize();
  }

  write(chunk = undefined) {
    const stream = this._stream;
    if (!stream) return Promise.reject(new TypeError('Writer is disconnected'));
    return stream._write(chunk);
  }
  close() {
    const stream = this._stream;
    if (!stream) return Promise.reject(new TypeError('Writer is disconnected'));
    return stream._closeWriter();
  }
  abort(reason = undefined) {
    const stream = this._stream;
    if (!stream) return Promise.reject(new TypeError('Writer is disconnected'));
    return stream._abort(reason);
  }
  releaseLock() {
    const stream = this._stream;
    if (!stream) return;
    this._stream = null;
    stream._detachWriter(this);
    const err = new TypeError('This writable stream writer has been released and cannot be used to monitor the stream\'s state');
    if (stream._readyReject) {
      const rej = stream._readyReject;
      stream._readyResolve = null;
      stream._readyReject = null;
      this._readyPromise = stream._readyPromise;
      stream._readyPromise = null;
      rej(err);
    } else {
      this._readyPromise = Promise.reject(err);
      _PromiseThen.call(this._readyPromise, undefined, () => {});
    }
    if (!this._closedSettled) {
      this._closedSettled = true;
      this._closedReject(err);
    } else {
      this._closedPromise = Promise.reject(err);
      _PromiseThen.call(this._closedPromise, undefined, () => {});
    }
  }
}

class WritableStream {
  constructor(underlyingSink = {}, queuingStrategy = undefined) {
    this._state = 'writable';
    this._writer = null;
    this._size = strategySize(queuingStrategy);
    this._highWaterMark = strategyHWM(queuingStrategy, 1);
    this._underlyingSink = underlyingSink || {};
    this._queue = []; // { chunk, size, resolve, reject }
    this._queueSize = 0;
    this._inFlight = null; // { entry, promise }
    this._closeRequest = null;
    this._closeRequested = false;
    this._storedError = undefined;
    this._started = false;
    this._starting = true;
    this._startPromise = null;
    this._pendingAbortRequest = null;
    this._pendingErroringAborts = [];
    this._backpressure = false;
    this._readyResolve = null;
    this._readyPromise = null;
    this._closedPromise = new Promise((res, rej) => {
      this._closedFulfill = res;
      this._closedReject = rej;
    });
    this._closedFulfilled = false;

    const { AbortController } = require('internal/abort');
    this._abortController = new AbortController();
    this._controller = new WritableStreamDefaultController(kControllerInternal, this);

    if (this._underlyingSink.type !== undefined) {
      throw new RangeError('Invalid WritableStream type');
    }
    const start = this._underlyingSink.start;
    if (start !== undefined && typeof start !== 'function') {
      throw new TypeError('underlyingSink.start must be a function');
    }
    const writeFn = this._underlyingSink.write;
    if (writeFn !== undefined && typeof writeFn !== 'function') {
      throw new TypeError('underlyingSink.write must be a function');
    }
    const closeFn = this._underlyingSink.close;
    if (closeFn !== undefined && typeof closeFn !== 'function') {
      throw new TypeError('underlyingSink.close must be a function');
    }
    const abortFn = this._underlyingSink.abort;
    if (abortFn !== undefined && typeof abortFn !== 'function') {
      throw new TypeError('underlyingSink.abort must be a function');
    }
    this._writeFn = writeFn;
    this._closeFn = closeFn;
    this._abortFn = abortFn;

    let startResult;
    if (typeof start === 'function') {
      startResult = Reflect.apply(start, this._underlyingSink, [this._controller]);
    }
    this._starting = false;
    this._updateBackpressure();
    this._startPromise = _PromiseThen.call(_PromiseResolve(startResult),
      () => {
        this._started = true;
        if (this._state === 'erroring') this._finishErroring();
        else this._processQueue();
      },
      (e) => {
        this._started = true;
        if (this._state === 'erroring') this._finishErroring();
        else this._startErroring(e);
      });
  }

  get locked() { return this._writer !== null; }

  _desiredSize() {
    if (this._state === 'errored' || this._state === 'erroring') return null;
    if (this._state === 'closed') return 0;
    return this._highWaterMark - this._queueSize;
  }

  _makeReadyPromise() {
    return this._ready();
  }

  _ready() {
    if (this._state === 'errored' || this._state === 'erroring') {
      if (!this._readyPromise) {
        this._readyPromise = _PromiseReject(this._storedError);
        _PromiseThen.call(this._readyPromise, undefined, () => {});
      }
      return this._readyPromise;
    }
    if (this._readyPromise && !this._readyResolve) return this._readyPromise;
    if (!this._backpressure || this._closeRequested) return _PromiseResolve();
    if (!this._readyPromise) {
      this._readyPromise = new Promise((res, rej) => {
        this._readyResolve = res;
        this._readyReject = rej;
      });
      _PromiseThen.call(this._readyPromise, undefined, () => {});
    }
    return this._readyPromise;
  }

  _setBackpressure(bp) {
    if (this._backpressure === bp) return;
    this._backpressure = bp;
    if (!bp && this._readyResolve) {
      const resolve = this._readyResolve;
      this._readyResolve = null;
      this._readyReject = null;
      this._readyPromise = null;
      resolve();
    }
  }

  _rejectReady(e) {
    if (this._readyReject) {
      const reject = this._readyReject;
      this._readyResolve = null;
      this._readyReject = null;
      reject(e);
    } else if (!this._readyPromise) {
      this._readyPromise = Promise.reject(e);
      _PromiseThen.call(this._readyPromise, undefined, () => {});
    }
  }

  _updateBackpressure() {
    const desired = this._desiredSize();
    this._setBackpressure(!(desired !== null && desired > 0));
  }

  _write(chunk) {
    if (this._state === 'erroring') return _PromiseReject(this._storedError);
    if (this._state === 'errored') return Promise.reject(this._storedError);
    if (this._state === 'closed') {
      return Promise.reject(new TypeError('The stream is closed.'));
    }
    if (this._closeRequested) {
      return Promise.reject(
        new TypeError('The writable stream is closing (end() was called).'));
    }
    const writerBeforeSize = this._writer;
    let size;
    try {
      size = this._size(chunk);
    } catch (e) {
      this._startErroring(e);
      return Promise.reject(e);
    }
    if (typeof size !== 'number' || Number.isNaN(size) || size < 0 || !Number.isFinite(size)) {
      const e = new RangeError('The size returned by strategy.size must be a finite non-negative number');
      this._startErroring(e);
      return Promise.reject(e);
    }
    if (this._writer !== writerBeforeSize) {
      return Promise.reject(new TypeError('Writer was released during strategy.size()'));
    }
    if (this._state !== 'writable') {
      return Promise.reject(
        this._state === 'closed'
          ? new TypeError('The stream is closed.')
          : this._storedError);
    }
    if (this._closeRequested) {
      return Promise.reject(
        new TypeError('The writable stream is closing (end() was called).'));
    }
    const entry = { chunk, size, resolve: null, reject: null };
    const p = new Promise((res, rej) => {
      entry.resolve = res;
      entry.reject = rej;
    });
    this._queue.push(entry);
    this._queueSize += size;
    this._updateBackpressure();
    this._processQueue();
    return p;
  }

  _processQueue() {
    if (this._state === 'erroring') {
      // Drain the queue with the stored error (spec: all queued writes fail).
      const err = this._storedError;
      this._failAllQueued(err);
      this._finishErroring();
      return;
    }
    if (this._state !== 'writable') return;
    if (this._inFlight) return;
    if (!this._started) return;

    if (this._queue.length > 0) {
      const entry = this._queue.shift();
      this._inFlight = entry;
      const write = this._writeFn;
      const settle = (hasErr, err) => {
        const wasCurrent = this._inFlight === entry;
        if (wasCurrent) {
          this._inFlight = null;
          this._queueSize -= entry.size;
          if (this._queueSize < 0) this._queueSize = 0;
        }
        if (hasErr) {
          entry.reject(err);
          this._startErroring(err);
        } else {
          entry.resolve();
          if (wasCurrent) this._updateBackpressure();
        }
        this._processQueue();
      };
      if (typeof write === 'function') {
        let result;
        try {
          result = Reflect.apply(write, this._underlyingSink, [entry.chunk, this._controller]);
        } catch (e) {
          settle(true, e);
          return;
        }
        _PromiseThen.call(_PromiseResolve(result), () => settle(false, undefined), (e) => settle(true, e));
      } else {
        _PromiseThen.call(_PromiseResolve(), () => settle(false, undefined));
      }
      return;
    }

    // Queue empty: honour a pending close.
    if (this._closeRequested && this._closeRequest && !this._closing) {
      this._closing = true;
      const closeReq = this._closeRequest;
      const close = this._closeFn;
      let result = Promise.resolve();
      if (typeof close === 'function') {
        try {
          const r = Reflect.apply(close, this._underlyingSink, []);
          if (r && typeof r.then === 'function') result = r;
        } catch (e) {
          this._closing = false;
          this._closeRequest = null;
          this._startErroring(e);
          this._finishErroring();
          closeReq.reject(e);
          return;
        }
      }
      _PromiseThen.call(_PromiseResolve(result),
        () => {
          this._closing = false;
          this._state = 'closed';
          closeReq.resolve();
          this._closeRequest = null;
          if (this._pendingAbortRequest) {
            const abortReq = this._pendingAbortRequest;
            this._pendingAbortRequest = null;
            abortReq.resolve();
          }
          if (this._pendingErroringAborts.length > 0) {
            const list = this._pendingErroringAborts.splice(0);
            for (const item of list) item.resolve();
          }
          if (!this._closedFulfilled) {
            this._closedFulfilled = true;
            this._closedFulfill();
          }
        },
        (e) => {
          this._closing = false;
          this._closeRequest = null;
          if (this._pendingAbortRequest) {
            const abortReq = this._pendingAbortRequest;
            this._pendingAbortRequest = null;
            const closedErr = this._storedError !== undefined ? this._storedError : e;
            this._state = 'errored';
            this._storedError = closedErr;
            closeReq.reject(e);
            abortReq.reject(e);
            if (this._pendingErroringAborts.length > 0) {
              const list = this._pendingErroringAborts.splice(0);
              for (const item of list) item.reject(e);
            }
            if (!this._closedFulfilled) {
              this._closedFulfilled = true;
              this._closedReject(closedErr);
            }
            return;
          }
          closeReq.reject(e);
          this._startErroring(e);
          this._finishErroring();
        });
    }
  }

  _failAllQueued(err) {
    for (const entry of this._queue) {
      entry.reject(err);
    }
    this._queue.length = 0;
    this._queueSize = 0;
    this._rejectReady(err);
  }

  _finishErroring() {
    if (this._state !== 'erroring') return;
    if (!this._started || this._inFlight || this._closing || this._inFlightAbortRequest) return;
    this._failAllQueued(this._storedError);
    this._rejectReady(this._storedError);
    const finalize = () => {
      this._state = 'errored';
      this._inFlightAbortRequest = null;
      if (this._pendingErroringAborts.length > 0) {
        const list = this._pendingErroringAborts.splice(0);
        for (const item of list) item.reject(this._storedError);
      }
      if (this._closeRequest) {
        const cr = this._closeRequest;
        this._closeRequest = null;
        cr.reject(this._storedError);
      }
      if (!this._closedFulfilled) {
        this._closedFulfilled = true;
        this._closedReject(this._storedError);
      }
    };
    if (this._pendingAbortRequest) {
      const req = this._pendingAbortRequest;
      this._pendingAbortRequest = null;
      this._inFlightAbortRequest = req;
      let result = Promise.resolve();
      try {
        const abort = this._abortFn;
        if (typeof abort === 'function') {
          const r = Reflect.apply(abort, this._underlyingSink, [req.reason]);
          if (r && typeof r.then === 'function') result = r;
        }
      } catch (e) {
        result = Promise.reject(e);
      }
      _PromiseThen.call(_PromiseResolve(result),
        () => { req.resolve(); finalize(); },
        (e) => { req.reject(e); finalize(); });
      return;
    }
    finalize();
  }

  _startErroring(e) {
    if (this._state === 'errored' || this._state === 'closed' || this._state === 'erroring') return;
    this._storedError = e;
    this._state = 'erroring';
    this._rejectReady(e);
    if (!this._started || this._inFlight || this._closing) {
      return;
    }
    this._finishErroring();
  }

  get _abortSignal() {
    return this._abortController.signal;
  }

  get signal() { return this._abortController.signal; }

  _closeWriter() {
    if (this._state === 'closed' || this._state === 'errored' || this._closeRequested) {
      return _PromiseReject(new TypeError('Cannot close a closing, closed, or errored writable stream'));
    }
    if (this._state === 'erroring') {
      if (!this._started || (this._inFlight && !this._pendingAbortRequest && this._pendingErroringAborts.length === 0)) {
        const p = new _Promise((res, rej) => {
          this._closeRequest = { resolve: res, reject: rej };
        });
        this._closeRequestPromise = p;
        this._closeRequested = true;
        return p;
      }
      return _PromiseReject(this._storedError);
    }
    const p = new Promise((res, rej) => {
      this._closeRequest = { resolve: res, reject: rej };
    });
    this._closeRequestPromise = p;
    this._closeRequested = true;
    if (this._backpressure) {
      this._setBackpressure(false);
    }
    this._processQueue();
    return p;
  }

  _abort(reason) {
    if (this._inFlightAbortRequest) return this._inFlightAbortRequest.promise;
    if (this._pendingAbortRequest) return this._pendingAbortRequest.promise;
    if (this._state === 'closed' || this._state === 'errored') {
      return Promise.resolve();
    }
    if (!this._abortController.signal.aborted) {
      this._abortController.abort(reason);
    }
    if (this._inFlightAbortRequest) return this._inFlightAbortRequest.promise;
    if (this._pendingAbortRequest) return this._pendingAbortRequest.promise;
    if (this._state === 'closed' || this._state === 'errored') {
      return Promise.resolve();
    }
    const p = new Promise((res, rej) => {
      this._pendingAbortRequest = { resolve: res, reject: rej, reason, promise: null };
    });
    this._pendingAbortRequest.promise = p;

    if (this._state === 'erroring') {
      this._pendingAbortRequest = null;
      return new _Promise((res, rej) => {
        this._pendingErroringAborts.push({ resolve: res, reject: rej });
      });
    }
    if (this._state === 'writable') {
      this._storedError = reason;
      this._state = 'erroring';
      this._rejectReady(reason);
      if (this._onAbortStart) this._onAbortStart(reason);
    }
    if (this._started && !this._inFlight && !this._closing) {
      this._finishErroring();
    }
    return p;
  }

  _detachWriter(writer) {
    if (this._writer === writer) this._writer = null;
  }

  abort(reason = undefined) {
    if (!(this instanceof WritableStream)) {
      return Promise.reject(new TypeError('Illegal invocation'));
    }
    if (this._writer) {
      return Promise.reject(new TypeError('Cannot abort a locked writable stream'));
    }
    return this._abort(reason);
  }

  close() {
    if (!(this instanceof WritableStream)) {
      return Promise.reject(new TypeError('Illegal invocation'));
    }
    if (this._writer) {
      return Promise.reject(new TypeError('Cannot close a locked writable stream'));
    }
    if (this._state === 'erroring') {
      return Promise.reject(this._storedError);
    }
    if (this._closeRequested || this._state === 'closed' || this._state === 'errored') {
      return Promise.reject(new TypeError('Cannot close a non-writable writable stream'));
    }
    return this._closeWriter();
  }

  getWriter() {
    if (!(this instanceof WritableStream)) {
      throw new TypeError('Illegal invocation');
    }
    return new WritableStreamDefaultWriter(this);
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `WritableStream { state: '${this._state}', locked: ${this.locked} }`;
  }
}

// ---------------------------------------------------------------------------
// TransformStream
// ---------------------------------------------------------------------------

class TransformStreamDefaultController {
  constructor(ts) {
    if (ts === undefined) {
      throw new TypeError('Illegal constructor');
    }
    this._ts = ts;
  }
  get desiredSize() {
    const size = this._ts._readable._desiredSize();
    return size === null ? null : size;
  }
  enqueue(chunk = undefined) {
    const ts = this._ts;
    const r = ts._readable;
    if (r._state !== 'readable' || r._closeRequested) {
      throw new TypeError('TransformStream is not readable');
    }
    ts._enqueuing = true;
    try {
      r._enqueue(chunk);
    } catch (e) {
      ts._enqueuing = false;
      ts._errorBoth(e);
      throw e;
    }
    ts._enqueuing = false;
    if (ts._deferredClose) {
      ts._deferredClose = false;
      ts._finishTransformClose();
    }
    if (ts._hasDeferredError) {
      const err = ts._deferredError;
      ts._hasDeferredError = false;
      ts._deferredError = undefined;
      _PromiseThen.call(_PromiseResolve(), () => r._error(err));
    }
    if (r._desiredSize() <= 0) {
      ts._readablePulled = false;
    }
  }
  error(e = undefined) {
    if (!this._ts._controllerErrored) {
      this._ts._controllerErrored = true;
      this._ts._controllerError = e;
    }
    this._ts._errorBoth(e);
  }
  terminate() {
    const ts = this._ts;
    if (ts._readable._state === 'readable') {
      ts._readable._closeRequested = true;
      if (ts._readable._queue.length === 0) ts._readable._finishClose();
    }
    const err = new TypeError('TransformStream has been terminated');
    ts._unblockWrite(err);
    ts._writable._startErroring(err);
  }
}

class TransformStream {
  constructor(transformer = {}, writableStrategy = undefined, readableStrategy = undefined) {
    if (transformer === null) {
      throw new TypeError('transformer cannot be null');
    }
    if (transformer !== undefined && typeof transformer !== 'object' && typeof transformer !== 'function') {
      throw new TypeError('transformer must be an object');
    }
    const tObj = transformer || {};
    if (tObj.readableType !== undefined) {
      throw new RangeError('Invalid readableType');
    }
    if (tObj.writableType !== undefined) {
      throw new RangeError('Invalid writableType');
    }
    const start = tObj.start;
    const transform = tObj.transform;
    const flush = tObj.flush;
    const cancel = tObj.cancel;
    if (start !== undefined && typeof start !== 'function') throw new TypeError('start must be a function');
    if (transform !== undefined && typeof transform !== 'function') throw new TypeError('transform must be a function');
    if (flush !== undefined && typeof flush !== 'function') throw new TypeError('flush must be a function');
    if (cancel !== undefined && typeof cancel !== 'function') throw new TypeError('cancel must be a function');
    const ts = this;
    this._finishPromise = null;
    this._controllerErrored = false;
    this._controllerError = undefined;
    this._canceling = false;
    this._abortDuringCancel = null;
    this._cancelFn = cancel;
    this._flushFn = flush;
    this._transformFn = transform;
    this._transformer = tObj;

    this._writableResolve = null;
    this._writableReject = null;

    let startPromiseResolve, startPromiseReject;
    const startPromise = new Promise((res, rej) => {
      startPromiseResolve = res;
      startPromiseReject = rej;
    });
    startPromise.catch(() => {});

    this._readable = new ReadableStream({
      start() { return startPromise; },
      pull() {
        ts._readablePulled = true;
        if (ts._writableResolve) {
          const resolve = ts._writableResolve;
          ts._writableResolve = null;
          ts._writableReject = null;
          resolve();
        }
      },
      cancel(reason = undefined) {
        if (ts._finishPromise !== null) return ts._finishPromise;
        const cancelFn = ts._cancelFn;
        ts._cancelFn = undefined;
        ts._flushFn = undefined;
        const hadErrBefore = ts._controllerErrored;
        let cancelResult = _PromiseResolve();
        if (typeof cancelFn === 'function') {
          ts._canceling = true;
          try {
            const r = Reflect.apply(cancelFn, ts._transformer, [reason]);
            if (r && typeof r.then === 'function') cancelResult = r;
          } catch (e) {
            ts._canceling = false;
            ts._errorBoth(e);
            ts._finishPromise = _PromiseReject(e);
            _PromiseThen.call(ts._finishPromise, undefined, () => {});
            return ts._finishPromise;
          }
          ts._canceling = false;
        }
        const errDuringSyncCancel = !hadErrBefore && ts._controllerErrored;
        ts._finishPromise = _PromiseThen.call(_PromiseResolve(cancelResult),
          () => {
            if (ts._abortDuringCancel !== null) {
              throw ts._abortDuringCancel.reason;
            }
            if (errDuringSyncCancel || (!hadErrBefore && ts._controllerErrored && typeof cancelFn === 'function')) {
              throw ts._controllerError;
            }
            if (ts._writable._state === 'errored' || ts._writable._state === 'erroring') {
              return;
            }
            ts._unblockWrite(reason);
            ts._writable._startErroring(reason);
          },
          (e) => {
            ts._errorBoth(e);
            throw e;
          });
        _PromiseThen.call(ts._finishPromise, undefined, () => {});
        return ts._finishPromise;
      },
    }, readableStrategy === undefined ? { highWaterMark: 0 } : readableStrategy);

    this._readablePulled = this._readable._desiredSize() > 0;

    const controller = new TransformStreamDefaultController(this);
    this._controller = controller;

    this._writable = new WritableStream({
      start() { return startPromise; },
      write(chunk = undefined) {
        if (!ts._readablePulled) {
          const p = new Promise((res, rej) => {
            ts._writableResolve = res;
            ts._writableReject = rej;
          });
          return p.then(() => transformChunk(chunk));
        }
        return transformChunk(chunk);
      },
      close() {
        if (ts._finishPromise !== null) return ts._finishPromise;
        const flushFn = ts._flushFn;
        ts._flushFn = undefined;
        ts._cancelFn = undefined;
        if (typeof flushFn === 'function') {
          let r;
          try {
            r = Reflect.apply(flushFn, ts._transformer, [controller]);
          } catch (e) {
            ts._errorBoth(e);
            ts._finishPromise = Promise.reject(e);
            ts._finishPromise.catch(() => {});
            return ts._finishPromise;
          }
          if (r && typeof r.then === 'function') {
            ts._finishPromise = r.then(
              () => {
                if (ts._readable._state === 'errored') throw ts._readable._storedError;
                ts._finishTransformClose();
              },
              (e) => {
                ts._errorBoth(e);
                throw e;
              });
            ts._finishPromise.catch(() => {});
            return ts._finishPromise;
          }
          if (ts._readable._state === 'errored') {
            ts._finishPromise = Promise.reject(ts._readable._storedError);
            ts._finishPromise.catch(() => {});
            return ts._finishPromise;
          }
        }
        ts._finishTransformClose();
        ts._finishPromise = Promise.resolve();
        return ts._finishPromise;
      },
      abort(reason = undefined) {
        ts._unblockWrite(reason);
        if (ts._canceling) {
          ts._abortDuringCancel = { reason };
          return _PromiseReject(reason);
        }
        if (ts._finishPromise !== null) return ts._finishPromise;
        const cancelFn = ts._cancelFn;
        ts._cancelFn = undefined;
        ts._flushFn = undefined;
        const hadErrBefore = ts._controllerErrored;
        if (typeof cancelFn === 'function') {
          let r;
          try {
            r = Reflect.apply(cancelFn, ts._transformer, [reason]);
          } catch (e) {
            ts._readable._error(e);
            ts._finishPromise = _PromiseReject(e);
            _PromiseThen.call(ts._finishPromise, undefined, () => {});
            return ts._finishPromise;
          }
          if (r && typeof r.then === 'function') {
            ts._finishPromise = _PromiseThen.call(_PromiseResolve(r),
              () => {
                if (!hadErrBefore && ts._controllerErrored) throw ts._controllerError;
                ts._readable._error(reason);
              },
              (e) => { ts._readable._error(e); throw e; });
            _PromiseThen.call(ts._finishPromise, undefined, () => {});
            return ts._finishPromise;
          }
          if (!hadErrBefore && ts._controllerErrored) {
            ts._finishPromise = _PromiseReject(ts._controllerError);
            _PromiseThen.call(ts._finishPromise, undefined, () => {});
            return ts._finishPromise;
          }
        }
        if (ts._enqueuing) {
          ts._hasDeferredError = true;
          ts._deferredError = reason;
        } else {
          ts._readable._error(reason);
        }
        ts._finishPromise = _PromiseResolve();
        return ts._finishPromise;
      },
    }, writableStrategy);

    this._writable._onAbortStart = (reason) => {
      ts._unblockWrite(reason);
    };
    if (typeof start === 'function') {
      let startResult;
      try {
        startResult = Reflect.apply(start, tObj, [controller]);
      } catch (e) {
        if (ts._readable._state === 'errored') throw ts._readable._storedError;
        throw e;
      }
      Promise.resolve(startResult).then(startPromiseResolve, (e) => {
        startPromiseReject(e);
        ts._errorBoth(e);
      });
    } else {
      startPromiseResolve(undefined);
    }

    function transformChunk(chunk) {
      if (typeof ts._transformFn !== 'function') {
        try {
          ts._readable._enqueue(chunk);
        } catch (e) {
          ts._errorBoth(e);
          throw e;
        }
        if (ts._readable._desiredSize() <= 0) {
          ts._readablePulled = false;
        }
        return;
      }
      let result;
      try {
        result = Reflect.apply(ts._transformFn, ts._transformer, [chunk, controller]);
      } catch (e) {
        ts._errorBoth(e);
        throw e;
      }
      if (result && typeof result.then === 'function') {
        return result.catch((e) => {
          ts._errorBoth(e);
          throw e;
        });
      }
    }
  }

  _unblockWrite(err) {
    if (this._writableReject) {
      const reject = this._writableReject;
      this._writableResolve = null;
      this._writableReject = null;
      reject(err);
    }
  }

  _errorBoth(e) {
    this._unblockWrite(e);
    this._readable._error(e);
    this._writable._startErroring(e);
  }

  _finishTransformClose() {
    if (this._enqueuing) {
      this._deferredClose = true;
      return;
    }
    const r = this._readable;
    if (r._state === 'readable' && !r._closeRequested) {
      r._closeRequested = true;
      if (r._queue.length === 0) r._finishClose();
    }
  }

  get readable() { return this._readable; }
  get writable() { return this._writable; }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return 'TransformStream {}';
  }
}

// ---------------------------------------------------------------------------
// Byte streams: ReadableByteStreamController, BYOB reader/request
// ---------------------------------------------------------------------------

const kBYOBRequestInternal = Symbol('kBYOBRequestInternal');

function isByteView(v) {
  return ArrayBuffer.isView(v);
}

function isDetachedBuffer(buf) {
  if (!buf) return true;
  if (buf.detached === true) return true;
  return false;
}

function isSharedArrayBuffer(buf) {
  return typeof SharedArrayBuffer !== 'undefined' && buf instanceof SharedArrayBuffer;
}

function getElementSize(view) {
  return view.BYTES_PER_ELEMENT || 1;
}

function transferBuffer(buf) {
  if (typeof buf.transfer === 'function') {
    return buf.transfer();
  }
  const copy = new ArrayBuffer(buf.byteLength);
  new Uint8Array(copy).set(new Uint8Array(buf));
  return copy;
}

class ReadableByteStreamController {
  constructor(stream) {
    if (stream === undefined) {
      throw new TypeError('Illegal constructor');
    }
    this._stream = stream;
    this._byobRequest = null;
  }

  get desiredSize() { return this._stream._desiredSize(); }
  get desiredByLength() { return this._stream._desiredSize(); }
  get desiredByteLength() { return this._stream._desiredSize(); }
  get state() { return this._stream._state; }
  get closeRequested() { return this._stream._closeRequested; }
  get highWaterMark() { return this._stream._highWaterMark; }
  get byobRequest() {
    const stream = this._stream;
    if (this._byobRequest === null && stream._pendingPullIntos.length > 0) {
      const first = stream._pendingPullIntos[0];
      const view = new Uint8Array(
        first.buffer,
        first.byteOffset + first.bytesFilled,
        first.byteLength - first.bytesFilled);
      this._byobRequest = new ReadableStreamBYOBRequest(kBYOBRequestInternal, this, view);
    }
    return this._byobRequest;
  }
  get pullAgain() { return !!this._stream._pullAgain; }
  get queue() { return this._stream._queue.map((e) => e && typeof e === "object" && "value" in e && "size" in e ? e.value : e); }
  get chunkSize() { return 0; }

  _invalidateBYOBRequest() {
    if (this._byobRequest !== null) {
      this._byobRequest._controller = null;
      this._byobRequest._view = null;
      this._byobRequest = null;
    }
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `ReadableByteStreamController { state: '${this._stream._state}' }`;
  }

  enqueue(chunk) {
    const stream = this._stream;
    if (stream._state !== 'readable') {
      if (stream._state === 'closed') {
        throw new TypeError('The stream is closing/closed.');
      }
      throw new TypeError('The stream is errored.');
    }
    if (stream._closeRequested) {
      throw new TypeError('The stream is closing.');
    }
    if (!ArrayBuffer.isView(chunk)) {
      throw new TypeError('The chunk to enqueue must be an ArrayBufferView.');
    }
    if (isSharedArrayBuffer(chunk.buffer) || isDetachedBuffer(chunk.buffer)) {
      throw new TypeError('Cannot enqueue a view over a detached ArrayBuffer.');
    }
    if (chunk.byteLength === 0) {
      throw new TypeError('Cannot enqueue a zero-length ArrayBufferView.');
    }
    const byteOffset = chunk.byteOffset;
    const byteLength = chunk.byteLength;
    const transferred = transferBuffer(chunk.buffer);
    const bytes = new Uint8Array(transferred, byteOffset, byteLength);

    if (stream._pendingPullIntos.length > 0) {
      const first = stream._pendingPullIntos[0];
      if (isDetachedBuffer(first.buffer) || (first.bufferByteLength > 0 && first.buffer.byteLength === 0)) {
        throw new TypeError('The BYOB request buffer is detached.');
      }
      this._invalidateBYOBRequest();
      if (first.readerType === 'default' || first.readerType === 'none') {
        const hadBytes = first.readerType === 'none' && first.bytesFilled > 0;
        const prefix = hadBytes ? new Uint8Array(new Uint8Array(first.buffer, first.byteOffset, first.bytesFilled)) : null;
        stream._pendingPullIntos.shift();
        const deliver = (chunkBytes) => {
          if (stream._readRequests.length > 0) {
            const req = stream._readRequests.shift();
            req.resolve({ value: chunkBytes, done: false });
          } else if (stream._pendingPullIntos.length > 0 && stream._pendingPullIntos[0].readerType === 'byob') {
            let off = 0;
            while (off < chunkBytes.byteLength && stream._pendingPullIntos.length > 0 && stream._pendingPullIntos[0].readerType === 'byob') {
              const d = stream._pendingPullIntos[0];
              const take = Math.min(d.byteLength - d.bytesFilled, chunkBytes.byteLength - off);
              new Uint8Array(d.buffer, d.byteOffset + d.bytesFilled, take).set(chunkBytes.subarray(off, off + take));
              d.bytesFilled += take;
              off += take;
              if (d.bytesFilled >= d.minimumFill) this._commitPullIntoIfReady(d);
              else d.buffer = transferBuffer(d.buffer);
            }
            if (off < chunkBytes.byteLength) {
              const left = chunkBytes.subarray(off);
              stream._queue.push(left);
              stream._queueSize += left.byteLength;
            }
          } else {
            stream._queue.push(chunkBytes);
            stream._queueSize += chunkBytes.byteLength;
          }
        };
        if (prefix) deliver(prefix);
        deliver(bytes);
      } else {
        // Fill pending BYOB descriptor(s)
        let srcOffset = 0;
        const toResolve = [];
        while (srcOffset < bytes.byteLength && stream._pendingPullIntos.length > 0) {
          this._invalidateBYOBRequest();
          const desc = stream._pendingPullIntos[0];
          const avail = desc.byteLength - desc.bytesFilled;
          const copyLen = Math.min(avail, bytes.byteLength - srcOffset);
          new Uint8Array(desc.buffer, desc.byteOffset + desc.bytesFilled, copyLen)
            .set(bytes.subarray(srcOffset, srcOffset + copyLen));
          desc.bytesFilled += copyLen;
          srcOffset += copyLen;
          if (desc.bytesFilled >= desc.minimumFill) {
            stream._pendingPullIntos.shift();
            desc.buffer = transferBuffer(desc.buffer);
            const rem = desc.bytesFilled % desc.elementSize;
            const end = desc.bytesFilled - rem;
            if (rem > 0) {
              const remBuf = new ArrayBuffer(rem);
              new Uint8Array(remBuf).set(new Uint8Array(desc.buffer, desc.byteOffset + end, rem));
              stream._queue.push(new Uint8Array(remBuf));
              stream._queueSize += rem;
            }
            const outView = new desc.viewConstructor(desc.buffer, desc.byteOffset, end / desc.elementSize);
            toResolve.push([desc.resolve, outView]);
          } else {
            desc.buffer = transferBuffer(desc.buffer);
          }
        }
        if (srcOffset < bytes.byteLength) {
          const leftover = bytes.subarray(srcOffset);
          stream._queue.push(leftover);
          stream._queueSize += leftover.byteLength;
        }
        this._invalidateBYOBRequest();
        for (const [res, v] of toResolve) {
          res({ value: v, done: false });
        }
      }
    } else if (stream._readRequests.length > 0) {
      const req = stream._readRequests.shift();
      req.resolve({ value: bytes, done: false });
    } else {
      stream._queue.push(bytes);
      stream._queueSize += bytes.byteLength;
    }
    stream._pullIfNeeded();
  }

  _respond(bytesWritten) {
    const stream = this._stream;
    const first = stream._pendingPullIntos[0];
    if (!first) throw new TypeError('No pending BYOB request');
    this._invalidateBYOBRequest();
    if (stream._state === 'closed') {
      if (bytesWritten !== 0) {
        throw new TypeError('bytesWritten must be 0 when stream is closed');
      }
      const rest = stream._pendingPullIntos.splice(0);
      for (const d of rest) {
        if (d.readerType === 'byob' && d.resolve) {
          const len = d.bytesFilled > 0 ? Math.floor(d.bytesFilled / d.elementSize) : 0;
          const view = new d.viewConstructor(d.buffer, d.byteOffset, len);
          d.resolve({ value: view, done: true });
        }
      }
      return;
    }
    if (bytesWritten === 0) {
      throw new TypeError('bytesWritten must be greater than 0 when stream is readable');
    }
    if (first.bytesFilled + bytesWritten > first.byteLength) {
      throw new RangeError('bytesWritten exceeds view byteLength');
    }
    first.buffer = transferBuffer(first.buffer);
    first.bytesFilled += bytesWritten;
    this._commitPullIntoIfReady(first);
    stream._pullIfNeeded();
  }

  _respondWithNewView(view) {
    const stream = this._stream;
    const first = stream._pendingPullIntos[0];
    if (!first) throw new TypeError('No pending BYOB request');
    if (stream._state === 'readable' && view.byteLength === 0) {
      throw new TypeError('view.byteLength must be greater than 0 when stream is readable');
    }
    if (first.byteOffset + first.bytesFilled !== view.byteOffset) {
      throw new RangeError('The region specified by view does not match byobRequest');
    }
    if (first.bufferByteLength !== view.buffer.byteLength) {
      throw new RangeError('The buffer of view has different capacity than byobRequest');
    }
    if (first.bytesFilled + view.byteLength > first.byteLength) {
      throw new RangeError('The region specified by view is larger than byobRequest');
    }
    this._invalidateBYOBRequest();
    const viewByteLength = view.byteLength;
    const transferred = transferBuffer(view.buffer);
    first.buffer = transferred;
    if (stream._state === 'closed') {
      if (viewByteLength !== 0) {
        throw new TypeError('view.byteLength must be 0 when stream is closed');
      }
      const rest = stream._pendingPullIntos.splice(0);
      for (const d of rest) {
        if (d.readerType === 'byob' && d.resolve) {
          const outView = new d.viewConstructor(d.buffer, d.byteOffset, 0);
          d.resolve({ value: outView, done: true });
        }
      }
      return;
    }
    if (viewByteLength === 0) {
      throw new TypeError('view.byteLength must be greater than 0 when stream is readable');
    }
    first.bytesFilled += viewByteLength;
    this._commitPullIntoIfReady(first);
    stream._pullIfNeeded();
  }

  _commitPullIntoIfReady(first) {
    const stream = this._stream;
    if (first.readerType === 'default' || first.readerType === 'none') {
      if (first.readerType === 'none' && first.bytesFilled < first.minimumFill) return;
      stream._pendingPullIntos.shift();
      const out = new Uint8Array(first.buffer, first.byteOffset, first.bytesFilled);
      if (stream._readRequests.length > 0) {
        const req = stream._readRequests.shift();
        req.resolve({ value: out, done: false });
      } else if (stream._pendingPullIntos.length > 0 && stream._pendingPullIntos[0].readerType === 'byob') {
        let srcOffset = 0;
        while (srcOffset < out.byteLength && stream._pendingPullIntos.length > 0 && stream._pendingPullIntos[0].readerType === 'byob') {
          const nextDesc = stream._pendingPullIntos[0];
          const take = Math.min(out.byteLength - srcOffset, nextDesc.byteLength - nextDesc.bytesFilled);
          new Uint8Array(nextDesc.buffer, nextDesc.byteOffset + nextDesc.bytesFilled, take)
            .set(out.subarray(srcOffset, srcOffset + take));
          nextDesc.bytesFilled += take;
          srcOffset += take;
          if (nextDesc.bytesFilled >= nextDesc.minimumFill) {
            this._commitPullIntoIfReady(nextDesc);
          } else {
            nextDesc.buffer = transferBuffer(nextDesc.buffer);
          }
        }
        if (srcOffset < out.byteLength) {
          const left = out.subarray(srcOffset);
          stream._queue.push(left);
          stream._queueSize += left.byteLength;
        }
      } else {
        stream._queue.push(out);
        stream._queueSize += out.byteLength;
      }
      return;
    }
    if (first.bytesFilled < first.minimumFill) return;
    stream._pendingPullIntos.shift();
    const rem = first.bytesFilled % first.elementSize;
    const end = first.bytesFilled - rem;
    let remBytes = null;
    if (rem > 0) {
      const remBuf = new ArrayBuffer(rem);
      remBytes = new Uint8Array(remBuf);
      remBytes.set(new Uint8Array(first.buffer, first.byteOffset + end, rem));
    }
    const outView = new first.viewConstructor(first.buffer, first.byteOffset, end / first.elementSize);
    const toResolve = [[first.resolve, outView]];
    if (remBytes !== null) {
      if (stream._pendingPullIntos.length > 0 && stream._pendingPullIntos[0].readerType === 'byob') {
        const nextDesc = stream._pendingPullIntos[0];
        const take = Math.min(remBytes.byteLength, nextDesc.byteLength - nextDesc.bytesFilled);
        new Uint8Array(nextDesc.buffer, nextDesc.byteOffset + nextDesc.bytesFilled, take)
          .set(remBytes.subarray(0, take));
        nextDesc.bytesFilled += take;
        if (take < remBytes.byteLength) {
          stream._queue.push(remBytes.subarray(take));
          stream._queueSize += remBytes.byteLength - take;
        }
        if (nextDesc.bytesFilled >= nextDesc.minimumFill) {
          stream._pendingPullIntos.shift();
          this._invalidateBYOBRequest();
          const nRem = nextDesc.bytesFilled % nextDesc.elementSize;
          const nEnd = nextDesc.bytesFilled - nRem;
          if (nRem > 0) {
            const nb = new ArrayBuffer(nRem);
            new Uint8Array(nb).set(new Uint8Array(nextDesc.buffer, nextDesc.byteOffset + nEnd, nRem));
            stream._queue.push(new Uint8Array(nb));
            stream._queueSize += nRem;
          }
          toResolve.push([nextDesc.resolve, new nextDesc.viewConstructor(nextDesc.buffer, nextDesc.byteOffset, nEnd / nextDesc.elementSize)]);
        }
      } else {
        stream._queue.push(remBytes);
        stream._queueSize += remBytes.byteLength;
      }
    }
    for (const [res, v] of toResolve) {
      res({ value: v, done: false });
    }
  }

  error(e = undefined) {
    this._invalidateBYOBRequest();
    this._stream._error(e);
  }

  close() {
    const stream = this._stream;
    if (stream._state !== 'readable' || stream._closeRequested) {
      throw new TypeError('The stream is not in a state that permits close');
    }
    if (stream._queueSize > 0) {
      stream._closeRequested = true;
      return;
    }
    if (stream._pendingPullIntos.length > 0) {
      const first = stream._pendingPullIntos[0];
      if (first.bytesFilled % first.elementSize !== 0) {
        const e = new TypeError('Insufficient bytes to fill elements in the given buffer');
        this.error(e);
        throw e;
      }
      stream._closeRequested = true;
      stream._state = 'closed';
      for (const req of stream._readRequests) {
        req.resolve({ value: undefined, done: true });
      }
      stream._readRequests.length = 0;
      if (stream._reader && !stream._reader._closedSettled) {
        stream._reader._closedSettled = true;
        stream._reader._closedResolve(undefined);
      }
      stream._closedFulfill();
      return;
    }
    stream._closeRequested = true;
    stream._finishClose();
  }
}

class ReadableStreamBYOBReader {
  constructor(stream) {
    if (!(stream instanceof ReadableStream)) {
      throw new TypeError('ReadableStreamBYOBReader constructor requires a ReadableStream');
    }
    if (!stream._isByteStream) {
      throw new TypeError('The reader constructor is not compatible with the stream type.');
    }
    if (stream._reader) {
      throw new TypeError('ReadableStream is already locked to a reader');
    }
    stream._reader = this;
    this._stream = stream;
    if (stream._state === 'closed') {
      this._closedSettled = true;
      this._closedPromise = Promise.resolve(undefined);
    } else if (stream._state === 'errored') {
      this._closedSettled = true;
      this._closedPromise = Promise.reject(stream._storedError);
      _PromiseThen.call(this._closedPromise, undefined, () => {});
    } else {
      this._closedSettled = false;
      this._closedPromise = new Promise((res, rej) => {
        this._closedResolve = res;
        this._closedReject = rej;
      });
      _PromiseThen.call(this._closedPromise, undefined, () => {});
    }
    this._readRequests = [];
  }

  get closed() { return this._closedPromise; }

  read(view, options = undefined) {
    const stream = this._stream;
    if (!stream) {
      return Promise.reject(new TypeError('Reader is disconnected'));
    }
    if (!isByteView(view)) {
      return Promise.reject(
        new TypeError('The "view" argument must be a DataView or a TypedArray.'));
    }
    if (view.byteLength === 0) {
      return Promise.reject(new TypeError('The view has zero byte length.'));
    }
    if (isSharedArrayBuffer(view.buffer) || isDetachedBuffer(view.buffer)) {
      return Promise.reject(new TypeError('The view buffer is detached.'));
    }
    const elementSize = getElementSize(view);
    const ctor = view.constructor;
    let min = 1;
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object') {
        return Promise.reject(new TypeError('options must be an object'));
      }
      if (options.min !== undefined) {
        const m = Number(options.min);
        if (!Number.isInteger(m) || m < 1) {
          return Promise.reject(new TypeError('options.min must be a positive integer'));
        }
        if (m > view.byteLength / elementSize) {
          return Promise.reject(new RangeError('options.min exceeds view length'));
        }
        min = m;
      }
    }
    if (stream._state === 'errored') {
      return Promise.reject(stream._storedError);
    }
    const byteOffset = view.byteOffset;
    const byteLength = view.byteLength;
    let buffer;
    try {
      buffer = transferBuffer(view.buffer);
    } catch (e) {
      return Promise.reject(e);
    }
    if (stream._state === 'closed') {
      const emptyView = new ctor(buffer, byteOffset, 0);
      return Promise.resolve({ value: emptyView, done: true });
    }
    const minimumFill = min * elementSize;
    const desc = {
      buffer,
      bufferByteLength: buffer.byteLength,
      byteOffset,
      byteLength,
      bytesFilled: 0,
      minimumFill,
      elementSize,
      viewConstructor: ctor,
      readerType: 'byob',
      resolve: null,
      reject: null,
    };

    // Try to satisfy from queued byte chunks first.
    if (stream._queue.length > 0 && stream._pendingPullIntos.length === 0) {
      while (desc.bytesFilled < desc.byteLength && stream._queue.length > 0) {
        const chunk = stream._queue[0];
        const chunkBytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        const take = Math.min(chunkBytes.byteLength, desc.byteLength - desc.bytesFilled);
        new Uint8Array(desc.buffer, desc.byteOffset + desc.bytesFilled, take)
          .set(chunkBytes.subarray(0, take));
        desc.bytesFilled += take;
        if (take === chunkBytes.byteLength) {
          stream._queue.shift();
          stream._queueSize -= chunkBytes.byteLength;
        } else {
          stream._queue[0] = chunkBytes.subarray(take);
          stream._queueSize -= take;
        }
      }
      if (desc.bytesFilled >= desc.minimumFill) {
        const rem = desc.bytesFilled % desc.elementSize;
        const end = desc.bytesFilled - rem;
        if (rem > 0) {
          const remBuf = new ArrayBuffer(rem);
          new Uint8Array(remBuf).set(new Uint8Array(desc.buffer, desc.byteOffset + end, rem));
          stream._queue.unshift(new Uint8Array(remBuf));
          stream._queueSize += rem;
        }
        const outView = new desc.viewConstructor(desc.buffer, desc.byteOffset, end / desc.elementSize);
        if (stream._closeRequested && stream._queue.length === 0) {
          stream._finishClose();
        } else {
          stream._pullIfNeeded();
        }
        return Promise.resolve({ value: outView, done: false });
      }
      if (stream._closeRequested) {
        if (desc.bytesFilled % desc.elementSize !== 0) {
          const e = new TypeError('Insufficient bytes to fill elements in the given buffer');
          stream._error(e);
          return Promise.reject(e);
        }
        const outView = new desc.viewConstructor(desc.buffer, desc.byteOffset, desc.bytesFilled / desc.elementSize);
        stream._finishClose();
        return Promise.resolve({ value: outView, done: desc.bytesFilled === 0 });
      }
    }

    return new Promise((resolve, reject) => {
      desc.resolve = resolve;
      desc.reject = reject;
      stream._pendingPullIntos.push(desc);
      stream._pullIfNeeded();
    });
  }

  cancel(reason = undefined) {
    const stream = this._stream;
    if (!stream) return Promise.reject(new TypeError('Reader is disconnected'));
    return stream._cancel(reason);
  }

  releaseLock() {
    const stream = this._stream;
    if (!stream) return;
    this._stream = null;
    stream._detachReader(this);
    const err = new TypeError('This readable stream reader has been released and cannot be used to monitor the stream\'s state');
    if (!this._closedSettled) {
      this._closedSettled = true;
      this._closedReject(err);
    } else {
      this._closedPromise = Promise.reject(err);
      _PromiseThen.call(this._closedPromise, undefined, () => {});
    }
  }
}

class ReadableStreamBYOBRequest {
  constructor(internal, controller, view) {
    if (internal !== kBYOBRequestInternal) {
      throw new TypeError('Illegal constructor');
    }
    this._controller = controller;
    this._view = view;
  }

  get view() { return this._view === undefined ? null : this._view; }

  respond(bytesWritten) {
    if (!this._controller) {
      throw new TypeError('ReadableStreamBYOBRequest is not associated with a ReadableByteStreamController');
    }
    if (!this._view || isDetachedBuffer(this._view.buffer) || this._view.byteLength === 0) {
      throw new TypeError('The BYOB request view buffer is detached or zero-length');
    }
    const n = Number(bytesWritten);
    if (!Number.isInteger(n) || n < 0) {
      throw new TypeError('The "bytesWritten" argument must be a non-negative integer.');
    }
    this._controller._respond(n);
  }

  respondWithNewView(view) {
    if (!this._controller) {
      throw new TypeError('ReadableStreamBYOBRequest is not associated with a ReadableByteStreamController');
    }
    if (!isByteView(view)) {
      throw new TypeError('The "view" argument must be a DataView or a TypedArray.');
    }
    if (isSharedArrayBuffer(view.buffer) || isDetachedBuffer(view.buffer)) {
      throw new TypeError('The "view" buffer is detached.');
    }
    this._controller._respondWithNewView(view);
  }
}

// ---------------------------------------------------------------------------
// TextEncoderStream / TextDecoderStream (TransformStream subclasses)
// ---------------------------------------------------------------------------

const { TextEncoder, TextDecoder } = require('internal/text-encoding');

class TextEncoderStream extends TransformStream {
  constructor() {
    const encoder = new TextEncoder();
    super({
      transform(chunk, controller) {
        controller.enqueue(encoder.encode(typeof chunk === 'string' ? chunk : String(chunk)));
      },
    });
  }
}

class TextDecoderStream extends TransformStream {
  constructor(encoding = 'utf-8', options = {}) {
    const decoder = new TextDecoder(encoding, options);
    super({
      transform(chunk, controller) {
        if (chunk === null || (!ArrayBuffer.isView(chunk) && !(chunk instanceof ArrayBuffer))) {
          throw new TypeError('The "chunk" argument must be an instance of Buffer, TypedArray, or DataView.');
        }
        const str = decoder.decode(chunk, { stream: true });
        if (str.length > 0) controller.enqueue(str);
      },
      flush(controller) {
        const str = decoder.decode();
        if (str.length > 0) controller.enqueue(str);
      },
    });
  }
}

// ---------------------------------------------------------------------------
// CompressionStream / DecompressionStream
// ---------------------------------------------------------------------------
// WHATWG Compression Streams over the zlib binding (same context surface the
// zlib Transform classes use). Chunks flow as Uint8Array.

const kCompressionFormats = new Set(['deflate', 'deflate-raw', 'gzip']);

function zlibToUint8(out) {
  if (out == null) return null;
  if (out instanceof Uint8Array) return out;
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

class CompressionStream extends TransformStream {
  constructor(format) {
    const fmt = String(format).toLowerCase();
    if (!kCompressionFormats.has(fmt)) {
      throw new TypeError(
        `Failed to construct 'CompressionStream': The provided format '${format}' is not supported. Expected 'deflate', 'deflate-raw', or 'gzip'.`);
    }
    const zlib = internalBinding('zlib');
    const Z = zlib.constants;
    // MODE ids must match binding_zlib.cpp: deflate=0, gzip=2, deflate-raw=4.
    const mode = fmt === 'gzip' ? 2 : fmt === 'deflate' ? 0 : 4;
    const ctx = zlib.createContext({ mode });
    super({
      transform(chunk, controller) {
        const bytes = chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(chunk.buffer ?? chunk, chunk.byteOffset ?? 0, chunk.byteLength ?? chunk.length);
        return new Promise((resolve, reject) => {
          zlib.process(ctx, bytes, Z.Z_NO_FLUSH, (err, out) => {
            if (err) { zlib.destroy(ctx); reject(err); return; }
            const u8 = zlibToUint8(out);
            if (u8 && u8.length > 0) controller.enqueue(u8);
            resolve();
          });
        });
      },
      flush(controller) {
        return new Promise((resolve, reject) => {
          zlib.process(ctx, new Uint8Array(0), Z.Z_FINISH, (err, out) => {
            zlib.destroy(ctx);
            if (err) { reject(err); return; }
            const u8 = zlibToUint8(out);
            if (u8 && u8.length > 0) controller.enqueue(u8);
            resolve();
          });
        });
      },
    });
    this._format = fmt;
  }
}

class DecompressionStream extends TransformStream {
  constructor(format) {
    const fmt = String(format).toLowerCase();
    if (!kCompressionFormats.has(fmt)) {
      throw new TypeError(
        `Failed to construct 'DecompressionStream': The provided format '${format}' is not supported. Expected 'deflate', 'deflate-raw', or 'gzip'.`);
    }
    const zlib = internalBinding('zlib');
    const Z = zlib.constants;
    // MODE ids: inflate=1, gunzip=3, inflate-raw=5.
    const mode = fmt === 'gzip' ? 3 : fmt === 'deflate' ? 1 : 5;
    const ctx = zlib.createContext({ mode });
    let ended = false;
    super({
      transform(chunk, controller) {
        const bytes = chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(chunk.buffer ?? chunk, chunk.byteOffset ?? 0, chunk.byteLength ?? chunk.length);
        if (ended && bytes.length > 0) {
          return Promise.reject(new TypeError('Junk found after end of compressed data'));
        }
        return new Promise((resolve, reject) => {
          zlib.process(ctx, bytes, Z.Z_NO_FLUSH, (err, out, streamEnd, trailing) => {
            if (err) { zlib.destroy(ctx); reject(new TypeError(err.message)); return; }
            const u8 = zlibToUint8(out);
            if (u8 && u8.length > 0) controller.enqueue(u8);
            if (streamEnd) ended = true;
            if (trailing) {
              zlib.destroy(ctx);
              Promise.resolve().then(() => reject(new TypeError('Junk found after end of compressed data')));
              return;
            }
            resolve();
          });
        });
      },
      flush(controller) {
        if (ended) {
          zlib.destroy(ctx);
          return;
        }
        return new Promise((resolve, reject) => {
          zlib.process(ctx, new Uint8Array(0), Z.Z_FINISH, (err, out) => {
            zlib.destroy(ctx);
            if (err) { reject(new TypeError(err.message)); return; }
            const u8 = zlibToUint8(out);
            if (u8 && u8.length > 0) controller.enqueue(u8);
            resolve();
          });
        });
      },
    });
    this._format = fmt;
  }
}


// ---------------------------------------------------------------------------
// WebIDL interface conformance (enumerability, Symbol.toStringTag, brand checks)
// ---------------------------------------------------------------------------

function applyWebIDLInterface(Cls, name, opts = {}) {
  const proto = Cls.prototype;
  Object.defineProperty(proto, Symbol.toStringTag, {
    value: name,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  if (opts.length !== undefined) {
    Object.defineProperty(Cls, 'length', {
      value: opts.length,
      writable: false,
      enumerable: false,
      configurable: true,
    });
  }
  const promiseGetters = new Set(opts.promiseGetters || []);
  const promiseMethods = new Set(opts.promiseMethods || []);
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === 'constructor' || key.startsWith('_')) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!desc || !desc.configurable) continue;
    const nextDesc = { ...desc, enumerable: true };
    if (desc.get) {
      const origGet = desc.get;
      const isPromise = promiseGetters.has(key);
      nextDesc.get = function () {
        if (!(this instanceof Cls)) {
          const err = new TypeError('Illegal invocation');
          if (isPromise) return Promise.reject(err);
          throw err;
        }
        return origGet.call(this);
      };
      Object.defineProperty(nextDesc.get, 'name', { value: `get ${key}`, configurable: true });
    } else if (typeof desc.value === 'function' && opts.brandCheckMethods !== false) {
      const origFn = desc.value;
      const isAsync = promiseMethods.has(key);
      const wrapped = function (...args) {
        if (!(this instanceof Cls)) {
          const err = new TypeError('Illegal invocation');
          if (isAsync) return Promise.reject(err);
          throw err;
        }
        return origFn.apply(this, args);
      };
      Object.defineProperty(wrapped, 'name', { value: origFn.name, configurable: true });
      Object.defineProperty(wrapped, 'length', { value: origFn.length, configurable: true });
      nextDesc.value = wrapped;
    }
    Object.defineProperty(proto, key, nextDesc);
  }
  for (const key of Object.getOwnPropertyNames(Cls)) {
    if (key === 'prototype' || key === 'length' || key === 'name') continue;
    const desc = Object.getOwnPropertyDescriptor(Cls, key);
    if (desc && desc.configurable) {
      Object.defineProperty(Cls, key, { ...desc, enumerable: true });
    }
  }
}

ReadableStream.prototype[Symbol.asyncIterator] = ReadableStream.prototype.values;

applyWebIDLInterface(ReadableStream, 'ReadableStream', { promiseMethods: ['cancel', 'pipeTo'] });
ReadableStream.prototype[Symbol.asyncIterator] = ReadableStream.prototype.values;
applyWebIDLInterface(ReadableStreamDefaultReader, 'ReadableStreamDefaultReader', { promiseGetters: ['closed'], promiseMethods: ['read', 'cancel'] });
const _readerRead = ReadableStreamDefaultReader.prototype.read;
const _readerCancel = ReadableStreamDefaultReader.prototype.cancel;
const _readerReleaseLock = ReadableStreamDefaultReader.prototype.releaseLock;
applyWebIDLInterface(ReadableStreamBYOBReader, 'ReadableStreamBYOBReader', { promiseGetters: ['closed'], promiseMethods: ['read', 'cancel'] });
applyWebIDLInterface(ReadableStreamDefaultController, 'ReadableStreamDefaultController', { length: 0 });
applyWebIDLInterface(ReadableByteStreamController, 'ReadableByteStreamController', { length: 0 });
applyWebIDLInterface(ReadableStreamBYOBRequest, 'ReadableStreamBYOBRequest', { length: 0 });
applyWebIDLInterface(WritableStream, 'WritableStream', { promiseMethods: ['abort', 'close'] });
applyWebIDLInterface(WritableStreamDefaultWriter, 'WritableStreamDefaultWriter', { promiseGetters: ['closed', 'ready'], promiseMethods: ['write', 'close', 'abort'] });
applyWebIDLInterface(WritableStreamDefaultController, 'WritableStreamDefaultController', { length: 0 });
applyWebIDLInterface(TransformStream, 'TransformStream');
applyWebIDLInterface(TransformStreamDefaultController, 'TransformStreamDefaultController', { length: 0 });
applyWebIDLInterface(ByteLengthQueuingStrategy, 'ByteLengthQueuingStrategy', { length: 1, brandCheckMethods: false });
applyWebIDLInterface(CountQueuingStrategy, 'CountQueuingStrategy', { length: 1, brandCheckMethods: false });
applyWebIDLInterface(TextEncoderStream, 'TextEncoderStream');
applyWebIDLInterface(TextDecoderStream, 'TextDecoderStream');
applyWebIDLInterface(CompressionStream, 'CompressionStream', { length: 1 });
applyWebIDLInterface(DecompressionStream, 'DecompressionStream', { length: 1 });


// Node.js stream <-> WebStreams interop symbols (used by stream.finished / isErrored / isReadable / isWritable / isDisturbed)
{
  const kIsClosedPromise = Symbol.for('nodejs.webstream.isClosedPromise');
  const kControllerErrorFunction = Symbol.for('nodejs.webstream.controllerErrorFunction');
  const kIsDestroyed = Symbol.for('nodejs.stream.destroyed');
  const kIsErrored = Symbol.for('nodejs.stream.errored');
  const kIsReadable = Symbol.for('nodejs.stream.readable');
  const kIsWritable = Symbol.for('nodejs.stream.writable');
  const kIsDisturbed = Symbol.for('nodejs.stream.disturbed');

  Object.defineProperties(ReadableStream.prototype, {
    [kIsClosedPromise]: {
      configurable: true,
      get() { return { promise: this._closedPromise }; },
    },
    [kControllerErrorFunction]: {
      configurable: true,
      get() { return (err) => this._error(err); },
    },
    [kIsErrored]: {
      configurable: true,
      get() { return this._state === 'errored'; },
    },
    [kIsReadable]: {
      configurable: true,
      get() { return this._state === 'readable'; },
    },
    [kIsDestroyed]: {
      configurable: true,
      get() { return this._state !== 'readable'; },
    },
    [kIsDisturbed]: {
      configurable: true,
      get() { return !!this._disturbed; },
    },
  });

  Object.defineProperties(WritableStream.prototype, {
    [kIsClosedPromise]: {
      configurable: true,
      get() { return { promise: this._closedPromise }; },
    },
    [kControllerErrorFunction]: {
      configurable: true,
      get() { return (err) => this._controller.error(err); },
    },
    [kIsErrored]: {
      configurable: true,
      get() { return this._state === 'errored'; },
    },
    [kIsWritable]: {
      configurable: true,
      get() { return this._state === 'writable'; },
    },
    [kIsDestroyed]: {
      configurable: true,
      get() { return this._state !== 'writable'; },
    },
  });
}

module.exports = {
  ReadableStream,
  WritableStream,
  TransformStream,
  ReadableStreamDefaultReader,
  ReadableStreamDefaultController,
  ReadableStreamBYOBReader,
  ReadableStreamBYOBRequest,
  ReadableByteStreamController,
  WritableStreamDefaultWriter,
  WritableStreamDefaultController,
  TransformStreamDefaultController,
  ByteLengthQueuingStrategy,
  CountQueuingStrategy,
  TextEncoderStream,
  TextDecoderStream,
  CompressionStream,
  DecompressionStream,
  kStream,
};
