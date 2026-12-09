'use strict';

// Cork `node:test` implementation — a pragmatic port of Node's test runner
// surface that upstream `test/parallel/test-*.js` files rely on.
//
// Design constraints (Cork-specific):
//   * Tests are executed asynchronously (setImmediate chain) like Node's
//     runner, so the entire synchronous bootstrap of the test file runs
//     before any test callback.  A ref'd keep-alive timer keeps the Cork
//     event loop alive until every scheduled test settles.
//   * Failures set `process.exitCode = 1` (Node's runner behaviour) — the
//     node-compat harness treats a non-zero exit as FAIL.
//   * `mock.fn` / `mock.method` / `mock.getter` / `mock.setter` /
//     `mock.accessor` implement the MockFunctionContext shape upstream tests
//     assert against: `fn.mock.calls[i].arguments`, `.result.{type,value}`,
//     `mockImplementation(Once)`, `mockReturn(s)`, `mockName`, `reset*`,
//     `restore(All)`.
//   * `mock.timers` implements a virtual clock for the `timers` and `date`
//     APIs (enable/setTime/now/tick/reset/disable), swapping the global
//     timer functions the same way Node does.
//
// This is intentionally not a TAP reporter port: TAP-shaped lines are printed
// to stdout for human consumption, exit codes carry the machine signal.

const { EventEmitter } = require('events');

const kPassed = 'pass';
const kFailed = 'fail';
const kSkipped = 'skip';
const kTodo = 'todo';

// ---------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------

// Root test context: owns top-level queued tests, root hooks, counters.
const rootState = {
  queue: [],            // pending top-level tests
  before: [],           // root-level hooks
  after: [],
  beforeEach: [],
  afterEach: [],
  active: false,        // scheduler running (draining queue)
  started: false,       // scheduler has been kicked at least once
  keepAliveTimer: null,
  running: 0,           // tests currently executing (async bodies)
  failed: 0,
  total: 0,
  results: [],          // {name, status, error, nested}
  currentTest: null,    // innermost running TestContext
  only: null,           // set by the first test registered with only:true
  hasOnly: false,
  depth: 0,
  sequence: 0,
};

const kTestState = Symbol('cork.test.state');

let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    // Async test bodies that never completed (loop died mid-run) count as
    // failures — a silent pass would hide real breakage.
    if (rootState.running > 0) {
      process.stderr.write(
        `cork: ${rootState.running} async test(s) did not complete before exit\n`);
      rootState.failed += rootState.running;
      rootState.running = 0;
    }
    if (rootState.failed > 0) {
      process.exitCode = 1;
    }
  });
}

function keepAliveStart() {
  if (rootState.keepAliveTimer) return;
  // ref'd 1ms interval: keeps the loop alive while tests are scheduled.
  rootState.keepAliveTimer = setInterval(() => {
    if (rootState.running === 0 && rootState.queue.length === 0) {
      clearInterval(rootState.keepAliveTimer);
      rootState.keepAliveTimer = null;
    }
  }, 1);
}

function reportTest(ctx, status, error) {
  const name = ctx.name ?? '(unnamed)';
  rootState.results.push({ name, status, error });
  rootState.total += 1;
  if (status === kFailed) rootState.failed += 1;
  const id = (rootState.sequence += 1);
  const depth = Math.max(rootState.depth, 1);
  const pad = '    '.repeat(depth - 1);
  const prefix = status === kFailed ? 'not ok' : 'ok';
  const suffix = status === kSkipped ? ' # SKIP' : status === kTodo ? ' # TODO' : '';
  process.stdout.write(`${pad}${prefix} ${id} - ${name}${suffix}\n`);
  if (status === kFailed && error) {
    const msg = String(error.stack || `${error.name}: ${error.message}`);
    for (const line of msg.split('\n')) {
      process.stdout.write(`${pad}  ${line}\n`);
    }
  }
}

// ---------------------------------------------------------------------------
// The shared mock registry (mirrors node's global `mock` namespace)
// ---------------------------------------------------------------------------

class MockFunctionContext {
  constructor(fn, impl, options = {}) {
    this.fn = fn;
    this._impl = impl;
    this._once = [];
    this._calls = [];
    this._name = options.name || (fn && fn.name) || 'mockFunction';
    this._original = options.original;
    this._owner = options.owner || null;
    this._key = options.key || null;
  }

  get calls() { return this._calls; }
  callCount() { return this._calls.length; }

  mockImplementation(fn) { this._impl = fn; return this.fn; }
  mockImplementationOnce(fn) { this._once.push(fn); return this.fn; }
  mockReturn(value) {
    this._impl = function () { return value; };
    return this.fn;
  }
  mockReturnThis() {
    this._impl = function () { return this; };
    return this.fn;
  }
  mockName(name) { this._name = name; return this.fn; }

  resetCalls() { this._calls.length = 0; }
  resetBehavior() {
    this._impl = undefined;
    this._once.length = 0;
  }
  reset() { this.resetCalls(); this.resetBehavior(); }

  restore() {
    if (!this._owner || this._key === undefined) return;
    if (this._isAccessor) {
      if (this._original) {
        Object.defineProperty(this._owner, this._key, this._original);
      } else {
        delete this._owner[this._key];
      }
    } else {
      this._owner[this._key] = this._original;
    }
  }

