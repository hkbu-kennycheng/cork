'use strict';

// node:stream/web — Web Streams API surface.
//
// Re-exports the Cork internal web streams implementation. Node's stream/web
// exposes the same constructor names as globalThis; Node's `stream.Readable
// .toWeb()` / `Readable.fromWeb()` bridges live in lib/stream.js (added
// alongside this module).

const web = require('internal/webstreams');

module.exports = {
  ReadableStream: web.ReadableStream,
  ReadableStreamDefaultReader: web.ReadableStreamDefaultReader,
  ReadableStreamBYOBReader: class ReadableStreamBYOBReader {
    constructor() { throw new TypeError('BYOB readers are not supported by Cork'); }
  },
  ReadableStreamDefaultController: web.ReadableStreamDefaultController,
  ReadableStreamBYOBController: class ReadableStreamBYOBController {
    constructor() { throw new TypeError('BYOB controllers are not supported by Cork'); }
  },
  WritableStream: web.WritableStream,
  WritableStreamDefaultWriter: web.WritableStreamDefaultWriter,
  WritableStreamDefaultController: web.WritableStreamDefaultController,
  TransformStream: web.TransformStream,
  TransformStreamDefaultController: web.TransformStreamDefaultController,
  ByteLengthQueuingStrategy: web.ByteLengthQueuingStrategy,
  CountQueuingStrategy: web.CountQueuingStrategy,
};
