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

const { Event, EventTarget, CustomEvent, MessageEvent, DOMException } = require('internal/event-target');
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
  WritableStreamDefaultWriter,
  WritableStreamDefaultController,
  TransformStreamDefaultController,
  ByteLengthQueuingStrategy,
  CountQueuingStrategy,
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
  define(g, 'WritableStreamDefaultWriter', WritableStreamDefaultWriter);
  define(g, 'WritableStreamDefaultController', WritableStreamDefaultController);
  define(g, 'TransformStreamDefaultController', TransformStreamDefaultController);
  define(g, 'ByteLengthQueuingStrategy', ByteLengthQueuingStrategy);
  define(g, 'CountQueuingStrategy', CountQueuingStrategy);

  // Fetch / URL data model.
  define(g, 'Blob', Blob);
  define(g, 'File', File);
  define(g, 'FormData', FormData);
  define(g, 'Headers', Headers);
  define(g, 'Request', Request);
  define(g, 'Response', Response);
  define(g, 'fetch', fetch);

  // structuredClone.
  define(g, 'structuredClone', structuredClone);

  // performance (the performance singleton is an EventTarget).
  define(g, 'performance', performance);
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
  define(g, 'queueMicrotask', queueMicrotask);

  // base64 helpers.
  define(g, 'atob', atob);
  define(g, 'btoa', btoa);

  // MessageChannel / MessagePort / BroadcastChannel — required lazily so
  // requiring worker_threads from a worker VM (which is what initializes
  // its parentPort) doesn't create a cycle.
  let wt = null;
  function workerThreads() {
    if (wt === null) wt = require('worker_threads');
    return wt;
  }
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
}

// Non-enumerable, writable, configurable global property (what Node does for
// its globals). Falls back to a plain assignment if defineProperty is denied.
function define(target, name, value) {
  try {
    Object.defineProperty(target, name, {
      value,
      writable: true,
      enumerable: false,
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
