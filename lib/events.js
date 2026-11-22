'use strict';

// Cork events module — Node-compatible EventEmitter.
// Faithful port of the semantics in Node's lib/events.js (simplified):
// single listener fast-path (stored directly under the event key), an
// `events` array for 2+ listeners, once-wrapping, prepend semantics,
// EventEmitter.defaultMaxListeners, 'error' special-casing that throws an
// uncaught 'error' when no listener is attached.

const kNewListener = Symbol('events.newListener');
const kRemoveListener = Symbol('events.removeListener');
const kMaxEventListeners = Symbol('events.maxEventCount');
const kCaptureRejectionStack = Symbol('events.captureRejectionStack');
const kDefaultMaxListeners = Symbol('events.defaultMaxListeners');

const kEvents = Symbol('events.events');
const kEventsCount = Symbol('events.eventsCount');
const kMaxListeners = Symbol('events.maxListeners');

// Node's EventEmitter.errorMonitor: listeners for this symbol fire on every
// 'error' emit (including emits with no 'error' listener, which would
// otherwise throw), before normal 'error' listeners. Node exposes the symbol
// as EventEmitter.errorMonitor (lib/events.js: `EventEmitter.errorMonitor =
// kErrorMonitor`), which lib/dgram.js uses for its listen-error listeners.
const kErrorMonitor = Symbol('events.errorMonitor');

const kBeforeEventListener = Symbol('events.beforeEventListener');

const EventEmitter = exports.EventEmitter = function EventEmitter(opts) {
  if (opts?.captureRejections) {
    // captureRejections is accepted for compatibility.
    this[kCaptureRejectionStack] = true;
  }
  this[kEvents] = Object.create(null);
  this[kEventsCount] = 0;
};

Object.defineProperty(EventEmitter, 'defaultMaxListeners', {
  enumerable: true,
  get() { return EventEmitter._maxListeners; },
  set(value) {
    EventEmitter._maxListeners = value;
  },
});
EventEmitter._maxListeners = 10;

EventEmitter.prototype.emit = function emit(type, ...args) {
  const events = this[kEvents];
  let handler = events[type];

  if (type === 'error') {
    // Node: errorMonitor listeners fire on every 'error' emit, before the
    // normal listeners — including when no 'error' listener exists (the
    // unhandled-error throw path).
    const monitor = events[kErrorMonitor];
    if (monitor !== undefined) {
      if (typeof monitor === 'function') monitor.apply(this, args);
      else for (let i = 0; i < monitor.length; i++) monitor[i].apply(this, args);
    }
  }

  if (handler === undefined) {
    if (type !== 'error') return false;
    const er = args[0];
    // Node: when the emitted 'error' value is an Error instance, it is thrown
    // as-is (so `.code`/`.syscall` survive to uncaughtException); only
    // non-Error payloads are wrapped.
    if (er instanceof Error) {
      er.context = args[0];
      if (typeof Error.captureStackTrace === 'function') {
        Error.captureStackTrace(er, EventEmitter.prototype.emit);
      }
      throw er;
    }
    const err = new Error(`Unhandled 'error' event. ${er ? `Original error: ${er.message}` : ''}`);
    err.cause = er;
    err.context = er;
    if (typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(err, EventEmitter.prototype.emit);
    }
    throw err;
  }

  if (typeof handler === 'function') {
    handler.apply(this, args);
  } else {
    // Multiple listeners: iterate over a snapshot to tolerate mutation.
    const handlers = handler.slice();
    for (let i = 0; i < handlers.length; i++) {
      handlers[i].apply(this, args);
    }
  }
  return true;
};

