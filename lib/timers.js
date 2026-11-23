'use strict';

// Cork timers module — Node-compatible timers.
// The libuv event loop (src/loop) owns the timer heap; this module provides
// the Node API on top of internalBinding('timers'):
//   { setTimeout(fn, ms, args), clearTimeout(id), setInterval(fn, ms, args),
//     clearInterval(id), setImmediate(fn, args), clearImmediate(id),
//     refTimer(id), unrefTimer(id), refreshTimer(id), activeCount() }
//
// The binding stores the JS callback, so the returned id is opaque to JS.

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');

const binding = internalBinding('timers');

const kInfo = Symbol('kInfo');

function noop(fn, ...args) {
  if (typeof fn === 'function') fn(...args);
}

// Node runs timer/immediate callbacks through the main callback wrapper
// (lib/internal/timers.js) so exceptions thrown inside them reach
// process._fatalException (uncaughtException; default: print stack, exit 1).
// Swallowing them silently hangs tests whose teardown lives after the
// throwing assertion (test-net-keepalive).
// thisArg is Node's `this` binding for the callback: the timer object returned
// by setTimeout/setInterval/setImmediate (test-timers-this asserts it).
function runGuarded(callback, args, thisArg) {
  try {
    // Reflect.apply (Node's primordials): the user callback's own .apply/.call
    // properties must not be consulted (test-timers-user-call).
    Reflect.apply(callback, thisArg, args);
  } catch (err) {
    if (typeof process !== 'undefined' && process._fatalException) {
      process._fatalException(err);
    }
  }
}

// Normalizes Node's quirky argument coercion for setTimeout/setInterval.
// Node's normalizeToInteger (lib/internal/timers.js) clamps any delay <= 0
// to 1ms. This floor is what makes setImmediate deterministically fire before
// a 0ms setTimeout registered from top-level JS: the 1ms deadline has not
// elapsed by the first loop iteration's timers phase, so the immediate's
// check phase (same iteration) wins; the timer fires in iteration N+1.
// Verified empirically against Node v24 (`setImmediate` then
// `setTimeout(fn, 0)` from top level prints "imm" then "timer").
function normalizeDelay(delay) {
  let ms = Math.floor(+delay);
  if (!Number.isFinite(ms) || ms <= 0) ms = 1;
  if (ms > 2147483647) ms = 1;
  return ms;
}

// Active-resource registry (process.getActiveResourcesInfo()). Node registers
// a Timeout/Immediate wrapper per live timer; registration happens at creation
// and unregistration when the timer fires (Timeouts: one-shot; Intervals:
// never, they stay registered until cleared) or is cleared. The native
// registry stores the JS timer object (the identity tests' callbacks observe
// via getActiveResourcesInfo's type strings).
const processBinding = internalBinding('process');
function registerTimerResource(timer, type) {
  const info = timer[kInfo];
  info.resourceId = processBinding.registerActiveResource(timer, type, true);
}
function unregisterTimerResource(info) {
  if (info.resourceId !== undefined) {
    processBinding.unregisterActiveResource(info.resourceId);
    info.resourceId = undefined;
  }
}

function createTimerObject(callback, ms, args) {
  const info = {
    callback,
    ms,
    args,
    id: undefined,
    hasTimedOut: false,
    refed: true,
    resourceId: undefined,
  };
  const timer = function () {};
  Object.defineProperty(timer, kInfo, {
    value: info, enumerable: false, writable: false,
  });
  timer.hasRef = () => info.refed;
  timer.ref = () => {
    if (!info.refed) {
      info.refed = true;
      if (info.id !== undefined) binding.refTimer(info.id);
    }
    return timer;
  };
  timer.unref = () => {
    if (info.refed) {
      info.refed = false;
      if (info.id !== undefined) binding.unrefTimer(info.id);
    }
    return timer;
  };
  timer.refresh = () => {
    if (info.id !== undefined) binding.refreshTimer(info.id);
    return timer;
  };
  timer.close = () => {
    if (info.id !== undefined) {
      binding.clearTimeout(info.id);
      info.id = undefined;
    }
    unregisterTimerResource(info);
  };
  return timer;
}

