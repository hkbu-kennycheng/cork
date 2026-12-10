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
const { validateBoolean, validateString, validateInteger, validateFunction } = require('internal/validators');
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
process.noDeprecation = process.execArgv.includes('--no-deprecation');
process.throwDeprecation = process.execArgv.includes('--throw-deprecation');
process.traceDeprecation = process.execArgv.includes('--trace-deprecation');
process.pendingDeprecation = process.execArgv.includes('--pending-deprecation');
const [kStartSec, kStartNsec] = native.hrtime();
const kStartupNs = BigInt(kStartSec) * 1000000000n + BigInt(kStartNsec);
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
  Cork: '0.2.0',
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
process.version = 'v' + process.versions.node;

// Minimal `process.config` (Node exposes a frozen build-configuration tree).
process.config = Object.freeze({
  variables: Object.freeze({
    v8_enable_maglev: 0,
    v8_enable_snapshot: 1,
    v8_enable_i18n_support: 0,
    target_arch: 'x64',
    target_platform: 'linux',
    node_use_v8_platform: 1,
    openssl_is_boringssl: 0,
    node_use_openssl: 0,
    node_shared_openssl: 0,
    node_shared: 0,
    shlib_suffix: '.so',
    node_module_version: 127,
    asan: 0,
    ubsan: 0,
    cork_jsc_jit: native.jscJit ? 1 : 0,
    cork_jsc_mode: native.jscExecutionMode || 'cloop',
  }),
  target_defaults: Object.freeze({
    cflags: Object.freeze([]),
    default_configuration: 'Release',
    defines: Object.freeze([]),
    include_dirs: Object.freeze([]),
    libraries: Object.freeze([]),
  }),
});

// Node's feature flags (all 13 canonical keys expected by test-process-features).
process.features = {
  inspector: false,
  debug: false,
  uv: true,
  ipv6: true,
  openssl_is_boringssl: false,
  quic: false,
  tls_alpn: true,
  tls_sni: true,
  tls_ocsp: true,
  tls: true,
  cached_builtins: false,
  get require_module() { return !(Array.isArray(process.execArgv) && process.execArgv.includes('--no-experimental-require-module')); },
  typescript: false,
};

process.release = {
  name: 'node',
  lts: 'Jod',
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
const abort = () => {
  native.abort();
};
Object.defineProperty(abort, 'name', { value: 'abort' });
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
  if (!process._exiting) {
    process._exiting = true;
    process.emit('exit', process.exitCode || 0);
  }
  // Node calls process.reallyExit(process.exitCode || 0).
  process.reallyExit(process.exitCode || 0);
};