function _addListener(target, type, listener, prepend) {
  let m;
  const events = target[kEvents];
  if (events.newListener !== undefined) {
    target.emit('newListener', type, listener.listener ?? listener);
  }
  let existing = events[type];

  if (existing === undefined) {
    events[type] = listener;
    target[kEventsCount]++;
    if (target.listenerCount(type) === 1) {
      // Fast path: single listener.
    }
  } else {
    // 2+ listeners: promote to array.
    if (typeof existing === 'function') {
      const e = [existing, listener];
      e[kMaxEventListeners] = events[kMaxEventListeners];
      events[type] = e;
    } else {
      if (prepend) {
        existing.unshift(listener);
      } else {
        existing.push(listener);
      }
    }

    // Check for leak.
    m = events[kMaxEventListeners];
    if (m !== undefined) {
      const length = (typeof events[type] === 'function') ? 1 : events[type].length;
      if (length > m) {
        const w = new Error(
          `Possible EventEmitter memory leak detected. ${length} ` +
          `${String(type)} listeners added. Use emitter.setMaxListeners() to increase limit.`
        );
        w.name = 'MaxListenersExceededWarning';
        w.emitter = target;
        w.type = type;
        w.count = length;
        console.warn(w);
      }
    }
  }
  return target;
}

EventEmitter.prototype.addListener = function addListener(type, listener) {
  return _addListener(this, type, listener, false);
};
EventEmitter.prototype.on = EventEmitter.prototype.addListener;

EventEmitter.prototype.prependListener = function prependListener(type, listener) {
  return _addListener(this, type, listener, true);
};

function _onceWrap(target, type, listener) {
  const state = { fired: false, wrapFn: undefined, target, type, listener };
  const wrapped = function g() {
    if (state.fired) return;
    state.fired = true;
    target.removeListener(type, state.wrapFn);
    return listener.apply(target, arguments);
  };
  wrapped.listener = listener;
  state.wrapFn = wrapped;
  return wrapped;
}

EventEmitter.prototype.once = function once(type, listener) {
  return this.on(type, _onceWrap(this, type, listener));
};
EventEmitter.prototype.prependOnceListener = function prependOnceListener(type, listener) {
  return this.prependListener(type, _onceWrap(this, type, listener));
};

function _removeListener(target, type, listener) {
  const events = target[kEvents];
  const list = events[type];

  if (list === undefined) return target;
  if (listener === undefined) {
    target[kEventsCount]--;
    delete events[type];
    return target;
  }
  if (typeof listener === 'function' && typeof list === 'function') {
    // The stored entry may be a once-wrapper of the argument (list.listener),
    // so both directions must be checked (Node's exact test).
    if (list === listener || list.listener === listener) {
      target[kEventsCount]--;
      delete events[type];
    }
    return target;
  }

  // list is an array
  let i = list.length;
  let removed = 0;
  while (i--) {
    const handler = list[i];
    if (handler === listener || handler.listener === listener) {
      list.splice(i, 1);
      removed++;
    }
  }
  if (removed) {
    target[kEventsCount] -= removed;
    if (list.length === 1) {
      events[type] = list[0];
    }
  }
  return target;
}

EventEmitter.prototype.off = function off(type, listener) {
  return _removeListener(this, type, listener);
};
EventEmitter.prototype.removeListener = EventEmitter.prototype.off;

EventEmitter.prototype.removeAllListeners = function removeAllListeners(type) {
  const events = this[kEvents];
  if (type === undefined) {
    this[kEvents] = Object.create(null);
    this[kEventsCount] = 0;
  } else if (events[type] !== undefined) {
    this[kEventsCount]--;
    delete events[type];
  }
  return this;
};

EventEmitter.prototype.listeners = function listeners(type) {
  const events = this[kEvents];
  const evlistener = events[type];
  if (!evlistener) return [];
  if (typeof evlistener === 'function') return [evlistener.listener || evlistener];
  return unwrapListeners(evlistener);
};

function unwrapListeners(arr) {
  const ret = new Array(arr.length);
  for (let i = 0; i < ret.length; i++) {
    ret[i] = arr[i].listener || arr[i];
  }
  return ret;
}

EventEmitter.prototype.rawListeners = function rawListeners(type) {
  const events = this[kEvents];
  const evlistener = events[type];
  if (!evlistener) return [];
  if (typeof evlistener === 'function') return [evlistener];
  return evlistener.slice();
};

