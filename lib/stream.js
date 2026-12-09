'use strict';

const EventEmitter = require('events');
const { StringDecoder } = require('string_decoder');
const {
  AbortError,
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_INVALID_RETURN_VALUE,
    ERR_METHOD_NOT_IMPLEMENTED,
    ERR_MISSING_ARGS,
    ERR_MULTIPLE_CALLBACK,
    ERR_OUT_OF_RANGE,
    ERR_STREAM_ALREADY_FINISHED,
    ERR_STREAM_CANNOT_PIPE,
    ERR_STREAM_DESTROYED,
    ERR_STREAM_NULL_VALUES,
    ERR_STREAM_PREMATURE_CLOSE,
    ERR_STREAM_PUSH_AFTER_EOF,
    ERR_STREAM_UNSHIFT_AFTER_END_EVENT,
    ERR_STREAM_WRITE_AFTER_END,
    ERR_UNKNOWN_ENCODING,
  },
} = require('internal/errors');
const {
  validateAbortSignal,
  validateFunction,
  validateInteger,
  validateNumber,
  validateObject,
} = require('internal/validators');
const destroyImpl = require('internal/streams/destroy');
const {
  kState,
  kObjectMode,
  kErrorEmitted,
  kAutoDestroy,
  kEmitClose,
  kDestroyed,
  kClosed,
  kCloseEmitted,
  kErrored,
  kConstructed,
  kIsDestroyed,
  kIsDisturbed,
  kIsErrored,
  kIsReadable,
  kIsWritable,
  isDestroyed,
  isDisturbed,
  isErrored,
  isReadable,
  isWritable,
  isReadableNodeStream,
  isWritableNodeStream,
} = require('internal/streams/utils');

const kAutoResume = Symbol('kAutoResume');
const kPaused = Symbol('kPaused');
const kConstructScheduled = Symbol('kConstructScheduled');
const kOnFinished = Symbol('kOnFinished');
const nop = () => {};

let defaultHighWaterMarkBytes = process.platform === 'win32' ? 16 * 1024 : 64 * 1024;
let defaultHighWaterMarkObjectMode = 16;

function getDefaultHighWaterMark(objectMode) {
  return objectMode ? defaultHighWaterMarkObjectMode : defaultHighWaterMarkBytes;
}

function setDefaultHighWaterMark(objectMode, value) {
  validateNumber(value, 'value', 0);
  if (objectMode) defaultHighWaterMarkObjectMode = value;
  else defaultHighWaterMarkBytes = value;
}

