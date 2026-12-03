'use strict';

const { validateFunction } = require('internal/validators');

let nextAsyncId = 2;
const storageStack = new Map();
const kAlsHook = Symbol.for('cork.alsHook');
const kTickHook = Symbol.for('cork.tickHook');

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

const activeHooks = new Set();
const destroyRegistry = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry((id) => {
      for (const h of [...activeHooks]) {
        if (typeof h.destroy === 'function') {
          try { h.destroy.call(h, id); } catch {}
        }
      }
    })
  : null;

class AsyncResource {
  constructor(type, triggerAsyncId = 1) {
    this.type = type;
    this._asyncId = nextAsyncId++;
    this._triggerAsyncId = typeof triggerAsyncId === 'object' && triggerAsyncId !== null
      ? (triggerAsyncId.triggerAsyncId ?? 1)
      : triggerAsyncId;
    this._snapshot = new Map(storageStack);
    this._destroyed = false;
    if (activeHooks.size > 0) {
      for (const h of [...activeHooks]) {
        if (typeof h.init === 'function') {
          h.init.call(h, this._asyncId, this.type, this._triggerAsyncId, this);
        }
      }
      if (destroyRegistry) {
        destroyRegistry.register(this, this._asyncId, this);
      }
    }
  }
  asyncId() { return this._asyncId; }
  triggerAsyncId() { return this._triggerAsyncId; }
  emitBefore() { return true; }
  emitAfter() { return true; }
  emitDestroy() {
    if (this._destroyed) return this;
    this._destroyed = true;
    if (destroyRegistry) {
      try { destroyRegistry.unregister(this); } catch {}
    }
    for (const h of [...activeHooks]) {
      if (typeof h.destroy === 'function') {
        h.destroy.call(h, this._asyncId);
      }
    }
    return this;
  }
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

let currentAsyncId = 1;
let currentTriggerId = 0;
let currentResource = {};
const asyncStack = [];

function executionAsyncId() { return currentAsyncId; }
function triggerAsyncId() { return currentTriggerId; }
function executionAsyncResource() { return currentResource; }

const kNapiAsyncHooks = Symbol.for('cork.napiAsyncHooks');
globalThis[kNapiAsyncHooks] = {
  init(type, resource) {
    const id = nextAsyncId++;
    const trig = currentAsyncId;
    const res = (resource !== null && resource !== undefined) ? resource : {};
    for (const h of [...activeHooks]) {
      if (typeof h.init === 'function') {
        h.init.call(h, id, String(type), trig, res);
      }
    }
    return id;
  },
  before(id, resource) {
    asyncStack.push([currentAsyncId, currentTriggerId, currentResource]);
    currentTriggerId = currentAsyncId;
    currentAsyncId = id;
    currentResource = (resource !== null && resource !== undefined) ? resource : {};
    for (const h of [...activeHooks]) {
      if (typeof h.before === 'function') {
        h.before.call(h, id);
      }
    }
  },
  after(id) {
    for (const h of [...activeHooks]) {
      if (typeof h.after === 'function') {
        h.after.call(h, id);
      }
    }
    const prev = asyncStack.pop();
    if (prev) {
      currentAsyncId = prev[0];
      currentTriggerId = prev[1];
      currentResource = prev[2];
    }
  },
  destroy(id) {
    for (const h of [...activeHooks]) {
      if (typeof h.destroy === 'function') {
        h.destroy.call(h, id);
      }
    }
  },
};

function createHook(callbacks = {}) {
  const hook = {
    init: callbacks && callbacks.init,
    before: callbacks && callbacks.before,
    after: callbacks && callbacks.after,
    destroy: callbacks && callbacks.destroy,
    promiseResolve: callbacks && callbacks.promiseResolve,
    enable() {
      activeHooks.add(this);
      globalThis[kTickHook] = activeHooks.size > 0 ? (type) => {
        const id = nextAsyncId++;
        for (const h of activeHooks) {
          if (typeof h.init === 'function') h.init(id, type, currentAsyncId, {});
        }
      } : null;
      return this;
    },
    disable() {
      activeHooks.delete(this);
      if (activeHooks.size === 0) globalThis[kTickHook] = null;
      return this;
    },
  };
  return hook;
}

module.exports = {
  AsyncResource,
  AsyncLocalStorage,
  executionAsyncId,
  triggerAsyncId,
  executionAsyncResource,
  createHook,
};
