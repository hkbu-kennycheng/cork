'use strict';

// Cork — W3C DOM Event / EventTarget implementation.
//
// Spec-faithful (simplified) port of Node's lib/internal/event-target.js:
// capture/once/passive/signal options, stopPropagation /
// stopImmediatePropagation, preventDefault with passive-listener and
// cancelable guards, Event/CustomEvent/MessageEvent constructors,
// prototype getters, and dispatch that snapshots the listener list.
//
// The DOM dispatch path here is target-only (no ancestor chain): Cork has no
// DOM tree, and Node's ReadableStream/AbortController consumers only rely on
// single-target dispatch semantics.

const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_THIS },
} = require('internal/errors');

const kType = Symbol('type');
const kBubbles = Symbol('bubbles');
const kCancelable = Symbol('cancelable');
const kComposed = Symbol('composed');
const kDefaultPrevented = Symbol('defaultPrevented');
const kTarget = Symbol('target');
const kCurrentTarget = Symbol('currentTarget');
const kEventPhase = Symbol('eventPhase');
const kTimeStamp = Symbol('timeStamp');
const kIsTrusted = Symbol('isTrusted');
const kDispatch = Symbol('dispatch');
const kPropagationStopped = Symbol('propagationStopped');
const kImmediatePropagationStopped = Symbol('immediatePropagationStopped');
const kInPassiveListener = Symbol('inPassiveListener');
const kDetail = Symbol('detail');
const kData = Symbol('data');
const kOrigin = Symbol('origin');
const kLastEventId = Symbol('lastEventId');
const kSource = Symbol('source');
const kPorts = Symbol('ports');
const kReturnValue = Symbol('returnValue');

// ---------------------------------------------------------------------------
// Event
// ---------------------------------------------------------------------------

class Event {
  constructor(type, opts = {}) {
    if (type === undefined) {
      throw new TypeError(
        "Failed to construct 'Event': 1 argument required, " +
        'but only 0 present.');
    }
    Object.defineProperty(this, kType, { value: typeof type === 'string' ? type : String(type), enumerable: false });
    Object.defineProperty(this, kBubbles, { value: !!(opts && opts.bubbles), enumerable: false });
    Object.defineProperty(this, kCancelable, { value: !!(opts && opts.cancelable), enumerable: false });
    Object.defineProperty(this, kComposed, { value: !!(opts && opts.composed), enumerable: false });
    Object.defineProperty(this, kDefaultPrevented, { value: false, writable: true, enumerable: false });
    Object.defineProperty(this, kTarget, { value: null, writable: true, enumerable: false });
    Object.defineProperty(this, kCurrentTarget, { value: null, writable: true, enumerable: false });
    Object.defineProperty(this, kEventPhase, { value: 0, writable: true, enumerable: false });
    Object.defineProperty(this, kTimeStamp, {
      value: globalThis.performance && typeof globalThis.performance.now === 'function'
        ? globalThis.performance.now() : Date.now(),
      enumerable: false,
    });
    Object.defineProperty(this, kIsTrusted, { value: false, enumerable: false });
    Object.defineProperty(this, kDispatch, { value: false, writable: true, enumerable: false });
    Object.defineProperty(this, kPropagationStopped, { value: false, writable: true, enumerable: false });
    Object.defineProperty(this, kImmediatePropagationStopped, { value: false, writable: true, enumerable: false });
    Object.defineProperty(this, kInPassiveListener, { value: false, writable: true, enumerable: false });
    Object.defineProperty(this, kReturnValue, { value: true, writable: true, enumerable: false });
  }

  get type() { return this[kType]; }
  get bubbles() { return this[kBubbles]; }
  get cancelable() { return this[kCancelable]; }
  get composed() { return this[kComposed]; }
  get defaultPrevented() { return this[kDefaultPrevented]; }
  get target() { return this[kTarget]; }
  get currentTarget() { return this[kCurrentTarget]; }
  get eventPhase() { return this[kEventPhase]; }
  get timeStamp() { return this[kTimeStamp]; }
  get isTrusted() { return this[kIsTrusted]; }
  get srcElement() { return this[kTarget]; }

  // Legacy compatibility: returnValue reflects !defaultPrevented.
  get returnValue() { return !this[kDefaultPrevented]; }
  set returnValue(v) { this[kDefaultPrevented] = v === false; }

  preventDefault() {
    // The spec ignores preventDefault() inside passive listeners and on
    // non-cancelable events.
    if (this[kCancelable] && !this[kInPassiveListener]) {
      this[kDefaultPrevented] = true;
    }
  }

  stopPropagation() {
    this[kPropagationStopped] = true;
  }

  stopImmediatePropagation() {
    this[kPropagationStopped] = true;
    this[kImmediatePropagationStopped] = true;
  }

  composedPath() {
    return this[kTarget] ? [this[kTarget]] : [];
  }
}

// ---------------------------------------------------------------------------
// CustomEvent / MessageEvent
// ---------------------------------------------------------------------------

