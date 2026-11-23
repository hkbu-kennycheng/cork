'use strict';

// Cork process module.
// Provides the subset of Node's global `process` that lib/* and Node's
// test/common/index.js depend on:
//   process.argv, execPath, env, platform, arch, versions.node,
//   cwd/chdir, exit/exitCode, on('exit'|'uncaughtException'), nextTick,
//   stdout/stderr (libuv-backed by binding "process"), hrtime, memoryUsage.
//
// Native primitives are obtained from internalBinding('process'):
//   { argv, execPath, env, platform, arch, versions, exit(code), cwd(),
//     chdir(path), pid, ppid, cwd, stdoutWrite, stderrWrite, stdoutIsTTY,
//     stderrIsTTY, exitCode, setExitCode, hrtime, memoryUsage, envPairs,
//     title, setTitle }

const { EventEmitter } = require('events');
const { codes } = require('internal/errors');
const { validateString, validateInteger, validateFunction } = require('internal/validators');
const { emitWarning: emitWarningImpl, onWarning } = require('internal/process/warning');

const native = internalBinding('process');

// ---------------------------------------------------------------------------
// Event emitters (process is an EventEmitter)
// ---------------------------------------------------------------------------

class Process extends EventEmitter {
  constructor() {
    super();
    this._exiting = false;
    this._exitCode = 0;
    this._exitCodeExplicit = false;
    this._eventsCount = 0;
  }
}

const process = new Process();

// ---------------------------------------------------------------------------
// Static properties
// ---------------------------------------------------------------------------

process.argv = native.argv();
process.argv0 = native.argv0() ?? process.argv[0];
process.execArgv = native.execArgv() ?? [];
process.execPath = native.execPath();
process.platform = native.platform();   // 'linux'
process.arch = native.arch();           // 'x64' (x32 reports 'x64')
process.pid = native.pid();
process.ppid = native.ppid();
process.title = native.title ?? 'cork';
Object.defineProperty(process, 'title', {
  get() { return native.getTitle(); },
  set(v) { native.setTitle(String(v)); },
  enumerable: true,
  configurable: true,
});

process.versions = {
  node: '22.11.0',
  Cork: '0.1.0',
  v8: '12.4.254.21-node.26',   // JS engine version string (reported)
  uv: native.uvVersion(),
  modules: '127',
  acorn: '8.11.3',
  ...native.versions,
};
Object.defineProperty(process.versions, 'node', {
  value: '22.11.0',
  enumerable: true,
  writable: false,
  configurable: true,
});

process.env = new Proxy({ ...native.env() }, {
  set(target, key, value) {
    target[key] = value == null ? String(value) : String(value);
    native.setEnv?.(key, target[key]);
    return true;
  },
});

// Minimal `process.config` (Node exposes the build configuration; we expose
// a compatible shape).
process.config = {
  variables: {
    v8_enable_maglev: 0,
    v8_enable_snapshot: 1,
    v8_enable_i18n_support: 0,
    target_arch: 'x64',
    target_platform: 'linux',
    node_use_v8_platform: 1,
    // Node's test/common/index.js reads these at load time; without them a
    // spawned `cork test.js` child (no --require) throws immediately.
    openssl_is_boringssl: 0,
    node_use_openssl: 0,
    node_shared_openssl: 0,
    node_shared: 0,
    shlib_suffix: '.so',
    asan: 0,
    ubsan: 0,
  },
  target_defaults: {
    cflags: [],
    default_configuration: 'Release',
    defines: [],
    include_dirs: [],
    libraries: [],
  },
};

// Node's feature flags (test/common/index.js reads process.features.inspector
// at load time; a child process spawned by a test has no --require, so these
// must live in lib/process.js, not a preload shim).
process.features = {
  inspector: false,
  quic: false,
  debug: false,
  openssl_is_boringssl: false,
  tls: true,
  cached_builtins: false,
  require_module: false,
  typescript: false,
};

