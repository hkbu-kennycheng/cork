'use strict';

// Cork stream module — Node-compatible streams (streams/legacy + modern).
// Implements the Node stream core: Readable, Writable, Duplex, Transform,
// PassThrough, Stream, and the promise helpers (re-exported from
// stream/promises). This is a faithful (simplified) port of Node's
// lib/internal/streams core: state machines, highWaterMark, backpressure,
// objectMode, encoding, and pipe().

const { EventEmitter } = require('events');
const { Buffer } = require('buffer');
const { StringDecoder } = require('string_decoder');
const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_STREAM_ALREADY_FINISHED, ERR_STREAM_DESTROYED,
           ERR_STREAM_PUSH_AFTER_EOF, ERR_STREAM_WRITE_AFTER_END },
} = require('internal/errors');
const { validateFunction } = require('internal/validators');

// Marked by pipe(): its own 'data' subscription is implicit and does not
// force flowing mode via the on() override (pipe sets flowing itself).
const kAutoResume = Symbol('kAutoResume');

// ---------------------------------------------------------------------------
// Stream base (EventEmitter with 'close' semantics)
// ---------------------------------------------------------------------------

// Node's legacy Stream (lib/internal/streams/legacy.js): a function
// constructor so that user code (and Node's own tests) can call it via
// `Stream.call(this)` on a plain object. Node's legacy Stream.prototype.pipe
// is a pure-EventEmitter implementation; the modern Readable.prototype.pipe
// defined below overrides it for class-based streams.
function Stream(opts) {
  EventEmitter.call(this, opts);
}
Object.setPrototypeOf(Stream.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Stream, EventEmitter);
Object.defineProperty(Stream.prototype, 'constructor', {
  value: Stream,
  writable: true,
  enumerable: false,
  configurable: true,
});
Stream.prototype.destroy = function () {
  if (this.destroyed) return this;
  this.destroyed = true;
  this.emit('close');
  return this;
};
Stream.prototype.destroyed = false;
Stream.isPaused = function (stream) {
  return stream.readableLength > 0 && !stream.isPaused;
};

// Node's legacy Stream.prototype.pipe (lib/internal/streams/legacy.js).
// Used by test-event-emitter-prepend.js which pipes a bare Stream-based
// Readable into a bare Stream-based Writable.
Stream.prototype.pipe = function (dest, options) {
  const source = this;

  function ondata(chunk) {
    if (dest.writable && dest.write(chunk) === false && source.pause) {
      source.pause();
    }
  }

  source.on('data', ondata);

  function ondrain() {
    if (source.readable && source.resume) {
      source.resume();
    }
  }

  dest.on('drain', ondrain);

  // If the 'end' option is not supplied, dest.end() will be called when
  // source gets the 'end' or 'close' events. Only dest.end() once.
  if (!dest._isStdio && (!options || options.end !== false)) {
    source.on('end', onend);
    source.on('close', onclose);
  }

  let didOnEnd = false;
  function onend() {
    if (didOnEnd) return;
    didOnEnd = true;
    dest.end();
  }

  function onclose() {
    if (didOnEnd) return;
    didOnEnd = true;
    if (typeof dest.destroy === 'function') dest.destroy();
  }

  // Don't leave dangling pipes when there are errors.
  function onerror(er) {
    cleanup();
    if (EventEmitter.listenerCount(this, 'error') === 0) {
      this.emit('error', er);
    }
  }

  prependListener(source, 'error', onerror);
  prependListener(dest, 'error', onerror);

  // Remove all the event listeners that were added.
  function cleanup() {
    source.removeListener('data', ondata);
    dest.removeListener('drain', ondrain);

    source.removeListener('end', onend);
    source.removeListener('close', onclose);

    source.removeListener('error', onerror);
    dest.removeListener('error', onerror);

    source.removeListener('end', cleanup);
    source.removeListener('close', cleanup);

    dest.removeListener('close', cleanup);
  }

  source.on('end', cleanup);
  source.on('close', cleanup);

  dest.on('close', cleanup);
  dest.emit('pipe', source);

  // Allow for unix-like usage: A.pipe(B).pipe(C)
  return dest;
};

