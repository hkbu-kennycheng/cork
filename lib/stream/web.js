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
  ReadableStreamBYOBReader: web.ReadableStreamBYOBReader,
  ReadableStreamBYOBRequest: web.ReadableStreamBYOBRequest,
  ReadableByteStreamController: web.ReadableByteStreamController,
  ReadableStreamDefaultController: web.ReadableStreamDefaultController,
  WritableStream: web.WritableStream,
  WritableStreamDefaultWriter: web.WritableStreamDefaultWriter,
  WritableStreamDefaultController: web.WritableStreamDefaultController,
  TransformStream: web.TransformStream,
  TransformStreamDefaultController: web.TransformStreamDefaultController,
  ByteLengthQueuingStrategy: web.ByteLengthQueuingStrategy,
  CountQueuingStrategy: web.CountQueuingStrategy,
  TextEncoderStream: web.TextEncoderStream,
  TextDecoderStream: web.TextDecoderStream,
  CompressionStream: web.CompressionStream,
  DecompressionStream: web.DecompressionStream,
};
