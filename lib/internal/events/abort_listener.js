'use strict';

const { validateAbortSignal, validateFunction } = require('internal/validators');

function addAbortListener(signal, listener) {
  if (signal === undefined) {
    throw new (require('internal/errors').codes.ERR_INVALID_ARG_TYPE)('signal', 'AbortSignal', signal);
  }
  validateAbortSignal(signal, 'signal');
  validateFunction(listener, 'listener');

  let removeEventListener;
  if (signal.aborted) {
    queueMicrotask(() => signal.aborted && listener.call(signal, { type: 'abort' }));
    return { __proto__: null, [Symbol.dispose]() {} };
  }
  signal.addEventListener('abort', listener, { once: true });
  removeEventListener = () => signal.removeEventListener('abort', listener);
  return {
    __proto__: null,
    [Symbol.dispose]() {
      removeEventListener();
    },
  };
}

module.exports = { addAbortListener };