// ---------------------------------------------------------------------------
// setTimeout / clearTimeout / setInterval / clearInterval
// ---------------------------------------------------------------------------

function setTimeout(callback, delay = 1, ...args) {
  if (typeof callback !== 'function') {
    callback = noop.bind(null, callback, ...args);
    args = [];
  }
  const timer = createTimerObject(callback, normalizeDelay(delay), args);
  const info = timer[kInfo];
  info.id = binding.setTimeout(
    (...a) => {
      // Node's Timeout (one-shot): destroyed once its callback runs, so the
      // active-resource entry is dropped before the callback observes it.
      unregisterTimerResource(info);
      runGuarded(callback, a, timer);
    }, normalizeDelay(delay), args);
  registerTimerResource(timer, 'Timeout');
  return timer;
}

function clearTimeout(timer) {
  if (timer && timer[kInfo]) {
    const info = timer[kInfo];
    if (info.id !== undefined) {
      binding.clearTimeout(info.id);
      info.id = undefined;
      info.hasTimedOut = true;
    }
    unregisterTimerResource(info);
  }
}

function setInterval(callback, delay = 1, ...args) {
  if (typeof callback !== 'function') {
    callback = noop.bind(null, callback, ...args);
    args = [];
  }
  const timer = createTimerObject(callback, normalizeDelay(delay), args);
  const info = timer[kInfo];
  // setInterval stays registered while the interval is live (Node keeps the
  // Timeout resource across firings; it is destroyed only by clearInterval).
  info.id = binding.setInterval(
    (...a) => runGuarded(callback, a, timer), normalizeDelay(delay), args);
  registerTimerResource(timer, 'Timeout');
  return timer;
}

function clearInterval(timer) {
  if (timer && timer[kInfo]) {
    const info = timer[kInfo];
    if (info.id !== undefined) {
      binding.clearInterval(info.id);
      info.id = undefined;
      info.hasTimedOut = true;
    }
    unregisterTimerResource(info);
  }
}

function setImmediate(callback, ...args) {
  if (typeof callback !== 'function') {
    callback = noop.bind(null, callback, ...args);
    args = [];
  }
  const timer = createTimerObject(callback, 0, args);
  const info = timer[kInfo];
  info.id = binding.setImmediate(
    (...a) => {
      // Node's Immediate (one-shot): destroyed before its callback runs
      // (test-process-getactiveresources-track-timer-lifetime asserts the
      // count is 0 inside the callback).
      unregisterTimerResource(info);
      runGuarded(callback, a, timer);
    }, args);
  registerTimerResource(timer, 'Immediate');
  return timer;
}

function clearImmediate(timer) {
  if (timer && timer[kInfo]) {
    const info = timer[kInfo];
    if (info.id !== undefined) {
      binding.clearImmediate(info.id);
      info.id = undefined;
      info.hasTimedOut = true;
    }
    unregisterTimerResource(info);
  }
}

// ---------------------------------------------------------------------------
// queueMicrotask
// ---------------------------------------------------------------------------

function queueMicrotask(callback) {
  if (typeof callback !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('callback', 'function', callback);
  }
  binding.queueMicrotask(() => {
    try {
      callback();
    } catch (err) {
      process._fatalException(err);
    }
  });
}

// ---------------------------------------------------------------------------
// Scheduler (Node 23+) — minimal stub for API compatibility.
// ---------------------------------------------------------------------------

class Scheduler {
  yield() { return Promise.resolve(); }
}

module.exports = {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  setImmediate,
  clearImmediate,
  queueMicrotask,
  Scheduler,
  kInfo,
  // Exposed for src/loop integration tests.
  _active: () => binding.activeCount(),
};