  record(args, impl, thisArg) {
    const receiver = thisArg !== undefined ? thisArg : this._thisArg;
    const call = { arguments: args, this: receiver };
    try {
      const value = impl.apply(receiver, args);
      call.result = value;
      call.error = undefined;
      return value;
    } catch (err) {
      call.result = undefined;
      call.error = err;
      throw err;
    } finally {
      this._calls.push(call);
    }
  }
}

const mockRegistry = {
  all: [],          // all MockFunctionContexts (global)
  restoreAll() {
    for (const ctx of this.all) ctx.restore();
    this.all.length = 0;
  },
  resetAll() {
    for (const ctx of this.all) ctx.reset();
  },
  reset() { this.resetAll(); },
  // Per-test scoped registries restore their mocks when the test finishes.
  createScope() {
    const created = [];
    return {
      created,
      register(ctx) { created.push(ctx); mockRegistry.all.push(ctx); },
      restoreAll() {
        for (const ctx of created) {
          ctx.restore();
          const i = mockRegistry.all.indexOf(ctx);
          if (i >= 0) mockRegistry.all.splice(i, 1);
        }
        created.length = 0;
      },
    };
  },
};

function makeMockFunction(impl, options, scope) {
  const ctx = new MockFunctionContext(function mocked(...args) {
    const queue = ctx._once;
    const active = queue.length > 0 ? queue.shift() : ctx._impl;
    const receiver = this !== undefined ? this : ctx._thisArg;
    if (typeof active === 'function') return ctx.record(args, active, receiver);
    const call = { arguments: args, result: undefined, error: undefined, this: receiver };
    ctx._calls.push(call);
    return undefined;
  }, typeof impl === 'function' ? impl : undefined, options);
  const fn = ctx.fn;
  fn.mock = ctx;
  // Preserve the original function name where provided.
  if (options && options.name) {
    try {
      Object.defineProperty(fn, 'name', { value: options.name, configurable: true });
    } catch (_e) { /* ignore */ }
  }
  if (scope) scope.register(ctx);
  else mockRegistry.all.push(ctx);
  return fn;
}

const mockNamespace = {
  fn(impl, options) {
    return makeMockFunction(impl, options, currentMockScope());
  },
  method(obj, key, impl, options) {
    const original = obj[key];
    if (impl && typeof impl === 'object') {
      options = impl;
      impl = undefined;
    }
    const fn = makeMockFunction(impl === undefined ? original : impl, {
      ...options,
      name: typeof key === 'symbol' ? key.toString() : String(key),
    }, currentMockScope());
    const ctx = fn.mock;
    ctx._owner = obj;
    ctx._key = key;
    ctx._original = original;
    ctx._thisArg = obj;
    obj[key] = fn;
    return fn;
  },
  getter(obj, key, impl, options) {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    const fn = makeMockFunction(impl, options, currentMockScope());
    Object.defineProperty(obj, key, {
      configurable: true,
      enumerable: descriptor ? descriptor.enumerable : true,
      get() { return fn.call(this); },
    });
    const ctx = fn.mock;
    ctx._owner = obj;
    ctx._key = key;
    ctx._original = descriptor;
    ctx._isAccessor = true;
    ctx._isGetter = true;
    return fn;
  },
  setter(obj, key, impl, options) {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    const fn = makeMockFunction(impl, options, currentMockScope());
    Object.defineProperty(obj, key, {
      configurable: true,
      enumerable: descriptor ? descriptor.enumerable : true,
      set(value) { fn.call(this, value); },
    });
    const ctx = fn.mock;
    ctx._owner = obj;
    ctx._key = key;
    ctx._original = descriptor;
    ctx._isAccessor = true;
    ctx._isSetter = true;
    return fn;
  },
  accessor(obj, key, impl, options) {
    const get = typeof impl === 'function' ? impl : impl && impl.get;
    const set = impl && impl.set;
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    const getFn = makeMockFunction(get, options, currentMockScope());
    const setFn = makeMockFunction(set, options, currentMockScope());
    Object.defineProperty(obj, key, {
      configurable: true,
      enumerable: descriptor ? descriptor.enumerable : true,
      get() { return getFn(); },
      set(value) { setFn(value); },
    });
    const gctx = getFn.mock;
    gctx._owner = obj;
    gctx._key = key;
    gctx._original = descriptor;
    gctx._isAccessor = true;
    gctx._isGetter = true;
    const sctx = setFn.mock;
    sctx._owner = obj;
    sctx._key = key;
    sctx._original = descriptor;
    sctx._isAccessor = true;
    sctx._isSetter = true;
    return [getFn, setFn];
  },
  get active() { return rootState.currentTest && rootState.currentTest.mock; },
  reset() { mockRegistry.resetAll(); },
  resetAll() { mockRegistry.resetAll(); },
  restoreAll() { mockRegistry.restoreAll(); },
};

function currentMockScope() {
  const t = rootState.currentTest;
  return t ? t.mockScope : null;
}

// Expose the mock namespace as the TestContext's `mock` and as `mock.fn` etc.
// Node's `t.mock` is scoped to the test; ours restores on test completion.
mockNamespace.timers = createMockTimers();

