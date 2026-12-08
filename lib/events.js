'use strict';

// Cork events module — Node-compatible EventEmitter.
// Faithful port of Node's lib/events.js (v22) semantics:
//   * `EventEmitter.init` is invoked via `EventEmitter.init.call(this, opts)`
//     so late-attached prototype patches (lib/domain.js) hook construction.
//   * `_events` is lazily created as a null-prototype plain object so tests
//     can observe `e._events.foo`, `e._events.hasOwnProperty === undefined`,
//     `Object.keys(e._events)`, and `!(e._events instanceof Object)`.
//   * `_eventsCount` + `kShapeMode` mirror Node's shape tracking: when the
//     last listener goes away, `_events` becomes a fresh empty object.
//   * `checkListener` (validateFunction) on on/once/removeListener/prepend*.
//   * `setMaxListeners` / `defaultMaxListeners` validate via validateNumber
//     (ERR_INVALID_ARG_TYPE for non-numbers, ERR_OUT_OF_RANGE for < 0/NaN).
//   * The unhandled-'error' throw path uses ERR_UNHANDLED_ERROR whose message
//     is `Unhandled error. (<util.inspect of the payload>)`.
//   * Leak warnings go through `process.emitWarning` with Node's exact text
//     (includes the inspected emitter, the count, and MaxListeners) and set
//     the `warned` flag on the listener array.

const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_OUT_OF_RANGE, ERR_UNHANDLED_ERROR },
  genericNodeError,
} = require('internal/errors');
const { validateFunction, validateNumber } = require('internal/validators');

// Lazy: `util` requires `events` at module scope (inherits uses EventEmitter),
// so requiring it at the top would create a require cycle.
let inspectImpl;
function lazyRequireInspect() {
  inspectImpl = require('util').inspect;
}
function inspect(value, opts) {
  if (inspectImpl === undefined) lazyRequireInspect();
  return inspectImpl(value, opts);
}

const kCapture = Symbol('kCapture');
const kErrorMonitor = Symbol('events.errorMonitor');
const kShapeMode = Symbol('shapeMode');
const kMaxEventTargetListeners = Symbol('events.maxEventTargetListeners');
const kMaxEventTargetListenersWarned = Symbol('events.maxEventTargetListenersWarned');
const kRejection = Symbol.for('nodejs.rejection');

let isEventTarget;

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

function EventEmitter(opts) {
  EventEmitter.init.call(this, opts);
}
module.exports = EventEmitter;

// Backwards-compat with node 0.10.x
EventEmitter.EventEmitter = EventEmitter;

EventEmitter.usingDomains = false;

EventEmitter.captureRejectionSymbol = kRejection;
Object.defineProperty(EventEmitter, 'captureRejections', {
  get() {
    return EventEmitter.prototype[kCapture];
  },
  set(value) {
    EventEmitter.prototype[kCapture] = !!value;
  },
  enumerable: true,
});

// The default for captureRejections is false
Object.defineProperty(EventEmitter.prototype, kCapture, {
  value: false,
  writable: true,
  enumerable: false,
});

EventEmitter.prototype._events = undefined;
EventEmitter.prototype._eventsCount = 0;
EventEmitter.prototype._maxListeners = undefined;

// Internal markers (Node exposes these on EventEmitter for EventTarget use).
Object.defineProperties(EventEmitter, {
  kMaxEventTargetListeners: {
    value: kMaxEventTargetListeners,
    enumerable: false,
    configurable: false,
    writable: false,
  },
  kMaxEventTargetListenersWarned: {
    value: kMaxEventTargetListenersWarned,
    enumerable: false,
    configurable: false,
    writable: false,
  },
});

// The default max listeners. The setter validates via validateNumber:
// ERR_INVALID_ARG_TYPE for non-numbers, ERR_OUT_OF_RANGE for < 0 / non-finite.
let defaultMaxListeners = 10;
Object.defineProperty(EventEmitter, 'defaultMaxListeners', {
  enumerable: true,
  get() {
    return defaultMaxListeners;
  },
  set(arg) {
    validateNumber(arg, 'defaultMaxListeners', 0);
    defaultMaxListeners = arg;
  },
});

