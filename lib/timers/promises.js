'use strict';

// Cork timers/promises — promise-based timers built on lib/timers.js.
// Mirrors Node's timers/promises API surface:
//   setTimeout, setImmediate, setInterval (async iterator), scheduler.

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
  promise[Symbol.toStringTag] = 'Promise';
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
  promise[Symbol.toStringTag] = 'Promise';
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
  const error = new Error(message, { cause: signal?.reason });
  error.code = 'ABORT_ERR';
  error.name = name;
  return error;
}

// scheduler — Node's `scheduler.yield()` returns a promise scheduled as a
// macrotask after all queued microtasks/tasks. Cork's loop has no task
// queue beyond microtasks+timers, so yield resolves via setImmediate, which
// runs at the check phase of the current/next loop turn.
const scheduler = {
  yield() {
    return setImmediate();
  },
};

module.exports = {
  setTimeout,
  setImmediate,
  setInterval,
  scheduler,
};