function createMockTimers() {
  // Minimal virtual clock for the `timers` and `date` APIs.
  const state = {
    enabled: false,
    apis: [],
    time: 0,
    realSetTimeout: null,
    realClearTimeout: null,
    realSetInterval: null,
    realClearInterval: null,
    realSetImmediate: null,
    realClearImmediate: null,
    realDate: null,
    timers: [],
    intervals: [],
    immediates: [],
    nextTick: [],
    id: 0,
  };
  const api = {
    enable(opts) {
      const apis = (opts && opts.apis) || ['timers', 'date', 'Date'];
      if (!state.enabled) {
        state.realSetTimeout = globalThis.setTimeout;
        state.realClearTimeout = globalThis.clearTimeout;
        state.realSetInterval = globalThis.setInterval;
        state.realClearInterval = globalThis.clearInterval;
        state.realSetImmediate = globalThis.setImmediate;
        state.realClearImmediate = globalThis.clearImmediate;
        state.realDate = Date;
        state.enabled = true;
      }
      if (opts && opts.now !== undefined) {
        state.time = opts.now instanceof state.realDate ? opts.now.getTime() : Number(opts.now);
      } else {
        state.time = state.realDate.now();
      }
      if (apis.includes('timers')) {
        globalThis.setTimeout = function (fn, ms, ...args) {
          const id = ++state.id;
          state.timers.push({ id, at: state.time + (ms || 0), fn, args });
          return id;
        };
        globalThis.clearTimeout = function (id) {
          const i = state.timers.findIndex((t) => t.id === id);
          if (i >= 0) state.timers.splice(i, 1);
        };
        globalThis.setInterval = function (fn, ms, ...args) {
          const id = ++state.id;
          state.intervals.push({ id, every: Math.max(1, ms | 0), next: state.time + (ms | 0), fn, args });
          return id;
        };
        globalThis.clearInterval = function (id) {
          const i = state.intervals.findIndex((t) => t.id === id);
          if (i >= 0) state.intervals.splice(i, 1);
        };
        globalThis.setImmediate = function (fn, ...args) {
          const id = ++state.id;
          state.immediates.push({ id, fn, args });
          return id;
        };
        globalThis.clearImmediate = function (id) {
          const i = state.immediates.findIndex((t) => t.id === id);
          if (i >= 0) state.immediates.splice(i, 1);
        };
      }
      if (apis.includes('date') || apis.includes('Date')) {
        const RealDate = state.realDate;
        class FakeDate extends RealDate {
          constructor(...args) {
            if (args.length === 0) super(state.time);
            else super(...args);
          }
          static now() { return state.time; }
        }
        globalThis.Date = FakeDate;
      }
      return api;
    },
    disable() {
      if (!state.enabled) return api;
      if (state.realSetTimeout) {
        globalThis.setTimeout = state.realSetTimeout;
        globalThis.clearTimeout = state.realClearTimeout;
        globalThis.setInterval = state.realSetInterval;
        globalThis.clearInterval = state.realClearInterval;
        globalThis.setImmediate = state.realSetImmediate;
        globalThis.clearImmediate = state.realClearImmediate;
        globalThis.Date = state.realDate;
      }
      state.timers.length = 0;
      state.intervals.length = 0;
      state.immediates.length = 0;
      state.enabled = false;
      return api;
    },
    setTime(ms) { state.time = ms; return api; },
    now() { return state.time; },
    tick(ms) {
      ms = Math.max(0, ms | 0);
      const target = state.time + ms;
      // Fire due timers/immediates/intervals in virtual time order.
      for (let guard = 0; guard < 100000; guard++) {
        const due = state.timers
          .filter((t) => t.at <= target)
          .sort((a, b) => a.at - b.at);
        const imm = state.immediates.splice(0);
        if (due.length === 0 && imm.length === 0 && state.time < target) {
          state.time = Math.min(target, state.time + 1);
          continue;
        }
        if (due.length === 0 && imm.length === 0) break;
        for (const t of imm) {
          const i = state.immediates.indexOf(t);
          if (i >= 0) state.immediates.splice(i, 1);
          t.fn(...t.args);
        }
        for (const t of due) {
          state.time = t.at;
          const i = state.timers.indexOf(t);
          if (i >= 0) state.timers.splice(i, 1);
          t.fn(...t.args);
        }
        // Fire due intervals repeatedly up to target.
        for (const iv of [...state.intervals]) {
          while (iv.next <= target) {
            state.time = iv.next;
            iv.next += iv.every;
            iv.fn(...iv.args);
          }
        }
        state.time = Math.max(state.time, target);
        break;
      }
      // Drain any immediates scheduled during the tick (one pass).
      const pending = state.immediates.splice(0);
      for (const t of pending) t.fn(...t.args);
      return api;
    },
    reset() {
      state.timers.length = 0;
      state.intervals.length = 0;
      state.immediates.length = 0;
      state.nextTick.length = 0;
      return api;
    },
    get enabled() { return state.enabled; },
  };
  return api;
}

// ---------------------------------------------------------------------------
// Assertion passthrough on the test context
// ---------------------------------------------------------------------------

const assertModule = require('assert');
const { AsyncLocalStorage } = require('async_hooks');
const currentTestAls = new AsyncLocalStorage();
function getCurrentTest() {
  const s = currentTestAls.getStore();
  return s !== undefined ? s : rootState.currentTest;
}
const PASSTHROUGH = [
  'ok', 'equal', 'notEqual', 'deepEqual', 'notDeepEqual',
  'deepStrictEqual', 'notDeepStrictEqual', 'notStrictEqual', 'strictEqual',
  'throws', 'rejects', 'doesNotThrow', 'doesNotReject',
  'match', 'doesNotMatch', 'ifError', 'strict',
];

