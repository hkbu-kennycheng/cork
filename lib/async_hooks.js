'use strict';

const { validateFunction } = require('internal/validators');

let nextAsyncId = 2;
const storageStack = new Map();
const kAlsHook = Symbol.for('cork.alsHook');

function ensureAlsHook() {
  if (!globalThis[kAlsHook]) {
    globalThis[kAlsHook] = {
      capture() {
        return storageStack.size > 0 ? new Map(storageStack) : null;
      },
      run(snapshot, fn, thisArg, args) {
        if (!snapshot) return Reflect.apply(fn, thisArg, args);
        const saved = storageStack.size > 0 ? new Map(storageStack) : null;
        storageStack.clear();
        for (const [k, v] of snapshot) storageStack.set(k, v);
        try {
          return Reflect.apply(fn, thisArg, args);
        } finally {
          storageStack.clear();
          if (saved) {
            for (const [k, v] of saved) storageStack.set(k, v);
          }
        }
      },
    };
  }
}

class AsyncLocalStorage {
  constructor() {
    this._kStore = Symbol('kStore');
    ensureAlsHook();
  }
  disable() {
    storageStack.delete(this._kStore);
  }
  getStore() {
    return storageStack.get(this._kStore);
  }
  enterWith(store) {
    ensureAlsHook();
    storageStack.set(this._kStore, store);
  }
  run(store, fn, ...args) {
    validateFunction(fn, 'fn');
    ensureAlsHook();
    const hadPrev = storageStack.has(this._kStore);
    const prev = storageStack.get(this._kStore);
    storageStack.set(this._kStore, store);
    try {
      return fn(...args);
    } finally {
      if (hadPrev) storageStack.set(this._kStore, prev);
      else storageStack.delete(this._kStore);
    }
  }
  exit(fn, ...args) {
    validateFunction(fn, 'fn');
    const hadPrev = storageStack.has(this._kStore);
    const prev = storageStack.get(this._kStore);
    storageStack.delete(this._kStore);
    try {
      return fn(...args);
    } finally {
      if (hadPrev) storageStack.set(this._kStore, prev);
      else storageStack.delete(this._kStore);
    }
  }
  static bind(fn) {
    validateFunction(fn, 'fn');
    const snapshot = new Map(storageStack);
    return function(...args) {
      const saved = new Map(storageStack);
      storageStack.clear();
      for (const [k, v] of snapshot) storageStack.set(k, v);
      try {
        return fn.apply(this, args);
      } finally {
        storageStack.clear();
        for (const [k, v] of saved) storageStack.set(k, v);
      }
    };
  }
  static snapshot() {
    const snapshot = new Map(storageStack);
    return function(fn, ...args) {
      const saved = new Map(storageStack);
      storageStack.clear();
      for (const [k, v] of snapshot) storageStack.set(k, v);
      try {
        return fn(...args);
      } finally {
        storageStack.clear();
        for (const [k, v] of saved) storageStack.set(k, v);
      }
    };
  }
}

class AsyncResource {
  constructor(type, triggerAsyncId = 1) {
    this.type = type;
    this._asyncId = nextAsyncId++;
    this._triggerAsyncId = typeof triggerAsyncId === 'object' && triggerAsyncId !== null
      ? (triggerAsyncId.triggerAsyncId ?? 1)
      : triggerAsyncId;
    this._snapshot = new Map(storageStack);
  }
  asyncId() { return this._asyncId; }
  triggerAsyncId() { return this._triggerAsyncId; }
  emitBefore() { return true; }
  emitAfter() { return true; }
  emitDestroy() { return this; }
  runInAsyncScope(fn, thisArg, ...args) {
    validateFunction(fn, 'fn');
    const saved = new Map(storageStack);
    for (const [k, v] of this._snapshot) storageStack.set(k, v);
    try {
      return fn.apply(thisArg, args);
    } finally {
      storageStack.clear();
      for (const [k, v] of saved) storageStack.set(k, v);
    }
  }
  bind(fn, thisArg) {
    validateFunction(fn, 'fn');
    const res = this;
    const bound = function(...args) {
      return res.runInAsyncScope(fn, thisArg === undefined ? this : thisArg, ...args);
    };
    Object.defineProperty(bound, 'length', { value: fn.length, configurable: true });
    return bound;
  }
  static bind(fn, type = 'bound-anonymous-fn', thisArg) {
    return new AsyncResource(type).bind(fn, thisArg);
  }
}

function executionAsyncId() { return 1; }
function triggerAsyncId() { return 0; }
function executionAsyncResource() { return {}; }
function createHook() {
  return { enable() { return this; }, disable() { return this; } };
}

module.exports = {
  AsyncResource,
  AsyncLocalStorage,
  executionAsyncId,
  triggerAsyncId,
  executionAsyncResource,
  createHook,
};
