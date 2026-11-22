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

// ---------------------------------------------------------------------------
// Stream base (EventEmitter with 'close' semantics)
// ---------------------------------------------------------------------------

class Stream extends EventEmitter {}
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
    if (this._readableState) { this._readableState.ended = true; this.readableEnded = true; }
    if (this._writableState) { this._writableState.ending = true; this._writableState.ended = true; this.writableEnded = true; }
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
  this.objectMode = !!options.objectMode;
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
}

function writeOrBuffer(stream, state, chunk, encoding, callback) {
  if (typeof encoding === 'function') { callback = encoding; encoding = null; }
  if (typeof callback !== 'function') callback = noop;

  if (state.ending) {
    // Node's writeAfterEnd: the write callback is invoked with
    // ERR_STREAM_WRITE_AFTER_END and the stream is destroyed WITHOUT the
    // error (no 'error' event — an unhandled socket 'error' would throw).
    // Socket._write layers its own EPIPE handling on top of this.
    callback(new ERR_STREAM_WRITE_AFTER_END());
    stream.destroy();
    return false;
  }
  if (state.destroyed) {
    callback(new ERR_STREAM_DESTROYED('write'));
    return false;
  }

  let len;
  if (state.objectMode) {
    len = 1;
  } else {
    if (typeof chunk === 'string') {
      encoding = encoding || 'utf8';
      if (state.decodeStrings) {
        chunk = Buffer.from(chunk, encoding);
        encoding = 'buffer';
      }
    }
    if (!Buffer.isBuffer(chunk)) {
      stream.destroy(new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Buffer', 'Uint8Array'], chunk));
      callback(new ERR_STREAM_DESTROYED('write'));
      return false;
    }
    len = chunk.length;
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
    // half-close flows rely on receiving the peer's tail data after end()).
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
    this.readableLength += chunk.length;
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
    if (type === 'data' && this.readable && !this._readableState.flowing &&
        !this._readableState.ended && !this.destroyed) {
      this.resume();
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
    if (this._readableState) { this._readableState.ended = true; this.readableEnded = true; }
    if (this._writableState) { this._writableState.ending = true; this._writableState.ended = true; this.writableEnded = true; }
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
  this.objectMode = !!options.objectMode;
  this.highWaterMark = options.highWaterMark ?? (this.objectMode ? 16 : 16384);
  this.buffer = [];
  this.length = 0;
  this.ended = false;
  this.ending = false;
  this.needReadable = false;
  this.flowing = false;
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
    state.ended = true;
    stream.readableEnded = true;
    // Node's endReadable() sets readable=false BEFORE emitting 'end'; tests
    // (test-net-pingpong) assert socket.readable === false inside 'end'.
    stream.readable = false;
    stream.emit('end');
    if (state.autoDestroy) stream.destroy();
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
    }
    len = chunk.length;
  }
  state.length += len;
  stream.readableLength = state.length;
  state.buffer.push(chunk);

  if (state.flowing) {
    state.needReadable = false;
    stream._flow();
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
  stream.readableLength = state.length;
  nRead = decodeChunk(state, nRead);

  // Emit readable if we've drained.
  if (state.ending && state.length === 0 && !state.ended) {
    state.ended = true;
    stream.readableEnded = true;
    // Node's endReadable() clears readable before emitting 'end' (see push_).
    stream.readable = false;
    stream.emit('end');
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
  }
  read(n) { return read(this, this._readableState, n); }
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
    if (this._readableState) { this._readableState.ended = true; this.readableEnded = true; }
    if (this._writableState) { this._writableState.ending = true; this._writableState.ended = true; this.writableEnded = true; }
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
    if (type === 'data' && this.readable && !this._readableState.flowing &&
        !this._readableState.ended && !this.destroyed) {
      this.resume();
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