function checkListener(listener) {
  validateFunction(listener, 'listener');
}

// If you're updating this function definition, please also update any
// re-definitions, such as the one in the Domain module (lib/domain.js).
EventEmitter.init = function (opts) {
  if (
    this._events === undefined ||
    this._events === Object.getPrototypeOf(this)._events
  ) {
    // A plain object with a null prototype (Node's `{ __proto__: null }`;
    // verified: JSC treats the literal key as the [[Prototype]] setter).
    this._events = { __proto__: null };
    this._eventsCount = 0;
    this[kShapeMode] = false;
  } else {
    this[kShapeMode] = true;
  }

  this._maxListeners ||= undefined;

  if (opts?.captureRejections) {
    this[kCapture] = !!opts.captureRejections;
  } else {
    // Assigning the kCapture property directly saves an expensive
    // prototype lookup in a very sensitive hot path.
    this[kCapture] = EventEmitter.prototype[kCapture];
  }
};

function addCatch(that, promise, type, args) {
  if (!that[kCapture]) {
    return;
  }

  // Handle Promises/A+ spec, then could be a getter that throws on second use.
  try {
    const then = promise.then;
    if (typeof then === 'function') {
      then.call(promise, undefined, function (err) {
        // The callback is called with nextTick to avoid a follow-up
        // rejection from this promise.
        process.nextTick(emitUnhandledRejectionOrErr, that, err, type, args);
      });
    }
  } catch (err) {
    that.emit('error', err);
  }
}

function emitUnhandledRejectionOrErr(ee, err, type, args) {
  if (typeof ee[kRejection] === 'function') {
    ee[kRejection](err, type, ...args);
  } else {
    // We have to disable the capture rejections mechanism, otherwise
    // we might end up in an infinite loop.
    const prev = ee[kCapture];

    // If the error handler throws, it is not catchable and it
    // will end up in 'uncaughtException'. We restore the previous
    // value of kCapture in case the uncaughtException is present
    // and the exception is handled.
    try {
      ee[kCapture] = false;
      ee.emit('error', err);
    } finally {
      ee[kCapture] = prev;
    }
  }
}

// ---------------------------------------------------------------------------
// Max listeners
// ---------------------------------------------------------------------------

function validateMaxListeners(n, name) {
  if (typeof n !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', n);
  }
  if (Number.isNaN(n) || n < 0) {
    throw new ERR_OUT_OF_RANGE(name, 'a non-negative number', n);
  }
}

EventEmitter.prototype.setMaxListeners = function setMaxListeners(n) {
  validateMaxListeners(n, 'setMaxListeners');
  this._maxListeners = n;
  return this;
};

function _getMaxListeners(that) {
  if (that._maxListeners === undefined)
    return EventEmitter.defaultMaxListeners;
  return that._maxListeners;
}

EventEmitter.prototype.getMaxListeners = function getMaxListeners() {
  return _getMaxListeners(this);
};

// Static: EventEmitter.setMaxListeners(n, ...targets). With no targets it
// sets the module-wide default; with targets it configures each (throws
// ERR_INVALID_ARG_TYPE for anything that is not an EventEmitter/EventTarget).
EventEmitter.setMaxListeners = function setMaxListeners(
  n = defaultMaxListeners,
  ...eventTargets
) {
  validateMaxListeners(n, 'n');
  if (eventTargets.length === 0) {
    defaultMaxListeners = n;
  } else {
    if (isEventTarget === undefined)
      isEventTarget = require('internal/event-target').isEventTarget;
    for (const target of eventTargets) {
      if (isEventTarget(target)) {
        target[kMaxEventTargetListeners] = n;
        target[kMaxEventTargetListenersWarned] = false;
      } else if (typeof target.setMaxListeners === 'function') {
        target.setMaxListeners(n);
      } else {
        throw new ERR_INVALID_ARG_TYPE(
          'eventTargets',
          ['EventEmitter', 'EventTarget'],
          target
        );
      }
    }
  }
};