class CustomEvent extends Event {
  constructor(type, opts = {}) {
    super(type, opts);
    Object.defineProperty(this, kDetail, {
      value: opts && opts.detail !== undefined ? opts.detail : null,
      enumerable: false,
    });
  }
  get detail() { return this[kDetail]; }
}

class MessageEvent extends Event {
  constructor(type, opts = {}) {
    super(type, opts);
    Object.defineProperty(this, kData, {
      value: opts && opts.data !== undefined ? opts.data : null,
      enumerable: false,
    });
    Object.defineProperty(this, kOrigin, {
      value: opts && opts.origin !== undefined ? String(opts.origin) : '',
      enumerable: false,
    });
    Object.defineProperty(this, kLastEventId, {
      value: opts && opts.lastEventId !== undefined ? String(opts.lastEventId) : '',
      enumerable: false,
    });
    Object.defineProperty(this, kSource, {
      value: opts && opts.source !== undefined ? opts.source : null,
      enumerable: false,
    });
    Object.defineProperty(this, kPorts, {
      value: opts && Array.isArray(opts.ports) ? [...opts.ports] : [],
      enumerable: false,
    });
  }
  get data() { return this[kData]; }
  get origin() { return this[kOrigin]; }
  get lastEventId() { return this[kLastEventId]; }
  get source() { return this[kSource]; }
  get ports() { return this[kPorts]; }
}

const kWasClean = Symbol('wasClean');
const kCode = Symbol('code');
const kReason = Symbol('reason');

class CloseEvent extends Event {
  constructor(type, opts = {}) {
    super(type, opts);
    Object.defineProperty(this, kWasClean, {
      value: Boolean(opts && opts.wasClean),
      enumerable: false,
    });
    Object.defineProperty(this, kCode, {
      value: opts && opts.code !== undefined ? Number(opts.code) & 0xffff : 0,
      enumerable: false,
    });
    Object.defineProperty(this, kReason, {
      value: opts && opts.reason !== undefined ? String(opts.reason) : '',
      enumerable: false,
    });
  }
  get wasClean() { return this[kWasClean]; }
  get code() { return this[kCode]; }
  get reason() { return this[kReason]; }
}

// ---------------------------------------------------------------------------
// EventTarget
// ---------------------------------------------------------------------------

const kEvents = Symbol('events');
const kSelf = Symbol('kSelf');

// Listener options normalization per the DOM spec: `options` is either a
// boolean (capture) or {capture, once, passive, signal}.
function normalizeOptions(options) {
  if (options === true || options === false) {
    return { capture: options === true, once: false, passive: false, signal: null };
  }
  if (options && typeof options === 'object') {
    return {
      capture: !!options.capture,
      once: !!options.once,
      passive: !!options.passive,
      signal: options.signal ?? null,
    };
  }
  return { capture: false, once: false, passive: false, signal: null };
}

function isListenerObject(value) {
  return (value !== null && typeof value === 'object') &&
         typeof value.handleEvent === 'function';
}

// Node exposes a dedicated DOMException; abort/fetch users inspect .name.
// Legacy DOMException code constants (WebIDL legacy interface): the `code`
// getter maps the current `name` to the historical numeric code. Only the
// legacy names listed in the DOM Standard (1-16, 20-25) have codes; newer
// names (EncodingError, NotAllowedError, ...) return 0.
const kLegacyCodes = new Map([
  ['IndexSizeError', 1],
  ['HierarchyRequestError', 3],
  ['WrongDocumentError', 4],
  ['InvalidCharacterError', 5],
  ['NoModificationAllowedError', 7],
  ['NotFoundError', 8],
  ['NotSupportedError', 9],
  ['InUseAttributeError', 10],
  ['InvalidStateError', 11],
  ['SyntaxError', 12],
  ['InvalidModificationError', 13],
  ['NamespaceError', 14],
  ['InvalidAccessError', 15],
  ['TypeMismatchError', 17],
  ['SecurityError', 18],
  ['NetworkError', 19],
  ['AbortError', 20],
  ['URLMismatchError', 21],
  ['QuotaExceededError', 22],
  ['TimeoutError', 23],
  ['InvalidNodeTypeError', 24],
  ['DataCloneError', 25],
]);

class DOMException extends Error {
  constructor(message = '', name = 'Error') {
    super(message);
    this.name = name;
  }

  get code() {
    const c = kLegacyCodes.get(this.name);
    return c === undefined ? 0 : c;
  }
}

