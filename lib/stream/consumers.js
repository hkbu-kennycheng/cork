'use strict';

// Cork stream/consumers — Node-compatible implementation of the
// `stream/consumers` builtin (arrayBuffer, blob, buffer, bytes, text, json).
//
// Mirrors Node's lib/internal/streams/consumers.js semantics:
//   - Node Readables are consumed with 'data'/'end'/'error' events (Node's
//     own consumers module does exactly this, and it is the only faithful
//     way to read object-mode streams: chunks arrive verbatim).
//   - Web ReadableStreams are consumed with a default reader; a stream that
//     is already locked rejects with ERR_INVALID_STATE (Node's
//     AcquireReadableStreamDefaultReader throws on locked streams).
//   - buffer/bytes/arrayBuffer/blob coerce every chunk to bytes: strings and
//     objects go through String() + UTF-8 (object-mode streams yield
//     '[object Object]' for {}), buffer-like chunks are copied.
//   - text/json require string or buffer-like chunks (object-mode chunks
//     reject with ERR_INVALID_ARG_TYPE) and decode with a streaming
//     TextDecoder whose final flush emits U+FFFD for incomplete sequences.

const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_STATE },
} = require('internal/errors');
const { Blob } = require('internal/fetch');
const { TextDecoder } = require('internal/text-encoding');

function isRawBytes(chunk) {
  return ArrayBuffer.isView(chunk) || chunk instanceof ArrayBuffer;
}

function chunkToBytes(chunk) {
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (Buffer.isBuffer(chunk)) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  // Node's consumers stringify non-buffer chunks (object-mode streams).
  return Buffer.from(String(chunk), 'utf8');
}

function isNodeReadable(stream) {
  return stream != null && typeof stream === 'object' &&
    typeof stream.read === 'function' && typeof stream.on === 'function';
}

function isWebReadable(stream) {
  return stream != null && typeof stream === 'object' &&
    typeof stream.getReader === 'function';
}

// Collect all chunks from a stream. Node Readables use events (Node parity);
// Web ReadableStreams use a default reader; other async/sync iterables are
// supported for completeness.
function collect(stream) {
  if (isNodeReadable(stream)) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        fn(arg);
      };
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.once('end', () => {
        stream.removeListener('data', noop);
        resolve(chunks);
      });
      stream.once('error', (err) => {
        stream.removeListener('data', noop);
        reject(err);
      });
      function noop() {}
      stream.resume();
    });
  }
  if (isWebReadable(stream)) {
    // Consuming a locked stream is invalid state (Node: AcquireReadableStreamDefaultReader).
    if (stream.locked) {
      return Promise.reject(new ERR_INVALID_STATE('ReadableStream is locked'));
    }
    const reader = stream.getReader();
    return (async () => {
      const chunks = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
      return chunks;
    })();
  }
  return (async () => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return chunks;
  })();
}

async function buffer(stream, options) {
  const chunks = [];
  for (const chunk of await collect(stream)) {
    chunks.push(chunkToBytes(chunk));
  }
  return Buffer.concat(chunks);
}

async function bytes(stream, options) {
  const buf = await buffer(stream, options);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function arrayBuffer(stream, options) {
  const buf = await buffer(stream, options);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

async function blob(stream, options) {
  const chunks = [];
  for (const chunk of await collect(stream)) {
    chunks.push(chunkToBytes(chunk));
  }
  return new Blob(chunks);
}

async function text(stream, options) {
  const chunks = await collect(stream);
  const decoder = new TextDecoder('utf-8');
  let result = '';
  for (const chunk of chunks) {
    if (typeof chunk === 'string') {
      result += chunk;
    } else if (isRawBytes(chunk)) {
      result += decoder.decode(chunk, { stream: true });
    } else {
      throw new ERR_INVALID_ARG_TYPE(
        'chunk',
        ['string', 'Buffer', 'TypedArray', 'DataView'],
        chunk);
    }
  }
  return result + decoder.decode();
}

async function json(stream, options) {
  return JSON.parse(await text(stream, options));
}

module.exports = { arrayBuffer, blob, buffer, bytes, text, json };