process.release = {
  name: 'cork',
  sourceUrl: '',
  headersUrl: '',
  libUrl: '',
};

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

process.cwd = function cwd() {
  return native.cwd();
};

process.chdir = function chdir(directory) {
  validateString(directory, 'directory');
  native.chdir(directory);
};

// ---------------------------------------------------------------------------
// Process exit
// ---------------------------------------------------------------------------

// process.exitCode — mirrors Node's lib/internal/bootstrap/node.js setter
// (v24): null/undefined clear the code; strings coerce via Number() ('2' -> 2,
// 'two' -> NaN kept -> validateInteger throws ERR_INVALID_ARG_TYPE); booleans
// and objects fail validateInteger's typeof check; non-integers throw
// ERR_OUT_OF_RANGE. Node's range is unbounded (exit(300) -> 44 via the C
// exit-status mask), so no min/max. Node also declares the property
// configurable:false — deleting it in strict mode throws (the message text
// differs from V8's; JSC's native wording is all we can surface).
Object.defineProperty(process, 'exitCode', {
  get() {
    return process._exitCode;
  },
  set(code) {
    if (code !== null && code !== undefined) {
      let value = code;
      if (typeof code === 'string' && code !== '' && Number.isNaN((value = Number(code)))) {
        value = code;
      }
      if (typeof value !== 'number') {
        throw new codes.ERR_INVALID_ARG_TYPE('code', 'number', code);
      }
      if (!Number.isInteger(value)) {
        throw new codes.ERR_OUT_OF_RANGE('code', 'an integer', value);
      }
      process._exitCode = value;
      process._exitCodeExplicit = true;
    } else {
      process._exitCode = 0;
      process._exitCodeExplicit = false;
    }
  },
  enumerable: true,
  configurable: false,
});

// process.abort(): guard on new.target so `new process.abort()` throws a
// TypeError (JSC functions are constructible; deleting .prototype throws in
// strict mode — Function.prototype.prototype is non-configurable).
function abort() {
  if (new.target !== undefined) {
    throw new codes.ERR_INVALID_ARG_TYPE('target', 'function', new.target);
  }
  native.abort();
}
process.abort = abort;

// process.reallyExit(code): Node's undocumented escape hatch — process.exit()
// ends by calling it; overriding it (test-process-really-exit) intercepts the
// hard exit. Must not throw for a non-number (Number() coercion).
process.reallyExit = function reallyExit(code) {
  const value = Number(code);
  native.exit(Number.isInteger(value) ? value : 0);
};

// process.exit([code]) — Node's per_thread.js: validate through the exitCode
// setter when an argument is present (a validation failure propagates as a
// synchronous throw, exactly like Node), then hand off to process.reallyExit.
// The embedder emits the terminal 'exit' event (process.emit('exit', code))
// when the loop stops; JS 'exit' listeners run from CorkVM::emitExit.
process.exit = function exit(code) {
  if (arguments.length !== 0) {
    process.exitCode = code;
  }
  process._exiting = true;
  // Node calls process.reallyExit(process.exitCode || 0).
  process.reallyExit(process.exitCode || 0);
};

// 'beforeExit' is emitted when the event loop drains naturally; the embedder
// calls this from the main bootstrap.
process._runBeforeExit = function () {
  if (process._exiting) return;
  process._exiting = true;
  process.emit('beforeExit', process._exitCode);
  process._exiting = false;
};

// ---------------------------------------------------------------------------
// Uncaught exceptions (mirrors Node's lib/internal/process/execution.js)
// ---------------------------------------------------------------------------

// process.setUncaughtExceptionCaptureCallback(fn|null): while a capture
// callback is installed, _fatalException invokes it INSTEAD of emitting
// 'uncaughtException' (Node semantics). Setting a second callback without
// clearing the first throws ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET.
let uncaughtExceptionCaptureCallback = null;