// Node's prependListener fallback for objects without prependListener (legacy
// streams code path).
function prependListener(emitter, event, fn) {
  if (typeof emitter.prependListener === 'function')
    return emitter.prependListener(event, fn);

  if (!emitter._events || !emitter._events[event]) emitter.on(event, fn);
  else if (Array.isArray(emitter._events[event]))
    emitter._events[event].unshift(fn);
  else emitter._events[event] = [fn, emitter._events[event]];
}

// ---------------------------------------------------------------------------
// Writable
// ---------------------------------------------------------------------------

class Writable extends Stream {
  constructor(options = {}) {
    super();
    this._writableState = new WritableState(options, this);
    this.writable = true;
    this.needDrain = false;
    this.writableHighWaterMark = this._writableState.highWaterMark;
    this.writableLength = 0;
    this.writableEnded = false;
    this.writableFinished = false;
    this.destroyed = false;
  }

  write(chunk, encoding, callback) {
    return writeOrBuffer(this, this._writableState, chunk, encoding, callback);
  }

  end(chunk, encoding, callback) {
    if (typeof chunk === 'function') { callback = chunk; chunk = null; encoding = null; }
    if (typeof encoding === 'function') { callback = encoding; encoding = null; }
    const state = this._writableState;
    if (typeof chunk !== 'undefined' && chunk !== null) {
      this.write(chunk, encoding);
    }
    state.ending = true;
    // Node marks the stream non-writable as soon as end() is called; tests
    // (test-net-pingpong) assert socket.writable === false right after end().
    this.writable = false;
    if (callback) this.once('finish', callback);
    finishMaybe(this, state);
    return this;
  }

  destroy(err, callback) {
    if (typeof err === 'function') { callback = err; err = null; }
    if (this.destroyed) {
      if (typeof callback === 'function') callback();
      return this;
    }
    // Node's destroy() marks the stream closed on both sides before emitting
    // 'close' (readable/writable=false, *Ended=true). Tests such as
    // test-net-pingpong assert these flags inside 'close' handlers; without
    // them the assertion throws and teardown callbacks (e.g. server.close)
    // never run, hanging the loop.
    this.destroyed = true;
    this.readable = false;
    this.writable = false;
    if (this._readableState) { this._readableState.ended = true; this._readableState.destroyed = true; this.readableEnded = true; }
    if (this._writableState) { this._writableState.ending = true; this._writableState.ended = true; this._writableState.closed = true; this._writableState.destroyed = true; this.writableEnded = true; }
    if (typeof callback === 'function') this.once('close', callback);
    if (this._destroy) {
      this._destroy(err, (e) => {
        if (e) this.emit('error', e);
        this.emit('close');
      });
    } else {
      this.emit('close');
    }
    return this;
  }

  cork() {
    this._writableState.corked++;
  }

  // Node: uncork decrements the cork counter and, once unblocked, flushes the
  // buffered writes. doWrite's completion path (afterWrite) pops subsequent
  // buffered entries, so kicking the first one is enough to drain the queue.
  // Tests such as test-net-sync-cork rely on every corked write's callback
  // firing on uncork.
  uncork() {
    const state = this._writableState;
    if (state.corked > 0) state.corked--;
    if (state.corked === 0 && !state.writing && !state.destroyed &&
        state.buffer.length > 0) {
      const item = state.buffer.shift();
      state.writing = true;
      doWrite(this, state, false, item.chunk, item.encoding, item.callback);
    }
  }
  setDefaultEncoding() { return this; }

  static get [Symbol.for('nodejs.util.inspect.custom')]() {
    return 'Writable';
  }
}

function WritableState(options, stream) {
  options = options || {};
  // Node parity: Duplex options carry writableObjectMode/readableObjectMode;
  // each side's state honors its own flag (or the shared objectMode).
  this.objectMode = !!(options.objectMode || options.writableObjectMode);
  this.decodeStrings = options.decodeStrings !== false;
  this.highWaterMark = options.highWaterMark ?? (this.objectMode ? 16 : 16384);
  this.length = 0;
  this.ending = false;
  this.ended = false;
  this.needDrain = false;
  this.writing = false;
  this.corked = 0;
  this.writecb = null;
  this.writechunk = null;
  this.writeencoding = null;
  this.buffer = [];
  this.finalCalled = false;
  this.prefinished = false;
  this.finished = false;
  this.autoDestroy = options.autoDestroy !== false;
  this.destroyed = false;
  this.closed = false;
}