// 'beforeExit' is emitted when the event loop drains naturally; the embedder
// calls this from the main bootstrap.
let _inBeforeExit = false;
process._runBeforeExit = function () {
  if (process._exiting || _inBeforeExit) return;
  _inBeforeExit = true;
  try {
    process.emit('beforeExit', process._exitCode);
  } finally {
    _inBeforeExit = false;
  }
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

function formatFatalErrorText(ex) {
  if (ex && typeof ex === 'object') {
    let nm = '';
    let msg = '';
    let s = '';
    try { nm = ex.name ? String(ex.name) : ''; } catch {}
    try { msg = ex.message !== undefined ? String(ex.message) : ''; } catch {}
    try { s = ex.stack ? String(ex.stack) : ''; } catch {}
    if (s) {
      const label = nm || 'Error';
      if (s.startsWith(`${label}:`) || s.startsWith(`${label} [`)) return s;
      return `${label}${msg ? `: ${msg}` : ''}\n${s}`;
    }
    if (nm || msg) {
      return `${nm || 'Error'}${msg ? `: ${msg}` : ''}`;
    }
  }
  try {
    return require('util').inspect(ex);
  } catch {
    try { return String(ex); } catch { return '<unprintable>'; }
  }
}

function reportFatal(ex) {
  // Default: print the stack and exit 1 (Node's behavior when no
  // 'uncaughtException' listener exists). native.exit records the code and
  // stops the loop; the embedder emits the terminal 'exit' event.
  native.stderrWrite('Uncaught Exception:\n');
  const text = formatFatalErrorText(ex);
  native.stderrWrite(`${text}\n`);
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
  if (process.domain != null) {
    try {
      if (process.domain._errorHandler(ex)) return false;
    } catch (domainErr) {
      ex = domainErr;
    }
  }
  let monitorThrew = false;
  if (process.listenerCount('uncaughtExceptionMonitor') > 0) {
    try {
      process.emit('uncaughtExceptionMonitor', ex, 'uncaughtException');
    } catch (err) {
      monitorThrew = true;
      native.stderrWrite(`${formatFatalErrorText(err)}\n`);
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

if (!process.report) {
  process.report = {
    directory: '',
    filename: '',
    compact: false,
    signal: 'SIGUSR2',
    reportOnFatalError: false,
    reportOnSignal: false,
    reportOnUncaughtException: false,
    getReport() {
      return {
        header: { event: 'JavaScript API', trigger: 'GetReport' },
        libuv: [],
      };
    },
    writeReport() { return ''; },
  };
}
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
const kAlsHook = Symbol.for('cork.alsHook');
const kTickHook = Symbol.for('cork.tickHook');

process.nextTick = function nextTick(callback, ...args) {
  validateFunction(callback, 'callback');
  // Node: ticks scheduled while the process is exiting are silently dropped
  // (the queue is never processed again after the 'exit' event).
  if (process._exiting) return;
  if (globalThis[kTickHook]) globalThis[kTickHook]('TickObject');
  const alsSnap = globalThis[kAlsHook] ? globalThis[kAlsHook].capture() : null;
  const had = queue.length;
  queue.push([callback, args, alsSnap]);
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
      if (entry[2] && globalThis[kAlsHook]) globalThis[kAlsHook].run(entry[2], entry[0], undefined, entry[1]);
      else entry[0].apply(undefined, entry[1]);
      ran++;
    }
  } catch (err) {
    // Remaining queued ticks stay queued if user uncaughtException handles err.
    queueDraining = false;
    process._tickInfo.count = ran > 0 ? ran : (queue.length > 0 ? 1 : 0);
    process._fatalException(err);
    if (queue.length > 0 && native.requestTick) native.requestTick();
    return;
  } finally {
    queueDraining = false;
  }
  // Record how many callbacks this pass drained so the embedder can detect
  // quiescence (bindings::DrainTicks reads this).
  process._tickInfo.count = ran;
}

// The embedder's libuv integration calls this from a check/immediate handler.
process._processTicks = processTicks;
process._tickCallback = processTicks;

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
    this.readableEnded = false;
    this.destroyed = false;
    this._encoding = null;
    this._rawMode = false;
    this._refd = true;
    this._destroyedEmitted = false;
    this._reading = false;
    this._paused = false;
    this._events = new Map();
  }
  setEncoding(encoding) {
    this._encoding = encoding;
    return this;
  }
  setRawMode(mode) {
    this._rawMode = !!mode;
    return this;
  }
  _startReading() {
    if (this._reading || this._paused || this.destroyed || this.readableEnded || this.isTTY) return;
    this._reading = true;
    const fs = require('fs');
    const readNext = () => {
      if (this._paused || this.destroyed || this.readableEnded) {
        this._reading = false;
        return;
      }
      const buf = Buffer.allocUnsafe(65536);
      fs.read(this.fd, buf, 0, buf.length, null, (err, bytesRead) => {
        if (err) {
          this._reading = false;
          this.emit('error', err);
          return;
        }
        if (bytesRead === 0) {
          this._reading = false;
          this.readableEnded = true;
          this.readable = false;
          this.emit('end');
          this.emit('close');
          return;
        }
        const chunk = this._encoding
          ? buf.subarray(0, bytesRead).toString(this._encoding)
          : Buffer.from(buf.subarray(0, bytesRead));
        this.emit('data', chunk);
        if (!this._paused && !this.destroyed && !this.readableEnded) {
          readNext();
        } else {
          this._reading = false;
        }
      });
    };
    process.nextTick(readNext);
  }
  resume() {
    this._paused = false;
    this.readableFlowing = true;
    this._startReading();
    return this;
  }
  pause() {
    this._paused = true;
    this.readableFlowing = false;
    return this;
  }
  pipe(dest, options) {
    return require('stream').Stream.prototype.pipe.call(this, dest, options);
  }
  on(event, listener) {
    if (typeof listener !== 'function') return this;
    let list = this._events.get(event);
    if (!list) { list = []; this._events.set(event, list); }
    list.push(listener);
    if (event === 'data') {
      this._paused = false;
      this.readableFlowing = true;
      this._startReading();
    }
    return this;
  }
  addListener(event, listener) { return this.on(event, listener); }
  once(event, listener) {
    if (typeof listener !== 'function') return this;
    const wrapped = (...args) => {
      this.removeListener(event, wrapped);
      listener.apply(this, args);
    };
    wrapped._orig = listener;
    return this.on(event, wrapped);
  }
  removeListener(event, listener) {
    const list = this._events.get(event);
    if (!list) return this;
    const idx = list.findIndex((fn) => fn === listener || fn._orig === listener);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) this._events.delete(event);
    return this;
  }
  off(event, listener) { return this.removeListener(event, listener); }
  removeAllListeners(event) {
    if (event === undefined) this._events.clear();
    else this._events.delete(event);
    return this;
  }
  listenerCount(event) {
    const list = this._events.get(event);
    return list ? list.length : 0;
  }
  emit(event, ...args) {
    const list = this._events.get(event);
    if (!list || list.length === 0) return false;
    const copy = list.slice();
    for (let i = 0; i < copy.length; i++) {
      copy[i].apply(this, args);
    }
    return true;
  }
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
  const emitter = new EventEmitter();
  const stream = {
    fd,
    _isStdio: true,
    readable: false,
    writable: true,
    writableEnded: false,
    writableFinished: false,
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
      stream.writableEnded = true;
      stream.writableFinished = true;
      process.nextTick(() => {
        emitter.emit('finish');
        if (callback) callback();
      });
      return stream;
    },
    on(ev, fn) { emitter.on(ev, fn); return stream; },
    addListener(ev, fn) { emitter.on(ev, fn); return stream; },
    once(ev, fn) { emitter.once(ev, fn); return stream; },
    off(ev, fn) { emitter.removeListener(ev, fn); return stream; },
    removeListener(ev, fn) { emitter.removeListener(ev, fn); return stream; },
    removeAllListeners(ev) { emitter.removeAllListeners(ev); return stream; },
    listenerCount(ev) { return emitter.listenerCount(ev); },
    listeners(ev) { return emitter.listeners(ev); },
    emit(ev, ...args) { return emitter.emit(ev, ...args); },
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