process.setUncaughtExceptionCaptureCallback = function (fn) {
  if (typeof fn !== 'function' && fn !== null) {
    throw new codes.ERR_INVALID_ARG_TYPE('fn', ['function', 'null'], fn);
  }
  if (fn !== null && uncaughtExceptionCaptureCallback !== null) {
    throw new codes.ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET();
  }
  uncaughtExceptionCaptureCallback = fn;
};

process.hasUncaughtExceptionCaptureCallback = function () {
  return uncaughtExceptionCaptureCallback !== null;
};

function reportFatal(ex) {
  // Default: print the stack and exit 1 (Node's behavior when no
  // 'uncaughtException' listener exists). native.exit records the code and
  // stops the loop; the embedder emits the terminal 'exit' event.
  native.stderrWrite('Uncaught Exception:\n');
  native.stderrWrite(`${ex && ex.stack ? ex.stack : String(ex)}\n`);
  process._exitCode = 1;
  process._exiting = true;
  try {
    native.exit(1);
  } catch (err) {
    // native.exit() normally unwinds via uv_stop; ignore.
  }
}

// process._fatalException(ex) — called by the embedder (and by nextTick/timer
// drains) for exceptions that escape JS. Node's ordering (execution.js):
// emit 'uncaughtExceptionMonitor' first (always), then — when a capture
// callback is installed — invoke it and return; otherwise emit
// 'uncaughtException' and, with no listeners, print + exit(1).
//
// Exit codes (verified against Node v24): a 'uncaughtExceptionMonitor'
// listener that itself throws terminates the process with exit code 7;
// the default print path exits 1.
const kExitCodeUncaughtMonitorThrow = 7;

process._fatalException = function (ex) {
  let monitorThrew = false;
  if (process.listenerCount('uncaughtExceptionMonitor') > 0) {
    try {
      process.emit('uncaughtExceptionMonitor', ex, 'uncaughtException');
    } catch (err) {
      monitorThrew = true;
      native.stderrWrite(`${err && err.stack ? err.stack : String(err)}\n`);
    }
  }
  if (monitorThrew) {
    // Node reports the monitor's own throw and exits with 7.
    process._exitCode = kExitCodeUncaughtMonitorThrow;
    process._exiting = true;
    try {
      native.exit(kExitCodeUncaughtMonitorThrow);
    } catch (err) { /* ignore */ }
    return true;
  }
  if (uncaughtExceptionCaptureCallback !== null) {
    uncaughtExceptionCaptureCallback(ex);
    return true;
  }
  if (process.listenerCount('uncaughtException') > 0) {
    process.emit('uncaughtException', ex, 'uncaughtException');
    return false;
  }
  // --abort-on-uncaught-exception: Node aborts (SIGABRT) instead of exiting 1.
  if (process._abortOnUncaughtException) {
    native.abort();
    return true;
  }
  reportFatal(ex);
  return true;
};

// No default 'uncaughtException' listener: _fatalException already emits the
// event when a user registers one, and prints + exits with code 1 otherwise.
// (A default listener that calls _fatalException re-enters _fatalException
// through the emit, recursing until the stack overflows.)

// ---------------------------------------------------------------------------
// process.emitWarning (lib/internal/process/warning.js) + default listener
// ---------------------------------------------------------------------------

process.emitWarning = emitWarningImpl;
// Node registers the stderr-printing listener at bootstrap; user 'warning'
// listeners stack alongside it.
process.on('warning', onWarning);

// ---------------------------------------------------------------------------
// process.ref / process.ref (Node v24 lib/internal/process/per_thread.js)
// ---------------------------------------------------------------------------

const kRef = Symbol.for('nodejs.ref');
const kUnref = Symbol.for('nodejs.unref');

function ref(obj) {
  if (obj === undefined || obj === null) {
    throw new codes.ERR_INVALID_ARG_TYPE('obj', ['Object', 'function'], obj);
  }
  if (typeof obj === 'function' || typeof obj === 'object') {
    if (typeof obj[kRef] === 'function') obj[kRef]();
    else if (typeof obj.ref === 'function') obj.ref();
    return;
  }
  throw new codes.ERR_INVALID_ARG_TYPE('obj', ['Object', 'function'], obj);
}
process.ref = ref;