// Node's invalid-arg-type "Received ..." suffix for write() chunk validation
// (test-net-write-arguments): primitives render as "type <t> (<value>)",
// objects as "an instance of <Ctor>", undefined as "Received undefined".
function writeChunkReceived(chunk) {
  if (chunk === undefined) return 'Received undefined';
  if (chunk === null) return 'Received null';
  const t = typeof chunk;
  if (t === 'function') return 'Received function';
  if (t === 'object') {
    const name = (chunk.constructor && chunk.constructor.name) || 'Object';
    return `Received an instance of ${name}`;
  }
  return `Received type ${t} (${chunk})`;
}

function writeOrBuffer(stream, state, chunk, encoding, callback) {
  if (typeof encoding === 'function') { callback = encoding; encoding = null; }
  if (typeof callback !== 'function') callback = noop;

  // Node's Writable.write checks state.destroyed BEFORE state.ending —
  // destroy() sets ending=true, so a destroyed stream must report
  // ERR_STREAM_DESTROYED, not ERR_STREAM_WRITE_AFTER_END
  // (test-net-socket-destroy-send / test-net-socket-reset-send).
  if (state.destroyed) {
    callback(new ERR_STREAM_DESTROYED('write'));
    return false;
  }
  if (state.ending) {
    // Node's writeAfterEnd: process.nextTick(cb, new
    // ERR_STREAM_WRITE_AFTER_END()) then stream.destroy(null). The callback
    // is invoked ASYNCHRONOUSLY — a caller-supplied callback that throws
    // (e.g. common.expectsError in test-net-write-after-end-nt) must not
    // propagate into the write() caller's frame.
    const err = new ERR_STREAM_WRITE_AFTER_END();
    process.nextTick(() => callback(err));
    stream.destroy();
    return false;
  }

  let len;
  if (state.objectMode) {
    len = 1;
  } else {
    // Node parity (writable.js writeOrBuffer): null throws ERR_STREAM_NULL_VALUES
    // synchronously; any other non-string/binary chunk throws
    // ERR_INVALID_ARG_TYPE synchronously (test-net-write-arguments). Strings
    // are decoded to Buffers when decodeStrings is set.
    if (chunk === null) {
      const err = new TypeError('May not write null values to stream');
      err.code = 'ERR_STREAM_NULL_VALUES';
      throw err;
    }
    if (typeof chunk === 'string') {
      encoding = encoding || 'utf8';
      if (state.decodeStrings) {
        chunk = Buffer.from(chunk, encoding);
        encoding = 'buffer';
      }
    }
    if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array) &&
        !(chunk instanceof DataView)) {
      const err = new TypeError(
        'The "chunk" argument must be of type string or an instance of ' +
        `Buffer, TypedArray, or DataView. ${writeChunkReceived(chunk)}`);
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    len = chunk.length !== undefined ? chunk.length : chunk.byteLength;
  }

  const needMore = !state.ending && state.length + len > state.highWaterMark;
  state.length += len;

  let ret = !needMore;
  if (needMore) {
    state.needDrain = true;
  }

  if (state.writing || state.corked) {
    state.buffer.push({ chunk, encoding, callback });
    state.writecb = callback;
  } else {
    state.writing = true;
    doWrite(stream, state, false, chunk, encoding, callback);
  }

  if (needMore) ret = false;
  return ret;
}

function doWrite(stream, state, writev, chunk, encoding, callback) {
  state.writecb = callback;
  state.writechunk = chunk;
  state.writeencoding = encoding;
  stream._write(chunk, encoding, (err) => {
    state.writing = false;
    state.writecb = null;
    state.length -= chunk.length;
    if (err) {
      stream.destroy(err);
      callback(err);
      return;
    }
    callback();
    afterWrite(stream, state, 1, callback);
  });
}