// ---------------------------------------------------------------------------
// emit
// ---------------------------------------------------------------------------

EventEmitter.prototype.emit = function emit(type, ...args) {
  let doError = type === 'error';

  const events = this._events;
  if (events !== undefined) {
    if (doError && events[kErrorMonitor] !== undefined)
      this.emit(kErrorMonitor, ...args);
    doError = doError && events.error === undefined;
  } else if (!doError) {
    return false;
  }

  // If there is no 'error' event listener then throw.
  if (doError) {
    let er;
    if (args.length > 0) er = args[0];
    if (er instanceof Error) {
      // Note: The comments on the `throw` lines are intentional, they show
      // up in Node's output if this results in an unhandled exception.
      throw er; // Unhandled 'error' event
    }

    let stringifiedEr;
    try {
      stringifiedEr = inspect(er);
    } catch {
      stringifiedEr = er;
    }

    // At least give some kind of context to the user
    const err = new ERR_UNHANDLED_ERROR(stringifiedEr);
    err.context = er;
    throw err; // Unhandled 'error' event
  }

  const handler = events[type];

  if (handler === undefined) return false;

  if (typeof handler === 'function') {
    const result = handler.apply(this, args);
    // We check if result is undefined first because that is the most common
    // case so we do not pay any perf penalty.
    if (result !== undefined && result !== null) {
      addCatch(this, result, type, args);
    }
  } else {
    const len = handler.length;
    const listeners = arrayClone(handler);
    for (let i = 0; i < len; ++i) {
      const result = listeners[i].apply(this, args);
      if (result !== undefined && result !== null) {
        addCatch(this, result, type, args);
      }
    }
  }

  return true;
};

// ---------------------------------------------------------------------------
// Listener management
// ---------------------------------------------------------------------------

function _addListener(target, type, listener, prepend) {
  let m;
  let events;
  let existing;

  checkListener(listener);

  events = target._events;
  if (events === undefined) {
    events = target._events = { __proto__: null };
    target._eventsCount = 0;
  } else {
    // To avoid recursion in the case that type === "newListener"! Before
    // adding it to the listeners, first emit "newListener".
    if (events.newListener !== undefined) {
      target.emit('newListener', type, listener.listener ?? listener);

      // Re-assign `events` because a newListener handler could have caused
      // the this._events to be assigned to a new object
      events = target._events;
    }
    existing = events[type];
  }

  if (existing === undefined) {
    // Optimize the case of one listener. Don't need the extra array object.
    events[type] = listener;
    ++target._eventsCount;
  } else {
    if (typeof existing === 'function') {
      // Adding the second element, need to change to array.
      existing = events[type] =
        prepend ? [listener, existing] : [existing, listener];
      // If we've already got an array, just append.
    } else if (prepend) {
      existing.unshift(listener);
    } else {
      existing.push(listener);
    }

    // Check for listener leak
    m = _getMaxListeners(target);
    if (m > 0 && existing.length > m && !existing.warned) {
      existing.warned = true;
      // No error code for this since it is a Warning
      const w = genericNodeError(
        `Possible EventEmitter memory leak detected. ${existing.length} ${String(type)} listeners ` +
          `added to ${inspect(target, { depth: -1 })}. MaxListeners is ${m}. Use emitter.setMaxListeners() to increase limit`,
        {
          name: 'MaxListenersExceededWarning',
          emitter: target,
          type: type,
          count: existing.length,
        }
      );
      process.emitWarning(w);
    }
  }

  return target;
}

EventEmitter.prototype.addListener = function addListener(type, listener) {
  return _addListener(this, type, listener, false);
};

EventEmitter.prototype.on = EventEmitter.prototype.addListener;

EventEmitter.prototype.prependListener = function prependListener(
  type,
  listener
) {
  return _addListener(this, type, listener, true);
};