process.uptime = function uptime() {
  const [s, ns] = native.hrtime();
  const diffNs = (BigInt(s) * 1000000000n + BigInt(ns)) - kStartupNs;
  return Number(diffNs) / 1e9;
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
  if (typeof mask === 'string') {
    if (!/^[0-7]+$/.test(mask)) {
      throw new codes.ERR_INVALID_ARG_VALUE('mask', mask, 'must be a valid octal string');
    }
    return native.umask(parseInt(mask, 8) & 0o777);
  }
  if (typeof mask !== 'number') {
    throw new codes.ERR_INVALID_ARG_TYPE('mask', ['number', 'string', 'undefined'], mask);
  }
  validateInteger(mask, 'mask');
  return native.umask(mask & 0o777);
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
  // Node v24 returns a number (0 when unconstrained, positive bytes when
  // constrained by cgroups/rlimits).
  return native.constrainedMemory();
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
  native.rawDebug(`${require('util').format(...args)}\n`);
};

const kEnvHasOwn = Object.hasOwn;
process.env = new Proxy({}, {
  get(target, key) {
    if (typeof key === 'symbol') {
      if (key === Symbol.iterator) return function* () {
        const env = native.env();
        for (const k of Object.keys(env)) yield [k, env[k]];
      };
      return undefined;
    }
    const nativeEnv = native.env();
    if (kEnvHasOwn(nativeEnv, key)) return nativeEnv[key];
    return target[key];
  },
  set(target, key, value) {
    if (typeof key === 'symbol' || typeof value === 'symbol') {
      throw new TypeError('Cannot convert a Symbol value to a string');
    }
    if (process.pendingDeprecation &&
        typeof value !== 'string' &&
        typeof value !== 'number' &&
        typeof value !== 'boolean') {
      process.emitWarning(
        'Assigning any value other than a string, number, or boolean to a ' +
        'process.env property is deprecated. Please make sure to convert the value ' +
        'to a string before setting process.env with it.',
        'DeprecationWarning',
        'DEP0104'
      );
    }
    const v = String(value);
    if (native.setEnv) native.setEnv(String(key), v);
    return true;
  },
  has(target, key) {
    if (typeof key === 'symbol') return false;
    return kEnvHasOwn(native.env(), key);
  },
  deleteProperty(target, key) {
    if (typeof key === 'symbol') return true;
    if (native.deleteEnv) native.deleteEnv(String(key));
    return true;
  },
  ownKeys() {
    return Object.keys(native.env());
  },
  getOwnPropertyDescriptor(target, key) {
    if (typeof key === 'symbol') return undefined;
    const env = native.env();
    if (kEnvHasOwn(env, key)) {
      return { value: env[key], enumerable: true, configurable: true, writable: true };
    }
    return undefined;
  },
  defineProperty(target, key, desc) {
    if (typeof key === 'symbol') return false;
    if ('get' in desc || 'set' in desc) {
      throw new codes.ERR_INVALID_OBJECT_DEFINE_PROPERTY(
        'process.env',
        'does not accept an accessor(getter/setter) descriptor'
      );
    }
    if (!desc.configurable || !desc.writable || !desc.enumerable) {
      throw new codes.ERR_INVALID_OBJECT_DEFINE_PROPERTY(
        'process.env',
        'only accepts a configurable, writable, and enumerable data descriptor'
      );
    }
    const v = String(desc.value);
    if (native.setEnv) native.setEnv(String(key), v);
    return true;
  },
});