function _attachStateAccessors(Proto) {
  const bitProp = (mask) => ({
    get() { return (this[kState] & mask) !== 0; },
    set(v) {
      if (v) this[kState] |= mask;
      else this[kState] &= ~mask;
    },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperties(Proto, {
    objectMode: bitProp(kObjectMode),
    autoDestroy: bitProp(kAutoDestroy),
    emitClose: bitProp(kEmitClose),
    destroyed: bitProp(kDestroyed),
    closed: bitProp(kClosed),
    closeEmitted: bitProp(kCloseEmitted),
    errorEmitted: bitProp(kErrorEmitted),
    constructed: bitProp(kConstructed),
    errored: {
      get() { return this._errored; },
      set(v) {
        this._errored = v || null;
        if (v) this[kState] |= kErrored;
        else this[kState] &= ~kErrored;
      },
      configurable: true,
      enumerable: true,
    },
  });
}

// ---------------------------------------------------------------------------
// Stream base (ES5 callable constructor extending EventEmitter)
// ---------------------------------------------------------------------------

function Stream(opts) {
  if (!(this instanceof Stream)) return new Stream(opts);
  EventEmitter.call(this, opts);
  this._events = {
    __proto__: null,
    close: undefined,
    error: undefined,
    prefinish: undefined,
    finish: undefined,
    drain: undefined,
    data: undefined,
    end: undefined,
    readable: undefined,
  };
}
Object.setPrototypeOf(Stream.prototype, EventEmitter.prototype);
Object.setPrototypeOf(Stream, EventEmitter);
Stream.prototype[EventEmitter.captureRejectionSymbol] = function(err) {
  if (typeof this.destroy === 'function') this.destroy(err);
  else this.emit('error', err);
};

Stream.prototype.eventNames = function eventNames() {
  if (this._eventsCount === 0 || !this._events) return [];
  const names = [];
  for (const key of Reflect.ownKeys(this._events)) {
    const val = this._events[key];
    if (typeof val === 'function' || (Array.isArray(val) && val.length > 0)) {
      names.push(key);
    }
  }
  return names;
};

Stream.prototype.pipe = function pipe(dest, options) {
  const source = this;
  const rState = source._readableState;
  if (rState) {
    if (!Array.isArray(rState.pipes)) rState.pipes = [];
    rState.pipes.push(dest);
    if (rState.pipes.length > 1 && !rState.multiAwaitDrain) {
      rState.multiAwaitDrain = true;
      if (rState.awaitDrainWriters === null) {
        rState.awaitDrainWriters = new Set();
      } else if (!(rState.awaitDrainWriters instanceof Set)) {
        rState.awaitDrainWriters = new Set([rState.awaitDrainWriters]);
      }
    }
  }
  let drainAttached = false;
  function ondata(chunk) {
    if (dest.writable !== false || dest.destroyed) {
      let ret;
      try {
        ret = dest.write(chunk);
      } catch (err) {
        destroyImpl.errorOrDestroy(dest, err);
        return;
      }
      if (ret === false) {
      if (rState && !rState.pipes.includes(dest)) return;
      if (rState) {
        if (rState.awaitDrainWriters === null) {
          rState.awaitDrainWriters = rState.multiAwaitDrain ? new Set([dest]) : dest;
        } else if (rState.awaitDrainWriters instanceof Set) {
          rState.awaitDrainWriters.add(dest);
        } else if (rState.awaitDrainWriters !== dest) {
          rState.multiAwaitDrain = true;
          rState.awaitDrainWriters = new Set([rState.awaitDrainWriters, dest]);
        }
      }
      if (!drainAttached) {
        drainAttached = true;
        dest.on('drain', ondrain);
      }
      if (source.pause) source.pause();
      }
    }
  }
  ondata[kAutoResume] = true;
  source.on('data', ondata);

  function ondrain() {
    if (rState) {
      if (rState.awaitDrainWriters === dest) {
        rState.awaitDrainWriters = null;
      } else if (rState.awaitDrainWriters instanceof Set) {
        rState.awaitDrainWriters.delete(dest);
      }
      const pending = rState.awaitDrainWriters instanceof Set
        ? rState.awaitDrainWriters.size
        : (rState.awaitDrainWriters ? 1 : 0);
      if (pending > 0) return;
    }
    if (source.readable && source.resume) {
      source.resume();
    }
  }

  const doEnd = !dest._isStdio && (!options || options.end !== false);
  let didOnEnd = false;
  function onend() {
    if (didOnEnd) return;
    didOnEnd = true;
    if (typeof source.unpipe === 'function') source.unpipe(dest);
    else cleanup();
    if (doEnd) dest.end();
  }
  function unpipe() {
    if (typeof source.unpipe === 'function') source.unpipe(dest);
    cleanup();
  }
  function onclose() {
    if (didOnEnd) return;
    didOnEnd = true;
    unpipe();
    if (doEnd && typeof dest.end === 'function') dest.end();
  }
  source.on('end', onend);
  source.on('end', cleanup);
  if (!rState) {
    source.on('close', onclose);
    source.on('close', unpipe);
  }
  dest.on('close', unpipe);

  function onerror(er) {
    unpipe();
    if (EventEmitter.listenerCount(this, 'error') === 0) {
      if (this.destroyed) {
        this.emit('error', er);
      } else {
        destroyImpl.errorOrDestroy(this, er);
      }
    }
  }
  if (typeof source.prependListener === 'function') source.prependListener('error', onerror);
  else source.on('error', onerror);
  if (typeof dest.prependListener === 'function') dest.prependListener('error', onerror);
  else dest.on('error', onerror);

  function cleanup() {
    source.removeListener('data', ondata);
    if (drainAttached) {
      drainAttached = false;
      dest.removeListener('drain', ondrain);
    }
    source.removeListener('end', onend);
    source.removeListener('close', onclose);
    source.removeListener('end', cleanup);
    source.removeListener('close', unpipe);
    source.removeListener('error', onerror);
    dest.removeListener('error', onerror);
    dest.removeListener('close', unpipe);
  }
  if (rState) {
    if (!rState.pipeCleanups) rState.pipeCleanups = new Map();
    let list = rState.pipeCleanups.get(dest);
    if (!list) {
      list = [];
      rState.pipeCleanups.set(dest, list);
    }
    list.push({ cleanup, ondrain, get drainAttached() { return drainAttached; }, set drainAttached(v) { drainAttached = v; } });
  }

  dest.emit('pipe', source);
  if (doEnd && rState && rState.endEmitted) {
    process.nextTick(() => onend());
  } else if (dest.writableNeedDrain) {
    if (rState) {
      if (rState.awaitDrainWriters === null) {
        rState.awaitDrainWriters = rState.multiAwaitDrain ? new Set([dest]) : dest;
      } else if (rState.awaitDrainWriters instanceof Set) {
        rState.awaitDrainWriters.add(dest);
      } else if (rState.awaitDrainWriters !== dest) {
        rState.multiAwaitDrain = true;
        rState.awaitDrainWriters = new Set([rState.awaitDrainWriters, dest]);
      }
    }
    if (!drainAttached) {
      drainAttached = true;
      dest.on('drain', ondrain);
    }
    if (source.pause) source.pause();
  }
  return dest;
};

// ---------------------------------------------------------------------------
// Shared construct / autoDestroy / abort helpers
// ---------------------------------------------------------------------------

let _addAbortSignalNoValidate;
function _applySignalOption(stream, options) {
  if (!options || options.signal === undefined) return;
  validateAbortSignal(options.signal, 'options.signal');
  _addAbortSignalNoValidate ??= require('internal/streams/add-abort-signal').addAbortSignalNoValidate;
  _addAbortSignalNoValidate(options.signal, stream);
}

function _maybeAutoDestroy(stream) {
  const r = stream._readableState;
  const w = stream._writableState;
  if (r && w) {
    const rDone = !!r._didEmitEnd || (!stream.readable && !r.endEmitted);
    const wDone = !stream.writable || w.finished;
    if (rDone && wDone && r.autoDestroy && w.autoDestroy && !stream.destroyed) {
      stream.destroy();
    }
    return;
  }
  if (r && r.autoDestroy && r._didEmitEnd && !r.destroyed) {
    stream.destroy();
  } else if (w && w.autoDestroy && w.finished && !w.destroyed) {
    stream.destroy();
  }
}

function _initConstruct(stream, onReady) {
  if (typeof stream._construct !== 'function' || stream[kConstructScheduled]) {
    return;
  }
  stream[kConstructScheduled] = true;
  destroyImpl.construct(stream, () => {
    onReady();
  });
}

// ---------------------------------------------------------------------------
// WritableState & Writable
// ---------------------------------------------------------------------------

function WritableState(options, stream, isDuplex) {
  options = options || {};
  const objectMode = !!(options.objectMode || (isDuplex && options.writableObjectMode));
  const autoDestroy = options.autoDestroy !== undefined ? !!options.autoDestroy : true;
  const emitClose = options.emitClose !== undefined ? !!options.emitClose : true;
  let bits = kConstructed;
  if (objectMode) bits |= kObjectMode;
  if (autoDestroy) bits |= kAutoDestroy;
  if (emitClose) bits |= kEmitClose;
  this[kState] = bits;
  this._errored = null;

  let hwm = objectMode ? defaultHighWaterMarkObjectMode : defaultHighWaterMarkBytes;
  let hwmProp = 'options.highWaterMark';
  if (options.highWaterMark != null) {
    hwm = options.highWaterMark;
  } else if (isDuplex && options.writableHighWaterMark != null) {
    hwm = options.writableHighWaterMark;
    hwmProp = 'options.writableHighWaterMark';
  }
  if (typeof hwm !== 'number' || Number.isNaN(hwm) || hwm < 0) {
    throw new ERR_INVALID_ARG_VALUE(hwmProp, hwm);
  }
  this.highWaterMark = hwm;
  if (options.defaultEncoding != null && !Buffer.isEncoding(options.defaultEncoding)) {
    throw new ERR_UNKNOWN_ENCODING(options.defaultEncoding);
  }
  if (options.defaultEncoding != null && !Buffer.isEncoding(options.defaultEncoding)) {
    throw new ERR_UNKNOWN_ENCODING(options.defaultEncoding);
  }
  this.defaultEncoding = options.defaultEncoding || 'utf8';
  this.decodeStrings = options.decodeStrings !== undefined ? !!options.decodeStrings : true;
  if (options.writable === false) this.writable = false;
  this.length = 0;
  this.writing = false;
  this.corked = 0;
  this.sync = true;
  this.bufferProcessing = false;
  this.onwrite = (err) => onwrite(stream, err);
  this.writecb = null;
  this.writelen = 0;
  this.afterWriteTickInfo = null;
  this.buffered = [];
  this.bufferedIndex = 0;
  this.bufferedRequestCount = 0;
  this[kOnFinished] = [];
  this.getBuffer = function getBuffer() {
    return this.buffered.slice(this.bufferedIndex);
  };
  this._onDestroyFinished = function _onDestroyFinished(err) {
    if (this[kOnFinished].length > 0) {
      const cbs = this[kOnFinished].splice(0);
      const e = err || new ERR_STREAM_DESTROYED('end');
      process.nextTick(() => {
        for (let i = 0; i < cbs.length; i++) cbs[i](e);
      });
    }
  };
  this.allBuffers = true;
  this.allNoop = true;
  this.pendingcb = 0;
  this.prefinished = false;
  this.ending = false;
  this.ended = false;
  this.finished = false;
  this.finalCalled = false;
  this.needDrain = false;
}
Object.defineProperty(WritableState.prototype, 'buffer', {
  get() {
    return this.getBuffer();
  },
  configurable: true,
});
_attachStateAccessors(WritableState.prototype);

function Writable(options) {
  if (!(this instanceof Writable) && !(this instanceof Duplex)) {
    return new Writable(options);
  }
  const isDuplex = this instanceof Duplex;
  if (!isDuplex) {
    Stream.call(this, options);
  }
  const state = new WritableState(options, this, isDuplex);
  this._writableState = state;
  if (options) {
    if (typeof options.write === 'function') this._write = options.write;
    if (typeof options.writev === 'function') this._writev = options.writev;
    if (typeof options.final === 'function') this._final = options.final;
    if (!isDuplex && typeof options.destroy === 'function') this._destroy = options.destroy;
    if (!isDuplex && typeof options.construct === 'function') this._construct = options.construct;
  }
  if (!isDuplex) {
    _applySignalOption(this, options);
    _initConstruct(this, () => clearBuffer(this, state));
  }
}
Object.setPrototypeOf(Writable.prototype, Stream.prototype);
Object.setPrototypeOf(Writable, Stream);
Writable.WritableState = WritableState;

Writable.prototype._write = function _write(chunk, encoding, callback) {
  if (this._writev) {
    this._writev([{ chunk, encoding }], callback);
  } else {
    throw new ERR_METHOD_NOT_IMPLEMENTED('_write()');
  }
};
Writable.prototype._writev = null;
Writable.prototype._destroy = function _destroy(err, cb) {
  cb(err);
};

Writable.prototype.pipe = function pipe() {
  destroyImpl.errorOrDestroy(this, new ERR_STREAM_CANNOT_PIPE());
};

Writable.prototype.cork = function cork() {
  this._writableState.corked++;
};

Writable.prototype.uncork = function uncork() {
  const state = this._writableState;
  if (state.corked > 0) {
    state.corked--;
    if (!state.writing && state.corked === 0 && !state.bufferProcessing && state.buffered.length > state.bufferedIndex) {
      clearBuffer(this, state);
    }
  }
};

Writable.prototype.setDefaultEncoding = function setDefaultEncoding(encoding) {
  if (typeof encoding === 'string') encoding = encoding.toLowerCase();
  if (!Buffer.isEncoding(encoding)) {
    throw new ERR_UNKNOWN_ENCODING(encoding);
  }
  this._writableState.defaultEncoding = encoding;
  return this;
};

function _chunkByteLength(chunk, encoding, state) {
  if (state.objectMode) return 1;
  if (Buffer.isBuffer(chunk)) return chunk.length;
  if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
  return Buffer.byteLength(chunk, encoding);
}

Writable.prototype.write = function write(chunk, encoding, cb) {
  const state = this._writableState;
  if (typeof encoding === 'function') {
    cb = encoding;
    encoding = null;
  }
  const callback = typeof cb === 'function' ? cb : nop;
  if (chunk === null) {
    throw new ERR_STREAM_NULL_VALUES();
  }
  if (!state.objectMode) {
    if (typeof chunk === 'string') {
      encoding = encoding || state.defaultEncoding;
      if (state.decodeStrings) {
        chunk = Buffer.from(chunk, encoding);
        encoding = 'buffer';
      }
    } else if (ArrayBuffer.isView(chunk)) {
      if (!Buffer.isBuffer(chunk)) {
        chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      }
      encoding = 'buffer';
    } else {
      throw new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Buffer', 'TypedArray', 'DataView'], chunk);
    }
  }

  if (state.ending) {
    const err = new ERR_STREAM_WRITE_AFTER_END();
    if (!state.errored) state.errored = err;
    if (typeof callback === 'function') process.nextTick(callback, err);
    destroyImpl.errorOrDestroy(this, err, true);
    return false;
  }
  if (state.destroyed) {
    const err = new ERR_STREAM_DESTROYED('write');
    if (typeof cb === 'function') process.nextTick(cb, err);
    else destroyImpl.errorOrDestroy(this, err);
    return false;
  }

  const len = _chunkByteLength(chunk, encoding, state);
  state.length += len;
  state.pendingcb++;
  const ret = state.length < state.highWaterMark;
  if (!ret) state.needDrain = true;

  if (state.writing || state.corked > 0 || !state.constructed) {
    state.buffered.push({ chunk, encoding, callback, len });
    state.bufferedRequestCount++;
    if (state.allBuffers && encoding !== 'buffer') state.allBuffers = false;
    if (state.allNoop && callback !== nop) state.allNoop = false;
  } else {
    doWrite(this, state, false, len, chunk, encoding, callback);
  }
  return ret && !state.destroyed && !state.errored;
};

function doWrite(stream, state, writev, len, chunk, encoding, cb) {
  state.writelen = len;
  state.writecb = cb;
  state.writing = true;
  state.sync = true;
  let called = false;
  const done = (err) => {
    if (called) {
      destroyImpl.errorOrDestroy(stream, err ?? new ERR_MULTIPLE_CALLBACK());
      return;
    }
    called = true;
    onwrite(stream, err);
  };
  if (state.destroyed) {
    done(new ERR_STREAM_DESTROYED('write'));
  } else if (writev) {
    stream._writev(chunk, done);
  } else {
    stream._write(chunk, encoding, done);
  }
  state.sync = false;
}

function onwrite(stream, er) {
  const state = stream._writableState;
  const sync = state.sync;
  const cb = state.writecb;
  state.writecb = null;
  state.writing = false;
  state.length -= state.writelen;
  state.writelen = 0;

  if (er) {
    if (!state.errored) state.errored = er;
    state.pendingcb--;
    const drainFinished = () => {
      if (state[kOnFinished].length > 0) {
        const cbs = state[kOnFinished].splice(0);
        for (let i = 0; i < cbs.length; i++) cbs[i](er);
      }
    };
    if (sync) {
      process.nextTick(() => {
        cb(er);
        drainFinished();
        destroyImpl.errorOrDestroy(stream, er, true);
      });
    } else {
      cb(er);
      drainFinished();
      destroyImpl.errorOrDestroy(stream, er);
    }
    return;
  }

  const needDrain = !state.ending && !state.destroyed && state.length === 0 && state.needDrain;
  if (sync) {
    if (!needDrain && state.afterWriteTickInfo !== null && state.afterWriteTickInfo.cb === cb) {
      state.afterWriteTickInfo.count++;
    } else if (!needDrain) {
      const info = { count: 1, cb, stream, state };
      state.afterWriteTickInfo = info;
      process.nextTick(() => {
        state.afterWriteTickInfo = null;
        let count = info.count;
        state.pendingcb -= count;
        while (count-- > 0) info.cb(null);
        afterWriteClear(stream, state);
      });
    } else {
      process.nextTick(() => {
        state.pendingcb--;
        if (needDrain && !state.destroyed && state.needDrain) {
          state.needDrain = false;
          stream.emit('drain');
        }
        cb(null);
        afterWriteClear(stream, state);
      });
    }
  } else {
    state.pendingcb--;
    if (needDrain && !state.destroyed && state.needDrain) {
      state.needDrain = false;
      stream.emit('drain');
    }
    cb(null);
    afterWriteClear(stream, state);
  }
}

function afterWriteClear(stream, state) {
  if (!state.writing && !state.corked && !state.bufferProcessing && state.constructed) {
    if (state.buffered.length > state.bufferedIndex) {
      clearBuffer(stream, state);
    } else {
      state.buffered.length = 0;
      state.bufferedIndex = 0;
      if (state.ending) finishMaybe(stream, state);
    }
  }
}

function clearBuffer(stream, state) {
  if (state.writing || state.corked > 0 || !state.constructed || state.destroyed) return;
  state.bufferProcessing = true;
  const entry = state.buffered;
  const idx = state.bufferedIndex;
  const count = entry.length - idx;
  if (count > 0) {
    if (stream._writev && count > 1) {
      const slice = idx === 0 ? entry.slice(0) : entry.slice(idx);
      let totalLen = 0;
      let allNoop = true;
      for (let i = 0; i < slice.length; i++) {
        totalLen += slice[i].len;
        if (slice[i].callback !== nop) allNoop = false;
      }
      state.buffered.length = 0;
      state.bufferedIndex = 0;
      state.bufferedRequestCount = 0;
      state.allBuffers = true;
      state.allNoop = true;
      if (allNoop) {
        state.pendingcb -= (slice.length - 1);
        doWrite(stream, state, true, totalLen, slice, '', nop);
      } else {
        const groupCb = (err) => {
          for (let i = 0; i < slice.length; i++) {
            if (i > 0) state.pendingcb--;
            slice[i].callback(err);
          }
        };
        doWrite(stream, state, true, totalLen, slice, '', groupCb);
      }
    } else {
      const item = entry[idx];
      state.bufferedIndex = idx + 1;
      state.bufferedRequestCount--;
      if (state.bufferedIndex >= entry.length) {
        state.buffered.length = 0;
        state.bufferedIndex = 0;
      }
      doWrite(stream, state, false, item.len, item.chunk, item.encoding, item.callback);
    }
  }
  state.bufferProcessing = false;
  if (!state.writing && state.buffered.length === 0 && state.ending) {
    finishMaybe(stream, state);
  }
}

function prefinish(stream, state) {
  if (!state.prefinished && !state.finalCalled) {
    if (typeof stream._final === 'function' && !state.destroyed) {
      if (!state.constructed || state.writing || state.buffered.length > state.bufferedIndex) {
        return;
      }
      state.finalCalled = true;
      state.pendingcb++;
      let called = false;
      const onFinal = (err) => {
        if (called) {
          const e = err ?? new ERR_MULTIPLE_CALLBACK();
          if (state.destroyed && !state.errorEmitted) {
            state.errorEmitted = true;
            process.nextTick(() => stream.emit('error', e));
          } else {
            destroyImpl.errorOrDestroy(stream, e);
          }
          return;
        }
        called = true;
        state.pendingcb--;
        if (err) {
          if (state[kOnFinished].length > 0) {
            const cbs = state[kOnFinished].splice(0);
            for (let i = 0; i < cbs.length; i++) cbs[i](err);
          }
          destroyImpl.errorOrDestroy(stream, err);
          return;
        }
        state.prefinished = true;
        if (state.destroyed || state.errored) return;
        stream.emit('prefinish');
        finishMaybe(stream, state);
      };
      try {
        stream._final(onFinal);
      } catch (err) {
        onFinal(err);
      }
    } else {
      state.prefinished = true;
      stream.emit('prefinish');
    }
  }
}

function finishMaybe(stream, state) {
  if (!state.ending || state.finished || state.destroyed || state.errored || !state.constructed) return;
  if (state.writing || state.buffered.length > state.bufferedIndex || state.corked > 0) return;
  if (!state.prefinished) {
    prefinish(stream, state);
    if (!state.prefinished || state.finished) return;
  }
  if (state.pendingcb > 0 || state.destroyed || state.errored) return;
  state.finished = true;
  if (state[kOnFinished].length > 0) {
    const cbs = state[kOnFinished].splice(0);
    for (let i = 0; i < cbs.length; i++) cbs[i](null);
  }
  stream.emit('finish');
  _maybeAutoDestroy(stream);
}

Writable.prototype.end = function end(chunk, encoding, cb) {
  const state = this._writableState;
  if (typeof chunk === 'function') {
    cb = chunk;
    chunk = null;
    encoding = null;
  } else if (typeof encoding === 'function') {
    cb = encoding;
    encoding = null;
  }
  let writeAfterEndHandled = false;
  if (chunk !== null && chunk !== undefined) {
    if (state.ending) {
      this.write(chunk, encoding, cb);
      writeAfterEndHandled = true;
    } else {
      this.write(chunk, encoding);
    }
  }
  if (state.corked > 0) {
    state.corked = 1;
    this.uncork();
  }
  let ignoreWriteAfterEnd = false;
  if (!state.ending && !state.destroyed && !state.errored) {
    state.ending = true;
    state.ended = true;
    if (state.constructed && !state.writing && state.buffered.length <= state.bufferedIndex && state.corked === 0 && !state.prefinished) {
      prefinish(this, state);
    }
    if (state.pendingcb === 0 && !state.writing) {
      process.nextTick(() => finishMaybe(this, state));
    }
    ignoreWriteAfterEnd = true;
  }
  if (typeof cb === 'function' && !writeAfterEndHandled) {
    if (state.finished) {
      process.nextTick(cb, state.errored || (ignoreWriteAfterEnd ? null : new ERR_STREAM_ALREADY_FINISHED('end')));
    } else if (state.errored) {
      process.nextTick(cb, state.errored);
    } else if (state.destroyed) {
      process.nextTick(cb, new ERR_STREAM_DESTROYED('end'));
    } else {
      state[kOnFinished].push(cb);
    }
  }
  void ignoreWriteAfterEnd;
  return this;
};

Writable.prototype.destroy = destroyImpl.destroy;
Writable.prototype._undestroy = destroyImpl.undestroy;
Writable.prototype[Symbol.dispose] = function() {
  this.destroy();
};
Writable.prototype[Symbol.asyncDispose] = async function() {
  let err;
  if (!this.destroyed) {
    this.destroy();
  }
  if (!this.closed) {
    await new Promise((resolve) => this.once('close', resolve));
  }
  if (err) throw err;
};

Object.defineProperties(Writable.prototype, {
  writable: {
    get() {
      const w = this._writableState;
      return !!w && w.writable !== false && !w.destroyed && !w.ending && !w.ended && !w.errored;
    },
    set(val) { if (this._writableState) this._writableState.writable = !!val; },
    configurable: true,
  },
  writableFinished: { get() { return !!(this._writableState && this._writableState.finished); }, configurable: true },
  writableEnded: { get() { return !!(this._writableState && this._writableState.ending); }, configurable: true },
  writableCorked: { get() { return this._writableState ? this._writableState.corked : 0; }, configurable: true },
  writableObjectMode: { get() { return !!(this._writableState && this._writableState.objectMode); }, configurable: true },
  writableHighWaterMark: { get() { return this._writableState ? this._writableState.highWaterMark : 0; }, configurable: true },
  writableLength: { get() { return this._writableState ? this._writableState.length : 0; }, configurable: true },
  writableNeedDrain: { get() { const w = this._writableState; return !!(w && !w.destroyed && !w.ending && w.needDrain); }, configurable: true },
  writableAborted: { get() { const w = this._writableState; return !!(w && w.writable !== false && (w.destroyed || w.errored) && !w.finished); }, configurable: true },
  destroyed: {
    get() {
      const w = this._writableState;
      const r = this._readableState;
      return !!(w?.destroyed || r?.destroyed);
    },
    set(val) {
      if (this._writableState) this._writableState.destroyed = !!val;
      if (this._readableState) this._readableState.destroyed = !!val;
    },
    configurable: true,
  },
  closed: {
    get() {
      const w = this._writableState;
      const r = this._readableState;
      return !!(w?.closed || r?.closed);
    },
    configurable: true,
  },
  errored: {
    get() {
      const w = this._writableState;
      const r = this._readableState;
      return w?.errored || r?.errored || null;
    },
    configurable: true,
  },
});

// ---------------------------------------------------------------------------
// ReadableState & Readable
// ---------------------------------------------------------------------------

function ReadableState(options, stream, isDuplex) {
  options = options || {};
  const objectMode = !!(options.objectMode || (isDuplex && options.readableObjectMode));
  const autoDestroy = options.autoDestroy !== undefined ? !!options.autoDestroy : true;
  const emitClose = options.emitClose !== undefined ? !!options.emitClose : true;
  let bits = kConstructed;
  if (objectMode) bits |= kObjectMode;
  if (autoDestroy) bits |= kAutoDestroy;
  if (emitClose) bits |= kEmitClose;
  this[kState] = bits;
  this._errored = null;

  let hwm = objectMode ? defaultHighWaterMarkObjectMode : defaultHighWaterMarkBytes;
  let hwmProp = 'options.highWaterMark';
  if (options.highWaterMark != null) {
    hwm = options.highWaterMark;
  } else if (isDuplex && options.readableHighWaterMark != null) {
    hwm = options.readableHighWaterMark;
    hwmProp = 'options.readableHighWaterMark';
  }
  if (typeof hwm !== 'number' || Number.isNaN(hwm) || hwm < 0) {
    throw new ERR_INVALID_ARG_VALUE(hwmProp, hwm);
  }
  this.highWaterMark = hwm;
  this.buffer = [];
  this.length = 0;
  this.pipes = [];
  this.pipeActive = false;
  this.flowing = null;
  this.ended = false;
  this.endEmitted = false;
  this._didEmitEnd = false;
  this.reading = false;
  this.sync = true;
  this.needReadable = false;
  this.emittedReadable = false;
  this.readableListening = false;
  this.resumeScheduled = false;
  this[kPaused] = null;
  this.readingMore = false;
  this.dataEmitted = false;
  this.readable = true;
  if (options.defaultEncoding != null && !Buffer.isEncoding(options.defaultEncoding)) {
    throw new ERR_UNKNOWN_ENCODING(options.defaultEncoding);
  }
  this.defaultEncoding = options.defaultEncoding || 'utf8';
  this.encoding = options.encoding || null;
  this.decoder = this.encoding ? new StringDecoder(this.encoding) : null;
  if (this.encoding && !Buffer.isEncoding(this.encoding)) {
    throw new ERR_INVALID_ARG_VALUE('options.encoding', this.encoding);
  }
  this.awaitDrainWriters = null;
  this.multiAwaitDrain = false;
}
_attachStateAccessors(ReadableState.prototype);

function Readable(options) {
  if (!(this instanceof Readable) && !(this instanceof Duplex)) {
    return new Readable(options);
  }
  const isDuplex = this instanceof Duplex;
  if (!isDuplex) {
    Stream.call(this, options);
  }
  const state = new ReadableState(options, this, isDuplex);
  this._readableState = state;
  if (options) {
    if (typeof options.read === 'function') this._read = options.read;
    if (typeof options.destroy === 'function') this._destroy = options.destroy;
    if (typeof options.construct === 'function') this._construct = options.construct;
  }
  if (!isDuplex) {
    _applySignalOption(this, options);
    _initConstruct(this, () => {
      if (state.needReadable || state.flowing) {
        maybeReadMore(this, state);
      }
    });
  }
}
Object.setPrototypeOf(Readable.prototype, Stream.prototype);
Object.setPrototypeOf(Readable, Stream);
Readable.ReadableState = ReadableState;

Readable.prototype._read = function _read() {
  throw new ERR_METHOD_NOT_IMPLEMENTED('_read()');
};
Readable.prototype._destroy = function _destroy(err, cb) { cb(err); };

Readable.prototype.setEncoding = function setEncoding(enc) {
  if (enc == null) enc = 'utf8';
  if (!Buffer.isEncoding(enc)) {
    throw new ERR_INVALID_ARG_VALUE('encoding', enc);
  }
  const state = this._readableState;
  state.encoding = enc;
  state.decoder = new StringDecoder(enc);
  if (state.buffer.length > 0) {
    let str = '';
    for (let i = 0; i < state.buffer.length; i++) {
      str += state.decoder.write(state.buffer[i]);
    }
    if (state.ended) {
      str += state.decoder.end();
    }
    state.buffer = str ? [str] : [];
    state.length = str.length;
  }
  return this;
};

Readable.prototype.push = function push(chunk, encoding) {
  return readableAddChunk(this, chunk, encoding, false);
};

Readable.prototype.unshift = function unshift(chunk, encoding) {
  return readableAddChunk(this, chunk, encoding, true);
};

function readableAddChunk(stream, chunk, encoding, addToFront) {
  const state = stream._readableState;
  if (chunk === null) {
    state.reading = false;
    onEofChunk(stream, state);
    return false;
  }
  if (state.destroyed) return false;
  if (!state.objectMode) {
    if (typeof chunk === 'string') {
      encoding = encoding || state.defaultEncoding;
      if (state.encoding !== encoding) {
        if (addToFront && state.encoding) {
          chunk = Buffer.from(chunk, encoding).toString(state.encoding);
        } else {
          chunk = Buffer.from(chunk, encoding);
          encoding = '';
        }
      }
    } else if (ArrayBuffer.isView(chunk)) {
      if (!Buffer.isBuffer(chunk)) {
        chunk = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      }
    } else if (chunk !== undefined) {
      destroyImpl.errorOrDestroy(stream, new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Buffer', 'TypedArray', 'DataView'], chunk));
      return false;
    }
  }
  if (state.ended && !addToFront) {
    destroyImpl.errorOrDestroy(stream, new ERR_STREAM_PUSH_AFTER_EOF());
    return false;
  }
  if (addToFront && state._didEmitEnd) {
    destroyImpl.errorOrDestroy(stream, new ERR_STREAM_UNSHIFT_AFTER_END_EVENT());
    return false;
  }
  if (state.decoder && typeof chunk !== 'string' && ArrayBuffer.isView(chunk)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    chunk = state.decoder.write(buf);
    if (chunk.length === 0 && !state.objectMode) {
      if (!addToFront) state.reading = false;
      maybeReadMore(stream, state);
      return state.length < state.highWaterMark;
    }
  }
  if (!addToFront) state.reading = false;

  if (state.flowing && state.length === 0 && !state.sync && stream.listenerCount('data') > 0) {
    state.dataEmitted = true;
    stream.emit('data', chunk);
    maybeReadMore(stream, state);
  } else {
    const len = state.objectMode ? 1 : chunk.length;
    if (len > 0 || state.objectMode) {
      if (addToFront) {
        if (state._didEmitEnd) {
          destroyImpl.errorOrDestroy(stream, new ERR_STREAM_UNSHIFT_AFTER_END_EVENT());
          return false;
        }
        if (state.endEmitted) {
          state.endEmitted = false;
          stream.readable = true;
        }
        state.buffer.unshift(chunk);
      } else {
        state.buffer.push(chunk);
      }
      state.length += len;
    }
    if (state.needReadable) emitReadable(stream, state);
    maybeReadMore(stream, state);
  }
  return !state.ended && (state.needReadable || state.length < state.highWaterMark || state.length === 0);
}

function onEofChunk(stream, state) {
  if (state.ended) return;
  if (state.decoder) {
    const rem = state.decoder.end();
    if (rem && rem.length > 0) {
      state.buffer.push(rem);
      state.length += state.objectMode ? 1 : rem.length;
    }
  }
  state.ended = true;
  if (state.sync) {
    emitReadable(stream, state);
  } else if (state.length === 0 && state.flowing && !state.readableListening && !state.emittedReadable) {
    endReadable(stream, state);
  } else {
    state.needReadable = false;
    if (state.readingMore) {
      state.emittedReadable = true;
      emitReadable_(stream, state);
    } else if (!state.emittedReadable) {
      state.emittedReadable = true;
      process.nextTick(emitReadable_, stream, state);
    }
  }
}

function emitReadable(stream, state) {
  state.needReadable = false;
  if (!state.emittedReadable) {
    state.emittedReadable = true;
    process.nextTick(emitReadable_, stream, state);
  }
}

function emitReadable_(stream, state) {
  if (!state.destroyed && !state.errored && (state.length > 0 || state.ended)) {
    stream.emit('readable');
  }
  state.emittedReadable = false;
  state.needReadable = !state.flowing && !state.ended && state.length <= state.highWaterMark;
  flow(stream, state);
}

function maybeReadMore(stream, state) {
  if (!state.readingMore && state.constructed) {
    state.readingMore = true;
    process.nextTick(() => {
      while (!state.reading && !state.ended && (state.length < state.highWaterMark || (state.flowing && state.length === 0))) {
        const before = state.length;
        stream.read(0);
        if (before === state.length) break;
      }
      state.readingMore = false;
    });
  }
}

Readable.prototype.read = function read(n) {
  const state = this._readableState;
  const nOrig = n;
  if (typeof n !== 'number' || n > 0) state.emittedReadable = false;
  if (n === 0 && state.needReadable && ((state.highWaterMark !== 0 ? state.length >= state.highWaterMark : state.length > 0) || state.ended)) {
    if (state.length === 0 && state.ended) endReadable(this, state);
    else emitReadable(this, state);
    return null;
  }
  if (n === undefined || n === null) {
    n = NaN;
  }
  if (n === 0 && state.ended) {
    if (state.length === 0) endReadable(this, state);
    return null;
  }
  if (state.length === 0 && !state.ended) {
    state.needReadable = true;
  }
  let doRead = state.needReadable;
  const toRead = Number.isNaN(n)
    ? (state.flowing && state.buffer.length > 1 ? (state.objectMode ? 1 : state.buffer[0].length) : state.length)
    : n;
  if (state.length === 0 || state.length - toRead < state.highWaterMark) {
    doRead = true;
  }
  if (state.ended || state.reading || state.destroyed || state.errored || !state.constructed) {
    doRead = false;
  } else if (doRead) {
    state.reading = true;
    state.sync = true;
    if (state.length === 0) state.needReadable = true;
    try {
      this._read(state.highWaterMark);
    } catch (err) {
      destroyImpl.errorOrDestroy(this, err);
    }
    state.sync = false;
    if (!state.reading) n = nOrig;
  }

  let ret = null;
  if (n > state.length && !state.ended && !state.objectMode) {
    // Not enough data yet and stream hasn't ended: return null.
  } else if (n !== 0 && state.length > 0) {
    if (state.objectMode) {
      ret = state.buffer.shift();
      state.length -= 1;
    } else if (state.flowing && (n === undefined || Number.isNaN(n)) && state.buffer.length > 1) {
      ret = state.buffer.shift();
      state.length -= ret.length;
    } else if (Number.isNaN(n) || n === undefined || n >= state.length) {
      if (state.buffer.length === 1) ret = state.buffer.shift();
      else if (typeof state.buffer[0] === 'string') ret = state.buffer.splice(0).join('');
      else ret = Buffer.concat(state.buffer.splice(0));
      state.buffer.length = 0;
      state.length = 0;
    } else if (n > 0) {
      if (typeof state.buffer[0] === 'string') {
        const joined = state.buffer.join('');
        ret = joined.slice(0, n);
        const rem = joined.slice(n);
        state.buffer = rem ? [rem] : [];
        state.length = rem.length;
      } else {
        const out = Buffer.allocUnsafe(n);
        let off = 0;
        while (off < n && state.buffer.length > 0) {
          const head = state.buffer[0];
          const take = Math.min(n - off, head.length);
          head.copy(out, off, 0, take);
          off += take;
          if (take === head.length) state.buffer.shift();
          else state.buffer[0] = head.subarray(take);
        }
        ret = out;
        state.length -= n;
      }
    }
  }

  if (ret === null) {
    state.needReadable = state.length <= state.highWaterMark && !state.ended;
  } else {
    state.needReadable = state.length === 0 && !state.ended;
    state.dataEmitted = true;
    this.emit('data', ret);
  }
  if (state.length === 0 && state.ended) {
    endReadable(this, state);
  }
  return ret;
};

function flow(stream, state) {
  while (state.flowing && stream.read() !== null) {}
}

function endReadable(stream, state) {
  if (!state.endEmitted && !state._endScheduled && !state.destroyed) {
    state._endScheduled = true;
    process.nextTick(() => {
      state._endScheduled = false;
      if (state.destroyed || state.length > 0 || state.endEmitted) return;
      state.endEmitted = true;
      stream.readable = false;
      stream.emit('end');
      state._didEmitEnd = true;
      if (stream._writableState && !stream.allowHalfOpen && !stream._writableState.ended && !state.destroyed) {
        onendDuplex.call(stream);
      }
      _maybeAutoDestroy(stream);
    });
  }
}

Readable.prototype.pause = function pause() {
  const state = this._readableState;
  if (state.flowing !== false) {
    state.flowing = false;
    this.emit('pause');
  }
  state[kPaused] = true;
  return this;
};

Readable.prototype.resume = function resume() {
  const state = this._readableState;
  if (!state.flowing) {
    state.flowing = !state.readableListening;
    if (!state.resumeScheduled) {
      state.resumeScheduled = true;
      process.nextTick(() => {
        state.resumeScheduled = false;
        if (!state.destroyed && state[kPaused] !== true) {
          state.flowing = !state.readableListening;
          this.emit('resume');
          flow(this, state);
          if (state.flowing && !state.reading) this.read(0);
        }
      });
    }
  }
  state[kPaused] = false;
  return this;
};

Readable.prototype.isPaused = function isPaused() {
  const state = this._readableState;
  return state[kPaused] === true || state.flowing === false;
};

Readable.prototype.pipe = function pipe(dest, options) {
  const state = this._readableState;
  state.pipeActive = true;
  const res = Stream.prototype.pipe.call(this, dest, options);
  if (!dest.writableNeedDrain && !state.endEmitted) {
    if (!state.readableListening) state.flowing = true;
    this.resume();
  }
  return res;
};

Readable.prototype.unpipe = function unpipe(dest) {
  const state = this._readableState;
  if (state.pipes.length === 0) return this;
  if (!dest) {
    const dests = state.pipes.slice();
    for (let i = 0; i < dests.length; i++) {
      this.unpipe(dests[i]);
    }
    state.pipeActive = false;
    return this;
  }
  const idx = state.pipes.indexOf(dest);
  if (idx === -1) return this;
  state.pipes.splice(idx, 1);
  if (state.pipeCleanups) {
    const list = state.pipeCleanups.get(dest);
    if (list && list.length > 0) {
      const entry = list.shift();
      if (list.length === 0) state.pipeCleanups.delete(dest);
      entry.cleanup();
    }
  }
  let wasWaiting = false;
  if (state.awaitDrainWriters === dest) {
    state.awaitDrainWriters = null;
    wasWaiting = true;
  } else if (state.awaitDrainWriters instanceof Set && state.awaitDrainWriters.has(dest)) {
    state.awaitDrainWriters.delete(dest);
    wasWaiting = true;
  }
  const hasDataListeners = this.listenerCount('data') > 0;
  if (state.pipes.length === 0) {
    state.pipeActive = false;
    if (!hasDataListeners) if (!state.endEmitted) this.pause();
  }
  if (typeof dest.emit === 'function') dest.emit('unpipe', this, { hasUnpiped: true });
  if (wasWaiting) {
    const pending = state.awaitDrainWriters instanceof Set
      ? state.awaitDrainWriters.size
      : (state.awaitDrainWriters ? 1 : 0);
    if (pending === 0 && (state.pipes.length > 0 || hasDataListeners) && this.readable) {
      this.resume();
    }
  }
  return this;
};

Readable.prototype.on = function on(type, listener) {
  const res = Stream.prototype.on.call(this, type, listener);
  const state = this._readableState;
  if (type === 'data') {
    state.readableListening = this.listenerCount('readable') > 0;
    if (state.flowing !== false && (state.pipeActive || (listener && listener[kAutoResume] !== true))) {
      this._autoResuming = true;
      try {
        this.resume();
      } finally {
        this._autoResuming = false;
      }
    }
  } else if (type === 'readable') {
    state.readableListening = true;
    state.emittedReadable = false;
    state.needReadable = true;
    if (state.flowing) {
      state.flowing = false;
      this.emit('pause');
    } else {
      state.flowing = false;
    }
    process.nextTick(() => {
      if (!state.destroyed && this.listenerCount('readable') > 0) {
        if (state.length > 0 || (state.ended && !state.endEmitted)) {
          emitReadable(this, state);
        } else {
          this.read(0);
        }
      }
    });
  }
  return res;
};
Readable.prototype.addListener = Readable.prototype.on;
function updateReadableListening(self) {
  const state = self._readableState;
  state.readableListening = self.listenerCount('readable') > 0;
  if (state.resumeScheduled && state[kPaused] === true) {
    state.flowing = false;
  } else if (state.readableListening) {
    state.flowing = false;
  } else if (!state[kPaused] && (state.pipes.length > 0 || self.listenerCount('data') > 0)) {
    self.resume();
  } else if (state.flowing === false) {
    state.flowing = null;
  }
}

Readable.prototype.removeListener = function removeListener(type, listener) {
  const res = Stream.prototype.removeListener.call(this, type, listener);
  if (type === 'readable') {
    process.nextTick(updateReadableListening, this);
  }
  return res;
};
Readable.prototype.off = Readable.prototype.removeListener;
Readable.prototype.removeAllListeners = function removeAllListeners(type) {
  const res = arguments.length === 0
    ? Stream.prototype.removeAllListeners.call(this)
    : Stream.prototype.removeAllListeners.call(this, type);
  if (type === 'readable' || type === undefined) {
    this._readableState.readableListening = false;
  }
  return res;
};

Readable.prototype.wrap = function wrap(stream) {
  const paused = stream.isPaused ? stream.isPaused() : false;
  stream.on('data', (chunk) => {
    if (!this.push(chunk) && stream.pause) stream.pause();
  });
  stream.on('end', () => this.push(null));
  stream.on('error', (err) => destroyImpl.errorOrDestroy(this, err));
  stream.on('close', () => {
    if (!this.destroyed && !this._readableState.ended) this.destroy();
  });
  this._read = () => {
    if (stream.resume) stream.resume();
  };
  if (paused) this.pause();
  return this;
};

Readable.prototype.destroy = destroyImpl.destroy;
Readable.prototype._undestroy = destroyImpl.undestroy;
Readable.prototype[Symbol.dispose] = function() { this.destroy(); };
Readable.prototype[Symbol.asyncDispose] = async function() {
  if (!this.destroyed) this.destroy();
  if (!this.closed) await new Promise((resolve) => this.once('close', resolve));
};

Object.defineProperties(Readable.prototype, {
  readable: {
    get() {
      const r = this._readableState;
      return !!r && r.readable !== false && !r.destroyed && !r.endEmitted;
    },
    set(v) { if (this._readableState) this._readableState.readable = !!v; },
    configurable: true,
  },
  readableDidRead: { get() { return !!(this._readableState && this._readableState.dataEmitted); }, configurable: true },
  readableAborted: { get() { const r = this._readableState; return !!(r && r.readable !== false && (r.destroyed || r.errored) && !r.endEmitted); }, configurable: true },
  readableHighWaterMark: { get() { return this._readableState ? this._readableState.highWaterMark : 0; }, configurable: true },
  readableObjectMode: { get() { return !!(this._readableState && this._readableState.objectMode); }, configurable: true },
  readableLength: { get() { return this._readableState ? this._readableState.length : 0; }, configurable: true },
  readableEnded: { get() { return !!(this._readableState && this._readableState.endEmitted); }, configurable: true },
  readableFlowing: { get() { return this._readableState ? this._readableState.flowing : null; }, configurable: true },
  readableEncoding: { get() { return this._readableState ? this._readableState.encoding : null; }, configurable: true },
  destroyed: {
    get() {
      const w = this._writableState;
      const r = this._readableState;
      return !!(w?.destroyed || r?.destroyed);
    },
    set(val) {
      if (this._readableState) this._readableState.destroyed = !!val;
      if (this._writableState) this._writableState.destroyed = !!val;
    },
    configurable: true,
  },
  closed: {
    get() {
      const w = this._writableState;
      const r = this._readableState;
      return !!(w?.closed || r?.closed);
    },
    configurable: true,
  },
  errored: {
    get() {
      const w = this._writableState;
      const r = this._readableState;
      return w?.errored || r?.errored || null;
    },
    configurable: true,
  },
});

Readable.prototype.iterator = function iterator(options) {
  if (options !== undefined) validateObject(options, 'options');
  else options = {};
  const destroyOnReturn = options?.destroyOnReturn !== false;
  const origStream = this;
  const stream = typeof this.read === 'function'
    ? this
    : new Readable({ objectMode: true, autoDestroy: false }).wrap(this);
  let error = null;
  let errored = false;
  let ended = !!(stream._readableState?.endEmitted || stream.closed || stream._readableState?.closed);
  let onResolve = null;

  const onReadable = () => {
    if (onResolve) {
      const cb = onResolve;
      onResolve = null;
      cb();
    }
  };
  const onError = (err) => {
    errored = true;
    error = err;
    ended = true;
    cleanup();
    if (destroyOnReturn && origStream !== stream) {
      if (typeof origStream.destroy === 'function') origStream.destroy();
      else if (typeof origStream.close === 'function') origStream.close();
    }
    onReadable();
  };
  const onEnd = () => {
    ended = true;
    cleanup();
    onReadable();
  };
  const onClose = () => {
    ended = true;
    if (stream._readableState?.errored && !errored) {
      errored = true;
      error = stream._readableState.errored;
    }
    cleanup();
    onReadable();
  };
  const cleanup = () => {
    stream.removeListener('readable', onReadable);
    stream.removeListener('error', onError);
    stream.removeListener('end', onEnd);
    stream.removeListener('close', onClose);
    if (stream._readableState?.errored && !stream._readableState.errorEmitted && stream.listenerCount('error') === 0) {
      stream.once('error', () => {});
    }
  };
  stream.on('readable', onReadable);
  stream.on('error', onError);
  stream.on('end', onEnd);
  stream.on('close', onClose);

  let finished = false;
  let pendingNext = null;
  async function doNext() {
    if (finished) return { value: undefined, done: true };
    while (true) {
      if (errored) {
        finished = true;
        const e = error;
        error = null;
        return Promise.reject(e);
      }
      if (stream.destroyed && stream._readableState?.errored) {
        finished = true;
        cleanup();
        return Promise.reject(stream._readableState.errored);
      }
      const chunk = stream.read();
      if (chunk !== null) {
        return { value: chunk, done: false };
      }
      const isClosed = !!(stream.closed || stream._readableState?.closed || (stream.destroyed && stream._readableState?.emitClose === false));
      if (ended || stream._readableState?._didEmitEnd || isClosed) {
        finished = true;
        if (stream._readableState?.errored && !errored) {
          cleanup();
          return Promise.reject(stream._readableState.errored);
        }
        if (stream.destroyed && !stream._readableState?._didEmitEnd && !stream._readableState?.endEmitted) {
          cleanup();
          return Promise.reject(new ERR_STREAM_PREMATURE_CLOSE());
        }
        cleanup();
        if (destroyOnReturn && origStream !== stream) {
          if (typeof origStream.destroy === 'function') origStream.destroy();
          else if (typeof origStream.close === 'function') origStream.close();
        }
        return { value: undefined, done: true };
      }
      await new Promise((resolve) => {
        onResolve = resolve;
      });
    }
  }

  return {
    get stream() { return origStream; },
    next() {
      const p = pendingNext ? pendingNext.then(doNext, doNext) : doNext();
      pendingNext = p.catch(() => {});
      return p;
    },
    async return(value) {
      finished = true;
      cleanup();
      const swallowErr = () => {};
      if (destroyOnReturn && !stream.destroyed && !stream._readableState?.endEmitted) {
        if (typeof stream.on === 'function' && stream.listenerCount('error') === 0) {
          stream.on('error', swallowErr);
        }
        if (typeof stream.destroy === 'function') stream.destroy();
        else if (typeof stream.close === 'function') stream.close();
      }
      if (destroyOnReturn && origStream !== stream) {
        if (typeof origStream.on === 'function' && origStream.listenerCount('error') === 0) {
          origStream.on('error', swallowErr);
        }
        if (typeof origStream.destroy === 'function') origStream.destroy();
        else if (typeof origStream.close === 'function') origStream.close();
      }
      return { value, done: true };
    },
    async throw(err) {
      finished = true;
      cleanup();
      if (!stream.destroyed) stream.destroy(err);
      throw err;
    },
    [Symbol.asyncIterator]() { return this; },
  };
};

Readable.prototype[Symbol.asyncIterator] = function() {
  return typeof this.iterator === 'function'
    ? this.iterator()
    : Readable.prototype.iterator.call(this);
};

Readable.from = function from(iterable, opts) {
  if (iterable === undefined || iterable === null) {
    throw new ERR_INVALID_ARG_TYPE('iterable', ['Iterable', 'AsyncIterable'], iterable);
  }
  const objectMode = opts?.objectMode !== undefined ? !!opts.objectMode : true;
  if (typeof iterable === 'string' || Buffer.isBuffer(iterable)) {
    iterable = [iterable];
  }
  let iterator;
  let isAsync = false;
  if (typeof iterable[Symbol.asyncIterator] === 'function') {
    iterator = iterable[Symbol.asyncIterator]();
    isAsync = true;
  } else if (typeof iterable[Symbol.iterator] === 'function') {
    iterator = iterable[Symbol.iterator]();
  } else if (typeof iterable.next === 'function') {
    iterator = iterable;
    isAsync = true;
  } else {
    throw new ERR_INVALID_ARG_TYPE('iterable', ['Iterable', 'AsyncIterable'], iterable);
  }

  let needReading = false;
  let reading = false;
  const readable = new Readable({
    objectMode,
    ...opts,
    read() {
      needReading = true;
      if (!reading) next();
    },
    destroy(err, cb) {
      if (iterator && typeof iterator.return === 'function') {
        Promise.resolve().then(() => iterator.return()).then(() => cb(err), () => cb(err));
      } else {
        cb(err);
      }
    },
  });

  async function next() {
    reading = true;
    try {
      while (needReading && !readable.destroyed) {
        needReading = false;
        const { value, done } = isAsync ? await iterator.next() : iterator.next();
        if (done) {
          readable.push(null);
          break;
        }
        const resolved = value instanceof Promise ? await value : value;
        if (readable.destroyed) break;
        if (resolved === null) throw new ERR_STREAM_NULL_VALUES();
        if (readable.push(resolved)) needReading = true;
        if (!isAsync && needReading) await Promise.resolve();
      }
    } catch (err) {
      readable.destroy(err);
    } finally {
      reading = false;
    }
  }
  return readable;
};

// Readable Iterator Operators (.map, .filter, .forEach, .toArray, .some, .every, .find, .reduce, .drop, .take, .flatMap)
function _validateIterOptions(options) {
  if (options === undefined) return {};
  validateObject(options, 'options');
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  if (options.concurrency !== undefined) {
    if (typeof options.concurrency !== 'number' || !Number.isInteger(options.concurrency) || options.concurrency < 1) {
      throw new ERR_OUT_OF_RANGE('options.concurrency', '>= 1', options.concurrency);
    }
  }
  return options;
}

function _raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new AbortError(undefined, { cause: signal.reason }));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new AbortError(undefined, { cause: signal.reason }));
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); }
    );
  });
}