function onceWrapper() {
  if (!this.fired) {
    this.target.removeListener(this.type, this.wrapFn);
    this.fired = true;
    if (arguments.length === 0) return this.listener.call(this.target);
    return this.listener.apply(this.target, arguments);
  }
}

function _onceWrap(target, type, listener) {
  const state = { fired: false, wrapFn: undefined, target, type, listener };
  const wrapped = onceWrapper.bind(state);
  wrapped.listener = listener;
  state.wrapFn = wrapped;
  return wrapped;
}

EventEmitter.prototype.once = function once(type, listener) {
  checkListener(listener);

  this.on(type, _onceWrap(this, type, listener));
  return this;
};

EventEmitter.prototype.prependOnceListener = function prependOnceListener(
  type,
  listener
) {
  checkListener(listener);

  this.prependListener(type, _onceWrap(this, type, listener));
  return this;
};

// Emits a 'removeListener' event if and only if the listener was removed.
EventEmitter.prototype.removeListener = function removeListener(
  type,
  listener
) {
  checkListener(listener);

  const events = this._events;
  if (events === undefined) return this;

  const list = events[type];
  if (list === undefined) return this;

  if (list === listener || list.listener === listener) {
    this._eventsCount -= 1;

    if (this[kShapeMode]) {
      events[type] = undefined;
    } else if (this._eventsCount === 0) {
      this._events = { __proto__: null };
    } else {
      delete events[type];
    }

    if (events.removeListener !== undefined)
      this.emit('removeListener', type, list.listener || listener);
  } else if (typeof list !== 'function') {
    let position = -1;

    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] === listener || list[i].listener === listener) {
        position = i;
        break;
      }
    }

    if (position < 0) return this;

    if (position === 0) list.shift();
    else spliceOne(list, position);

    if (list.length === 1) events[type] = list[0];

    if (events.removeListener !== undefined)
      this.emit('removeListener', type, listener);
  }

  return this;
};

EventEmitter.prototype.off = EventEmitter.prototype.removeListener;

EventEmitter.prototype.removeAllListeners = function removeAllListeners(type) {
  const events = this._events;
  if (events === undefined) return this;

  // Not listening for removeListener, no need to emit
  if (events.removeListener === undefined) {
    if (arguments.length === 0 || type === undefined) {
      this._events = { __proto__: null };
      this._eventsCount = 0;
    } else if (events[type] !== undefined) {
      if (--this._eventsCount === 0) this._events = { __proto__: null };
      else delete events[type];
    }
    this[kShapeMode] = false;
    return this;
  }

  // Emit removeListener for all listeners on all events
  if (arguments.length === 0 || type === undefined) {
    for (const key of Reflect.ownKeys(events)) {
      if (key === 'removeListener') continue;
      this.removeAllListeners(key);
    }
    this.removeAllListeners('removeListener');
    this._events = { __proto__: null };
    this._eventsCount = 0;
    this[kShapeMode] = false;
    return this;
  }

  const listeners = events[type];

  if (typeof listeners === 'function') {
    this.removeListener(type, listeners);
  } else if (listeners !== undefined) {
    // LIFO order
    for (let i = listeners.length - 1; i >= 0; i--) {
      this.removeListener(type, listeners[i]);
    }
  }

  return this;
};

function _listeners(target, type, unwrap) {
  const events = target._events;

  if (events === undefined) return [];

  const evlistener = events[type];
  if (evlistener === undefined) return [];

  if (typeof evlistener === 'function')
    return unwrap ? [evlistener.listener || evlistener] : [evlistener];

  return unwrap ? unwrapListeners(evlistener) : arrayClone(evlistener);
}

EventEmitter.prototype.listeners = function listeners(type) {
  return _listeners(this, type, true);
};

EventEmitter.prototype.rawListeners = function rawListeners(type) {
  return _listeners(this, type, false);
};