const kAllowedBindings = new Set([
  'buffer', 'cares_wrap', 'constants', 'contextify', 'fs', 'fs_event_wrap',
  'icu', 'inspector', 'js_stream', 'natives', 'os', 'pipe_wrap',
  'spawn_sync', 'stream_wrap', 'tcp_wrap', 'tls_wrap', 'tty_wrap',
  'udp_wrap', 'util', 'uv', 'zlib',
]);
const kBindingUtilKeys = [
  'isAnyArrayBuffer', 'isArrayBuffer', 'isArrayBufferView', 'isAsyncFunction',
  'isDataView', 'isDate', 'isExternal', 'isMap', 'isMapIterator',
  'isNativeError', 'isPromise', 'isRegExp', 'isSet', 'isSetIterator',
  'isTypedArray', 'isUint8Array',
];
process.binding = function binding(name) {
  validateString(name, 'name');
  if (name === 'util') {
    const t = require('util').types;
    const out = {};
    for (const k of kBindingUtilKeys) out[k] = t[k];
    return out;
  }
  if (name === 'constants') {
    let osConsts = {};
    try { osConsts = require('os').constants || {}; } catch {}
    return {
      fs: internalBinding('fs')?.constants || {},
      os: osConsts,
      zlib: internalBinding('zlib')?.constants || {},
      crypto: {},
    };
  }
  if (!kAllowedBindings.has(name)) {
    throw new Error(`No such module: ${name}`);
  }
  try { return internalBinding(name) || {}; } catch { return {}; }
};