async function* _concurrentMap(src, fn, options, mode) {
  const concurrency = options?.concurrency ?? 1;
  const highWaterMark = options?.highWaterMark !== undefined
    ? options.highWaterMark
    : (concurrency - 1);
  const maxBuffered = Math.max(0, highWaterMark);
  const signal = options?.signal;
  if (signal?.aborted) throw new AbortError(undefined, { cause: signal.reason });
  const it = src[Symbol.asyncIterator]();
  const queue = [];
  let inFlight = 0;
  let completedBuffered = 0;
  let exhausted = false;
  let pumping = false;
  let sourceError = null;
  let wakeYield = null;

  const notifyYield = () => {
    if (wakeYield) {
      const r = wakeYield;
      wakeYield = null;
      r();
    }
  };

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (!exhausted && !sourceError && inFlight < concurrency &&
             (queue.length === 0 || !queue[0].settled || completedBuffered < maxBuffered)) {
        if (signal?.aborted) {
          sourceError = new AbortError(undefined, { cause: signal.reason });
          notifyYield();
          break;
        }
        let next;
        try {
          next = await _raceAbort(it.next(), signal);
        } catch (err) {
          sourceError = err;
          notifyYield();
          break;
        }
        if (next.done) {
          exhausted = true;
          notifyYield();
          break;
        }
        const val = next.value;
        inFlight++;
        const entry = { val, settled: false, value: undefined, error: null, hasError: false };
        queue.push(entry);
        const p = _raceAbort(Promise.resolve().then(() => fn(val, { signal })), signal);
        p.then(
          (res) => {
            entry.settled = true;
            entry.value = res;
            inFlight--;
            completedBuffered++;
            notifyYield();
            pump();
          },
          (err) => {
            entry.settled = true;
            entry.hasError = true;
            entry.error = err;
            inFlight--;
            completedBuffered++;
            notifyYield();
          }
        );
      }
    } finally {
      pumping = false;
      if (!exhausted && !sourceError && inFlight < concurrency &&
          (queue.length === 0 || !queue[0].settled || completedBuffered < maxBuffered)) {
        pump();
      }
    }
  }

  let threw = false;
  try {
    pump();
    while (true) {
      while (queue.length === 0 && !exhausted && !sourceError) {
        await new Promise((r) => { wakeYield = r; });
      }
      if (queue.length === 0) {
        if (sourceError) throw sourceError;
        break;
      }
      const item = queue[0];
      while (!item.settled && !sourceError) {
        if (signal?.aborted) throw new AbortError(undefined, { cause: signal.reason });
        await new Promise((r) => { wakeYield = r; });
      }
      if (!item.settled && sourceError) throw sourceError;
      queue.shift();
      completedBuffered = Math.max(0, completedBuffered - 1);
      if (item.hasError) throw item.error;
      if (signal?.aborted) throw new AbortError(undefined, { cause: signal.reason });
      if (mode === 'map') {
        yield item.value;
      } else if (mode === 'filter') {
        if (item.value) yield item.val;
      } else if (mode === 'flatMap') {
        const res = item.value;
        if (res != null && (typeof res[Symbol.asyncIterator] === 'function' || typeof res[Symbol.iterator] === 'function')) {
          yield* res;
        }
      }
      pump();
    }
  } catch (err) {
    threw = true;
    throw err;
  } finally {
    if (typeof it.return === 'function') {
      if (threw) {
        setImmediate(() => Promise.resolve(it.return()).catch(() => {}));
      } else {
        try { await it.return(); } catch {}
      }
    }
  }
}