function attachAssertions(t) {
  for (const name of PASSTHROUGH) {
    const fn = assertModule[name];
    t[name] = function (...args) {
      t.assertCount += 1;
      if (t.__planResolve && t.assertCount >= t.plan) { const r = t.__planResolve; t.__planResolve = null; r(); }
      return fn.apply(assertModule, args);
    };
  }
  // assert.strict.* passthrough (used by some tests as t.strict.throws etc).
  t.strict = {};
  for (const name of PASSTHROUGH) {
    const fn = assertModule.strict && assertModule.strict[name];
    if (typeof fn === 'function') {
      t.strict[name] = function (...args) {
        t.assertCount += 1;
        if (t.__planResolve && t.assertCount >= t.plan) { const r = t.__planResolve; t.__planResolve = null; r(); }
      if (t.__planResolve && t.assertCount >= t.plan) { const r = t.__planResolve; t.__planResolve = null; r(); }
        return fn.apply(assertModule.strict, args);
      };
    }
  }
  // Node v22+/v24 TestContext.assert namespace (t.assert.ok, t.assert.strictEqual, etc.)
  const ASSERT_METHODS = [
    ...PASSTHROUGH,
    'fail',
    'partialDeepStrictEqual',
  ];
  t.assert = {};
  for (const name of ASSERT_METHODS) {
    const fn = assertModule[name];
    if (typeof fn === 'function') {
      t.assert[name] = function (...args) {
        t.assertCount += 1;
        if (t.__planResolve && t.assertCount >= t.plan) { const r = t.__planResolve; t.__planResolve = null; r(); }
      if (t.__planResolve && t.assertCount >= t.plan) { const r = t.__planResolve; t.__planResolve = null; r(); }
        return fn.apply(assertModule, args);
      };
    }
  }
}

// ---------------------------------------------------------------------------
// TestContext
// ---------------------------------------------------------------------------

function createTestContext(name, options) {
  const t = {
    name,
    options: options || {},
    assertCount: 0,
    plan: 0,
    ended: false,
    passed: 0,
    failed: 0,
    diagnostics: [],
    subtests: [],
    afterHooks: [],
    mockScope: mockRegistry.createScope(),
    mock: mockNamespace,
    signal: undefined,
  };

  attachAssertions(t);

  t.diagnostic = function diagnostic(message) {
    t.diagnostics.push(String(message));
    process.stdout.write(`    # ${String(message)}\n`);
  };

  t.pass = function pass(message) { t.passed += 1; t.assertCount += 1; t.__explicitPass = true; void message; };
  t.fail = function fail(message) {
    t.assertCount += 1;
    t.__explicitFail = true;
    throw new assertModule.AssertionError({
      message: typeof message === 'string' ? message : 'test failed',
      operator: 'fail',
    });
  };
  t.todo = function todo(nameOrOpts, fn) {
    t.subtests.push({ name: typeof nameOrOpts === 'string' ? nameOrOpts : 'todo', todo: true, fn: typeof nameOrOpts === 'function' ? nameOrOpts : fn });
  };
  t.skip = function skip(nameOrOpts, fn) {
    t.subtests.push({ name: typeof nameOrOpts === 'string' ? nameOrOpts : 'skip', skip: true, fn: typeof nameOrOpts === 'function' ? nameOrOpts : fn });
  };

  t.plan = function plan(n, opts) { t.plan = n; t.__planWait = opts && opts.wait; };

  t.end = function end(err) {
    if (t.ended) {
      t.__endTwice = true;
      return;
    }
    t.ended = true;
    t.__endError = err;
  };

  t.after = function after(fn) { t.afterHooks.push(fn); };
  t.before = function before(fn) { t.__beforeHooks = t.__beforeHooks || []; t.__beforeHooks.push(fn); };
  t.beforeEach = function beforeEach(fn) { t.__beforeEach = t.__beforeEach || []; t.__beforeEach.push(fn); };
  t.afterEach = function afterEach(fn) { t.__afterEach = t.__afterEach || []; t.__afterEach.push(fn); };

  // Node's t.test() schedules the subtest to start immediately on the
  // microtask queue (running concurrently with the parent body's
  // continuations), sequentially in registration order. The returned
  // promise resolves when that subtest finishes.
  t._addNestedTest = function _addNestedTest(name, opts, fn, countAsAssert) {
    if (typeof opts === 'function') { fn = opts; opts = {}; }
    if (countAsAssert) t.assertCount += 1;
    const sub = { name, opts: opts || {}, fn, promise: null, resolve: null, reject: null };
    sub.promise = new Promise((res, rej) => { sub.resolve = res; sub.reject = rej; });
    t.subtests.push(sub);
    const runOne = async () => {
      try {
        await runSubtest(t, sub);
        if (sub.resolve) sub.resolve();
      } catch (e) {
        if (sub.reject) sub.reject(e);
        throw e;
      }
    };
    t.__subChain = (t.__subChain ? t.__subChain.catch(() => {}) : Promise.resolve())
      .then(runOne);
    return sub.promise;
  };
  t.test = function test(name, opts, fn) {
    return t._addNestedTest(name, opts, fn, true);
  };

  t.run = function run() {
    const runAll = async () => {
      const subs = t.subtests.splice(0, t.subtests.length);
      for (const s of subs) {
        try {
          await runSubtest(t, s);
          if (s.resolve) s.resolve();
        } catch (e) {
          if (s.reject) s.reject(e);
        }
      }
    };
    const p = runAll();
    t.__runPromise = p;
    return p;
  };

  return t;
}