EventEmitter.listenerCount = function (emitter, type) {
  if (typeof emitter.listenerCount === 'function') {
    return emitter.listenerCount(type);
  }
  return EventEmitter.prototype.listenerCount.call(emitter, type);
};

EventEmitter.prototype.listenerCount = listenerCount;

function listenerCount(type, listener) {
  const events = this._events;

  if (events !== undefined) {
    const evlistener = events[type];

    if (typeof evlistener === 'function') {
      if (listener != null) {
        return listener === evlistener || listener === evlistener.listener
          ? 1
          : 0;
      }

      return 1;
    } else if (evlistener !== undefined) {
      if (listener != null) {
        let matching = 0;

        for (let i = 0, l = evlistener.length; i < l; i++) {
          if (
            evlistener[i] === listener ||
            evlistener[i].listener === listener
          ) {
            matching++;
          }
        }

        return matching;
      }

      return evlistener.length;
    }
  }

  return 0;
}

EventEmitter.prototype.eventNames = function eventNames() {
  return this._eventsCount > 0 ? Reflect.ownKeys(this._events) : [];
};

function arrayClone(arr) {
  // At least since V8 8.3, this implementation is faster than the previous
  // which always used a simple for-loop
  switch (arr.length) {
    case 2:
      return [arr[0], arr[1]];
    case 3:
      return [arr[0], arr[1], arr[2]];
    case 4:
      return [arr[0], arr[1], arr[2], arr[3]];
    case 5:
      return [arr[0], arr[1], arr[2], arr[3], arr[4]];
    case 6:
      return [arr[0], arr[1], arr[2], arr[3], arr[4], arr[5]];
  }
  return Array.prototype.slice.call(arr);
}

function spliceOne(list, index) {
  for (; index + 1 < list.length; index++) list[index] = list[index + 1];
  list.pop();
}

function unwrapListeners(arr) {
  const ret = arrayClone(arr);
  for (let i = 0; i < ret.length; ++i) {
    const orig = ret[i].listener;
    if (typeof orig === 'function') ret[i] = orig;
  }
  return ret;
}

// ---------------------------------------------------------------------------
// Static utilities
// ---------------------------------------------------------------------------

function getEventListeners(emitterOrTarget, type) {
  // First check if EventEmitter
  if (typeof emitterOrTarget.listeners === 'function') {
    return emitterOrTarget.listeners(type);
  }
  // Require event target lazily to avoid always loading it
  const evt = require('internal/event-target');
  if (evt.isEventTarget(emitterOrTarget)) {
    const rawEvents = emitterOrTarget[evt.kEvents];
    const eventsMap = typeof rawEvents === 'function' ? rawEvents() : rawEvents;
    const root = eventsMap?.get(type);
    if (!root) return [];
    if (Array.isArray(root)) {
      return root.filter((entry) => !entry.removed).map((entry) => entry.callback);
    }
    const listeners = [];
    let handler = root?.next;
    while (handler?.listener !== undefined) {
      const listener = handler.listener?.deref
        ? handler.listener.deref()
        : handler.listener;
      listeners.push(listener);
      handler = handler.next;
    }
    return listeners;
  }
  throw new ERR_INVALID_ARG_TYPE(
    'emitter',
    ['EventEmitter', 'EventTarget'],
    emitterOrTarget
  );
}

function getMaxListenersStatic(emitterOrTarget) {
  if (typeof emitterOrTarget?.getMaxListeners === 'function') {
    return _getMaxListeners(emitterOrTarget);
  } else if (
    typeof emitterOrTarget?.[kMaxEventTargetListeners] === 'number'
  ) {
    return emitterOrTarget[kMaxEventTargetListeners];
  }

  throw new ERR_INVALID_ARG_TYPE(
    'emitter',
    ['EventEmitter', 'EventTarget'],
    emitterOrTarget
  );
}