function unref(obj) {
  if (obj === undefined || obj === null) {
    throw new codes.ERR_INVALID_ARG_TYPE('obj', ['Object', 'function'], obj);
  }
  if (typeof obj === 'function' || typeof obj === 'object') {
    if (typeof obj[kUnref] === 'function') obj[kUnref]();
    else if (typeof obj.unref === 'function') obj.unref();
    return;
  }
  throw new codes.ERR_INVALID_ARG_TYPE('obj', ['Object', 'function'], obj);
}
process.unref = unref;

// ---------------------------------------------------------------------------
// nextTick
// ---------------------------------------------------------------------------

// Each queue entry is a [callback, argsArray] pair (Node stores the args
// array per entry; a flat array cannot delimit zero-arg callbacks from the
// next entry's callback).
const queue = [];
let queueDraining = false;

process.nextTick = function nextTick(callback, ...args) {
  validateFunction(callback, 'callback');
  // Node: ticks scheduled while the process is exiting are silently dropped
  // (the queue is never processed again after the 'exit' event).
  if (process._exiting) return;
  const had = queue.length;
  queue.push([callback, args]);
  // First scheduling of a turn: kick the embedder so the checkpoint runs
  // (DrainTicks pumps processTicks). Without the kick a file run would only
  // drain at loop-exit, after the uv loop has already finished.
  if (had === 0 && !queueDraining && native.requestTick) native.requestTick();
};

process._tickInfo = {
  count: 0,
  get() { return this.count; },
  set(v) { this.count = v; },
};

function processTicks() {
  if (queueDraining) return;
  queueDraining = true;
  let ran = 0;
  // Mirror Node: process the queue fully; callbacks enqueued during the
  // processing (including from inside a callback) run in the same drain,
  // behind the entries that were already queued. A re-entrant processTicks()
  // call is a no-op via the queueDraining flag — the outer loop keeps
  // draining. shift() consumes the head pair so re-entrant enqueues land
  // behind the not-yet-run entries.
  try {
    while (queue.length > 0) {
      const entry = queue.shift();
      // Explicit undefined receiver (Node's tick queue stores [fn, args] and
      // calls fn(...args) as a plain call: non-strict functions see the global
      // object, strict ones see undefined, arrows keep lexical `this`).
      entry[0].apply(undefined, entry[1]);
      ran++;
    }
  } catch (err) {
    // A throwing nextTick callback must not strand the queue or the
    // queueDraining flag; report through the uncaught-exception path.
    queue.length = 0;
    queueDraining = false;
    process._tickInfo.count = ran;
    process._fatalException(err);
    return;
  } finally {
    queue.length = 0;
    queueDraining = false;
  }
  // Record how many callbacks this pass drained so the embedder can detect
  // quiescence (bindings::DrainTicks reads this).
  process._tickInfo.count = ran;
}

// The embedder's libuv integration calls this from a check/immediate handler.
process._processTicks = processTicks;

// Register the tick callback eagerly at module load so DrainTicks always has
// a callback to invoke (with an empty queue processTicks reports 0 and
// returns immediately, so this is a cheap no-op).
native.setTickCallback(processTicks);

// ---------------------------------------------------------------------------
// Process id queries (POSIX)
// ---------------------------------------------------------------------------

process.getuid = function getuid() {
  return native.getuid();
};
process.getgid = function getgid() {
  return native.getgid();
};
process.geteuid = function geteuid() {
  return native.geteuid();
};
process.getegid = function getegid() {
  return native.getegid();
};
process.getgroups = function getgroups() {
  return native.getgroups();
};

// ---------------------------------------------------------------------------
// Streams (stdout/stderr/stdin) — thin libuv-backed wrappers
// ---------------------------------------------------------------------------

