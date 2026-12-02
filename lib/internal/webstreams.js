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

// ---------------------------------------------------------------------------
// Queuing strategies
// ---------------------------------------------------------------------------

class CountQueuingStrategy {
  constructor(options = {}) {
    if (options && options.highWaterMark !== undefined) {
      const hwm = options.highWaterMark;
      if (typeof hwm !== 'number' || Number.isNaN(hwm) || hwm < 0) {
        throw new RangeError('highWaterMark must be a non-negative number');
      }
    }
    this.highWaterMark = options && options.highWaterMark !== undefined
      ? options.highWaterMark : 1;
  }
  size() { return 1; }
}

class ByteLengthQueuingStrategy {
  constructor(options = {}) {
    if (options && options.highWaterMark !== undefined) {
      const hwm = options.highWaterMark;
      if (typeof hwm !== 'number' || Number.isNaN(hwm) || hwm < 0) {
        throw new RangeError('highWaterMark must be a non-negative number');
      }
    }
    this.highWaterMark = options && options.highWaterMark !== undefined
      ? options.highWaterMark : 1;
  }
  size(chunk) {
    if (chunk === null || chunk === undefined) return 0;
    return typeof chunk.byteLength === 'number' ? chunk.byteLength : 0;
  }
}

function strategyHWM(strategy, fallback) {
  if (strategy && typeof strategy.highWaterMark === 'number') {
    return strategy.highWaterMark;
  }
  return fallback;
}