const kCanonicalNodeEnvFlags = [
  '--abort-on-uncaught-exception', '--allow-addons', '--allow-child-process',
  '--allow-fs-read', '--allow-fs-write', '--allow-wasi', '--allow-worker',
  '--check', '--conditions', '--cpu-prof', '--disable-proto', '--disable-warning',
  '--disallow-code-generation-from-strings', '--dns-result-order', '--enable-source-maps',
  '--entry-url', '--env-file', '--env-file-if-exists', '--eval', '--experimental-addon-modules',
  '--experimental-default-type', '--experimental-detect-module', '--experimental-eventsource',
  '--experimental-import-meta-resolve', '--experimental-loader', '--experimental-permission',
  '--experimental-print-required-tla', '--experimental-require-module', '--experimental-sqlite',
  '--experimental-strip-types', '--experimental-test-module-mocks', '--experimental-transform-types',
  '--experimental-vm-modules', '--experimental-wasm-modules', '--experimental-webstorage',
  '--expose-gc', '--force-context-aware', '--force-fips', '--frozen-intrinsics',
  '--heap-prof', '--heapsnapshot-near-heap-limit', '--heapsnapshot-signal', '--icu-data-dir',
  '--import', '--input-type', '--insecure-http-parser', '--inspect', '--inspect-brk',
  '--inspect-port', '--inspect-publish-uid', '--interpreted-frames-native-stack',
  '--jitless', '--loader', '--max-http-header-size', '--napi-modules',
  '--network-family-autoselection-attempt-timeout', '--no-addons', '--no-deprecation',
  '--no-experimental-detect-module', '--no-experimental-global-navigator',
  '--no-experimental-repl-await', '--no-experimental-require-module', '--no-experimental-sqlite',
  '--no-experimental-strip-types', '--no-experimental-webstorage', '--no-experimental-websocket',
  '--no-extra-info-on-fatal-exception', '--no-force-async-hooks-checks', '--no-global-search-paths',
  '--no-network-family-autoselection', '--no-warnings', '--node-memory-debug', '--openssl-config',
  '--openssl-legacy-provider', '--openssl-shared-config', '--pending-deprecation',
  '--perf-basic-prof', '--perf-basic-prof-only-functions', '--perf-prof',
  '--perf-prof-unwire-threads', '--permission', '--preserve-symlinks',
  '--preserve-symlinks-main', '--print', '--redirect-warnings', '--report-compact',
  '--report-dir', '--report-directory', '--report-exclude-env', '--report-exclude-network',
  '--report-filename', '--report-on-fatalerror', '--report-on-signal', '--report-signal',
  '--report-uncaught-exception', '--require', '--secure-heap', '--secure-heap-min',
  '--stack-trace-limit', '--test', '--test-concurrency', '--test-coverage-branches',
  '--test-coverage-exclude', '--test-coverage-functions', '--test-coverage-include',
  '--test-coverage-lines', '--test-force-exit', '--test-name-pattern', '--test-only',
  '--test-reporter', '--test-reporter-destination', '--test-shard', '--test-skip-pattern',
  '--test-timeout', '--test-update-snapshots', '--throw-deprecation', '--title',
  '--tls-cipher-list', '--tls-max-v1.2', '--tls-max-v1.3', '--tls-min-v1.2',
  '--tls-min-v1.3', '--trace-deprecation', '--trace-event-categories',
  '--trace-event-file-pattern', '--trace-events-enabled', '--trace-sigint', '--trace-sync-io',
  '--trace-tls', '--trace-uncaught', '--trace-warnings', '--track-heap-objects',
  '--unhandled-rejections', '--use-bundled-ca', '--use-largepages',
  '--use-openssl-ca', '--use-strict',
  '--v8-pool-size', '--verify-base-objects', '--watch', '--watch-path',
  '--watch-preserve-output', '--zero-fill-buffers',
  '-C', '-c', '-e', '-p', '-r',
];
const kCanonicalFlagSet = new Set(kCanonicalNodeEnvFlags);
function normalizeEnvFlag(flag) {
  if (typeof flag !== 'string') return '';
  if (flag.startsWith('---')) return '';
  let eq = flag.indexOf('=');
  let name = eq === -1 ? flag : flag.slice(0, eq);
  if (kCanonicalFlagSet.has(name)) return name;
  if (name.startsWith('--')) {
    const dashed = '--' + name.slice(2).replace(/_/g, '-');
    if (kCanonicalFlagSet.has(dashed)) return dashed;
    if (!dashed.startsWith('--no-')) return '';
    const pos = '--' + dashed.slice(5);
    if (pos.startsWith('--no-')) return '';
    return kCanonicalFlagSet.has(pos) ? dashed : '';
  }
  if (name.startsWith('-')) return kCanonicalFlagSet.has(name) ? name : '';
  if (name.length === 1) return kCanonicalFlagSet.has(`-${name}`) ? `-${name}` : '';
  const dashed = '--' + name.replace(/_/g, '-');
  if (kCanonicalFlagSet.has(dashed)) return dashed;
  return '';
}
class NodeEnvFlagsSet extends Set {
  constructor() {
    super();
    Object.freeze(this);
  }
  get size() {
    return kCanonicalFlagSet.size;
  }
  has(flag) {
    if (kCanonicalFlagSet.has(flag)) return true;
    const norm = normalizeEnvFlag(flag);
    return norm !== '' && kCanonicalFlagSet.has(norm);
  }
  keys() { return kCanonicalFlagSet.keys(); }
  values() { return kCanonicalFlagSet.values(); }
  entries() { return kCanonicalFlagSet.entries(); }
  [Symbol.iterator]() { return kCanonicalFlagSet.values(); }
  forEach(cb, thisArg) {
    for (const flag of kCanonicalFlagSet) {
      cb.call(thisArg, flag, flag, this);
    }
  }
  add() { return this; }
  delete() { return false; }
  clear() {}
}
process.allowedNodeEnvironmentFlags = new NodeEnvFlagsSet();