// Minimal stream-shaped stdin: the Node net tests touch process.stdin's
// Stream surface (destroy, setEncoding, setRawMode, resume/pause, on).
// stdin data delivery isn't wired up yet, so 'data' listeners are stored
// (for API compatibility) but never fire; destroy() flips the stream to
// readable=false and unref's it so the loop can exit.
class StdinStream {
  constructor(fd, isTTY) {
    this.fd = fd;
    this.isTTY = isTTY;
    this.readable = true;
    this.readableFlowing = null;
    this.destroyed = false;
    this._encoding = null;
    this._rawMode = false;
    this._refd = true;
    this._destroyedEmitted = false;
  }
  setEncoding(encoding) {
    this._encoding = encoding;
    return this;
  }
  setRawMode(mode) {
    this._rawMode = !!mode;
    return this;
  }
  resume() { return this; }
  pause() { return this; }
  on(event, listener) {
    // Store data listeners so callers can register them; nothing is emitted
    // until stdin reads are implemented.
    if (event === 'data') {
      if (!this._dataListeners) this._dataListeners = [];
      this._dataListeners.push(listener);
    }
    return this;
  }
  once(event, listener) { return this.on(event, listener); }
  removeListener() { return this; }
  removeAllListeners() { return this; }
  emit() { return false; }
  ref() { this._refd = true; return this; }
  unref() { this._refd = false; return this; }
  destroy(err, callback) {
    if (typeof err === 'function') {
      callback = err;
      err = null;
    }
    if (this.destroyed) {
      if (callback) process.nextTick(callback);
      return this;
    }
    this.destroyed = true;
    this.readable = false;
    this._rawMode = false;
    this._refd = false;
    if (!this._destroyedEmitted) {
      this._destroyedEmitted = true;
      if (err) {
        process.nextTick(() => this.emit('error', err));
      }
    }
    process.nextTick(() => {
      this._destroyedEmitted = true;
      this.emit('close');
    });
    if (callback) process.nextTick(callback);
    return this;
  }
  cork() {}
  uncork() {}
  write() { return true; }
  end() { return this; }
}

function makeStdStream(fd, writeFn, isTTY) {
  const stream = {
    fd,
    isTTY: typeof isTTY === 'function' ? isTTY() : !!isTTY,
    write(chunk, encoding, callback) {
      if (typeof encoding === 'function') {
        callback = encoding;
        encoding = 'utf8';
      }
      try {
        writeFn(chunk == null ? String(chunk) : String(chunk));
        if (callback) callback();
        return true;
      } catch (err) {
        if (callback) {
          process.nextTick(callback, err);
        } else {
          throw err;
        }
        return false;
      }
    },
    end(chunk, encoding, callback) {
      if (typeof chunk === 'function') {
        callback = chunk;
        chunk = null;
      } else if (typeof encoding === 'function') {
        callback = encoding;
        encoding = null;
      }
      if (chunk != null) stream.write(chunk, encoding);
      if (callback) callback();
      return stream;
    },
    on() { return stream; },
    once() { return stream; },
    removeListener() { return stream; },
    removeAllListeners() { return stream; },
    emit() { return false; },
    cork() {},
    uncork() {},
    setEncoding() { return stream; },
  };
  return stream;
}

process.stdout = makeStdStream(1, (s) => native.stdoutWrite(s), () => native.stdoutIsTTY());
process.stderr = makeStdStream(2, (s) => native.stderrWrite(s), () => native.stderrIsTTY());
process.stdin = new StdinStream(0, native.stdinIsTTY());

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------

let prev = [0, 0];
process.hrtime = function hrtime(prevTime) {
  const [s, ns] = native.hrtime();
  if (prevTime) {
    let dsec = s - prevTime[0];
    let dnsec = ns - prevTime[1];
    if (dnsec < 0) { dsec -= 1; dnsec += 1e9; }
    return [dsec, dnsec];
  }
  return [s, ns];
};
process.hrtime.bigint = function () {
  const [s, ns] = native.hrtime();
  return BigInt(s) * 1000000000n + BigInt(ns);
};