function runBeforeHooksOnce(ctx, target) {
  if (!ctx) return Promise.resolve();
  if (ctx.__beforePromise) return ctx.__beforePromise;
  if (!ctx.__beforeHooks || ctx.__beforeHooks.length === 0) return Promise.resolve();
  const bhooks = ctx.__beforeHooks.splice(0);
  ctx.__beforePromise = (async () => {
    for (const h of bhooks) await callHook(h, target || ctx);
  })();
  return ctx.__beforePromise;
}

async function runSubtest(parent, sub) {
  await runBeforeHooksOnce(parent, parent);
  return runTestBody(parent, sub.name, sub.opts, sub.fn, sub);
}

// ---------------------------------------------------------------------------
// Core runner
// ---------------------------------------------------------------------------

function runTestBodySyncOrAsync(parent, name, options, fn, sub) {
  const beforeEachChain = collectHooks(parent, 'beforeEach');
  const afterEachChain = collectHooks(parent, 'afterEach').reverse();
  if (
    beforeEachChain.length === 0 &&
    afterEachChain.length === 0 &&
    !(options && (options.skip || options.todo)) &&
    typeof fn === 'function' &&
    fn.length < 2
  ) {
    const t = createTestContext(name, options);
    t.parent = parent;
    const prevTest = rootState.currentTest;
    rootState.currentTest = t;
    rootState.depth += 1;
    rootState.running += 1;
    let r;
    let syncErr;
    let threw = false;
    try {
      r = currentTestAls.run(t, () => fn(t));
    } catch (e) {
      threw = true;
      syncErr = e;
    }
    if (!threw && !(r && typeof r.then === 'function') && !(t.plan > 0 && t.assertCount < t.plan) && !t.__subChain && t.afterHooks.length === 0 && !(t.__afterEach && t.__afterEach.length)) {
      const status = { value: kPassed };
      try {
        if (t.plan > 0 && t.assertCount !== t.plan) {
          throw new assertModule.AssertionError({
            message: `plan count mismatch: planned ${t.plan}, ran ${t.assertCount}`,
            operator: 'fail',
          });
        }
        if (t.__endError) throw t.__endError;
      } catch (e) {
        status.value = kFailed;
        status.error = e;
      } finally {
        t.mockScope.restoreAll();
      }
      rootState.running -= 1;
      rootState.depth -= 1;
      rootState.currentTest = prevTest;
      if (status.value === kPassed && sub) status.value = kPassed;
      reportTest(t, status.value, status.error);
      return undefined;
    }
    return (async () => {
      const status = { value: kPassed };
      let bodyFailed = false;
      try {
        try {
          if (threw) { bodyFailed = true; throw syncErr; }
          if (r && typeof r.then === 'function') {
            try { await r; } catch (e) { bodyFailed = true; throw e; }
          }
          if (t.plan > 0 && t.assertCount < t.plan) {
            const waitMs = typeof t.__planWait === 'number' ? t.__planWait : 500;
            await new Promise((resolve) => {
              if (t.assertCount >= t.plan) { resolve(); return; }
              const timer = setTimeout(() => { t.__planResolve = null; resolve(); }, waitMs);
              if (typeof timer.unref === 'function') timer.unref();
              t.__planResolve = () => { clearTimeout(timer); resolve(); };
            });
          }
          if (t.plan > 0 && t.assertCount !== t.plan) {
            bodyFailed = true;
            throw new assertModule.AssertionError({
              message: `plan count mismatch: planned ${t.plan}, ran ${t.assertCount}`,
              operator: 'fail',
            });
          }
          if (t.__subChain) {
            try { await t.__subChain; } catch (_e) { /* reported per subtest */ }
          }
          if (t.__endError) { bodyFailed = true; throw t.__endError; }
        } finally {
          if (!t.__isSuite) for (const hook of (t.__afterEach || [])) {
            try { await callHook(hook, t); } catch (he) { if (!bodyFailed) throw he; }
          }
          if (t.afterHooks.length > 0 && !(r && typeof r.then === 'function')) {
            await new Promise((res) => process.nextTick(res));
          }
          for (const hook of t.afterHooks) {
            try { await callHook(hook, t); } catch (he) { if (!bodyFailed) throw he; }
          }
          t.mockScope.restoreAll();
        }
      } catch (err) {
        status.value = kFailed;
        status.error = err;
      }
      rootState.running -= 1;
      rootState.depth -= 1;
      rootState.currentTest = prevTest;
      if (status.value === kPassed && sub) status.value = kPassed;
      reportTest(t, status.value, status.error);
    })();
  }
  return runTestBody(parent, name, options, fn, sub);
}

