'use strict';

// Cork stream/promises — Node-compatible stream/promises: pipeline, finished,
// compose. Minimal faithful implementations.

const { EventEmitter } = require('events');
const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_STREAM_PREMATURE_CLOSE },
} = require('internal/errors');
const { validateFunction } = require('internal/validators');

// pipeline(...streams, callback) — streams flow left to right; errors
// destroy the pipeline.
function pipeline(...args) {
  const callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;

  const streams = args.flat(Infinity).filter((s) => s !== null && s !== undefined);
  if (streams.length < 2) {
    const e = new ERR_INVALID_ARG_TYPE('streams', ['stream', 'stream', '...'], streams);
    if (callback) { process.nextTick(callback, e); return; }
    return Promise.reject(e);
  }

  let promise;
  if (!callback) {
    promise = new Promise((resolve, reject) => {
      pipeline(...streams, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  let destroyed = false;
  let error = null;
  const cleanupFns = [];

  function done(err) {
    if (destroyed) return;
    destroyed = true;
    for (const fn of cleanupFns) {
      try { fn(); } catch {}
    }
    // Destroy all streams.
    for (const s of streams) {
      if (typeof s.destroy === 'function') s.destroy(err ?? undefined);
    }
    if (callback) process.nextTick(callback, err ?? null);
    if (promise) {
      if (err) promise.reject(err);
      else promise.resolve();
    }
  }

  // Attach the plumbing.
  for (let i = 0; i < streams.length - 1; i++) {
    const source = streams[i];
    const dest = streams[i + 1];
    const onData = (chunk) => {
      if (!dest.write(chunk)) {
        source.pause();
        const onDrain = () => source.resume();
        dest.once('drain', onDrain);
        cleanupFns.push(() => dest.removeListener('drain', onDrain));
      }
    };
    const onEnd = () => dest.end();
    const onError = (err) => {
      if (!error) {
        error = err;
        done(err);
      }
    };
    source.on('data', onData);
    source.on('end', onEnd);
    source.on('error', onError);
    cleanupFns.push(() => {
      source.removeListener('data', onData);
      source.removeListener('end', onEnd);
      source.removeListener('error', onError);
    });
  }
  const last = streams[streams.length - 1];
  last.on('end', () => done());
  last.on('error', (err) => { if (!error) { error = err; done(err); } });

  // If the last stream is not a Writable, finish when the source ends.
  if (typeof last.write !== 'function') {
    streams[streams.length - 2].on('end', () => done());
  }

  return promise;
}

// finished(stream, options?) — resolves when the stream finishes, closes,
// ends, errors, or is destroyed.
function finished(stream, options = {}, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const { readable = true, writable = true,
          readableIsEnd = true, writeAll = true } = options;

  const state = stream._writableState;
  const rstate = stream._readableState;
  const autoDestroy = options.autoDestroy ?? true;

  const opts = options;
  if (typeof callback !== 'function') {
    return new Promise((resolve, reject) => {
      finished(stream, opts, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  let ended = !readable;
  let finishedWritable = !writable;

  function done(err) {
    stream.removeListener('end', onEnd);
    stream.removeListener('finish', onFinish);
    stream.removeListener('close', onClose);
    stream.removeListener('error', onError);
    stream.removeListener('aborted', onAborted);
    if (callback) process.nextTick(callback, err ?? null);
  }

  function onEnd() {
    if (stream.writableFinished || !writable) return done();
    ended = true;
    if (finishedWritable) done();
  }
  function onFinish() {
    if (!writeAll) return done();
    finishedWritable = true;
    if (ended) done();
  }
  function onAborted() {
    done(readable && stream.readable ? new ERR_STREAM_PREMATURE_CLOSE() : undefined);
  }
  function onClose() {
    done(stream.errored ?? (stream.destroyed ? new ERR_STREAM_PREMATURE_CLOSE() : undefined));
  }
  function onError(err) {
    done(err);
  }

  stream.on('end', onEnd);
  stream.on('finish', onFinish);
  stream.on('close', onClose);
  stream.on('error', onError);
  stream.on('aborted', onAborted);

  return stream;
}

// compose(...streams) — chains transforms via Transform/Transform-like.
function compose(...streams) {
  const { Transform } = require('stream');
  class Composed extends Transform {
    constructor(options) {
      super(options);
      this._composed = streams.map((s) => typeof s === 'function' ? s : s);
    }
    _transform(chunk, encoding, cb) {
      // Apply each stream in sequence.
      const chain = this._composed;
      let current = chunk;
      let idx = 0;
      const next = (err, data) => {
        if (err) return cb(err);
        if (data !== undefined && data !== null) current = data;
        if (idx >= chain.length) return cb(null, current);
        const s = chain[idx++];
        if (typeof s._transform === 'function') {
          s._transform(current, encoding, next);
        } else {
          next(null, current);
        }
      };
      next(null, current);
    }
  }
  return new Composed({});
}

module.exports = { pipeline, finished, compose };
