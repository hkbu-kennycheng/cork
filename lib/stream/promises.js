'use strict';

const { pipeline: cbPipeline } = require('internal/streams/pipeline');
const { eos } = require('internal/streams/end-of-stream');
const compose = require('internal/streams/compose');

function pipeline(...streams) {
  let opts;
  if (streams.length > 0 && streams[streams.length - 1] &&
      typeof streams[streams.length - 1] === 'object' &&
      !streams[streams.length - 1].pipe &&
      !streams[streams.length - 1].write &&
      typeof streams[streams.length - 1].getReader !== 'function' &&
      typeof streams[streams.length - 1].getWriter !== 'function' &&
      typeof streams[streams.length - 1][Symbol.asyncIterator] !== 'function' &&
      typeof streams[streams.length - 1][Symbol.iterator] !== 'function' &&
      !Array.isArray(streams[streams.length - 1])) {
    opts = streams.pop();
  }
  return new Promise((resolve, reject) => {
    const args = opts ? [...streams, opts] : streams;
    cbPipeline(...args, (err, val) => {
      if (err) reject(err);
      else resolve(val);
    });
  });
}

const { validateBoolean } = require('internal/validators');
function finished(stream, opts) {
  if (opts != null && opts.cleanup !== undefined) {
    validateBoolean(opts.cleanup, 'options.cleanup');
  }
  return new Promise((resolve, reject) => {
    eos(stream, opts || {}, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

module.exports = { pipeline, finished, compose };