async function runTestBody(parent, name, options, fn, sub) {
  const t = createTestContext(name, options);
  t.parent = parent;

  const prevTest = rootState.currentTest;
  rootState.currentTest = t;
  rootState.depth += 1;
  rootState.running += 1;

  const status = { value: kPassed };
  try {
    if (options && options.skip) {
      status.value = typeof options.skip === 'string' ? options.skip : kSkipped;
      rootState.running -= 1;
      rootState.depth -= 1;
      rootState.currentTest = prevTest;
      reportTest(t, kSkipped);
      return;
    }
    if (options && options.todo) {
      rootState.running -= 1;
      rootState.depth -= 1;
      rootState.currentTest = prevTest;
      reportTest(t, kTodo);
      return;
    }

    // Hooks: beforeEach from parent chain, then the test body.
    const beforeEachChain = collectHooks(parent, 'beforeEach');
    const afterEachChain = collectHooks(parent, 'afterEach').reverse();

    for (const hook of (t.__beforeHooks || [])) await callHook(hook, t);
    for (const hook of beforeEachChain) await callHook(hook, t);

    try {
      rootState.currentTest = prevTest;
      let result;
      if (fn) {
        if (fn.length >= 2) {
          result = await new Promise((resolve, reject) => {
            let settled = false;
            const done = (err) => {
              if (settled) return;
              settled = true;
              if (err !== undefined && err !== null) reject(err);
              else resolve();
            };
            try {
              const r = currentTestAls.run(t, () => fn(t, done));
              if (r && typeof r.then === 'function') {
                r.then(() => { if (!settled) { settled = true; resolve(); } },
                       (e) => { if (!settled) { settled = true; reject(e); } });
              }
            } catch (e) {
              if (!settled) { settled = true; reject(e); }
            }
          });
        } else {
          result = await currentTestAls.run(t, () => fn(t));
        }
      }
      void result;
      // Plan semantics (Node node:test): assertCount must match planned count.
      if (t.plan > 0 && t.assertCount < t.plan) {
        const waitMs = typeof t.__planWait === 'number' ? t.__planWait : 500;
        await new Promise((resolve) => {
          if (t.assertCount >= t.plan) { resolve(); return; }
          const timer = setTimeout(() => { t.__planResolve = null; resolve(); }, waitMs);
          if (typeof timer.unref === 'function') timer.unref();
          t.__planResolve = () => { clearTimeout(timer); resolve(); };
        });
      }
      if (t.plan > 0) {
        if (t.assertCount !== t.plan) {
          throw new assertModule.AssertionError({
            message: `plan count mismatch: planned ${t.plan}, ran ${t.assertCount}`,
            operator: 'fail',
          });
        }
      }
      // Subtests scheduled with t.test() ran concurrently with the body;
      // the parent must not finish until all of them settle.
      if (t.__subChain) {
        try { await t.__subChain; } catch (_e) { /* reported per subtest */ }
      }
      if (t.__endError) throw t.__endError;
    } finally {
      for (const hook of (t.__afterEach || [])) await callHook(hook, t);
      for (const hook of afterEachChain) await callHook(hook, t);
      for (const hook of t.afterHooks) await callHook(hook, t);
      t.mockScope.restoreAll();
    }
  } catch (err) {
    status.value = kFailed;
    status.error = err;
  }

  rootState.running -= 1;
  rootState.depth -= 1;
  rootState.currentTest = prevTest;

  // Nested subtests are reported beneath the parent.
  if (status.value === kPassed && sub) status.value = kPassed;
  reportTest(t, status.value, status.error);
}

async function callHook(fn, t) {
  if (typeof fn !== 'function') return;
  const prev = rootState.currentTest;
  rootState.currentTest = t;
  try {
    await fn(t);
  } finally {
    rootState.currentTest = prev;
  }
}

function collectHooks(node, kind) {
  // Walk from root down to node, collecting hooks in order.
  const chain = [];
  const ancestors = [];
  for (let n = node; n; n = n.parent) ancestors.unshift(n);
  for (const n of ancestors) {
    const key = kind === 'beforeEach' ? '__beforeEach' : '__afterEach';
    if (n[key]) chain.push(...n[key]);
  }
  // Root-level hooks (registered via top-level beforeEach()).
  if (kind === 'beforeEach') chain.unshift(...rootState.beforeEach);
  else chain.unshift(...rootState.afterEach);
  return chain;
}

function scheduleTest(entry) {
  rootState.queue.push(entry);
  if (!rootState.started) {
    rootState.started = true;
    installExitHook();
    // Drain on nextTick: synchronous top-level test() registrations complete
    // first, while still running before async server.listen() callbacks.
    process.nextTick(drainQueue);
  } else if (!rootState.active) {
    process.nextTick(drainQueue);
  }
}

function runRootAfterHooks() {
  if (rootState.after.length === 0 || rootState.queue.length > 0 || rootState.active) return;
  if (rootState._afterScheduled) return;
  rootState._afterScheduled = true;
  setImmediate(() => {
    rootState._afterScheduled = false;
    if (rootState.after.length === 0 || rootState.queue.length > 0 || rootState.active) return;
    const hooks = rootState.after.splice(0);
    (async () => {
      for (const h of hooks) {
        try {
          if (typeof h !== 'function') continue;
          if (h.length >= 2) {
            await callHook(h, null);
          } else {
            const res = h(null);
            if (res && typeof res.then === 'function') await res;
          }
        } catch (_e) { /* best-effort cleanup */ }
      }
    })();
  });
}