function afterWrite(stream, state, n, callback) {
  if (state.length === 0 && state.needDrain) {
    state.needDrain = false;
    stream.emit('drain');
  }
  if (state.ending) {
    finishMaybe(stream, state);
  }
  const buffered = state.buffer;
  if (buffered.length > 0 && !state.writing && !state.corked) {
    const next = buffered.shift();
    doWrite(stream, state, false, next.chunk, next.encoding, next.callback);
  }
}

function finishMaybe(stream, state) {
  if (state.length > 0 || state.buffer.length > 0) return;
  if (state.ending && !state.ended) {
    state.ended = true;
    stream.writableEnded = true;
    stream.emit('prefinish');
  }
  if (stream._final) {
    stream._final((err) => {
      if (err) { stream.destroy(err); return; }
      finish(stream, state);
    });
  } else {
    finish(stream, state);
  }
}

function finish(stream, state) {
  if (state.ended && !state.finished) {
    state.finished = true;
    stream.writableFinished = true;
    stream.emit('finish');
    // Node Duplex semantics: completing the writable side must NOT destroy
    // the stream while the readable side is still open (allowHalfOpen and
    // half-close flows rely on receiving the peer's tail data after end() —
    // e.g. test-net-socket-byteswritten: the server end()s in its connection
    // handler, then the client's request data arrives and must be pushed).
    // Sockets reach 'close' via net.js type-7 shutdown → destroy, not here.
    // push(null) here races the peer's EOF and throws ERR_STREAM_PUSH_AFTER_EOF.
    const readableOpen = stream._readableState && !stream._readableState.ended;
    if (state.autoDestroy && !readableOpen) stream.destroy();
  }
}

function noop() {}

// ---------------------------------------------------------------------------
// Readable
// ---------------------------------------------------------------------------

class Readable extends Stream {
  constructor(options = {}) {
    super();
    this._readableState = new ReadableState(options, this);
    this.readable = true;
    this.readableHighWaterMark = this._readableState.highWaterMark;
    this.readableLength = 0;
    this.readableEnded = false;
    this.destroyed = false;
  }

  read(n) {
    return read(this, this._readableState, n);
  }

  push(chunk, encoding) {
    return push_(this, this._readableState, chunk, encoding);
  }

  unshift(chunk, encoding) {
    if (typeof chunk === 'string') chunk = Buffer.from(chunk, encoding ?? 'utf8');
    const state = this._readableState;
    state.buffer.unshift(chunk);
    state.length += chunk.length;
  }

  setEncoding(enc) {
    this._readableState.encoding = enc;
    return this;
  }

  resume() {
    const state = this._readableState;
    if (state.ended) {
      state.flowing = true;
      this._flow();
      return this;
    }
    state.flowing = true;
    this._flow();
    return this;
  }

  pause() {
    this._readableState.flowing = false;
    return this;
  }

  pipe(dest, options = {}) {
    const state = this._readableState;
    dest.on('drain', ondrain);
    state.flowing = true;
    state.pipeActive = true;

    function ondata(chunk) {
      const ret = dest.write(chunk);
      if (ret === false) {
        state.flowing = false;
        dest.once('drain', ondrain);
      }
    }
    function ondrain() {
      if (state.flowing) {
        const chunk = this.read();
        if (chunk !== null) ondata.call(this, chunk);
      }
    }
    function onend() {
      if (options.end !== false) dest.end();
    }
    function onerror(er) {
      cleanup();
      if (dest.listenerCount('error') === 0) dest.destroy(er);
    }
    function cleanup() {
      this.removeListener('data', ondata);
      this.removeListener('end', onend);
      this.removeListener('error', onerror);
      dest.removeListener('drain', ondrain);
    }

    ondata[kAutoResume] = true;
    this.on('data', ondata);
    this.on('end', onend);
    this.on('error', onerror);
    dest.on('close', cleanup);
    // Kick the flow.
    this._flow();
    return dest;
  }

  unpipe(dest) {
    this.removeListener('data', (chunk) => dest.write(chunk));
    return this;
  }

  _read() {
    // Subclasses implement; default is a no-op (pull model).
  }

