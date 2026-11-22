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
const { validateString, validateInteger, validateFunction } = require('internal/validators');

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
    target_arch: 'x64',
    target_platform: 'linux',
    node_use_v8_platform: 1,
  },
  target_defaults: {
    cflags: [],
    default_configuration: 'Release',
    defines: [],
    include_dirs: [],
    libraries: [],
  },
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

Object.defineProperty(process, 'exitCode', {
  get() {
    return process._exitCode;
  },
  set(code) {
    validateInteger(code, 'code', 0, 255);
    process._exitCode = code;
    process._exitCodeExplicit = true;
  },
  enumerable: true,
  configurable: true,
});

process.abort = function abort() {
  native.abort();
};

// The embedder (CorkVM) emits the terminal 'exit' event exactly once after
// the loop drains (it calls process.emit('exit', process.exitCode)). We only
// need to record the requested exit code here and stop the loop.
process.exit = function exit(code) {
  if (code !== undefined) {
    validateInteger(code, 'code', -128, 255);
    process._exitCode = code;
    process._exitCodeExplicit = true;
  }
  process._exiting = true;
  // Record the code with the native binding and stop the loop; main() returns
  // RequestedExitCode() and CorkVM::Run emits 'exit'.
  try {
    native.exit(process._exitCode);
  } catch (err) {
    // native.exit() normally unwinds via uv_stop; ignore.
  }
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
// Uncaught exceptions (mirrors Node's process.on('uncaughtException'))
// ---------------------------------------------------------------------------

process._fatalException = function (ex) {
  if (process.listenerCount('uncaughtException') > 0) {
    process.emit('uncaughtException', ex);
    return false;
  }
  if (process.listenerCount('uncaughtExceptionMonitor') > 0) {
    process.emit('uncaughtExceptionMonitor', ex);
  }
  // Default: print and exit(1) like Node. native.exit records the code and
  // stops the loop (same path as process.exit); the embedder then emits the
  // terminal 'exit' event exactly once. Without this the loop keeps running
  // with its open handles and the process hangs forever after the stack print.
  native.stderrWrite('Uncaught Exception:\n');
  native.stderrWrite(`${ex && ex.stack ? ex.stack : String(ex)}\n`);
  process._exitCode = 1;
  process._exiting = true;
  try {
    native.exit(1);
  } catch (err) {
    // native.exit() normally unwinds via uv_stop; ignore.
  }
  return true;
};

// No default 'uncaughtException' listener: _fatalException already emits the
// event when a user registers one, and prints + exits with code 1 otherwise.
// (A default listener that calls _fatalException re-enters _fatalException
// through the emit, recursing until the stack overflows.)

// ---------------------------------------------------------------------------
// process.emitWarning (Node lib/internal/process/warning.js, minimal port)
// ---------------------------------------------------------------------------

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');

let traceWarningHelperShown = false;

// Node's onWarning: formats the warning to stderr. Suppressed entirely when
// `--no-warnings` was passed on the command line (the 'warning' event is
// emitted either way; only the stderr printing is gated).
const suppressWarnings = (process.execArgv || []).includes('--no-warnings');
function onWarning(warning) {
  if (suppressWarnings) return;
  if (!(warning instanceof Error)) return;
  let msg = `(${process.title || 'cork'}:${process.pid}) `;
  if (warning.code) msg += `[${warning.code}] `;
  msg += `${warning.toString()}`;
  if (typeof warning.detail === 'string') msg += `\n${warning.detail}`;
  if (!traceWarningHelperShown) {
    const isDeprecation = warning.name === 'DeprecationWarning';
    const flag = isDeprecation ? '--trace-deprecation' : '--trace-warnings';
    msg += `\n(Use \`cork ${flag} ...\` to show where the warning was created)`;
    traceWarningHelperShown = true;
  }
  // Write through process.stderr.write (Node routes warnings via
  // console.error -> process.stderr.write), so monkeypatched stderr
  // interceptors see them (test-global-console-exists).
  process.stderr.write(`${msg}\n`);
}
process.on('warning', onWarning);

function createWarningObject(warning, type, code, ctor, detail) {
  const tmpStackLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  warning = new Error(warning);
  Error.stackTraceLimit = tmpStackLimit;
  warning.name = type || 'Warning';
  if (code !== undefined) warning.code = code;
  if (detail !== undefined) warning.detail = detail;
  if (Error.captureStackTrace)
    Error.captureStackTrace(warning, ctor || process.emitWarning);
  return warning;
}

function doEmitWarning(warning) {
  process.emit('warning', warning);
}

// process.emitWarning(error)
// process.emitWarning(str[, type[, code]][, ctor])
// process.emitWarning(str[, options])
process.emitWarning = function emitWarning(warning, type, code, ctor) {
  let detail;
  if (type !== null && typeof type === 'object' && !Array.isArray(type)) {
    ctor = type.ctor;
    code = type.code;
    if (typeof type.detail === 'string') detail = type.detail;
    type = type.type || 'Warning';
  } else if (typeof type === 'function') {
    ctor = type;
    code = undefined;
    type = 'Warning';
  }
  if (type !== undefined) validateString(type, 'type');
  if (typeof code === 'function') {
    ctor = code;
    code = undefined;
  } else if (code !== undefined) {
    validateString(code, 'code');
  }
  if (typeof warning === 'string') {
    warning = createWarningObject(warning, type, code, ctor, detail);
  } else if (!(warning instanceof Error)) {
    throw new ERR_INVALID_ARG_TYPE('warning', ['Error', 'string'], warning);
  }
  process.nextTick(doEmitWarning, warning);
};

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
      entry[0](...entry[1]);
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

process.kill = function kill(pid, sig) {
  if (sig !== undefined && typeof sig === 'string') {
    // Signal names map to SIG* numbers; only the numeric path is supported
    // by the binding, so translate common names here.
    const names = {
      SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGABRT: 6, SIGFPE: 8,
      SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15,
    };
    sig = names[sig];
  }
  const rc = native.kill(pid, sig === undefined ? 15 : sig);
  if (rc !== 0) {
    const err = new Error(`kill ${native.uvErrName ? native.uvErrName(rc) : rc}`);
    err.code = 'ESRCH';
    err.errno = rc;
    err.syscall = 'kill';
    throw err;
  }
  return true;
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