Readable.prototype.map = function map(fn, options) {
  validateFunction(fn, 'fn');
  options = _validateIterOptions(options);
  const hwm = options?.highWaterMark ?? (options?.concurrency ?? 1);
  return Readable.from(_concurrentMap(this, fn, options, 'map'), { highWaterMark: hwm, signal: options?.signal });
};

Readable.prototype.filter = function filter(fn, options) {
  validateFunction(fn, 'fn');
  options = _validateIterOptions(options);
  const hwm = options?.highWaterMark ?? (options?.concurrency ?? 1);
  return Readable.from(_concurrentMap(this, fn, options, 'filter'), { highWaterMark: hwm, signal: options?.signal });
};

Readable.prototype.flatMap = function flatMap(fn, options) {
  validateFunction(fn, 'fn');
  options = _validateIterOptions(options);
  const hwm = options?.highWaterMark ?? (options?.concurrency ?? 1);
  return Readable.from(_concurrentMap(this, fn, options, 'flatMap'), { highWaterMark: hwm, signal: options?.signal });
};

Readable.prototype.drop = function drop(limit, options) {
  limit = Number(limit);
  if (Number.isNaN(limit)) limit = 0;
  if (limit < 0) throw new ERR_OUT_OF_RANGE('limit', '>= 0', limit);
  if (options !== undefined) validateObject(options, 'options');
  else options = {};
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  const src = this;
  return Readable.from((async function* () {
    let rem = Math.floor(limit);
    for await (const val of src) {
      if (rem > 0) { rem--; continue; }
      yield val;
    }
  })(), { signal: options?.signal });
};