  // Node parity: attaching the first 'data' listener puts the stream into
  // flowing mode (Readable.prototype.on in Node's internal/streams/readable).
  on(type, listener) {
    const res = super.on(type, listener);
    if (type === 'data') {
      if (this._readableState.pipeActive ||
          (listener && listener[kAutoResume] !== true)) {
        this.resume();
      }
    } else if (type === 'readable') {
      // Node's Readable.on('readable') (nReadingNextTick path): a non-flowing
      // stream calls resume() to kick the underlying read so the first chunk
      // (and its 'readable' emit) arrives without an explicit resume()
      // (test-net-socket-close-after-end / test-net-buffersize read 3 bytes).
      const state = this._readableState;
      if (!state.flowing && !state.ended) {
        state.needReadable = true;
        this.resume();
        state.flowing = false;
      }
    }
    return res;
  }

  destroy(err, callback) {
    if (typeof err === 'function') { callback = err; err = null; }
    if (this.destroyed) {
      if (typeof callback === 'function') callback();
      return this;
    }
    // Node's destroy() marks the stream closed on both sides before emitting
    // 'close' (readable/writable=false, *Ended=true). Tests such as
    // test-net-pingpong assert these flags inside 'close' handlers; without
    // them the assertion throws and teardown callbacks (e.g. server.close)
    // never run, hanging the loop.
    this.destroyed = true;
    this.readable = false;
    this.writable = false;
    if (this._readableState) { this._readableState.ended = true; this._readableState.destroyed = true; this.readableEnded = true; }
    if (this._writableState) { this._writableState.ending = true; this._writableState.ended = true; this._writableState.closed = true; this._writableState.destroyed = true; this.writableEnded = true; }
    if (typeof callback === 'function') this.once('close', callback);
    if (this._destroy) {
      this._destroy(err, (e) => {
        if (e) this.emit('error', e);
        this.emit('close');
      });
    } else {
      this.emit('close');
    }
    return this;
  }

  _flow() {
    const state = this._readableState;
    if (!state.flowing) return;
    let chunk = this.read();
    while (chunk !== null) {
      this.emit('data', chunk);
      chunk = this.read();
    }
  }
}

function ReadableState(options, stream) {
  options = options || {};
  this.objectMode = !!(options.objectMode || options.readableObjectMode);
  this.highWaterMark = options.highWaterMark ?? (this.objectMode ? 16 : 16384);
  this.buffer = [];
  this.length = 0;
  this.ended = false;
  this.ending = false;
  this.endEmitted = false;
  this.needReadable = false;
  // Node's readableFlowing is null until an explicit resume/pause; the net
  // layer's post-connect readStart treats null and true as "start reading".
  this.flowing = null;
  this.emittedReadable = false;
  this.reading = false;
  this.readingMore = false;
  this.autoDestroy = options.autoDestroy !== false;
  this.destroyed = false;
  this.encoding = options.encoding;
  this.decoder = null;
}

// Node decodes buffered Buffers to strings (state.decoder, a StringDecoder)
// when setEncoding() was called, preserving partial multi-byte sequences
// across chunks. Without this, 'data' listeners receive raw Buffers even
// after setEncoding (breaks test-net-pingpong and many others).
function decodeChunk(state, chunk) {
  if (state.encoding == null || state.objectMode) return chunk;
  if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) return chunk;
  if (state.decoder == null || state.decoderEncoding !== state.encoding) {
    state.decoder = new StringDecoder(state.encoding);
    state.decoderEncoding = state.encoding;
  }
  return state.decoder.write(chunk);
}

// Node's endReadable(): schedules endReadableNT once. The handler sets
// endEmitted, clears readable, emits 'end', and honors autoDestroy. Deferred
// so a 'finish'/teardown handler running on the same tick observes
// readable/readableEnded=false only AFTER the user's 'end' handler.
function scheduleEnd(stream, state) {
  if (state.endEmitted || state.ended) return;
  state.ended = true;
  process.nextTick(() => {
    if (state.endEmitted) return;
    state.endEmitted = true;
    stream.readable = false;
    stream.readableEnded = true;
    stream.emit('end');
    if (state.autoDestroy) stream.destroy();
    else if (typeof stream._checkEofTeardown === 'function') stream._checkEofTeardown();
  });
}