EventEmitter.prototype.listenerCount = function listenerCount(type) {
  const events = this[kEvents];
  const listener = events[type];
  if (!listener) return 0;
  if (typeof listener === 'function') return 1;
  return listener.length;
};

EventEmitter.prototype.eventNames = function eventNames() {
  const events = this[kEvents];
  return Object.getOwnPropertyNames(events);
};

EventEmitter.prototype.getMaxListeners = function getMaxListeners() {
  return eventsMaxListeners(this);
};

EventEmitter.prototype.setMaxListeners = function setMaxListeners(n) {
  if (typeof n !== 'number') {
    const { ERR_INVALID_ARG_TYPE } = require('internal/errors').codes;
    throw new ERR_INVALID_ARG_TYPE('n', 'number', n);
  }
  this[kEvents][kMaxEventListeners] = n;
  return this;
};

function eventsMaxListeners(emitter) {
  const events = emitter[kEvents];
  return events[kMaxEventListeners] ?? EventEmitter.defaultMaxListeners;
}

function _getMaxListeners(emitter) {
  return eventsMaxListeners(emitter);
}

EventEmitter.listenerCount = function (emitter, type) {
  if (typeof emitter.listenerCount === 'function') {
    return emitter.listenerCount(type);
  }
  return EventEmitter.prototype.listenerCount.call(emitter, type);
};

EventEmitter.defaultMaxListeners = 10;
EventEmitter.errorMonitor = kErrorMonitor;

EventEmitter.prototype[kEventsCount] = 0;

// ---------------------------------------------------------------------------
// Static utilities
// ---------------------------------------------------------------------------

EventEmitter.once = function once(emitter, name, options = {}) {
  const { EventEmitter: EE } = { EventEmitter };
  return new Promise((resolve, reject) => {
    const { signal } = options;
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }
    const listener = (...args) => {
      if (signal) signal.removeEventListener('abort', abortListener);
      if (name === 'error') {
        // The special 'error' case: resolve with the error to mirror Node.
        resolve(args);
        return;
      }
      resolve(args);
    };
    const errorListener = (...args) => {
      emitter.removeListener('error', errorListener);
      reject(args[0]);
    };
    const abortListener = () => {
      emitter.removeListener(name, listener);
      emitter.removeListener('error', errorListener);
      reject(signal.reason ?? new Error('The operation was aborted'));
    };
    if (signal) signal.addEventListener('abort', abortListener, { once: true });
    emitter.on(name, listener);
    if (name !== 'error') emitter.on('error', errorListener);
  });
};

function on(emitter, event, options = {}) {
  const { signal } = options;
  const eventListener = (...args) => {
    for (const listener of captureQueue) {
      listener.push(args);
      if (listener.wake) listener.wake();
    }
  };
  const captureQueue = [];
  const cleanup = () => {
    emitter.removeListener(event, eventListener);
  };
  emitter.on(event, eventListener);
  if (signal) {
    signal.addEventListener('abort', () => {
      cleanup();
      for (const listener of captureQueue) {
        listener.push(null);
        if (listener.wake) listener.wake();
      }
    }, { once: true });
  }
  return {
    [Symbol.asyncIterator]() {
      return {
        next() {
          const queue = [];
          const listener = { push: (v) => queue.push(v) };
          captureQueue.push(listener);
          return {
            done: false,
            value: new Promise((resolve) => {
              listener.wake = () => {
                captureQueue.delete(listener);
                const [value] = queue;
                if (value === null) {
                  resolve({ done: true, value: undefined });
                } else {
                  resolve({ value, done: false });
                }
              };
            }),
          };
        },
        return() {
          cleanup();
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
}
EventEmitter.on = on;

EventEmitter.setMaxListeners = function (emitter, n = EventEmitter.defaultMaxListeners) {
  if (typeof emitter.setMaxListeners === 'function') {
    emitter.setMaxListeners(n);
  }
};

module.exports = EventEmitter;
module.exports.EventEmitter = EventEmitter;
module.exports.EventUtil = EventEmitter;
module.exports.on = on;
module.exports.once = EventEmitter.once;
