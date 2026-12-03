'use strict';

// Cork — Web-platform global installation (WHATWG / Node globals).
//
// Installs the Tier 4 web API surface onto globalThis: Event/EventTarget/
// CustomEvent, AbortController/AbortSignal, DOMException, TextEncoder/
// TextDecoder, the WHATWG stream constructors, Blob/File/FormData,
// Headers/Request/Response/fetch, structuredClone, performance,
// queueMicrotask, atob/btoa, and MessageChannel/MessagePort/BroadcastChannel.
//
// The C++ bootstrap (src/engine/cork_global_object.cpp installNodeGlobals)
// installs a minimal inline set of the same globals; this module is the
// canonical, full-featured implementation. installGlobals() overwrites
// `globalThis.X` unconditionally (the C++ installers use a typeof guard).
//
// The worker-thread bootstrap (binding_worker.cpp) requires this module on
// each worker VM to build the worker global environment — it must stay
// self-contained (no worker_threads import; MessagePort/MessageChannel/
// BroadcastChannel come from worker_threads, which the worker bootstrap
// requires separately after installGlobals).

const { Event, EventTarget, CustomEvent, MessageEvent, CloseEvent, WebSocket, DOMException } = require('internal/event-target');
const { AbortController, AbortSignal } = require('internal/abort');
const { TextEncoder, TextDecoder } = require('internal/text-encoding');
const { structuredClone } = require('internal/structured-clone');
const { performance, PerformanceObserver } = require('internal/performance');
const {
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
} = require('internal/webstreams');
const {
  Headers,
  Blob,
  File,
  FormData,
  Request,
  Response,
  fetch,
} = require('internal/fetch');
const { atob, btoa } = require('buffer');

