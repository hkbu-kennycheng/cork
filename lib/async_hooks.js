'use strict';

const { validateBoolean, validateFunction, validateObject, validateString } = require('internal/validators');

function makeAsyncError(Ctor, code, message) {
  const err = new Ctor(message);
  err.code = code;
  return err;
}

let nextAsyncId = 2;
const storageStack = new Map();
const kAlsHook = Symbol.for('cork.alsHook');
const kTickHook = Symbol.for('cork.tickHook');

let currentAsyncId = 1;
let currentTriggerId = 0;
let currentResource = {};
const asyncStack = [];

let promiseHookInstalled = false;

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
  if (!promiseHookInstalled) {
    promiseHookInstalled = true;
    const origThen = Promise.prototype.then;
    const runWithSnap = globalThis[kAlsHook].run;
    Object.defineProperty(Promise.prototype, 'then', {
      value: function then(onFulfilled, onRejected) {
        if (storageStack.size === 0) {
          return origThen.call(this, onFulfilled, onRejected);
        }
        const snap = new Map(storageStack);
        const wrappedFulfilled = typeof onFulfilled === 'function'
          ? function(v) { return runWithSnap(snap, onFulfilled, this, [v]); }
          : onFulfilled;
        const wrappedRejected = typeof onRejected === 'function'
          ? function(r) { return runWithSnap(snap, onRejected, this, [r]); }
          : onRejected;
        return origThen.call(this, wrappedFulfilled, wrappedRejected);
      },
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}

class AsyncLocalStorage {
  constructor(options = {}) {
    if (options !== undefined) {
      validateObject(options, 'options');
      if (options.name !== undefined) {
        validateString(options.name, 'options.name');
      }
    }
    this._kStore = Symbol('kStore');
    this._defaultValue = options ? options.defaultValue : undefined;
    this._name = (options && options.name !== undefined) ? options.name : '';
    ensureAlsHook();
  }
  get name() {
    return this._name;
  }
  disable() {
    storageStack.delete(this._kStore);
  }
  getStore() {
    return storageStack.has(this._kStore) ? storageStack.get(this._kStore) : this._defaultValue;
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

function validateTriggerAsyncId(val) {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < -1) {
    throw makeAsyncError(RangeError, 'ERR_INVALID_ASYNC_ID', `Invalid triggerAsyncId value: ${val}`);
  }
  return val === -1 ? currentAsyncId : val;
}

class AsyncResource {
  constructor(type, opts = -1) {
    if (typeof type !== 'string' || type.length === 0) {
      throw makeAsyncError(TypeError, 'ERR_ASYNC_TYPE', `Invalid name for async "type": ${type}`);
    }
    let triggerId;
    let requireManualDestroy = false;
    if (typeof opts === 'number') {
      triggerId = validateTriggerAsyncId(opts);
    } else if (typeof opts === 'object' && opts !== null) {
      if (opts.triggerAsyncId !== undefined) {
        triggerId = validateTriggerAsyncId(opts.triggerAsyncId);
      } else {
        triggerId = currentAsyncId;
      }
      if (opts.requireManualDestroy !== undefined) {
        validateBoolean(opts.requireManualDestroy, 'requireManualDestroy');
        requireManualDestroy = opts.requireManualDestroy;
      }
    } else {
      throw makeAsyncError(TypeError, 'ERR_INVALID_ARG_TYPE',
        'The "triggerAsyncId" argument must be of type number or an instance of Object.');
    }

    this.type = type;
    this._asyncId = nextAsyncId++;
    this._triggerAsyncId = triggerId;
    this._snapshot = new Map(storageStack);
    this._destroyed = false;
    this._requireManualDestroy = requireManualDestroy;
    if (activeHooks.size > 0) {
      for (const h of [...activeHooks]) {
        if (typeof h.init === 'function') {
          h.init.call(h, this._asyncId, this.type, this._triggerAsyncId, this);
        }
      }
      if (destroyRegistry && !requireManualDestroy) {
        destroyRegistry.register(this, this._asyncId, this);
      }
    }
  }
  asyncId() { return this._asyncId; }
  triggerAsyncId() { return this._triggerAsyncId; }
  emitBefore() {
    asyncStack.push([currentAsyncId, currentTriggerId, currentResource]);
    currentTriggerId = this._triggerAsyncId;
    currentAsyncId = this._asyncId;
    currentResource = this;
    for (const h of [...activeHooks]) {
      if (typeof h.before === 'function') {
        h.before.call(h, this._asyncId);
      }
    }
    return true;
  }
  emitAfter() {
    for (const h of [...activeHooks]) {
      if (typeof h.after === 'function') {
        h.after.call(h, this._asyncId);
      }
    }
    const prev = asyncStack.pop();
    if (prev) {
      currentAsyncId = prev[0];
      currentTriggerId = prev[1];
      currentResource = prev[2];
    }
    return true;
  }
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
    storageStack.clear();
    for (const [k, v] of this._snapshot) storageStack.set(k, v);
    this.emitBefore();
    try {
      return fn.apply(thisArg, args);
    } finally {
      this.emitAfter();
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
    bound.asyncResource = res;
    return bound;
  }
  static bind(fn, type = 'bound-anonymous-fn', thisArg) {
    return new AsyncResource(type).bind(fn, thisArg);
  }
}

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

function validateHookCallback(fn, name) {
  if (fn !== undefined && typeof fn !== 'function') {
    throw makeAsyncError(TypeError, 'ERR_ASYNC_CALLBACK', `${name} must be a function`);
  }
}

function createHook(callbacks) {
  if (typeof callbacks !== 'object' || callbacks === null) {
    throw makeAsyncError(TypeError, 'ERR_INVALID_ARG_TYPE',
      'The "callbacks" argument must be of type object.');
  }
  validateHookCallback(callbacks.init, 'hook.init');
  validateHookCallback(callbacks.before, 'hook.before');
  validateHookCallback(callbacks.after, 'hook.after');
  validateHookCallback(callbacks.destroy, 'hook.destroy');
  validateHookCallback(callbacks.promiseResolve, 'hook.promiseResolve');

  const hook = {
    init: callbacks.init,
    before: callbacks.before,
    after: callbacks.after,
    destroy: callbacks.destroy,
    promiseResolve: callbacks.promiseResolve,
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
  createHook,
  executionAsyncId,
  triggerAsyncId,
  executionAsyncResource,
  asyncWrapProviders: {},
};
