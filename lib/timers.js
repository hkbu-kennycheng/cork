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
const { validateFunction } = require('internal/validators');

const binding = internalBinding('timers');

const kInfo = Symbol('kInfo');
const kAlsHook = Symbol.for('cork.alsHook');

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
function runGuarded(callback, args, thisArg, domain, onThrow) {
  if (domain && typeof domain.enter === 'function') {
    domain.enter();
  }
  const alsSnap = thisArg && thisArg[kInfo] && thisArg[kInfo].alsSnap;
  const alsHook = alsSnap ? globalThis[kAlsHook] : null;
  let ok = false;
  try {
    // Reflect.apply (Node's primordials): the user callback's own .apply/.call
    // properties must not be consulted (test-timers-user-call).
    if (alsHook) alsHook.run(alsSnap, callback, thisArg, args);
    else Reflect.apply(callback, thisArg, args);
    ok = true;
  } catch (err) {
    if (typeof onThrow === 'function') onThrow(err);
    if (typeof process !== 'undefined' && process._fatalException) {
      process._fatalException(err);
    }
  } finally {
    if (
      domain &&
      typeof process !== 'undefined' &&
      process.domain === domain &&
      typeof domain.exit === 'function'
    ) {
      domain.exit();
    }
    if (ok && typeof process !== 'undefined' && typeof process._tickCallback === 'function') {
      process._tickCallback();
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
let warnedNaN = false;
let warnedNegative = false;
function normalizeDelay(delay, hasDelayArg = true) {
  if (!hasDelayArg || delay === undefined) return 1;
  const orig = Number(delay);
  let ms = Math.trunc(orig);
  if (!Number.isFinite(ms)) {
    if (Number.isNaN(orig)) {
      if (!warnedNaN) {
        warnedNaN = true;
        process.emitWarning(
          `${delay} is not a number.\nTimeout duration was set to 1.`,
          'TimeoutNaNWarning'
        );
      }
    } else if (orig < 0) {
      if (!warnedNegative) {
        warnedNegative = true;
        process.emitWarning(
          `${orig} is a negative number.\nTimeout duration was set to 1.`,
          'TimeoutNegativeWarning'
        );
      }
    } else {
      process.emitWarning(
        `${orig} does not fit into a 32-bit signed integer.\nTimeout duration was set to 1.`,
        'TimeoutOverflowWarning'
      );
    }
    return 1;
  }
  if (ms < 0) {
    if (!warnedNegative) {
      warnedNegative = true;
      process.emitWarning(
        `${orig} is a negative number.\nTimeout duration was set to 1.`,
        'TimeoutNegativeWarning'
      );
    }
    return 1;
  }
  if (ms > 2147483647) {
    process.emitWarning(
      `${orig} does not fit into a 32-bit signed integer.\nTimeout duration was set to 1.`,
      'TimeoutOverflowWarning'
    );
    return 1;
  }
  return ms <= 0 ? 1 : ms;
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

let nextNumId = 1;
const timersByNumId = new Map();
function resolveTimer(timer) {
  if (typeof timer === 'number') return timersByNumId.get(timer);
  if (typeof timer === 'string' && /^\d+$/.test(timer)) {
    return timersByNumId.get(Number(timer));
  }
  return timer;
}

function Timeout() {}
function Immediate() {}

function createTimerObject(callback, ms, args, isInterval = false, isImmediate = false) {
  const numId = nextNumId++;
  const info = {
    callback,
    ms,
    args,
    numId,
    id: undefined,
    hasTimedOut: false,
    refed: true,
    resourceId: undefined,
    refreshed: false,
    cleared: false,
    isImmediate,
    domain: typeof process !== 'undefined' ? (process.domain || null) : null,
  };
  const timer = Object.create(isImmediate ? Immediate.prototype : Timeout.prototype);
  timer._idleTimeout = ms;
  timer._repeat = isInterval ? ms : null;
  timer._onTimeout = callback;
  timer._destroyed = false;
  Object.defineProperty(timer, kInfo, { __proto__: null,
    value: info, enumerable: false, writable: false,
  });
  timer[Symbol.toPrimitive] = () => numId;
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
    info.refreshed = true;
    timer._destroyed = false;
    if (info.id !== undefined) {
      binding.refreshTimer(info.id, info.ms);
    } else if (!info.isImmediate && !info.cleared && info.invoke && timer._onTimeout && timer._idleTimeout >= 0) {
      info.hasTimedOut = false;
      info.id = binding.setTimeout(info.invoke, info.ms, info.args || []);
      if (!info.refed) binding.unrefTimer(info.id);
      timersByNumId.set(info.numId, timer);
    }
    return timer;
  };
  timer.close = () => {
    clearTimeout(timer);
    return timer;
  };
  timer[Symbol.dispose] = () => {
    timer.close();
  };
  timersByNumId.set(numId, timer);
  return timer;
}

// ---------------------------------------------------------------------------
// setTimeout / clearTimeout / setInterval / clearInterval
// ---------------------------------------------------------------------------

function setTimeout(callback, delay, ...args) {
  validateFunction(callback, 'callback');
  const ms = normalizeDelay(delay, arguments.length >= 2);
  const timer = createTimerObject(callback, ms, args, false);
  const info = timer[kInfo];
  if (globalThis[kAlsHook]) info.alsSnap = globalThis[kAlsHook].capture();
  const invoke = (...a) => {
    if (info.cleared || timer._destroyed) return;
    if (!timer._onTimeout || timer._idleTimeout < 0) {
      clearTimeout(timer);
      return;
    }
    info.refreshed = false;
    runGuarded(timer._onTimeout, a, timer, info.domain);
    if (info.cleared || timer._destroyed) return;
    if (timer._idleTimeout < 0 || !timer._onTimeout) {
      clearTimeout(timer);
      return;
    }
    if (timer._repeat && timer._repeat > 0) {
      const rep = normalizeDelay(timer._repeat, true);
      info.ms = rep;
      binding.refreshTimer(info.id, rep);
      return;
    }
    if (!info.refreshed) {
      info.id = undefined;
      info.hasTimedOut = true;
      timer._destroyed = true;
      timersByNumId.delete(info.numId);
      unregisterTimerResource(info);
    }
  };
  info.invoke = invoke;
  info.id = binding.setTimeout(invoke, ms, args);
  registerTimerResource(timer, 'Timeout');
  return timer;
}

function clearTimeout(timer) {
  timer = resolveTimer(timer);
  if (timer && timer[kInfo] && !timer[kInfo].isImmediate) {
    const info = timer[kInfo];
    info.cleared = true;
    timer._destroyed = true;
    timer._idleTimeout = -1;
    timer._repeat = null;
    timersByNumId.delete(info.numId);
    if (info.id !== undefined) {
      binding.clearTimeout(info.id);
      info.id = undefined;
      info.hasTimedOut = true;
    }
    unregisterTimerResource(info);
  }
}

function setInterval(callback, delay, ...args) {
  validateFunction(callback, 'callback');
  const ms = normalizeDelay(delay, arguments.length >= 2);
  const timer = createTimerObject(callback, ms, args, true);
  const info = timer[kInfo];
  if (globalThis[kAlsHook]) info.alsSnap = globalThis[kAlsHook].capture();
  // setInterval stays registered while live; check _idleTimeout/_onTimeout after each tick.
  info.id = binding.setInterval(
    (...a) => {
      if (info.cleared || timer._destroyed || timer._idleTimeout < 0 || !timer._onTimeout) {
        clearInterval(timer);
        return;
      }
      runGuarded(timer._onTimeout, a, timer, info.domain);
      if (info.cleared || timer._destroyed || timer._idleTimeout < 0 || !timer._onTimeout || !timer._repeat) {
        clearInterval(timer);
      }
    }, ms, args);
  registerTimerResource(timer, 'Timeout');
  return timer;
}

function clearInterval(timer) {
  clearTimeout(timer);
}

function setImmediate(callback, ...args) {
  validateFunction(callback, 'callback');
  const timer = createTimerObject(callback, 0, args, false, true);
  const info = timer[kInfo];
  if (globalThis[kAlsHook]) info.alsSnap = globalThis[kAlsHook].capture();
  timer.close = () => { clearImmediate(timer); return timer; };
  timer[Symbol.dispose] = () => { clearImmediate(timer); };
  info.id = binding.setImmediate(
    (...a) => {
      if (info.cleared || timer._destroyed) return;
      // Node's Immediate (one-shot): destroyed before its callback runs
      // (test-process-getactiveresources-track-timer-lifetime asserts the
      // count is 0 inside the callback).
      info.hasTimedOut = true;
      timer._destroyed = true;
      timersByNumId.delete(info.numId);
      unregisterTimerResource(info);
      runGuarded(
        callback,
        a,
        timer,
        info.domain,
        () => binding.deferImmediateCheckpoint?.()
      );
    }, args);
  registerTimerResource(timer, 'Immediate');
  return timer;
}

function clearImmediate(timer) {
  timer = resolveTimer(timer);
  if (timer && timer[kInfo] && timer[kInfo].isImmediate) {
    const info = timer[kInfo];
    info.cleared = true;
    timer._destroyed = true;
    timersByNumId.delete(info.numId);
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

const _resolvedPromise = Promise.resolve();
function queueMicrotask(callback) {
  if (typeof callback !== 'function') {
    throw new ERR_INVALID_ARG_TYPE('callback', 'function', callback);
  }
  _resolvedPromise.then(() => {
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

const kCustomPromisifiedSymbol = Symbol.for('nodejs.util.promisify.custom');
Object.defineProperty(setTimeout, kCustomPromisifiedSymbol, {
  __proto__: null,
  value(after, value, options) {
    return require('timers/promises').setTimeout(after, value, options);
  },
  enumerable: false,
  writable: true,
  configurable: true,
});
Object.defineProperty(setImmediate, kCustomPromisifiedSymbol, {
  __proto__: null,
  value(value, options) {
    return require('timers/promises').setImmediate(value, options);
  },
  enumerable: false,
  writable: true,
  configurable: true,
});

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
  get promises() {
    return require('timers/promises');
  },
};