// queueMicrotask — Node's lib/internal/timers.js exposes it on the timers
// binding (the C++ side invokes the callback synchronously; JSC drains the
// promise queue at the end of the current turn, so a JS function invoked
// directly is scheduled as a microtask).
function installGlobals(require) {
  const g = globalThis;

  // EventTarget family.
  define(g, 'Event', Event);
  define(g, 'EventTarget', EventTarget);
  define(g, 'CustomEvent', CustomEvent);
  define(g, 'MessageEvent', MessageEvent);
  define(g, 'CloseEvent', CloseEvent);
  define(g, 'WebSocket', WebSocket);
  define(g, 'DOMException', DOMException);

  // AbortController / AbortSignal.
  define(g, 'AbortController', AbortController);
  define(g, 'AbortSignal', AbortSignal);

  // Encoding.
  define(g, 'TextEncoder', TextEncoder);
  define(g, 'TextDecoder', TextDecoder);

  // WHATWG Streams.
  define(g, 'ReadableStream', ReadableStream);
  define(g, 'WritableStream', WritableStream);
  define(g, 'TransformStream', TransformStream);
  define(g, 'ReadableStreamDefaultReader', ReadableStreamDefaultReader);
  define(g, 'ReadableStreamDefaultController', ReadableStreamDefaultController);
  define(g, 'ReadableStreamBYOBReader', ReadableStreamBYOBReader);
  define(g, 'ReadableStreamBYOBRequest', ReadableStreamBYOBRequest);
  define(g, 'ReadableByteStreamController', ReadableByteStreamController);
  define(g, 'WritableStreamDefaultWriter', WritableStreamDefaultWriter);
  define(g, 'WritableStreamDefaultController', WritableStreamDefaultController);
  define(g, 'TransformStreamDefaultController', TransformStreamDefaultController);
  define(g, 'ByteLengthQueuingStrategy', ByteLengthQueuingStrategy);
  define(g, 'CountQueuingStrategy', CountQueuingStrategy);
  define(g, 'TextEncoderStream', TextEncoderStream);
  define(g, 'TextDecoderStream', TextDecoderStream);
  define(g, 'CompressionStream', CompressionStream);
  define(g, 'DecompressionStream', DecompressionStream);

  // Fetch / URL data model. (fetch is enumerable on globalThis in Node;
  // the URL data-model classes are not.)
  define(g, 'Blob', Blob);
  define(g, 'File', File);
  define(g, 'FormData', FormData);
  define(g, 'Headers', Headers);
  define(g, 'Request', Request);
  define(g, 'Response', Response);
  define(g, 'fetch', fetch, true);
  try {
    const { URLPattern } = require('url');
    if (URLPattern) define(g, 'URLPattern', URLPattern);
  } catch (_e) { /* ignore */ }

  // Web Crypto API. `crypto` is the Crypto instance from lib/crypto.js
  // (Node: globalThis.crypto === require('crypto').webcrypto); Crypto and
  // SubtleCrypto are its constructor names, exposed as globals.
  try {
    const cryptoModule = require('crypto');
    define(g, 'crypto', cryptoModule.webcrypto, true);
    define(g, 'Crypto', cryptoModule.Crypto);
    define(g, 'SubtleCrypto', cryptoModule.SubtleCrypto);
  } catch (_e) {
    // crypto binding unavailable — leave the global undefined.
  }

  // structuredClone.
  define(g, 'structuredClone', structuredClone, true);

  // performance (the performance singleton is an EventTarget).
  define(g, 'performance', performance, true);
  define(g, 'PerformanceObserver', PerformanceObserver);

  // queueMicrotask (from the timers binding, like Node).
  let queueMicrotask;
  try {
    const t = require('timers');
    queueMicrotask = t.queueMicrotask;
  } catch (_e) {
    // Fallback: run the callback as a native microtask (JSC drains the
    // promise queue at turn end).
    queueMicrotask = function queueMicrotask(fn) {
      if (typeof fn !== 'function') {
        throw new TypeError('The "callback" argument must be a function');
      }
      Promise.resolve().then(fn);
    };
  }
  define(g, 'queueMicrotask', queueMicrotask, true);

  // base64 helpers (enumerable on globalThis, like Node).
  define(g, 'atob', atob, true);
  define(g, 'btoa', btoa, true);

  // MessageChannel / MessagePort / BroadcastChannel — required lazily so
  // requiring worker_threads from a worker VM (which is what initializes
  // its parentPort) doesn't create a cycle.
  let wt = null;
  function workerThreads() {
    if (wt === null) wt = require('worker_threads');
    return wt;
  }
  defineLazy(g, 'WebAssembly', () => require('internal/wasm'));
  defineLazy(g, 'MessageChannel', () => workerThreads().MessageChannel);
  defineLazy(g, 'MessagePort', () => workerThreads().MessagePort);
  defineLazy(g, 'BroadcastChannel', () => workerThreads().BroadcastChannel);

  // navigator (Node exposes a Navigator object; minimal shape).
  if (typeof g.navigator === 'undefined') {
    g.navigator = {
      userAgent: 'Cork/0.1',
      hardwareConcurrency: 1,
      language: 'en-US',
      languages: ['en-US'],
      platform: 'linux',
      onLine: true,
    };
  }

  // Object.prototype.toString.call(globalThis) must be '[object global]'
  // (Node/V8). JSC renders the global object's className as 'GlobalObject'
  // ('[object GlobalObject]'), so opt into the spec's Symbol.toStringTag
  // fast path, which Object.prototype.toString consults first.
  try {
    Object.defineProperty(g, Symbol.toStringTag, {
      value: 'global',
      writable: false,
      enumerable: false,
      configurable: true,
    });
  } catch (_e) { /* ignore */ }
}

// Non-enumerable, writable, configurable global property (what Node does for
// most of its globals). Node's test-global.js enumerates exactly the globals
// Node exposes as enumerable on globalThis (setTimeout, fetch, crypto,
// performance, structuredClone, atob, btoa, ...); pass enumerable=true for
// those. Falls back to a plain assignment if defineProperty is denied.
function define(target, name, value, enumerable = false) {
  try {
    Object.defineProperty(target, name, {
      value,
      writable: true,
      enumerable,
      configurable: true,
    });
  } catch (_e) {
    target[name] = value;
  }
}

// Lazy global: reads resolve through a getter that requires worker_threads on
// first touch (the first touch is always after the worker bootstrap has set
// up the worker's own MessagePort).
function defineLazy(target, name, thunk) {
  const cache = { has: false, value: undefined };
  function get() {
    if (!cache.has) { cache.value = thunk(); cache.has = true; }
    return cache.value;
  }
  try {
    Object.defineProperty(target, name, {
      get,
      set(v) { cache.has = true; cache.value = v; },
      enumerable: false,
      configurable: true,
    });
  } catch (_e) {
    Object.defineProperty(target, name, {
      get,
      set() {},
      enumerable: false,
      configurable: true,
    });
  }
}

module.exports = { installGlobals, Event, EventTarget, CustomEvent, MessageEvent, DOMException };
