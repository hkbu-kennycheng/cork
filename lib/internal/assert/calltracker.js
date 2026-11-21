'use strict';

// Cork — port of Node's internal/assert/calltracker.js.

const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_OUT_OF_RANGE,
    ERR_UNAVAILABLE_DURING_EXIT,
  },
} = require('internal/errors');

const kCallsTracker = Symbol('kCallsTracker');
const kAtLeastTracker = Symbol('kAtLeastTracker');
const kAtMostTracker = Symbol('kAtMostTracker');
const kExactTracker = Symbol('kExactTracker');

const noop = () => {};

const isFunction = (value) => typeof value === 'function';
const isNumber = (value) => typeof value === 'number';

function validateIntegerLoose(value, name, min) {
  if (!isNumber(value)) {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  if (!Number.isInteger(value)) {
    throw new ERR_OUT_OF_RANGE(name, 'an integer', value);
  }
  if (min !== undefined && value < min) {
    throw new ERR_OUT_OF_RANGE(name, `>= ${min}`, value);
  }
}

const { AssertionError } = require('internal/assert/assertion_error');

class CallTracker {
  #exiting = false;
  #trackerMap;
  #trackers;

  constructor() {
    this.#trackerMap = new Map();
    this.#trackers = new Set();
    // Mirror Node: entering the process exit handler blocks new tracking.
    process.on('exit', () => { this.#exiting = true; });
  }

  #createTrackedFunction(originalFn, trackCount = 1, isObject = false) {
    const self = this;
    const fn = function(...args) {
      if (self.#exiting) {
        throw new ERR_UNAVAILABLE_DURING_EXIT();
      }
      const tracker = self.#trackerMap.get(fn);
      const call = Object.freeze({
        arguments: Object.freeze(args),
        thisArg: this,
      });
      tracker.calls.push(call);
      return Reflect.apply(tracker.originalFn, this, args);
    };

    // The proxy function exposes the own properties of the original
    // function (length, name, custom properties) via their descriptors,
    // so getters are not triggered at definition time.
    for (const key of Object.keys(originalFn)) {
      const descriptor = Object.getOwnPropertyDescriptor(originalFn, key);
      if (descriptor !== undefined) {
        Object.defineProperty(fn, key, descriptor);
      }
    }

    const tracker = {
      type: kCallsTracker,
      originalFn,
      count: trackCount,
      calls: [],
      stack: new Error('CallTracker.calls').stack,
      fn,
    };
    this.#trackerMap.set(fn, tracker);
    this.#trackers.add(tracker);
    // isObject reserved for Node's atMost/exact variants with objects.
    void isObject;
    return fn;
  }

  #validate(fn, count, min = 0) {
    if (fn !== undefined && !isFunction(fn)) {
      if (isNumber(fn)) {
        count = fn;
        fn = noop;
      } else {
        throw new ERR_INVALID_ARG_TYPE('fn', ['Function', 'number', 'undefined'], fn);
      }
    }
    validateIntegerLoose(count, 'count', min);
    return { fn: fn === undefined ? noop : fn, count };
  }

  calls(fn, count = 1) {
    const { fn: f, count: c } = this.#validate(fn, count);
    return this.#createTrackedFunction(f, c, false);
  }

  exact(fn, count = 1) {
    const { fn: f, count: c } = this.#validate(fn, count);
    return this.#createTrackedFunction(f, c, true);
  }

  atLeast(fn, count = 1) {
    const { fn: f, count: c } = this.#validate(fn, count);
    const tracker = this.#createTrackedFunction(f, c, false);
    this.#trackerMap.get(tracker).type = kAtLeastTracker;
    return tracker;
  }

  atMost(fn, count = 1) {
    const { fn: f, count: c } = this.#validate(fn, count, 1);
    const tracker = this.#createTrackedFunction(f, c, false);
    this.#trackerMap.get(tracker).type = kAtMostTracker;
    return tracker;
  }

  #isSatisfied(tracker) {
    switch (tracker.type) {
      case kAtLeastTracker:
        return tracker.calls.length >= tracker.count;
      case kAtMostTracker:
        return tracker.calls.length <= tracker.count;
      case kExactTracker:
      case kCallsTracker:
      default:
        return tracker.calls.length === tracker.count;
    }
  }

  getCalls(fn) {
    const tracker = this.#trackerMap.get(fn);
    if (tracker === undefined) {
      throw new ERR_INVALID_ARG_VALUE('fn', fn, 'must be tracked by the CallTracker');
    }
    return Object.freeze(tracker.calls.slice());
  }

  reset(fn) {
    if (fn !== undefined && !this.#trackerMap.has(fn)) {
      throw new ERR_INVALID_ARG_VALUE('fn', fn, 'must be tracked by the CallTracker');
    }
    if (fn === undefined) {
      for (const tracker of this.#trackerMap.values()) {
        tracker.calls.length = 0;
      }
    } else {
      this.#trackerMap.get(fn).calls.length = 0;
    }
  }

  report() {
    const report = [];
    for (const tracker of this.#trackers) {
      if (!this.#isSatisfied(tracker)) {
        report.push({
          operator: tracker.originalFn.name || '(anonymous function)',
          name: tracker.originalFn.name,
          stack: tracker.stack.split('\n'),
          actual: tracker.calls.length,
          expected: tracker.count,
        });
      }
    }
    return report;
  }

  verify() {
    const report = this.report();
    if (report.length === 0) return;
    if (report.length === 1) {
      const { name, actual, expected } = report[0];
      const msg = `Expected the ${name} function to be executed ${expected} time(s) ` +
                  `but was executed ${actual} time(s).`;
      throw new AssertionError({
        message: msg,
        actual,
        expected,
        operator: 'calls',
        stackStartFn: CallTracker.prototype.verify,
      });
    }
    const msg = 'Functions were not called the expected number of times';
    const err = new AssertionError({
      message: msg,
      actual: report,
      operator: 'calls',
      stackStartFn: CallTracker.prototype.verify,
    });
    throw err;
  }
}

module.exports = CallTracker;
