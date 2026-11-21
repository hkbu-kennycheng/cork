'use strict';

// Cork — AbortController / AbortSignal (WHATWG DOM + Node extensions).
//
// Implements:
//   new AbortController() -> { signal, abort(reason) }
//   AbortSignal (EventTarget): aborted, reason, onabort, throwIfAborted(),
//     addEventListener('abort', ...)
//   AbortSignal.abort(reason), AbortSignal.timeout(ms) (unref'd timer),
//   AbortSignal.any(signals)
// Aborting an already-aborted signal is a no-op; the abort event fires
// synchronously and onabort runs after the event listeners (spec order).

const { EventTarget, Event, DOMException } = require('internal/event-target');

const kAborted = Symbol('aborted');
const kReason = Symbol('reason');
const kOnabort = Symbol('onabort');
const kTimeoutTimer = Symbol('timeoutTimer');

const AbortError = () =>
  new DOMException('This operation was aborted', 'AbortError');

function newTimeoutError() {
  return new DOMException(
    'The operation was aborted due to timeout', 'TimeoutError');
}

class AbortSignal extends EventTarget {
  constructor() {
    super();
    // The public constructor is spec-legal: signals start not aborted.
    this[kAborted] = false;
    this[kReason] = undefined;
    this[kOnabort] = null;
    this[kTimeoutTimer] = null;
  }

  get aborted() { return this[kAborted]; }
  get reason() { return this[kReason]; }
  get onabort() { return this[kOnabort]; }
  set onabort(handler) {
    if (typeof handler === 'function') {
      this.addEventListener('abort', handler);
      this[kOnabort] = handler;
    } else if (handler === null) {
      if (this[kOnabort]) {
        this.removeEventListener('abort', this[kOnabort]);
      }
      this[kOnabort] = null;
    }
  }

  throwIfAborted() {
    if (this[kAborted]) throw this[kReason];
  }

  toString() { return '[object AbortSignal]'; }

  static abort(reason) {
    const signal = new AbortSignal();
    signal[kAborted] = true;
    signal[kReason] = arguments.length > 0 ? reason : AbortError();
    return signal;
  }

  static timeout(ms) {
    if (typeof ms !== 'number' || Number.isNaN(ms)) {
      throw new TypeError('The "milliseconds" argument must be of type number');
    }
    const signal = new AbortSignal();
    if (ms <= 0) {
      signal[kAborted] = true;
      signal[kReason] = newTimeoutError();
      return signal;
    }
    const timer = setTimeout(() => {
      signal[kTimeoutTimer] = null;
      signal[kAborted] = true;
      signal[kReason] = newTimeoutError();
      signal.dispatchEvent(new Event('abort'));
      if (typeof signal.onabort === 'function') {
        try { signal.onabort(new Event('abort')); } catch { /* noop */ }
      }
    }, ms);
    // Node unrefs the timeout timer: an abort-signal timeout must not keep
    // the event loop alive on its own.
    if (timer && typeof timer.unref === 'function') timer.unref();
    signal[kTimeoutTimer] = timer;
    return signal;
  }

  static any(signals) {
    if (!Array.isArray(signals)) {
      // Accept iterables per spec.
      signals = Array.from(signals ?? []);
    }
    const signal = new AbortSignal();
    // Abort eagerly if any input is already aborted (first one wins).
    for (const s of signals) {
      if (s && s.aborted) {
        signal[kAborted] = true;
        signal[kReason] = s.reason;
        return signal;
      }
    }
    const cleanup = [];
    const onAbort = (reason) => {
      if (signal[kAborted]) return;
      signal[kAborted] = true;
      signal[kReason] = reason;
      for (const c of cleanup) c();
      signal.dispatchEvent(new Event('abort'));
      if (typeof signal.onabort === 'function') {
        try { signal.onabort(new Event('abort')); } catch { /* noop */ }
      }
    };
    for (const s of signals) {
      if (!s || typeof s.addEventListener !== 'function') {
        throw new TypeError('The "signals" argument must be an iterable of AbortSignals');
      }
      const handler = () => onAbort(s.reason);
      s.addEventListener('abort', handler, { once: true });
      cleanup.push(() => s.removeEventListener('abort', handler));
    }
    return signal;
  }
}

class AbortController {
  constructor() {
    // Spec: AbortSignal's constructor is not callable; Node uses an internal
    // symbol. We keep a private channel via the symbol-keyed property set in
    // the AbortSignal constructor above (the public constructor yields a
    // signal that starts un-aborted, which is all we need here).
    this[kSignal] = new AbortSignal();
  }

  get signal() { return this[kSignal]; }

  abort(reason) {
    const signal = this[kSignal];
    if (signal[kAborted]) return;
    signal[kAborted] = true;
    signal[kReason] = arguments.length > 0 ? reason : AbortError();
    // Clear an active timeout timer if this signal came from timeout().
    if (signal[kTimeoutTimer]) {
      clearTimeout(signal[kTimeoutTimer]);
      signal[kTimeoutTimer] = null;
    }
    // Spec: fire the 'abort' event, then onabort.
    signal.dispatchEvent(new Event('abort'));
    if (typeof signal.onabort === 'function') {
      try { signal.onabort(new Event('abort')); } catch { /* noop */ }
    }
  }
}

const kSignal = Symbol('signal');

module.exports = {
  AbortController,
  AbortSignal,
  AbortError,
  kSignal,
  kAborted,
  kReason,
};