function strategySize(strategy) {
  if (strategy && typeof strategy.size === 'function') {
    return (chunk) => Number(strategy.size(chunk)) || 0;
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
  get desiredByteLength() { return this._stream._desiredSize(); }
  get state() { return this._stream._state; }
  get closeRequested() { return this._stream._closeRequested; }
  get queue() { return this._stream._queue.slice(); }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `ReadableStreamDefaultController { state: '${this._stream._state}' }`;
  }

  enqueue(chunk) {
    const stream = this._stream;
    if (stream._state !== 'readable') {
      if (stream._state === 'closed') {
        throw new TypeError('The stream is closing/closed.');
      }
      return; // errored: enqueue is a no-op (spec)
    }
    if (stream._closeRequested) {
      throw new TypeError('The stream is closing.');
    }
    let size;
    try {
      size = stream._size(chunk);
    } catch (e) {
      stream._error(e);
      return;
    }
    stream._queue.push(chunk);
    stream._queueSize += size;
    stream._resolveReadForEnqueue();
    // Spec: pull if desiredSize > 0 or readers are pending.
    if (stream._readRequests.length > 0 || stream._desiredSize() > 0) stream._pullIfNeeded();
  }

  error(e) {
    this._stream._error(e);
  }

  close() {
    const stream = this._stream;
    if (stream._state !== 'readable' || stream._closeRequested) {
      throw new TypeError('The stream is not in a state that permits close');
    }
    stream._closeRequested = true;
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
    this._closedSettled = false;
    this._closedPromise = new Promise((res, rej) => {
      this._closedResolve = res;
      this._closedReject = rej;
    });
    this._closedPromise.catch(() => {});
    stream._closedPromise.then(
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
      const chunk = stream._queue.shift();
      stream._queueSize -= stream._size(chunk);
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
      stream._pullIfNeeded();
    });
  }

  cancel(reason) {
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
      this._closedPromise.catch(() => {});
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
    this._underlyingSource = underlyingSource || {};
    // Byte streams (spec: underlyingSource.type === 'bytes') enqueue
    // ArrayBufferView chunks and support BYOB readers.
    this._isByteStream = this._underlyingSource.type === 'bytes';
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
    this._closedPromise = new Promise((res, rej) => {
      this._closedFulfill = res;
      this._closedReject = rej;
    });

    const start = this._underlyingSource.start;
    if (typeof start === 'function') {
      let startResult;
      try {
        startResult = start.call(this._controller, this._controller);
      } catch (e) {
        this._error(e);
        return;
      }
      Promise.resolve(startResult).then(
        () => this._afterStart(),
        (e) => this._error(e));
      return;
    }
    Promise.resolve().then(() => this._afterStart());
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
    let size;
    try {
      size = this._size(chunk);
    } catch (e) {
      this._error(e);
      return;
    }
    this._queue.push(chunk);
    this._queueSize += size;
    this._resolveReadForEnqueue();
    if (this._readRequests.length > 0 || this._desiredSize() > 0) this._pullIfNeeded();
  }

  _pullIfNeeded() {
    const pull = this._underlyingSource.pull;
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
      result = pull.call(this._controller, this._controller);
    } catch (e) {
      this._pullPending = false;
      this._pullAgain = false;
      this._error(e);
      return;
    }
    if (result && typeof result.then === 'function') {
      result.then(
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
        Promise.resolve().then(() => this._pullIfNeeded());
      }
    }
  }

  _desiredSize() {
    if (this._state === 'closed' || this._state === 'errored') return null;
    return this._highWaterMark - this._queueSize;
  }

  _resolveReadForEnqueue() {
    while (this._readRequests.length > 0 && this._queue.length > 0) {
      const chunk = this._queue.shift();
      this._queueSize -= this._size(chunk);
      const req = this._readRequests.shift();
      req.resolve({ value: chunk, done: false });
    }
  }

  get locked() { return this._reader !== null; }

  getReader(options = undefined) {
    const mode = options && options.mode;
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
    this._closedFulfill();
  }

  _error(e) {
    if (this._state === 'closed' || this._state === 'errored') return;
    this._state = 'errored';
    this._storedError = e;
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
    this._closedReject(e);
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
        const toReject = this._pendingPullIntos.splice(0);
        if (this._controller && this._controller._invalidateBYOBRequest) {
          this._controller._invalidateBYOBRequest();
        }
        for (const desc of toReject) {
          if (desc.reject) desc.reject(err);
        }
      }
    }
    for (const req of reader._readRequests) {
      req.reject(new TypeError('Reader was released'));
    }
    reader._readRequests.length = 0;
  }

  cancel(reason) {
    if (this._reader) {
      return Promise.reject(new TypeError('stream is locked'));
    }
    return this._cancel(reason);
  }

  _cancel(reason) {
    if (this._state === 'closed') return Promise.resolve();
    if (this._state === 'errored') return Promise.reject(this._storedError);
    let cancel;
    let cancelGetErr = null;
    let hasCancelGetErr = false;
    try {
      cancel = this._underlyingSource.cancel;
    } catch (e) {
      cancelGetErr = e;
      hasCancelGetErr = true;
    }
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
        const r = cancel.call(this._underlyingSource, reason);
        if (r && typeof r.then === 'function') result = r.then(() => undefined);
      } catch (e) {
        result = Promise.reject(e);
      }
    }
    this._closedFulfill();
    return result;
  }

  // ---- composition --------------------------------------------------------

  pipeThrough(transform, options = undefined) {
    if (!transform || !transform.writable || !transform.readable) {
      throw new TypeError('pipeThrough requires a { writable, readable } transform');
    }
    const readable = transform.readable;
    const writable = transform.writable;
    const signal = options && options.signal;

    const promise = this.pipeTo(writable, {
      preventClose: options && options.preventClose,
      preventAbort: true, // spec: pipeThrough never aborts the transform
      preventCancel: options && options.preventCancel,
      signal,
    });
    // Node's pipeThrough: pipeline rejections surface on `readable`.
    promise.catch((e) => {
      if (readable._state === 'readable') readable._error(e);
    });
    // Source -> transform.writable errors propagate to the readable side.
    return readable;
  }

  pipeTo(destination, options = undefined) {
    const preventClose = !!(options && options.preventClose);
    const preventAbort = !!(options && options.preventAbort);
    const preventCancel = !!(options && options.preventCancel);
    const signal = options && options.signal;

    if (!(destination instanceof WritableStream)) {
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

    let fulfillPipeline, rejectPipeline;
    const pipeline = new Promise((resolve, reject) => {
      fulfillPipeline = () => {
        source._detachReader(reader);
        destination._detachWriter(writer);
        resolve();
      };
      rejectPipeline = (err) => {
        source._detachReader(reader);
        destination._detachWriter(writer);
        reject(err);
      };
    });

    const shutdown = (err, { abortDest, cancelSource, closeDest = false, isError = true }) => {
      if (done) return;
      done = true;
      const jobs = [];
      if (abortDest && (destination._state === 'writable' || destination._state === 'erroring')) {
        jobs.push(writer.abort(err));
      }
      if (cancelSource && source._state === 'readable') {
        jobs.push(reader.cancel(err));
      }
      if (closeDest && !abortDest && destination._state === 'writable' && !destination._closeRequested) {
        jobs.push(writer.close());
      }
      Promise.all(jobs).then(() => {
        if (isError) rejectPipeline(err);
        else fulfillPipeline();
      }, (jobErr) => {
        rejectPipeline(jobErr);
      });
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

    // Watch destination closing/erroring backward propagation.
    if (destination._state === 'closed' || destination._closeRequested) {
      shutdown(new TypeError('Cannot pipe to a closing/closed WritableStream'), {
        abortDest: false,
        cancelSource: !preventCancel,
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
    writer.closed.then(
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
      reader.read().then(
        (result) => {
          if (done) return;
          if (result.done) {
            shutdown(undefined, {
              abortDest: false,
              cancelSource: false,
              closeDest: !preventClose,
              isError: false,
            });
            return;
          }
          writer.write(result.value).then(
            () => processReads(),
            (e) => {
              if (done) return;
              shutdown(e, {
                abortDest: false,
                cancelSource: !preventCancel,
              });
            });
        },
        (e) => {
          if (done) return;
          shutdown(e, {
            abortDest: !preventAbort,
            cancelSource: false,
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
    const reader = new ReadableStreamDefaultReader(source);
    let reading = false;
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
    cancelPromise.catch(() => {});

    const branches = [];

    function makeBranch(index) {
      const branch = new ReadableStream({
        pull(controller) {
          pump();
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
            reader.cancel([reason1, reason2]).then(resolveCancelPromise, rejectCancelPromise);
          }
          return cancelPromise;
        },
      });
      branches[index] = branch;
      return branch;
    }

    reader.closed.catch((e) => {
      if (!canceled1 && branches[0]) branches[0]._error(e);
      if (!canceled2 && branches[1]) branches[1]._error(e);
      if (!canceled1 || !canceled2) resolveCancelPromise(undefined);
    });

    function pump() {
      if (reading) return;
      if (isDone()) return;
      // Only read when at least one branch wants data (spec shouldPull).
      const b1 = branches[0];
      const b2 = branches[1];
      const wants =
        (!canceled1 && b1 && b1._desiredSize() > 0) ||
        (!canceled2 && b2 && b2._desiredSize() > 0);
      if (!wants && !reading) return;
      reading = true;
      reader.read().then(
        (result) => {
          reading = false;
          if (done()) return;
          if (result.done) {
            if (!canceled1) b1._finishClose();
            if (!canceled2) b2._finishClose();
            if (!canceled1 || !canceled2) resolveCancelPromise(undefined);
            return;
          }
          if (!canceled1) b1._enqueue(result.value);
          if (!canceled2) b2._enqueue(result.value);
          pump();
        },
        (e) => {
          reading = false;
          if (done()) return;
          if (!canceled1) b1._error(e);
          if (!canceled2) b2._error(e);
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
    const reader = this.getReader();
    let isFinished = false;
    let ongoingPromise = null;

    const getNextSteps = () => {
      if (isFinished) {
        return Promise.resolve({ value: undefined, done: true });
      }
      if (signal && signal.aborted) {
        isFinished = true;
        reader.releaseLock();
        return Promise.reject(signal.reason);
      }
      return reader.read().then(
        (result) => {
          if (result.done) {
            isFinished = true;
            reader.releaseLock();
            return { value: undefined, done: true };
          }
          return { value: result.value, done: false };
        },
        (e) => {
          isFinished = true;
          reader.releaseLock();
          throw e;
        });
    };

    const returnSteps = (value) => {
      if (isFinished) {
        return Promise.resolve({ value, done: true });
      }
      isFinished = true;
      if (!preventCancel) {
        const cancelPromise = reader.cancel(value);
        reader.releaseLock();
        return cancelPromise.then(() => ({ value, done: true }));
      }
      reader.releaseLock();
      return Promise.resolve({ value, done: true });
    };

    return {
      next() {
        const nextPromise = ongoingPromise
          ? ongoingPromise.then(getNextSteps, getNextSteps)
          : getNextSteps();
        ongoingPromise = nextPromise.then(() => {}, () => {});
        return nextPromise;
      },
      return(value) {
        const retPromise = ongoingPromise
          ? ongoingPromise.then(() => returnSteps(value), () => returnSteps(value))
          : returnSteps(value);
        ongoingPromise = retPromise.then(() => {}, () => {});
        return retPromise;
      },
      throw(e) {
        return this.return(e).then(() => { throw e; });
      },
      [Symbol.asyncIterator]() { return this; },
    };
  }

  [Symbol.asyncIterator](options = undefined) {
    return this.values(options);
  }

  static from(source, options = undefined) {
    if (source == null) {
      throw new TypeError('ReadableStream.from requires an iterable');
    }
    if (source instanceof ReadableStream) return source;
    if (source[Symbol.asyncIterator]) {
      const iterator = source[Symbol.asyncIterator]();
      return new ReadableStream({
        pull(controller) {
          return iterator.next().then(({ value, done }) => {
            if (done) controller.close();
            else controller.enqueue(value);
          });
        },
        cancel(reason) {
          if (typeof iterator.return === 'function') return iterator.return(reason);
        },
      }, options);
    }
    if (source[Symbol.iterator]) {
      const iterator = source[Symbol.iterator]();
      return new ReadableStream({
        pull(controller) {
          const { value, done } = iterator.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel() {
          if (typeof iterator.return === 'function') iterator.return();
        },
      }, options);
    }
    throw new TypeError('ReadableStream.from: value is not iterable');
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `ReadableStream { state: '${this._state}', locked: ${this.locked} }`;
  }
}

// ---------------------------------------------------------------------------
// WritableStream
// ---------------------------------------------------------------------------

class WritableStreamDefaultController {
  constructor(stream) {
    if (stream === undefined) {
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
  error(e) {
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
    this._closedPromise.catch(() => {});
    stream._closedPromise.then(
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

  write(chunk) {
    const stream = this._stream;
    if (!stream) return Promise.reject(new TypeError('Writer is disconnected'));
    return stream._write(chunk);
  }
  close() {
    const stream = this._stream;
    if (!stream) return Promise.reject(new TypeError('Writer is disconnected'));
    return stream._closeWriter();
  }
  abort(reason) {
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
    if (!this._closedSettled) {
      this._closedSettled = true;
      this._closedReject(err);
    } else {
      this._closedPromise = Promise.reject(err);
      this._closedPromise.catch(() => {});
    }
    this._readyPromise = Promise.reject(err);
    this._readyPromise.catch(() => {});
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
    this._controller = new WritableStreamDefaultController(this);

    const start = this._underlyingSink.start;
    let startResult;
    if (typeof start === 'function') {
      try {
        startResult = start.call(this._controller, this._controller);
      } catch (e) {
        this._startErroring(e);
        return;
      }
    }
    this._starting = false;
    if (startResult && typeof startResult.then === 'function') {
      this._updateBackpressure();
      this._startPromise = startResult.then(
        () => {
          this._started = true;
          this._processQueue();
        },
        (e) => {
          this._started = true;
          this._startErroring(e);
        });
    } else {
      this._started = true;
      this._updateBackpressure();
      this._processQueue();
    }
  }

  get locked() { return this._writer !== null; }

  _desiredSize() {
    if (this._state !== 'writable') return null;
    return this._highWaterMark - this._queueSize;
  }

  _makeReadyPromise() {
    return this._ready();
  }

  _ready() {
    if (this._state === 'errored' || this._state === 'erroring') {
      return Promise.reject(this._storedError);
    }
    if (!this._backpressure || this._closeRequested) return Promise.resolve();
    if (!this._readyPromise) {
      this._readyPromise = new Promise((res, rej) => {
        this._readyResolve = res;
        this._readyReject = rej;
      });
      this._readyPromise.catch(() => {});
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
      this._readyPromise = null;
      reject(e);
    }
  }

  _updateBackpressure() {
    const desired = this._desiredSize();
    this._setBackpressure(!(desired !== null && desired > 0));
  }

  _write(chunk) {
    if (this._state === 'erroring') return Promise.reject(this._storedError);
    if (this._state === 'errored') return Promise.reject(this._storedError);
    if (this._state === 'closed') {
      return Promise.reject(new TypeError('The stream is closed.'));
    }
    if (this._closeRequested) {
      return Promise.reject(
        new TypeError('The writable stream is closing (end() was called).'));
    }
    let size;
    try {
      size = this._size(chunk);
    } catch (e) {
      this._startErroring(e);
      return Promise.reject(e);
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
      const write = this._underlyingSink.write;
      const settle = (hasErr, err) => {
        const wasCurrent = this._inFlight === entry;
        if (wasCurrent) {
          this._inFlight = null;
          this._queueSize -= entry.size;
          this._updateBackpressure();
        }
        if (hasErr) {
          entry.reject(err);
          this._startErroring(err);
        } else {
          entry.resolve();
        }
        this._processQueue();
      };
      if (typeof write === 'function') {
        let result;
        try {
          result = write.call(this._controller, entry.chunk, this._controller);
        } catch (e) {
          settle(true, e);
          return;
        }
        if (result && typeof result.then === 'function') {
          result.then(() => settle(false, undefined), (e) => settle(true, e));
        } else {
          settle(false, undefined);
        }
      } else {
        settle(false, undefined);
      }
      return;
    }

    // Queue empty: honour a pending close.
    if (this._closeRequested && this._closeRequest && !this._closing) {
      this._closing = true;
      const closeReq = this._closeRequest;
      const close = this._underlyingSink.close;
      let result = Promise.resolve();
      if (typeof close === 'function') {
        try {
          const r = close.call(this._controller, this._controller);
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
      result.then(
        () => {
          this._closing = false;
          this._state = 'closed';
          if (!this._closedFulfilled) {
            this._closedFulfilled = true;
            this._closedFulfill();
          }
          if (this._pendingAbortRequest) {
            const abortReq = this._pendingAbortRequest;
            this._pendingAbortRequest = null;
            abortReq.resolve();
          }
          closeReq.resolve();
          this._closeRequest = null;
        },
        (e) => {
          this._closing = false;
          this._closeRequest = null;
          this._startErroring(e);
          this._finishErroring();
          closeReq.reject(e);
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
    if (this._inFlight || this._closing || this._queue.length > 0) return;
    this._state = 'errored';
    this._rejectReady(this._storedError);
    const finalize = () => {
      if (!this._closedFulfilled) {
        this._closedFulfilled = true;
        this._closedReject(this._storedError);
      }
      if (this._closeRequest) {
        this._closeRequest.reject(this._storedError);
        this._closeRequest = null;
      }
    };
    if (this._pendingAbortRequest) {
      const req = this._pendingAbortRequest;
      this._pendingAbortRequest = null;
      let result = Promise.resolve();
      try {
        const abort = this._underlyingSink.abort;
        if (typeof abort === 'function') {
          const r = abort.call(this._controller, req.reason);
          if (r && typeof r.then === 'function') result = r;
        }
      } catch (e) {
        result = Promise.reject(e);
      }
      result.then(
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
    this._failAllQueued(e);
    if (this._inFlight || this._closing) {
      return;
    }
    this._finishErroring();
  }

  get _abortSignal() {
    return this._abortController.signal;
  }

  get signal() { return this._abortController.signal; }

  _closeWriter() {
    if (this._state === 'closed') return Promise.resolve();
    if (this._state === 'errored' || this._state === 'erroring') return Promise.reject(this._storedError);
    if (this._closeRequest) return this._closeRequestPromise;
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
    if (this._state === 'closed' || this._state === 'errored') {
      return Promise.resolve();
    }
    if (this._pendingAbortRequest) return this._pendingAbortRequest.promise;
    if (!this._abortController.signal.aborted) {
      this._abortController.abort(reason);
    }
    if (this._state === 'closed' || this._state === 'errored') {
      return Promise.resolve();
    }
    if (this._pendingAbortRequest) return this._pendingAbortRequest.promise;
    const p = new Promise((res, rej) => {
      this._pendingAbortRequest = { resolve: res, reject: rej, reason, promise: null };
    });
    this._pendingAbortRequest.promise = p;

    if (this._state === 'writable') {
      this._storedError = reason;
      this._state = 'erroring';
      this._failAllQueued(reason);
    }
    if (!this._inFlight && !this._closing) {
      this._finishErroring();
    }
    return p;
  }

  _detachWriter(writer) {
    if (this._writer === writer) this._writer = null;
  }

  getWriter() {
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
  enqueue(chunk) {
    this._ts._readable._enqueue(chunk);
    if (this._ts._readable._desiredSize() <= 0) {
      this._ts._readablePulled = false;
    }
  }
  error(e) {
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
    const start = transformer && transformer.start;
    const transform = transformer && transformer.transform;
    const flush = transformer && transformer.flush;
    const cancel = transformer && transformer.cancel;
    const ts = this;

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
      cancel(reason) {
        let cancelResult = Promise.resolve();
        if (typeof cancel === 'function') {
          try {
            const r = cancel.call(transformer, reason);
            if (r && typeof r.then === 'function') cancelResult = r;
          } catch (e) {
            ts._errorBoth(e);
            return Promise.reject(e);
          }
        }
        return cancelResult.then(
          () => {
            ts._unblockWrite(reason);
            ts._writable._startErroring(reason);
          },
          (e) => {
            ts._errorBoth(e);
            throw e;
          });
      },
    }, readableStrategy === undefined ? { highWaterMark: 0 } : readableStrategy);

    this._readablePulled = this._readable._desiredSize() > 0;

    const controller = new TransformStreamDefaultController(this);
    this._controller = controller;

    this._writable = new WritableStream({
      start() { return startPromise; },
      write(chunk) {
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
        if (typeof flush === 'function') {
          let r;
          try {
            r = flush.call(transformer, controller);
          } catch (e) {
            ts._errorBoth(e);
            throw e;
          }
          if (r && typeof r.then === 'function') {
            return r.then(
              () => ts._finishTransformClose(),
              (e) => {
                ts._errorBoth(e);
                throw e;
              });
          }
        }
        ts._finishTransformClose();
      },
      abort(reason) {
        ts._unblockWrite(reason);
        if (typeof cancel === 'function') {
          let r;
          try {
            r = cancel.call(transformer, reason);
          } catch (e) {
            ts._readable._error(e);
            throw e;
          }
          if (r && typeof r.then === 'function') {
            return r.then(
              () => { ts._readable._error(reason); },
              (e) => { ts._readable._error(e); throw e; });
          }
        }
        ts._readable._error(reason);
      },
    }, writableStrategy);

    if (typeof start === 'function') {
      const startResult = start.call(transformer, controller);
      Promise.resolve(startResult).then(startPromiseResolve, (e) => {
        startPromiseReject(e);
        ts._errorBoth(e);
      });
    } else {
      startPromiseResolve(undefined);
    }

    function transformChunk(chunk) {
      if (typeof transform !== 'function') {
        ts._readable._enqueue(chunk);
        if (ts._readable._desiredSize() <= 0) {
          ts._readablePulled = false;
        }
        return;
      }
      let result;
      try {
        result = transform.call(transformer, chunk, controller);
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
  get queue() { return this._stream._queue.slice(); }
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
    if (isDetachedBuffer(chunk.buffer)) {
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
      if (isDetachedBuffer(first.buffer)) {
        throw new TypeError('The BYOB request buffer is detached.');
      }
      this._invalidateBYOBRequest();
      if (first.readerType === 'default') {
        // Drop auto-allocated descriptor and deliver directly to default reader
        stream._pendingPullIntos.shift();
        if (stream._readRequests.length > 0) {
          const req = stream._readRequests.shift();
          req.resolve({ value: bytes, done: false });
        } else {
          stream._queue.push(bytes);
          stream._queueSize += bytes.byteLength;
        }
      } else {
        // Fill pending BYOB descriptor(s)
        let srcOffset = 0;
        while (srcOffset < bytes.byteLength && stream._pendingPullIntos.length > 0) {
          const desc = stream._pendingPullIntos[0];
          const avail = desc.byteLength - desc.bytesFilled;
          const copyLen = Math.min(avail, bytes.byteLength - srcOffset);
          new Uint8Array(desc.buffer, desc.byteOffset + desc.bytesFilled, copyLen)
            .set(bytes.subarray(srcOffset, srcOffset + copyLen));
          desc.bytesFilled += copyLen;
          srcOffset += copyLen;
          if (desc.bytesFilled >= desc.minimumFill) {
            stream._pendingPullIntos.shift();
            const rem = desc.bytesFilled % desc.elementSize;
            const end = desc.bytesFilled - rem;
            if (rem > 0) {
              const remBuf = new ArrayBuffer(rem);
              new Uint8Array(remBuf).set(new Uint8Array(desc.buffer, desc.byteOffset + end, rem));
              stream._queue.push(new Uint8Array(remBuf));
              stream._queueSize += rem;
            }
            const outView = new desc.viewConstructor(desc.buffer, desc.byteOffset, end / desc.elementSize);
            desc.resolve({ value: outView, done: false });
          }
        }
        if (srcOffset < bytes.byteLength) {
          const leftover = bytes.subarray(srcOffset);
          stream._queue.push(leftover);
          stream._queueSize += leftover.byteLength;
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
      stream._pendingPullIntos.shift();
      if (first.readerType === 'byob' && first.resolve) {
        const view = new first.viewConstructor(first.buffer, first.byteOffset, 0);
        first.resolve({ value: view, done: true });
      }
      return;
    }
    if (bytesWritten === 0) {
      throw new TypeError('bytesWritten must be greater than 0 when stream is readable');
    }
    if (first.bytesFilled + bytesWritten > first.byteLength) {
      throw new RangeError('bytesWritten exceeds view byteLength');
    }
    first.bytesFilled += bytesWritten;
    this._commitPullIntoIfReady(first);
    stream._pullIfNeeded();
  }

  _respondWithNewView(view) {
    const stream = this._stream;
    const first = stream._pendingPullIntos[0];
    if (!first) throw new TypeError('No pending BYOB request');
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
      stream._pendingPullIntos.shift();
      if (first.readerType === 'byob' && first.resolve) {
        const outView = new first.viewConstructor(first.buffer, first.byteOffset, 0);
        first.resolve({ value: outView, done: true });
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
    if (first.readerType === 'default') {
      stream._pendingPullIntos.shift();
      const out = new Uint8Array(first.buffer, first.byteOffset, first.bytesFilled);
      if (stream._readRequests.length > 0) {
        const req = stream._readRequests.shift();
        req.resolve({ value: out, done: false });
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
    if (rem > 0) {
      const remBuf = new ArrayBuffer(rem);
      new Uint8Array(remBuf).set(new Uint8Array(first.buffer, first.byteOffset + end, rem));
      stream._queue.push(new Uint8Array(remBuf));
      stream._queueSize += rem;
    }
    const outView = new first.viewConstructor(first.buffer, first.byteOffset, end / first.elementSize);
    first.resolve({ value: outView, done: false });
  }

  error(e) {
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
    this._closedSettled = false;
    this._closedPromise = new Promise((res, rej) => {
      this._closedResolve = res;
      this._closedReject = rej;
    });
    this._closedPromise.catch(() => {});
    stream._closedPromise.then(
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
    if (isDetachedBuffer(view.buffer)) {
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
          return Promise.reject(new RangeError('options.min must be a positive integer'));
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
    const buffer = transferBuffer(view.buffer);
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

  cancel(reason) {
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
      this._closedPromise.catch(() => {});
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
    if (isDetachedBuffer(view.buffer)) {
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