process.uptime = function () {
  const [s] = native.hrtime();
  return s;
};

process.memoryUsage = function () {
  return {
    rss: 0, heapTotal: 0, heapUsed: 0, external: 0,
    arrayBuffers: 0, ...native.memoryUsage(),
  };
};

// ---------------------------------------------------------------------------
// umask / kill / _rawDebug
// ---------------------------------------------------------------------------

process.umask = function umask(mask) {
  if (mask === undefined) return native.umask();
  validateInteger(mask, 'mask', 0, 0o777);
  return native.umask(mask);
};

// ---------------------------------------------------------------------------
// Process API surface ported from Node's lib/internal/process/per_thread.js
// (cpuUsage/threadCpuUsage/kill/execve) and the credential setters from
// lib/internal/bootstrap/switches/does_own_process_state.js. Validation and
// Node-faithful error messages live in the internal module; the natives under
// internalBinding('process') return plain status codes.
// ---------------------------------------------------------------------------
const perThread = require('internal/process/per_thread');

process.cpuUsage = perThread.cpuUsage;
process.threadCpuUsage = perThread.threadCpuUsage;
process.kill = perThread.kill;
process._kill = perThread._kill;
process.execve = perThread.execve;
process.setuid = perThread.setuid;
process.setgid = perThread.setgid;
process.seteuid = perThread.seteuid;
process.setegid = perThread.setegid;
process.setgroups = perThread.setgroups;
process.initgroups = perThread.initgroups;
process.getLoadAverage = perThread.getLoadAverage;

process.availableMemory = function availableMemory() {
  return native.availableMemory();
};
process.constrainedMemory = function constrainedMemory() {
  // Node returns undefined when the platform reports no constraint (uv
  // returns 0 → -1 sentinel; uv_get_constrained_memory returns 0 =
  // unconstrained). Node maps 0 to undefined.
  const v = native.constrainedMemory();
  return v === 0 ? undefined : v;
};

// process.getActiveResourcesInfo / _getActiveRequests / _getActiveHandles
// (Node's Environment active_requests_/active_handles_ lists, backed by the
// C++ active-resource registry; bindings register/unregister per resource).
process.getActiveResourcesInfo = function getActiveResourcesInfo() {
  return native.getActiveResourcesInfo();
};
process._getActiveRequests = function _getActiveRequests() {
  return native.getActiveRequests();
};
process._getActiveHandles = function _getActiveHandles() {
  return native.getActiveHandles();
};

process._rawDebug = function _rawDebug(...args) {
  native.rawDebug(`${args.map(String).join(' ')}\n`);
};

process.env = new Proxy({}, {
  get(target, key) {
    if (typeof key !== 'string') return undefined;
    if (key === Symbol.iterator) return function* () {
      const env = native.env();
      for (const k of Object.keys(env)) yield [k, env[k]];
    };
    const nativeEnv = native.env();
    return key in nativeEnv ? nativeEnv[key] : (target[key]);
  },
  set(target, key, value) {
    const v = value === undefined ? 'undefined' : String(value);
    if (native.setEnv) native.setEnv(String(key), v);
    return true;
  },
  has(target, key) {
    return String(key) in native.env();
  },
  deleteProperty(target, key) {
    if (native.deleteEnv) native.deleteEnv(String(key));
    return true;
  },
  ownKeys() {
    return Object.keys(native.env());
  },
  getOwnPropertyDescriptor(target, key) {
    if (String(key) in native.env()) {
      return { value: native.env()[key], enumerable: true, configurable: true, writable: true };
    }
    return undefined;
  },
});
// Snapshot initial env values.
Object.assign(process.env, native.env());

process.dlopen = function dlopen(module, filename, flags) {
  if (!module || typeof module !== 'object') {
    throw new TypeError('The "module" argument must be of type object');
  }
  validateString(filename, 'filename');
  native.dlopen(module, filename, flags);
};

process.exitCode = 0;

module.exports = process;