Readable.prototype.take = function take(limit, options) {
  limit = Number(limit);
  if (Number.isNaN(limit)) limit = 0;
  if (limit < 0) throw new ERR_OUT_OF_RANGE('limit', '>= 0', limit);
  if (options !== undefined) validateObject(options, 'options');
  else options = {};
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  const src = this;
  return Readable.from((async function* () {
    let rem = Math.floor(limit);
    if (rem <= 0) return;
    for await (const val of src) {
      yield val;
      if (--rem <= 0) break;
    }
  })(), { signal: options?.signal });
};

Readable.prototype.forEach = async function forEach(fn, options) {
  validateFunction(fn, 'fn');
  options = _validateIterOptions(options);
  for await (const _ of _concurrentMap(this, fn, options, 'forEach')) {}
};

Readable.prototype.toArray = async function toArray(options) {
  if (options !== undefined) validateObject(options, 'options');
  else options = {};
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  const out = [];
  for await (const val of this) {
    if (options?.signal?.aborted) throw new AbortError(undefined, { cause: options.signal.reason });
    out.push(val);
  }
  return out;
};

Readable.prototype.some = async function some(fn, options) {
  validateFunction(fn, 'fn');
  if (options !== undefined) validateObject(options, 'options');
  else options = {};
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  for await (const val of this) {
    if (options?.signal?.aborted) throw new AbortError(undefined, { cause: options.signal.reason });
    if (await fn(val, { signal: options?.signal })) return true;
  }
  return false;
};