// Promise helpers: events.once(emitter, name[, {signal}]) resolves with the
// emitted args; a non-'error' name also rejects on the emitter's 'error'.
function once(emitter, name, options = {}) {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }
    const isEventTarget = typeof emitter.on !== 'function' && typeof emitter.addEventListener === 'function';
    const errorListener = (err) => {
      if (!isEventTarget) emitter.removeListener(name, resolver);
      if (signal != null) signal.removeEventListener('abort', abortListener);
      reject(err);
    };
    const resolver = (...args) => {
      if (!isEventTarget && typeof emitter.removeListener === 'function') {
        emitter.removeListener(name, resolver);
        emitter.removeListener('error', errorListener);
      }
      if (signal != null) signal.removeEventListener('abort', abortListener);
      resolve(args);
    };
    if (isEventTarget) {
      emitter.addEventListener(name, resolver, { once: true });
    } else {
      emitter.on(name, resolver);
      if (name !== 'error') emitter.once('error', errorListener);
    }
    function abortListener() {
      if (isEventTarget) {
        emitter.removeEventListener(name, resolver);
      } else {
        emitter.removeListener(name, resolver);
        emitter.removeListener('error', errorListener);
      }
      reject(signal.reason ?? new Error('The operation was aborted'));
    }
    if (signal != null)
      signal.addEventListener('abort', abortListener, { once: true });
  });
}

// EventEmitter.on(emitter, event[, options]) → async iterator over events.
function on(emitter, event, options = {}) {
  const { signal } = options;
  const unconsumedEvents = [];
  const unconsumedPromises = [];
  let error = null;
  let finished = false;
  let size = 0;

  function eventHandler(...args) {
    if (unconsumedPromises.length === 0) {
      size++;
      unconsumedEvents.push(args);
    } else {
      unconsumedPromises.shift().resolve({ value: args, done: false });
    }
  }
  function errorHandler(err) {
    if (unconsumedPromises.length === 0) error = err;
    else unconsumedPromises.shift().reject(err);
    closeHandler();
  }
  function closeHandler() {
    emitter.removeListener(event, eventHandler);
    emitter.removeListener('error', errorHandler);
    finished = true;
    const doneResult = { value: undefined, done: true };
    while (unconsumedPromises.length > 0) {
      unconsumedPromises.shift().resolve(doneResult);
    }
    return Promise.resolve(doneResult);
  }

  const iterator = Object.setPrototypeOf(
    {
      next() {
        if (size) {
          const value = unconsumedEvents.shift();
          size--;
          return Promise.resolve({ value, done: false });
        }
        if (error) {
          const p = Promise.reject(error);
          error = null;
          return p;
        }
        if (finished) return closeHandler();
        return new Promise((resolve, reject) => {
          unconsumedPromises.push({ resolve, reject });
        });
      },
      return() {
        return closeHandler();
      },
      throw(err) {
        if (!(err instanceof Error)) {
          throw new ERR_INVALID_ARG_TYPE(
            'EventEmitter.AsyncIterator',
            'Error',
            err
          );
        }
        errorHandler(err);
        return Promise.resolve({ value: undefined, done: true });
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    },
    Object.getPrototypeOf(async function* () {}).prototype
  );

  emitter.on(event, eventHandler);
  if (event !== 'error') emitter.on('error', errorHandler);
  if (signal) {
    signal.addEventListener(
      'abort',
      () => {
        errorHandler(signal.reason ?? new Error('The operation was aborted'));
      },
      { once: true }
    );
  }

  return iterator;
}

module.exports.once = once;
module.exports.on = on;
module.exports.getEventListeners = getEventListeners;
module.exports.getMaxListeners = getMaxListenersStatic;
module.exports.addAbortListener = function addAbortListener(signal, listener) {
  return require('internal/events/abort_listener').addAbortListener(signal, listener);
};

// Node's EventEmitter.errorMonitor symbol, used by dgram for listen-error
// handling (lib/dgram.js).
EventEmitter.errorMonitor = kErrorMonitor;

// Backwards-compat with node 0.10.x
module.exports.EventEmitter = EventEmitter;
// Node's `events` module also exposes EventUtil as a deprecated alias.
module.exports.EventUtil = EventEmitter;
