'use strict';

// Cork timers/promises — promise-based timers built on lib/timers.js.
// Mirrors Node's timers/promises API surface:
//   setTimeout, setImmediate, setInterval (async iterator), scheduler.

const {
  codes: { ERR_ILLEGAL_CONSTRUCTOR, ERR_INVALID_THIS },
} = require('internal/errors');
const {
  setTimeout: timerSetTimeout,
  clearTimeout: timerClearTimeout,
  setImmediate: timerSetImmediate,
  clearImmediate: timerClearImmediate,
  setInterval: timerSetInterval,
  clearInterval: timerClearInterval,
  kInfo,
} = require('timers');

function setTimeout(delay, value, options = kEmptyObject) {
  let timer;
  const promise = new Promise((resolve, reject) => {
    const { ref = true, signal, args = [] } = options;
    if (signal?.aborted) {
      const { name = 'AbortError', message = 'Timer aborted' } =
        signal.reason ?? {};
      reject(createAbortError({ name, message, options, signal }));
      return;
    }
    const rejectOnAbort = () => {
      if (timer) timerClearTimeout(timer);
      const { name = 'AbortError', message = 'Timer aborted' } =
        signal.reason ?? {};
      reject(createAbortError({ name, message, options, signal }));
    };

    const callback = (v) => {
      signal?.removeEventListener?.('abort', rejectOnAbort);
      resolve(v);
    };
    timer = timerSetTimeout(callback, delay, ...args, value);
    if (!ref) timer.unref();
    signal?.addEventListener?.('abort', rejectOnAbort, { once: true });
  });

  promise[Symbol.asyncIterator] = function* () {
    yield { value: undefined, done: false };
    yield { value: undefined, done: true };
  };
  promise.ref = function ref() {
    timer?.ref();
    return promise;
  };
  promise.unref = function unref() {
    timer?.unref();
    return promise;
  };
  return promise;
}

function setImmediate(value, options = kEmptyObject) {
  let immediate;
  const promise = new Promise((resolve, reject) => {
    const { ref = true, signal, args = [] } = options;
    if (signal?.aborted) {
      const { name = 'AbortError', message = 'Immediate aborted' } =
        signal.reason ?? {};
      reject(createAbortError({ name, message, options, signal }));
      return;
    }
    const rejectOnAbort = () => {
      if (immediate) timerClearImmediate(immediate);
      const { name = 'AbortError', message = 'Immediate aborted' } =
        signal.reason ?? {};
      reject(createAbortError({ name, message, options, signal }));
    };

    const callback = (v) => {
      signal?.removeEventListener?.('abort', rejectOnAbort);
      resolve(v);
    };
    immediate = timerSetImmediate(callback, ...args, value);
    if (!ref) immediate.unref();
    signal?.addEventListener?.('abort', rejectOnAbort, { once: true });
  });

  promise[Symbol.asyncIterator] = function* () {
    yield { value: undefined, done: false };
    yield { value: undefined, done: true };
  };
  promise.ref = function ref() {
    immediate?.ref();
    return promise;
  };
  promise.unref = function unref() {
    immediate?.unref();
    return promise;
  };
  return promise;
}

function setInterval(delay = 1, value, options = kEmptyObject) {
  const { ref = true, signal } = options;
  const interval = {
    ref: () => interval._timer?.ref(),
    unref: () => interval._timer?.unref(),
  };

  let resolve;
  let reject;
  let promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  let timer;
  function tick() {
    resolve({ value: value, done: false });
    promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    timer = timerSetInterval(tick, delay);
    if (!ref) timer.unref();
    interval._timer = timer;
  }
  timer = timerSetInterval(tick, delay);
  if (!ref) timer.unref();
  interval._timer = timer;

  function cleanup() {
    if (timer) {
      timerClearInterval(timer);
      timer = undefined;
    }
    interval._timer = undefined;
  }

  if (signal) {
    signal.addEventListener('abort', () => {
      cleanup();
      const { name = 'AbortError', message = 'Interval aborted' } =
        signal.reason ?? {};
      reject(createAbortError({ name, message, options, signal }));
    }, { once: true });
  }

  const self = {
    [Symbol.asyncIterator]() {
      return {
        next: () => promise,
        return() {
          cleanup();
          return Promise.resolve({ value: undefined, done: true });
        },
        throw(e) {
          cleanup();
          return Promise.reject(e);
        },
      };
    },
    ref: () => { timer?.ref(); return self; },
    unref: () => { timer?.unref(); return self; },
    close: cleanup,
  };
  return self;
}

const kEmptyObject = Object.freeze(Object.create(null));

function createAbortError({ name, message, options, signal }) {
  const msg = signal?.reason?.name === 'AbortError' ? 'The operation was aborted' : message;
  const error = new Error(msg, { cause: signal?.reason });
  error.code = 'ABORT_ERR';
  error.name = name;
  return error;
}

const kSchedulerSecret = Symbol('kSchedulerSecret');
class Scheduler {
  constructor(secret) {
    if (secret !== kSchedulerSecret) {
      throw new ERR_ILLEGAL_CONSTRUCTOR();
    }
  }
  yield() {
    if (!(this instanceof Scheduler)) {
      throw new ERR_INVALID_THIS('Scheduler');
    }
    return setImmediate();
  }
  wait(delay = 1, options = kEmptyObject) {
    if (!(this instanceof Scheduler)) {
      throw new ERR_INVALID_THIS('Scheduler');
    }
    return setTimeout(delay, undefined, options);
  }
}
const scheduler = new Scheduler(kSchedulerSecret);

module.exports = {
  setTimeout,
  setImmediate,
  setInterval,
  scheduler,
};