Readable.prototype.every = async function every(fn, options) {
  validateFunction(fn, 'fn');
  if (options !== undefined) validateObject(options, 'options');
  else options = {};
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  for await (const val of this) {
    if (options?.signal?.aborted) throw new AbortError(undefined, { cause: options.signal.reason });
    if (!(await fn(val, { signal: options?.signal }))) return false;
  }
  return true;
};

Readable.prototype.find = async function find(fn, options) {
  validateFunction(fn, 'fn');
  if (options !== undefined) validateObject(options, 'options');
  else options = {};
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  for await (const val of this) {
    if (options?.signal?.aborted) throw new AbortError(undefined, { cause: options.signal.reason });
    if (await fn(val, { signal: options?.signal })) return val;
  }
  return undefined;
};

Readable.prototype.reduce = async function reduce(fn, initialValue, options) {
  validateFunction(fn, 'fn');
  if (options !== undefined) validateObject(options, 'options');
  else options = {};
  let hasInit = arguments.length >= 2;
  let acc = initialValue;
  if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  for await (const val of this) {
    if (options?.signal?.aborted) throw new AbortError(undefined, { cause: options.signal.reason });
    if (!hasInit) {
      acc = val;
      hasInit = true;
    } else {
      acc = await fn(acc, val, { signal: options?.signal });
    }
  }
  if (!hasInit) throw new ERR_INVALID_ARG_TYPE('initialValue', 'any', initialValue);
  return acc;
};

Readable.isDisturbed = isDisturbed;
Readable.isErrored = isErrored;
Readable.isReadable = isReadable;

// ---------------------------------------------------------------------------
// Duplex (ES5 callable constructor combining Readable + Writable)
// ---------------------------------------------------------------------------