function drainQueue() {
  if (rootState.active) return;
  if (rootState.before.length > 0) {
    rootState.active = true;
    const hooks = rootState.before.splice(0);
    (async () => {
      try {
        for (const h of hooks) await callHook(h, null);
      } catch (err) {
        rootState.failed += 1;
        process.stderr.write(String(err && err.stack || err) + '\n');
      } finally {
        rootState.active = false;
        if (rootState.queue.length > 0) drainQueue();
        else runRootAfterHooks();
      }
    })();
    return;
  }
  rootState.active = true;
  for (let i = 0; i < 1000000; i++) {
    const entry = rootState.queue.shift();
    if (!entry) break;
    const { name, options, fn } = entry;
    if (options && options.only) {
      rootState.hasOnly = true;
    }
    const p = runTestBodySyncOrAsync(null, name, options, fn);
    if (p && typeof p.then === 'function') {
      p.then(
        () => { rootState.active = false; if (rootState.queue.length > 0) drainQueue(); else runRootAfterHooks(); },
        () => { rootState.active = false; if (rootState.queue.length > 0) drainQueue(); else runRootAfterHooks(); }
      );
      return;
    }
  }
  rootState.active = false;
  if (rootState.queue.length > 0) setImmediate(drainQueue);
  else runRootAfterHooks();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function parseArgs(a, b, c) {
  // (name, fn) | (name, opts, fn) | (fn) | (opts, fn) | (opts)
  let name = '';
  let options = {};
  let fn;
  if (typeof a === 'function') { fn = a; }
  else if (typeof a === 'string') {
    name = a;
    if (typeof b === 'function') { fn = b; options = c || {}; }
    else { options = b || {}; fn = c; }
  } else if (a && typeof a === 'object') {
    options = a;
    fn = typeof b === 'function' ? b : undefined;
  } else if (a == null) {
    if (typeof b === 'function') { fn = b; options = c || {}; }
    else if (b && typeof b === 'object') { options = b; fn = c; }
  }
  return { name, options, fn };
}

function test(...args) {
  const { name, options, fn } = parseArgs(...args);
  if (typeof fn !== 'function') {
    // test(name, opts) with no fn: Node throws ERR_INVALID_ARG_TYPE.
    const err = new TypeError('The "fn" argument must be a function');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  const active = getCurrentTest();
  if (active && typeof active._addNestedTest === 'function') {
    return active._addNestedTest(name || 'the api', options, fn, false);
  }
  const entry = { name: name || 'the api', options, fn };
  if (options.only) entry.options = { ...options, only: true };
  return scheduleTest(entry);
}

test.skip = function (name, opts, fn) {
  const parsed = parseArgs(name, opts, fn);
  scheduleTest({ ...parsed, options: { ...parsed.options, skip: true } });
};
test.todo = function (name, opts, fn) {
  const parsed = parseArgs(name, opts, fn);
  scheduleTest({ ...parsed, options: { ...parsed.options, todo: true } });
};
test.only = function (name, opts, fn) {
  const parsed = parseArgs(name, opts, fn);
  scheduleTest({ ...parsed, options: { ...parsed.options, only: true } });
};
test.skipIf = function (condition) {
  return condition ? (...args) => test.skip(...args) : test;
};
test.runIf = function (condition) {
  return condition ? test : (...args) => { const p = parseArgs(...args); scheduleTest({ ...p, options: { ...p.options, skip: true } }); };
};
test.run = run;
test.mock = mockNamespace;
test.assert = assertModule;
test.test = test;

function it(...args) {
  const { name, options, fn } = parseArgs(...args);
  const t = rootState.currentTest;
  if (t) return t.test(name, options, fn);
  scheduleTest({ name: name || 'the "it" test', options, fn });
  return Promise.resolve();
}
it.skip = function (...args) {
  const p = parseArgs(...args);
  scheduleTest({ ...p, options: { ...p.options, skip: true } });
};
it.only = function (...args) {
  const p = parseArgs(...args);
  scheduleTest({ ...p, options: { ...p.options, only: true } });
};
it.todo = function (...args) {
  const p = parseArgs(...args);
  scheduleTest({ ...p, options: { ...p.options, todo: true } });
};
it.skipIf = (c) => (c ? (...a) => it.skip(...a) : it);
it.runIf = (c) => (c ? it : (...a) => { const p = parseArgs(...a); scheduleTest({ ...p, options: { ...p.options, skip: true } }); });
it.run = () => Promise.resolve();

// suite() is Node's deprecated alias for describe().
function suite(name, opts, fn) {
  const { name: n, options, fn: body } = parseArgs(name, opts, fn);
  return describe(n, options, body);
}
suite.skip = function (...args) {
  const p = parseArgs(...args);
  scheduleTest({ name: p.name || 'suite', options: { ...p.options, skip: true }, fn: p.fn });
};
suite.only = suite;
suite.todo = function (...args) {
  const p = parseArgs(...args);
  scheduleTest({ name: p.name || 'suite', options: { ...p.options, todo: true }, fn: p.fn });
};
suite.run = () => Promise.resolve();

function describe(name, opts, fn) {
  const { name: n, options, fn: body } = parseArgs(name, opts, fn);
  const container = createTestContext(n || 'suite', options);
  container.__isSuite = true;
  container.__beforeHooks = [];
  container.__beforeEach = [];
  container.__afterEach = [];
  process.stdout.write(`# Subtest: ${n || 'suite'}\n`);

  let preStarted = false;
  let prePromise = null;
  let preError = null;
  if (typeof body === 'function' && !options.skip && !options.todo && rootState.queue.length === 0 && !rootState.active && !rootState.currentTest) {
    preStarted = true;
    const prev = rootState.currentTest;
    rootState.currentTest = container;
    try {
      const r = body(container);
      if (r && typeof r.then === 'function') {
        prePromise = r;
        prePromise.catch(() => {});
      }
    } catch (e) {
      preError = e;
    } finally {
      rootState.currentTest = prev;
    }
  }

  const entry = {
    name: n || 'suite',
    options,
    fn: async (t) => {
      t.__isSuite = true;
      const prev = rootState.currentTest;
      rootState.currentTest = t;
      try {
        if (preStarted) {
          await runBeforeHooksOnce(container, t);
          if (container.afterHooks && container.afterHooks.length > 0) {
            t.afterHooks.push(...container.afterHooks);
          }
          if (preError) throw preError;
          if (prePromise) await prePromise;
          if (container.__subChain) {
            try { await container.__subChain; } catch (_e) { /* reported per subtest */ }
          }
        } else {
          for (const hook of (t.__beforeHooks || [])) await callHook(hook, t);
          if (typeof body === 'function') await body(t);
        }
        // it()/test() children registered inside the body run concurrently
        // with the body; the suite finishes once all of them settle.
        if (t.__subChain) {
          try { await t.__subChain; } catch (_e) { /* reported per subtest */ }
        }
      } finally {
        rootState.currentTest = prev;
      }
    },
  };

  // Register the describe body as a test so its children queue under it.
  scheduleTest(entry);
  return container;
}

function before(...args) {
  const { fn } = parseArgs(...args);
  const t = getCurrentTest();
  if (t && t.__isSuite) { t.__beforeHooks = t.__beforeHooks || []; t.__beforeHooks.push(fn); }
  else rootState.before.push(fn);
}
function after(...args) {
  const { fn } = parseArgs(...args);
  const t = getCurrentTest();
  if (t) { t.afterHooks.push(fn); }
  else rootState.after.push(fn);
}
function beforeEach(...args) {
  const { fn } = parseArgs(...args);
  const t = getCurrentTest();
  if (t && t.__isSuite) { t.__beforeEach = t.__beforeEach || []; t.__beforeEach.push(fn); }
  else rootState.beforeEach.push(fn);
}
function afterEach(...args) {
  const { fn } = parseArgs(...args);
  const t = rootState.currentTest;
  if (t && t.__isSuite) { t.__afterEach = t.__afterEach || []; t.__afterEach.push(fn); }
  else rootState.afterEach.push(fn);
}

// `run()` drives the runner and returns a TestsStream-like EventEmitter.
function run(options) {
  installExitHook();
  const stream = new EventEmitter();
  // Node's run() auto-starts on the next tick when not consumed.
  setImmediate(async () => {
    stream.emit('test:plan', { name: null, data: { type: 'suite' } });
    const entries = rootState.queue.splice(0, rootState.queue.length);
    for (const e of entries) {
      const t = createTestContext(e.name, e.options);
      rootState.currentTest = t;
      rootState.depth += 1;
      rootState.running += 1;
      try {
        const r = e.fn ? await e.fn(t) : undefined;
        void r;
        stream.emit('test:pass', { name: e.name, data: { type: 'test', pass: true } });
      } catch (err) {
        stream.emit('test:fail', { name: e.name, data: { type: 'test', details: { error: err } } });
      } finally {
        rootState.running -= 1;
        rootState.depth -= 1;
        rootState.currentTest = null;
      }
    }
    stream.emit('test:summary', {});
    stream.emit('test:summary:end', {});
    // Emit TAP-ish lines for the plain (non-stream) consumers.
    for (const res of rootState.results.slice()) {
      const prefix = res.status === kFailed ? 'not ok' : 'ok';
      process.stdout.write(`# ${prefix} - ${res.name}\n`);
    }
    if (rootState.failed > 0) process.exitCode = 1;
  });
  // Async-iterable surface.
  const events = [];
  let resolve = null;
  const pushEvent = (ev) => { if (resolve) { const r = resolve; resolve = null; r({ value: ev, done: false }); } else events.push(ev); };
  ['test:pass', 'test:fail', 'test:diagnostic', 'test:plan', 'test:summary', 'test:summary:end']
    .forEach((ev) => stream.on(ev, (data) => pushEvent({ type: ev, data })));
  stream[Symbol.asyncIterator] = function () {
    return {
      next() {
        if (events.length) return Promise.resolve({ value: events.shift(), done: false });
        return new Promise((res) => { resolve = res; });
      },
      return() { return Promise.resolve({ value: undefined, done: true }); },
    };
  };
  void options;
  return stream;
}

// TAP header, like Node's runner.
process.stdout.write('TAP version 13\n');

const _assertMod = require('assert');
const { validateString: _validateStr, validateFunction: _validateFn } = require('internal/validators');
const _customAssertions = Object.create(null);
const testAssert = Object.assign(Object.create(null), {
  register(name, fn) {
    _validateStr(name, 'name');
    _validateFn(fn, 'fn');
    _customAssertions[name] = fn;
  },
});
function buildContextAssert() {
  const out = {};
  for (const k of [
    'deepEqual', 'deepStrictEqual', 'doesNotMatch', 'doesNotReject', 'doesNotThrow',
    'equal', 'fail', 'ifError', 'match', 'notDeepEqual', 'notDeepStrictEqual',
    'notEqual', 'notStrictEqual', 'ok', 'partialDeepStrictEqual', 'rejects',
    'strictEqual', 'throws',
  ]) {
    if (typeof _assertMod[k] === 'function') out[k] = _assertMod[k];
  }
  for (const k of Object.keys(_customAssertions)) {
    out[k] = _customAssertions[k];
  }
  return out;
}

Object.assign(test, {
  test,
  it: test,
  suite: describe,
  describe,
  before,
  after,
  beforeEach,
  afterEach,
  mock: mockNamespace,
  run,
  assert: testAssert,
});
module.exports = test;