function push_(stream, state, chunk, encoding) {
  if (chunk === null) {
    // End of stream. Flush any bytes the decoder is holding (Node emits the
    // trailing decoded string as a final 'data' event before 'end').
    if (state.decoder != null && state.decoder._buffer &&
        state.decoder._buffer.length > 0) {
      const tail = state.decoder.end();
      if (tail) stream.emit('data', tail);
    }
    state.ending = true;
    // Node's endReadable() only schedules endReadableNT once the buffer is
    // fully drained; a paused consumer must receive all buffered data before
    // 'end' (test-net-write-slow: 'end' fired at 194688/2000000 bytes). A
    // consumed stream never gets another 'readable', so if the buffer is
    // still holding bytes the owner must call read() (resume()/_flow drains).
    if (state.length === 0) scheduleEnd(stream, state);
    else if (state.readableConsumed && state.needReadable) {
      state.needReadable = false;
      process.nextTick(() => stream.emit('readable'));
    }
    return true;
  }
  if (state.ended) {
    stream.destroy(new ERR_STREAM_PUSH_AFTER_EOF());
    return true;
  }
  if (state.destroyed) return true;

  let len;
  if (state.objectMode) {
    len = 1;
  } else {
    if (typeof chunk === 'string') {
      chunk = Buffer.from(chunk, encoding ?? state.encoding ?? 'utf8');
    } else if (!Buffer.isBuffer(chunk) && ArrayBuffer.isView(chunk)) {
      // Node's read() copy path requires Buffer-shaped chunks; normalize
      // pushed TypedArray views (e.g. readable.push(new Uint8Array(...)))
      // to a Buffer over the same memory.
      chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    len = chunk.length;
  }
  state.length += len;
  state.buffer.push(chunk);

  if (state.flowing) {
    state.needReadable = false;
    stream._flow();
  } else if (state.readableConsumed) {
    // Node consume(): once a read() has observed a chunk, 'readable' is not
    // re-emitted until 'end' (test-net-socket-close-after-end's handler reads
    // inside 'readable'; Node never loops).
    state.needReadable = false;
  } else if (state.needReadable || state.length >= state.highWaterMark) {
    state.needReadable = false;
    stream.emit('readable');
  }
  return true;
}

function read(stream, state, n) {
  if (state.length === 0) {
    if (!state.reading) {
      state.reading = true;
      stream._read();
    }
    return null;
  }
  let nRead;
  if (state.objectMode) {
    nRead = state.buffer.shift();
    state.length -= 1;
  } else if (n === undefined || n === 0) {
    // Read everything buffered.
    const len = state.length;
    nRead = Buffer.allocUnsafe(len);
    let offset = 0;
    while (state.buffer.length > 0 && offset < len) {
      const chunk = state.buffer[0];
      const take = Math.min(chunk.length, len - offset);
      chunk.copy(nRead, offset, 0, take);
      offset += take;
      if (take === chunk.length) state.buffer.shift();
      else {
        state.buffer[0] = chunk.subarray(take);
        break;
      }
    }
    state.length -= nRead.length;
  } else {
    // Read n bytes.
    nRead = Buffer.allocUnsafe(n);
    let offset = 0;
    while (state.buffer.length > 0 && offset < n) {
      const chunk = state.buffer[0];
      const take = Math.min(chunk.length, n - offset);
      chunk.copy(nRead, offset, 0, take);
      offset += take;
      if (take === chunk.length) state.buffer.shift();
      else {
        state.buffer[0] = chunk.subarray(take);
        break;
      }
    }
    state.length -= offset;
    nRead = offset === n ? nRead : nRead.subarray(0, offset);
  }
  nRead = decodeChunk(state, nRead);

  // A read() that empties the buffer means more data is wanted: set
  // needReadable so the next push() emits 'readable' (Node read() does this
  // before re-invoking _read).
  if (state.length === 0 && !state.ended) {
    state.needReadable = true;
    if (!state.ending && !state.reading) { state.reading = true; stream._read(); }
  }

  // Node's read(): funnels through endReadable() once the buffer drains after
  // push(null) — the 'end' emit is deferred to nextTick (see scheduleEnd).
  if (state.ending && state.length === 0 && !state.endEmitted) {
    scheduleEnd(stream, state);
  }
  return nRead;
}

// ---------------------------------------------------------------------------
// Duplex
// ---------------------------------------------------------------------------

class Duplex extends Stream {
  constructor(options = {}) {
    super();
    this._readableState = new ReadableState(options, this);
    this._writableState = new WritableState(options, this);
    this.readable = true;
    this.writable = true;
    this.destroyed = false;
    // Node's Duplex mirrors the stream-state counters as public properties
    // (test-net-throttle asserts socket.writableLength; net.js exposes
    // writableLength as a getter over _writableState.length).
    this.writableHighWaterMark = this._writableState.highWaterMark;
    this.readableHighWaterMark = this._readableState.highWaterMark;
  }
  get writableLength() { return this._writableState.length; }
  get readableLength() { return this._readableState.length; }
  get writableNeedDrain() { return this._writableState.needDrain; }
  get closed() { return this._writableState.closed; }
  read(n) {
    // Node consume(): once a read() observes buffered data (or the stream is
    // ending), 'readable' will not be re-emitted until 'end'. Without this,
    // a 'readable' handler that calls read() re-triggers itself forever
    // (test-net-socket-close-after-end).
    const state = this._readableState;
    if (state.length !== 0 || state.ending) state.readableConsumed = true;
    return read(this, state, n);
  }
  push(chunk, encoding) { return push_(this, this._readableState, chunk, encoding); }
  unshift(chunk, encoding) { Readable.prototype.unshift.call(this, chunk, encoding); }
  setEncoding(enc) { return Readable.prototype.setEncoding.call(this, enc); }
  write(chunk, encoding, callback) {
    return writeOrBuffer(this, this._writableState, chunk, encoding, callback);
  }
  end(chunk, encoding, callback) { return Writable.prototype.end.call(this, chunk, encoding, callback); }
  cork() { Writable.prototype.cork.call(this); }
  uncork() { Writable.prototype.uncork.call(this); }
  setDefaultEncoding(enc) { return Writable.prototype.setDefaultEncoding.call(this, enc); }
  resume() { return Readable.prototype.resume.call(this); }
  pause() { return Readable.prototype.pause.call(this); }
  pipe(dest, options) { return Readable.prototype.pipe.call(this, dest, options); }
  _flow() { return Readable.prototype._flow.call(this); }

  // Node Readable supports `for await (const chunk of stream)`: chunks arrive
  // via 'data' while the iteration is active and are released chunk-by-chunk
  // (backpressure through a single-item buffer). The iterator completes on
  // 'end' and rejects on 'error'.
  [Symbol.asyncIterator]() {
    const stream = this;
    const queue = [];
    let waiting = null;   // { resolve, reject }
    let done = false;
    let finished = false;
    const cleanup = () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };
    const settle = (fn, v) => {
      const w = waiting;
      waiting = null;
      if (w) fn(w, v);
    };
    function onData(chunk) {
      if (done) return;
      if (waiting) queue.push(chunk), settle((w, v) => w.resolve(v), queue.shift());
      else queue.push(chunk);
    }
    function onEnd() {
      done = true;
      if (waiting) settle((w, v) => w.resolve(v), { value: undefined, done: true });
      cleanup();
    }
    function onError(err) {
      done = true;
      if (waiting) settle((w, v) => w.reject(v), err);
      cleanup();
    }
    function onClose() {
      if (!done) onEnd();
    }
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.on('close', onClose);
    stream.resume();
    return {
      next() {
        if (queue.length > 0) {
          return Promise.resolve({ value: queue.shift(), done: false });
        }
        if (done || finished) {
          finished = true;
          cleanup();
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
      },
      return() {
        finished = true;
        cleanup();
        stream.pause();
        return Promise.resolve({ value: undefined, done: true });
      },
      [Symbol.asyncIterator]() { return this; },
    };
  }

  destroy(err, callback) {
    if (typeof err === 'function') { callback = err; err = null; }
    if (this.destroyed) {
      if (typeof callback === 'function') callback();
      return this;
    }
    // Node's destroy() marks the stream closed on both sides before emitting
    // 'close' (readable/writable=false, *Ended=true). Tests such as
    // test-net-pingpong assert these flags inside 'close' handlers; without
    // them the assertion throws and teardown callbacks (e.g. server.close)
    // never run, hanging the loop.
    this.destroyed = true;
    this.readable = false;
    this.writable = false;
    if (this._readableState) { this._readableState.ended = true; this._readableState.destroyed = true; this.readableEnded = true; }
    if (this._writableState) { this._writableState.ending = true; this._writableState.ended = true; this._writableState.closed = true; this._writableState.destroyed = true; this.writableEnded = true; }
    if (typeof callback === 'function') this.once('close', callback);
    if (this._destroy) {
      this._destroy(err, (e) => {
        if (e) this.emit('error', e);
        this.emit('close');
      });
    } else {
      this.emit('close');
    }
    return this;
  }
  _read() {}
  _write(chunk, encoding, cb) { cb(new Error('not implemented')); }

  // Node parity: first 'data' listener switches the readable side to flowing.
  on(type, listener) {
    const res = super.on(type, listener);
    // Node parity: only an EXPLICIT 'data' subscription flips the stream to
    // flowing (internal stream.js_resume). pipe() opts in through
    // state.pipeActive; the implicit 'data' listener http installs via
    // socket.on('data') inside its parser attach must NOT start reading —
    // net.Server's pauseOnConnect relies on the 'data' handler staying
    // dormant until resume() (test-net-server-pause-on-connect asserts no
    // 'data' event before the socket is resumed).
    if (type === 'data') {
      if (this._readableState.pipeActive) {
        this.resume();
      } else if (listener && listener[kAutoResume] !== true) {
        // Mark this as listener-driven so a paused-on-connect socket ignores
        // it until an explicit resume() is called (pauseOnConnect).
        this._autoResuming = true;
        try { this.resume(); } finally { this._autoResuming = false; }
      }
    }
    return res;
  }
}

// ---------------------------------------------------------------------------
// Transform
// ---------------------------------------------------------------------------

class Transform extends Duplex {
  constructor(options = {}) {
    super(options);
    const state = this._readableState;
    state.transform = {
      state: { objectMode: !!options.objectMode, decodeStrings: options.decodeStrings !== false, writable: true, readable: true },
      afterTransform: () => {},
    };
  }
  _transform() {}
  _flush(cb) { cb(); }
  _write(chunk, encoding, callback) {
    const state = this._readableState;
    if (state.destroyed) {
      callback(new ERR_STREAM_DESTROYED('write'));
      return;
    }
    this._transform(chunk, encoding, (err, data) => {
      if (err) { callback(err); return; }
      if (data !== undefined && data !== null) {
        push_(this, this._readableState, data);
      }
      callback();
    });
  }
  _final(cb) {
    this._flush((err, data) => {
      if (err) { cb(err); return; }
      if (data !== undefined && data !== null) {
        push_(this, this._readableState, data);
      }
      push_(this, this._readableState, null);
      cb();
    });
  }
}

class PassThrough extends Transform {
  constructor(options) { super(options); }
  _transform(chunk, encoding, callback) { callback(null, chunk); }
}

// ---------------------------------------------------------------------------
// Module exports
// ---------------------------------------------------------------------------

module.exports = Stream;
module.exports.Stream = Stream;
module.exports.Readable = Readable;
module.exports.Writable = Writable;
module.exports.Duplex = Duplex;
module.exports.Transform = Transform;
module.exports.PassThrough = PassThrough;
module.exports.pipeline = undefined;
module.exports.finished = undefined;

// Node exposes `stream` as a module with named stream classes and also
// `stream/promises`, `stream/web`. The web streams are provided by the engine
// (globalThis.ReadableStream). We re-export the global constructors when present.
for (const name of ['ReadableStream', 'WritableStream', 'TransformStream',
                    'ByteLengthQueuingStrategy', 'CountQueuingStrategy']) {
  if (globalThis[name]) module.exports[name] = globalThis[name];
}