// Legacy code constants live on the prototype (Node exposes DOMException.INDEX_SIZE_ERR
// etc. as constants on the constructor's prototype).
for (const [name, code] of kLegacyCodes) {
  const key = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  if (!(key in DOMException.prototype)) {
    Object.defineProperty(DOMException.prototype, key, {
      value: code,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
}

class EventTarget {
  constructor() {
    const _events = new Map();
    this[kEvents] = () => _events;
    this[kSelf] = this;
  }

  listenerCount(type) {
    const list = this[kEvents]().get(String(type));
    return list ? list.length : 0;
  }

  addEventListener(type, listener, options = undefined) {
    if (typeof listener !== 'function' && !isListenerObject(listener)) {
      // Spec: non-callable listeners without handleEvent are ignored.
      return;
    }
    type = String(type);
    const opts = normalizeOptions(options);
    // Spec: if signal is aborted, do not add the listener at all.
    if (opts.signal && opts.signal.aborted) return;

    const events = this[kEvents]();
    let list = events.get(type);
    if (list === undefined) {
      list = [];
      events.set(type, list);
    }
    // Duplicate registration: same callback + capture is a no-op.
    for (let i = 0; i < list.length; i++) {
      if (list[i].callback === listener && list[i].capture === opts.capture) {
        return;
      }
    }
    const entry = {
      callback: listener,
      capture: opts.capture,
      once: opts.once,
      passive: opts.passive,
      removed: false,
    };
    list.push(entry);

    if (opts.signal) {
      const signal = opts.signal;
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        removeListenerEntry(this, type, listener, opts.capture);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.cleanup = onAbort;
      entry.signal = signal;
    }
  }

  removeEventListener(type, listener, options = undefined) {
    const opts = normalizeOptions(options);
    removeListenerEntry(this, String(type), listener, opts.capture);
  }

  dispatchEvent(event) {
    if (!(event instanceof Event)) {
      throw new ERR_INVALID_ARG_TYPE('event', 'Event', event);
    }
    if (event[kDispatch]) {
      throw new DOMException(
        "Failed to execute 'dispatchEvent' on 'EventTarget': " +
        'the event is already being dispatched.', 'InvalidStateError');
    }

    event[kDispatch] = true;
    event[kTarget] = this;
    event[kCurrentTarget] = this;
    event[kEventPhase] = 2; // AT_TARGET

    const events = this[kEvents]();
    const list = events.get(event[kType]);
    let result = true;
    if (list && list.length > 0) {
      // Iterate over a snapshot: listeners added during dispatch are not
      // invoked; removals during dispatch take effect (entry.removed).
      const snapshot = list.slice();
      for (let i = 0; i < snapshot.length; i++) {
        const entry = snapshot[i];
        if (entry.removed) continue;
        if (entry.once) {
          removeListenerEntry(this, event[kType], entry.callback, entry.capture);
        }
        if (entry.passive) event[kInPassiveListener] = true;
        try {
          if (typeof entry.callback === 'function') {
            entry.callback.call(this, event);
          } else {
            entry.callback.handleEvent(event);
          }
        } finally {
          event[kInPassiveListener] = false;
        }
        if (event[kImmediatePropagationStopped]) break;
      }
    }

    event[kDispatch] = false;
    event[kCurrentTarget] = null;
    event[kEventPhase] = 0;
    result = !event[kDefaultPrevented];
    return result;
  }
}

function removeListenerEntry(target, type, listener, capture) {
  const list = target[kEvents]().get(type);
  if (list === undefined) return;
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (entry.callback === listener && entry.capture === capture) {
      entry.removed = true;
      if (entry.signal && entry.cleanup) {
        entry.signal.removeEventListener('abort', entry.cleanup);
      }
      list.splice(i, 1);
      if (list.length === 0) target[kEvents]().delete(type);
      return;
    }
  }
}

// Node's events module exposes these; keep a readable name on the classes.
Object.defineProperty(Event, 'name', { value: 'Event', configurable: true });
Object.defineProperty(EventTarget, 'name', { value: 'EventTarget', configurable: true });
Object.defineProperty(CustomEvent, 'name', { value: 'CustomEvent', configurable: true });
Object.defineProperty(MessageEvent, 'name', { value: 'MessageEvent', configurable: true });

class WebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url, protocols = []) {
    super();
    this.url = String(url);
    this.readyState = WebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.extensions = '';
    this.protocol = '';
    this.binaryType = 'blob';
    this.onopen = null;
    this.onerror = null;
    this.onclose = null;
    this.onmessage = null;
  }

  get CONNECTING() { return 0; }
  get OPEN() { return 1; }
  get CLOSING() { return 2; }
  get CLOSED() { return 3; }

  close(code = 1000, reason = '') {
    this.readyState = WebSocket.CLOSED;
  }

  send(_data) {
    throw new DOMException('WebSocket is not open', 'InvalidStateError');
  }
}

Object.defineProperty(CloseEvent, 'name', { value: 'CloseEvent', configurable: true });
Object.defineProperty(WebSocket, 'name', { value: 'WebSocket', configurable: true });


// Node's internal/event_target exports isEventTarget (used by lib/events.js
// getEventListeners / EventEmitter.setMaxListeners to recognize EventTargets).
function isEventTarget(target) {
  return target instanceof EventTarget;
}

module.exports = {
  Event,
  EventTarget,
  CustomEvent,
  MessageEvent,
  CloseEvent,
  WebSocket,
  DOMException,
  // Internal markers shared with lib/worker_threads.js / streams.
  kTarget,
  kDispatch,
  kEvents,
  isEventTarget,
};