function Duplex(options) {
  if (!(this instanceof Duplex)) return new Duplex(options);
  Stream.call(this, options);
  Readable.call(this, options);
  Writable.call(this, options);
  this.allowHalfOpen = options ? options.allowHalfOpen !== false : true;
  if (options) {
    if (options.readable === false) {
      this._readableState.readable = false;
      this._readableState.ended = true;
      this._readableState.endEmitted = true;
      this._readableState._didEmitEnd = true;
    }
    if (options.writable === false) {
      this._writableState.writable = false;
      this._writableState.ending = true;
      this._writableState.ended = true;
      this._writableState.finished = true;
    }
    if (typeof options.destroy === 'function') this._destroy = options.destroy;
    if (typeof options.construct === 'function') this._construct = options.construct;
  }
  _applySignalOption(this, options);
  _initConstruct(this, () => {
    if (this._readableState.needReadable || this._readableState.flowing) {
      maybeReadMore(this, this._readableState);
    }
    clearBuffer(this, this._writableState);
  });
}

function onendDuplex() {
  if (!this.allowHalfOpen && this._writableState && !this._writableState.ended) {
    process.nextTick(() => {
      if (!this._writableState.ended && !this.destroyed) this.end();
    });
  }
}

Object.defineProperty(Writable, Symbol.hasInstance, {
  value(object) {
    if (Function.prototype[Symbol.hasInstance].call(this, object)) return true;
    if (this !== Writable) return false;
    return object != null && object._writableState instanceof WritableState;
  },
  configurable: true,
});

Object.setPrototypeOf(Duplex.prototype, Readable.prototype);
Object.setPrototypeOf(Duplex, Readable);
for (const key of Reflect.ownKeys(Writable.prototype)) {
  if (key === 'constructor' || key === 'pipe' || key === 'destroy' || key === 'destroyed' || key === 'closed' || key === 'errored' || key === Symbol.dispose || key === Symbol.asyncDispose) continue;
  const desc = Object.getOwnPropertyDescriptor(Writable.prototype, key);
  if (desc) Object.defineProperty(Duplex.prototype, key, desc);
}

Duplex.prototype._destroy = function _destroy(err, cb) { cb(err); };

Duplex.from = function duplexFrom(body) {
  if (body && isReadableNodeStream(body) && isWritableNodeStream(body)) return body;
  if (typeof body === 'function') {
    const pt = new PassThrough({ objectMode: true });
    pt.on('error', () => {});
    const out = body(pt);
    if (out && typeof out[Symbol.asyncIterator] === 'function') {
      const iter = out[Symbol.asyncIterator]();
      let reading = false;
      return new Duplex({
        objectMode: true,
        write(chunk, enc, cb) { pt.write(chunk, enc, cb); },
        final(cb) { if (pt._writableState.ending || pt._writableState.finished) cb(); else pt.end(cb); },
        read() {
          if (reading) return;
          reading = true;
          iter.next().then(
            ({ value, done }) => {
              reading = false;
              this.push(done ? null : value);
            },
            (err) => {
              reading = false;
              this.destroy(err);
            }
          );
        },
        destroy(err, cb) {
          if (typeof iter.return === 'function') iter.return().catch(() => {});
          pt.destroy(err);
          cb(err);
        },
      });
    }
    if (out && typeof out.then === 'function') {
      let promiseSettled = false;
      let finalCb = null;
      const d = new Duplex({
        objectMode: true,
        readable: false,
        write(chunk, enc, cb) {
          pt.write(chunk, enc, cb);
        },
        final(cb) {
          pt.end();
          if (promiseSettled) cb();
          else finalCb = cb;
        },
        destroy(err, cb) {
          pt.destroy(err);
          cb(err);
        },
      });
      out.then(
        (val) => {
          promiseSettled = true;
          if (val !== undefined) {
            const err = new ERR_INVALID_RETURN_VALUE('undefined', 'body', val);
            if (finalCb) { const cb = finalCb; finalCb = null; cb(err); }
            else d.destroy(err);
            return;
          }
          if (finalCb) { const cb = finalCb; finalCb = null; cb(null); }
          else d.end();
        },
        (err) => {
          promiseSettled = true;
          if (finalCb) { const cb = finalCb; finalCb = null; cb(err); }
          else d.destroy(err);
        }
      );
      return d;
    }
    throw new ERR_INVALID_RETURN_VALUE('Iterable, AsyncIterable or AsyncFunction', 'body', out);
  }
  if (body && typeof body.arrayBuffer === 'function') {
    return Duplex.from(body.arrayBuffer());
  }
  if (body && typeof body.getReader === 'function') {
    return Duplex.from(Readable.fromWeb(body));
  }
  if (body && typeof body.getWriter === 'function') {
    return Duplex.from(Writable.fromWeb(body));
  }
  if (body && isReadableNodeStream(body) && !isWritableNodeStream(body)) {
    const r = body;
    const d = new Duplex({
      objectMode: !!(r._readableState && r._readableState.objectMode),
      writable: false,
      read() {
        const c = r.read();
        if (c !== null) this.push(c);
      },
      destroy(err, cb) {
        if (typeof r.destroy === 'function') r.destroy(err);
        cb(err);
      },
    });
    r.on('readable', () => {
      let c;
      while ((c = r.read()) !== null) {
        if (!d.push(c)) break;
      }
    });
    r.on('end', () => d.push(null));
    r.on('error', (e) => d.destroy(e));
    return d;
  }
  if (body && isWritableNodeStream(body) && !isReadableNodeStream(body)) {
    const w = body;
    const d = new Duplex({
      objectMode: !!(w._writableState && w._writableState.objectMode),
      readable: false,
      write(chunk, enc, cb) { w.write(chunk, enc, cb); },
      final(cb) { w.end(cb); },
      destroy(err, cb) {
        if (typeof w.destroy === 'function') w.destroy(err);
        cb(err);
      },
    });
    w.on('error', (e) => d.destroy(e));
    return d;
  }
  if (body != null && typeof body === 'object' && !ArrayBuffer.isView(body) && (body.readable !== undefined || body.writable !== undefined)) {
    let r = body.readable || null;
    let w = body.writable || null;
    if (r && typeof r.getReader === 'function') r = Readable.fromWeb(r);
    if (w && typeof w.getWriter === 'function') w = Writable.fromWeb(w);
    if (r && !w) return Duplex.from(r);
    if (w && !r) return Duplex.from(w);
    const d = new Duplex({
      readableObjectMode: !!(r._readableState && r._readableState.objectMode),
      writableObjectMode: !!(w._writableState && w._writableState.objectMode),
      write(chunk, enc, cb) { w.write(chunk, enc, cb); },
      final(cb) { w.end(cb); },
      read() {
        let c;
        while ((c = r.read()) !== null) {
          if (!this.push(c)) break;
        }
      },
      destroy(err, cb) {
        if (typeof r.destroy === 'function' && !r.destroyed) r.destroy(err);
        if (w !== r && typeof w.destroy === 'function' && !w.destroyed) w.destroy(err);
        cb(err);
      },
    });
    r.on('readable', () => {
      let c;
      while ((c = r.read()) !== null) {
        if (!d.push(c)) break;
      }
    });
    r.on('end', () => d.push(null));
    r.on('error', (e) => d.destroy(e));
    if (w !== r) w.on('error', (e) => d.destroy(e));
    return d;
  }
  if (body && typeof body.then === 'function') {
    const d = new Duplex({
      objectMode: true,
      writable: false,
      read() {},
    });
    body.then(
      (val) => {
        if (val !== null && val !== undefined) d.push(val);
        d.push(null);
      },
      (err) => d.destroy(err)
    );
    return d;
  }
  if (body instanceof Uint8Array || typeof body === 'string') {
    const d = new Duplex({ writable: false });
    d.push(body);
    d.push(null);
    return d;
  }
  if (body && (typeof body[Symbol.asyncIterator] === 'function' || typeof body[Symbol.iterator] === 'function')) {
    const r = Readable.from(body);
    return new Duplex({
      objectMode: true,
      writable: false,
      read() {
        const chunk = r.read();
        if (chunk !== null) this.push(chunk);
        else {
          r.once('readable', () => {
            const c = r.read();
            if (c !== null) this.push(c);
          });
          r.once('end', () => this.push(null));
        }
      },
      destroy(err, cb) {
        r.destroy(err);
        cb(err);
      },
    });
  }
  throw new ERR_INVALID_ARG_TYPE('body', ['Duplex', 'Stream', 'Iterable', 'AsyncIterable', 'Function', 'string', 'Buffer'], body);
};

// ---------------------------------------------------------------------------
// Transform & PassThrough (ES5 callable constructors)
// ---------------------------------------------------------------------------

function prefinishTransform() {
  const wState = this._writableState;
  if (typeof this._flush === 'function' && !this.destroyed) {
    wState.pendingcb++;
    this._flush((err, data) => {
      wState.pendingcb--;
      if (err) {
        destroyImpl.errorOrDestroy(this, err);
        return;
      }
      if (data !== undefined && data !== null) this.push(data);
      this.push(null);
      finishMaybe(this, wState);
    });
  } else {
    this.push(null);
  }
}

function Transform(options) {
  if (!(this instanceof Transform)) return new Transform(options);
  Duplex.call(this, options);
  this._transformState = {
    writecb: null,
    needTransform: false,
    transforming: false,
  };
  this._readableState.sync = false;
  if (options) {
    if (typeof options.transform === 'function') this._transform = options.transform;
    if (typeof options.flush === 'function') this._flush = options.flush;
  }
  this.on('prefinish', prefinishTransform);
}
Object.setPrototypeOf(Transform.prototype, Duplex.prototype);
Object.setPrototypeOf(Transform, Duplex);

Transform.prototype._transform = function _transform(chunk, encoding, callback) {
  throw new ERR_METHOD_NOT_IMPLEMENTED('_transform()');
};
Transform.prototype._flush = function _flush(cb) { cb(); };
Transform.prototype._read = function _read() {
  const ts = this._transformState;
  if (ts && ts.writecb) {
    const cb = ts.writecb;
    ts.writecb = null;
    cb();
  }
};
Transform.prototype._write = function _write(chunk, encoding, callback) {
  const ts = this._transformState;
  ts.transforming = true;
  this._transform(chunk, encoding, (err, data) => {
    ts.transforming = false;
    if (err) { callback(err); return; }
    if (data !== undefined && data !== null) {
      this.push(data);
    }
    const rState = this._readableState;
    if (rState.destroyed || rState.ended || rState.needReadable || rState.length < rState.highWaterMark) {
      callback();
    } else {
      ts.writecb = callback;
    }
  });
};
Transform.prototype._final = function _final(cb) { cb(); };

function PassThrough(options) {
  if (!(this instanceof PassThrough)) return new PassThrough(options);
  Transform.call(this, options);
}
Object.setPrototypeOf(PassThrough.prototype, Transform.prototype);
Object.setPrototypeOf(PassThrough, Transform);
PassThrough.prototype._transform = function _transform(chunk, encoding, callback) {
  callback(null, chunk);
};