process.loadEnvFile = function loadEnvFile(filePath = '.env') {
  const target = typeof filePath === 'string' || filePath instanceof URL ? filePath : String(filePath);
  const content = require('fs').readFileSync(target, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : rawLine.trimStart();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'")) ||
        (val.startsWith('`') && val.endsWith('`'))) {
      const q = val[0];
      val = val.slice(1, -1);
      if (q === '"') {
        val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
      }
    } else {
      const hash = val.indexOf(' #');
      if (hash !== -1) val = val.slice(0, hash).trimEnd();
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
};

if (process.execArgv.some((a) => a.startsWith('--env-file=' ) || a.startsWith('--env-file-if-exists='))) {
  globalThis.process = process;
}
for (const arg of process.execArgv) {
  if (arg.startsWith('--env-file=')) {
    process.loadEnvFile(arg.slice(11));
  } else if (arg.startsWith('--env-file-if-exists=')) {
    const p = arg.slice(21);
    if (require('fs').existsSync(p)) {
      process.loadEnvFile(p);
    }
  }
}

let sourceMapsEnabledFlag = process.execArgv.includes('--enable-source-maps');
process.setSourceMapsEnabled = function setSourceMapsEnabled(val) {
  validateBoolean(val, 'value');
  sourceMapsEnabledFlag = val;
};
process.getSourceMapsSupport = function getSourceMapsSupport() {
  return { enabled: sourceMapsEnabledFlag, generatedCode: false, nodeModules: false };
};

process.dlopen = function dlopen(module, filename, flags) {
  if (!module || typeof module !== 'object') {
    throw new TypeError('The "module" argument must be of type object');
  }
  validateString(filename, 'filename');
  native.dlopen(module, filename, flags);
};

process.exitCode = 0;

if (process.env.NODE_CHANNEL_FD !== undefined) {
  const fdStr = process.env.NODE_CHANNEL_FD;
  delete process.env.NODE_CHANNEL_FD;
  delete process.env.NODE_CHANNEL_SERIALIZATION_MODE;
  const ipcFd = Number(fdStr);
  if (Number.isInteger(ipcFd) && ipcFd >= 0) {
    const cpBinding = internalBinding('child_process');
    let connected = false;
    let disconnectedEmitted = false;
    const advancedIpc = process.env.NODE_CHANNEL_SERIALIZATION_MODE === 'advanced';
    const opened = cpBinding.openProcessIpc(
      ipcFd,
      (line) => {
        if (line !== null) {
          try {
            const { deserializeIpc } = require('internal/ipc_codec');
            process.emit('message', deserializeIpc(line));
          } catch {}
        }
      },
      () => {
        connected = false;
        process.connected = false;
        if (!disconnectedEmitted) {
          disconnectedEmitted = true;
          process.emit('disconnect');
        }
      }
    );
    if (opened) {
      connected = true;
      process.connected = true;
      cpBinding.refProcessIpc(ipcFd, false);
      const onNewIpcListener = (ev) => {
        if (ev === 'message' && connected) {
          cpBinding.refProcessIpc(ipcFd, true);
        }
      };
      const onRemoveIpcListener = (ev) => {
        if (ev === 'message' && connected && process.listenerCount('message') === 0) {
          cpBinding.refProcessIpc(ipcFd, false);
        }
      };
      process.on('newListener', onNewIpcListener);
      process.on('removeListener', onRemoveIpcListener);
      process.channel = {
        ref() { cpBinding.refProcessIpc(ipcFd, true); },
        unref() { cpBinding.refProcessIpc(ipcFd, false); },
      };
      process.send = function send(message, sendHandle, options, callback) {
        let cb = callback;
        if (typeof sendHandle === 'function') cb = sendHandle;
        else if (typeof options === 'function') cb = options;
        if (!connected) {
          const err = new Error('Channel closed');
          err.code = 'ERR_IPC_CHANNEL_CLOSED';
          if (typeof cb === 'function') process.nextTick(() => cb(err));
          else process.nextTick(() => process.emit('error', err));
          return false;
        }
        if (message === undefined) {
          throw new TypeError('The "message" argument must not be undefined');
        }
        const { serializeIpc } = require('internal/ipc_codec');
        const useAdv = advancedIpc || (process.env && process.env.NODE_CHANNEL_SERIALIZATION_MODE === 'advanced');
        const line = serializeIpc(message, useAdv);
        if (line === undefined) {
          throw new TypeError('The "message" argument must not be undefined');
        }
        const rc = cpBinding.sendProcessIpc(ipcFd, `${line}\n`);
        if (typeof cb === 'function') process.nextTick(() => cb(null));
        return rc >= 0;
      };
      process.disconnect = function disconnect() {
        if (!connected) return;
        connected = false;
        process.connected = false;
        process.removeListener('newListener', onNewIpcListener);
        process.removeListener('removeListener', onRemoveIpcListener);
        cpBinding.closeProcessIpc(ipcFd);
        if (!disconnectedEmitted) {
          disconnectedEmitted = true;
          process.nextTick(() => process.emit('disconnect'));
        }
      };
    }
  }
}

Object.defineProperty(process, Symbol.toStringTag, {
  value: 'process',
  writable: false,
  enumerable: false,
  configurable: true,
});
module.exports = process;