// Export constructors BEFORE loading internal/streams/{pipeline,compose,add-abort-signal}
// so their `require('internal/streams/duplex')` resolves cleanly with zero cycle issues.
Stream.Stream = Stream;
Stream.Readable = Readable;
Stream.Writable = Writable;
Stream.Duplex = Duplex;
Stream.Transform = Transform;
Stream.PassThrough = PassThrough;
Stream.isErrored = isErrored;
Stream.isDisturbed = isDisturbed;
Stream.isReadable = isReadable;
Stream.isWritable = isWritable;
function duplexPair(options) {
  const opts0 = { allowHalfOpen: true, ...options };
  const opts1 = { allowHalfOpen: true, ...options };
  let pendingCb0 = null;
  let pendingCb1 = null;
  let side0;
  let side1;

  side0 = new Duplex({
    ...opts0,
    read() {
      const cb = pendingCb1;
      pendingCb1 = null;
      if (cb) cb();
    },
    write(chunk, encoding, callback) {
      if (side1.destroyed) { callback(new ERR_STREAM_DESTROYED('write')); return; }
      if (side1.push(chunk, typeof chunk === 'string' ? encoding : undefined)) callback();
      else pendingCb0 = callback;
    },
    final(callback) {
      side1.push(null);
      callback();
    },
    destroy(err, callback) {
      const cb0 = pendingCb0;
      pendingCb0 = null;
      if (cb0) cb0(err);
      const cb1 = pendingCb1;
      pendingCb1 = null;
      if (cb1) cb1(err);
      callback(err);
    },
  });

  side1 = new Duplex({
    ...opts1,
    read() {
      const cb = pendingCb0;
      pendingCb0 = null;
      if (cb) cb();
    },
    write(chunk, encoding, callback) {
      if (side0.destroyed) { callback(new ERR_STREAM_DESTROYED('write')); return; }
      if (side0.push(chunk, typeof chunk === 'string' ? encoding : undefined)) callback();
      else pendingCb1 = callback;
    },
    final(callback) {
      side0.push(null);
      callback();
    },
    destroy(err, callback) {
      const cb1 = pendingCb1;
      pendingCb1 = null;
      if (cb1) cb1(err);
      const cb0 = pendingCb0;
      pendingCb0 = null;
      if (cb0) cb0(err);
      callback(err);
    },
  });

  return [side0, side1];
}

Stream.duplexPair = duplexPair;
Stream.isDestroyed = isDestroyed;
Stream.getDefaultHighWaterMark = getDefaultHighWaterMark;
Stream.setDefaultHighWaterMark = setDefaultHighWaterMark;
Stream._isUint8Array = (v) => v instanceof Uint8Array;
Stream._uint8ArrayToBuffer = (v) => Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
Readable.prototype[Symbol.for('Stream.toAsyncStreamable')] = function() {
  if (!Array.isArray(process.execArgv) || !process.execArgv.includes('--experimental-stream-iter')) {
    const err = new Error('The --experimental-stream-iter flag is required to use this feature');
    err.code = 'ERR_STREAM_ITER_MISSING_FLAG';
    throw err;
  }
  const self = this;
  const gen = (async function* () {
    for await (const chunk of self) {
      if (chunk !== null && chunk !== undefined) {
        if (chunk instanceof Uint8Array) {
          if (chunk.byteLength > 0) {
            const u8 = Buffer.isBuffer(chunk)
              ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
              : chunk;
            yield [u8];
          }
        } else if (typeof chunk === 'string') {
          if (chunk.length > 0) yield [Buffer.from(chunk)];
        } else {
          const { from } = require('stream/iter');
          for await (const b of from([chunk])) yield b;
        }
      }
    }
    if (self.destroyed && !self.readableEnded && !self._readableState?.ended) {
      throw new ERR_STREAM_PREMATURE_CLOSE();
    }
  })();
  gen.stream = self;
  return gen;
};

if (typeof process !== 'undefined') {
  if (process.stdout && typeof process.stdout === 'object' && !(process.stdout instanceof Writable)) {
    Object.setPrototypeOf(process.stdout, Writable.prototype);
  }
  if (process.stderr && typeof process.stderr === 'object' && !(process.stderr instanceof Writable)) {
    Object.setPrototypeOf(process.stderr, Writable.prototype);
  }
}

module.exports = Stream;

const { pipeline } = require('internal/streams/pipeline');
const { eos: finished } = require('internal/streams/end-of-stream');
const compose = require('internal/streams/compose');
const { addAbortSignal } = require('internal/streams/add-abort-signal');

// Node v20+ exports _isArrayBufferView on node:stream to signal ArrayBufferView support.
Object.defineProperty(Stream, '_isArrayBufferView', {
  value: ArrayBuffer.isView,
  writable: true,
  configurable: true,
  enumerable: false,
});
Stream.pipeline = pipeline;
Stream.finished = finished;
{
  const { promisify } = require('util');
  const sp = require('stream/promises');
  pipeline[promisify.custom] = sp.pipeline;
  finished[promisify.custom] = sp.finished;
}
Stream.compose = compose;
Stream.destroy = destroyImpl.destroyer;
Stream.addAbortSignal = addAbortSignal;
Readable.prototype.compose = function(stream, options) {
  if (stream == null || (typeof stream !== 'function' && typeof stream !== 'object')) {
    throw new ERR_INVALID_ARG_TYPE('stream', ['Iterable', 'AsyncIterable', 'Function', 'Stream'], stream);
  }
  if (options !== undefined) {
    validateObject(options, 'options');
    if (options.signal !== undefined) validateAbortSignal(options.signal, 'options.signal');
  }
  const res = compose(this, stream);
  if (options?.signal) return addAbortSignal(options.signal, res);
  return res;
};

Object.defineProperties(Stream, {
  promises: { get() { return require('stream/promises'); }, configurable: true, enumerable: true },
  consumers: { get() { return require('stream/consumers'); }, configurable: true, enumerable: true },
  web: { get() { return require('stream/web'); }, configurable: true, enumerable: true },
});

// Web Streams <-> Node Streams bridges (toWeb / fromWeb)
Readable.toWeb = function toWeb(streamReadable, options) {
  const { ReadableStream } = require('internal/webstreams');
  if (!streamReadable || typeof streamReadable.on !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('streamReadable', 'Readable', streamReadable);
  }
  let wasCanceled = false;
  let controllerRef = null;
  let paused = false;
  if (options !== undefined) {
    validateObject(options, 'options');
    if (options.type !== undefined && options.type !== 'bytes') {
      throw new ERR_INVALID_ARG_VALUE('options.type', options.type);
    }
  }
  const isBytes = options?.type === 'bytes' || options?.readableType === 'bytes';
  const rs = new ReadableStream({
    type: isBytes ? 'bytes' : undefined,
    start(controller) {
      controllerRef = controller;
      streamReadable.pause();
      streamReadable.on('data', (chunk) => {
        if (wasCanceled) return;
        const buf = chunk instanceof Uint8Array
          ? (isBytes ? new Uint8Array(chunk) : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
          : chunk;
        try {
          controller.enqueue(buf);
        } catch {}
        if (!wasCanceled && controller.desiredSize !== null && controller.desiredSize <= 0) {
          paused = true;
          streamReadable.pause();
        }
      });
      const closeController = () => {
        try { controller.close(); } catch {}
        if (isBytes && controller.byobRequest) {
          try { controller.byobRequest.respond(0); } catch {}
        }
      };
      streamReadable.on('end', () => {
        if (wasCanceled) return;
        closeController();
      });
      streamReadable.on('error', (err) => {
        if (wasCanceled) return;
        try { controller.error(err); } catch {}
      });
      streamReadable.on('close', () => {
        if (wasCanceled) return;
        if (!streamReadable.readableEnded && !streamReadable.errored) {
          closeController();
        }
      });
    },
    pull() {
      paused = false;
      if (!wasCanceled) streamReadable.resume();
    },
    cancel(reason) {
      wasCanceled = true;
      if (typeof streamReadable.destroy === 'function' && !streamReadable.destroyed) {
        streamReadable.destroy(reason instanceof Error ? reason : undefined);
      }
    },
  }, options && options.strategy);
  return rs;
};

Readable.fromWeb = function fromWeb(readableStream, options) {
  if (!readableStream || typeof readableStream.getReader !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('readableStream', 'ReadableStream', readableStream);
  }
  const reader = readableStream.getReader();
  let reading = false;
  const r = new Readable({
    ...options,
    read() {
      if (reading) return;
      reading = true;
      const pump = () => {
        reader.read().then(({ value, done }) => {
          if (r.destroyed) { reading = false; return; }
          if (done) {
            reading = false;
            r.push(null);
            return;
          }
          if (r.push(value)) {
            pump();
          } else {
            reading = false;
          }
        }, (err) => {
          reading = false;
          if (!r.destroyed) r.destroy(err);
        });
      };
      pump();
    },
    destroy(err, cb) {
      Promise.resolve(reader.cancel(err)).then(() => cb(err), () => cb(err));
    },
  });
  return r;
};

Writable.toWeb = function toWeb(streamWritable) {
  const { WritableStream } = require('internal/webstreams');
  if (!streamWritable || typeof streamWritable.write !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('streamWritable', 'Writable', streamWritable);
  }
  return new WritableStream({
    write(chunk) {
      return new Promise((resolve, reject) => {
        const ok = streamWritable.write(chunk, (err) => {
          if (err) reject(err);
          else if (!ok) resolve();
        });
        if (ok) resolve();
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        streamWritable.end((err) => err ? reject(err) : resolve());
      });
    },
    abort(reason) {
      if (typeof streamWritable.destroy === 'function') {
        streamWritable.destroy(reason instanceof Error ? reason : undefined);
      }
    },
  });
};

Writable.fromWeb = function fromWeb(writableStream, options) {
  if (!writableStream || typeof writableStream.getWriter !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('writableStream', 'WritableStream', writableStream);
  }
  const writer = writableStream.getWriter();
  return new Writable({
    ...options,
    write(chunk, _enc, cb) {
      writer.write(chunk).then(() => cb(), (err) => cb(err));
    },
    final(cb) {
      writer.close().then(() => cb(), (err) => cb(err));
    },
    destroy(err, cb) {
      writer.abort(err).then(() => cb(err), () => cb(err));
    },
  });
};

Duplex.toWeb = function toWeb(streamDuplex, options) {
  return {
    readable: Readable.toWeb(streamDuplex, options),
    writable: Writable.toWeb(streamDuplex),
  };
};

Duplex.fromWeb = function fromWeb(pair, options) {
  const r = Readable.fromWeb(pair.readable, options);
  const w = Writable.fromWeb(pair.writable, options);
  return Duplex.from({ readable: r, writable: w });
};
