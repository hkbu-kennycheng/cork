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

process.argv = native.argv;
process.argv0 = native.argv0 ?? native.argv[0];
process.execArgv = native.execArgv ?? [];
process.execPath = native.execPath;
process.platform = native.platform;   // 'linux'
process.arch = native.arch;           // 'x64' (x32 reports 'x64')
process.pid = native.pid;
process.ppid = native.ppid;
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
  uv: native.uvVersion ?? '1.49.0',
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

process.env = new Proxy({ ...native.env }, {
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

let exitHooksRan = false;

function runExitHooks() {
  if (exitHooksRan) return;
  exitHooksRan = true;
  process._exiting = true;
  // 'exit' handlers (Node runs them synchronously).
  try {
    process.emit('exit', process._exitCode);
  } catch (err) {
    native.stderrWrite(`Error in 'exit' handler: ${err && err.stack}\n`);
  }
  // 'beforeExit' is not emitted on process.exit() (matches Node).
  if (native.exit) native.exit(process._exitCode);
}

process.exit = function exit(code) {
  if (code !== undefined) {
    validateInteger(code, 'code', -128, 255);
    process._exitCode = code;
    process._exitCodeExplicit = true;
  }
  runExitHooks();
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
  // Default: print and exit(1) like Node.
  native.stderrWrite('Uncaught Exception:\n');
  native.stderrWrite(`${ex && ex.stack ? ex.stack : String(ex)}\n`);
  process._exitCode = 1;
  runExitHooks();
  return true;
};

process.on('uncaughtException', function (ex) {
  process._fatalException(ex);
});

// ---------------------------------------------------------------------------
// nextTick
// ---------------------------------------------------------------------------

const queue = [];
let queueDraining = false;

process.nextTick = function nextTick(callback, ...args) {
  validateFunction(callback, 'callback');
  queue.push(callback, ...args);
  native.setTickCallback();
};

process._tickInfo = {
  count: 0,
  get() { return this.count; },
};

function processTicks() {
  if (queueDraining) return;
  queueDraining = true;
  // Mirror Node: process the queue fully, callbacks added during processing
  // run in the same tick.
  for (let i = 0; i < queue.length; i += 2) {
    const cb = queue[i];
    const args = queue[i + 1] !== undefined ? queue.slice(i + 1, i + 1 + (cb.length > 0 ? cb.length : 1)) : [];
    cb(...args);
  }
  queue.length = 0;
  queueDraining = false;
}

// The embedder's libuv integration calls this from a check/immediate handler.
process._processTicks = processTicks;

// ---------------------------------------------------------------------------
// Streams (stdout/stderr/stdin) — thin libuv-backed wrappers
// ---------------------------------------------------------------------------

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
process.stdin = makeStdStream(0, () => {}, () => native.stdinIsTTY());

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

process.env = new Proxy({}, {
  get(target, key) {
    if (typeof key !== 'string') return undefined;
    const nativeEnv = native.env;
    return key in nativeEnv ? nativeEnv[key] : (target[key]);
  },
  set(target, key, value) {
    const v = value === undefined ? 'undefined' : String(value);
    if (native.setEnv) native.setEnv(String(key), v);
    return true;
  },
  has(target, key) {
    return String(key) in native.env;
  },
  deleteProperty(target, key) {
    if (native.deleteEnv) native.deleteEnv(String(key));
    return true;
  },
  ownKeys() {
    return Object.keys(native.env);
  },
  getOwnPropertyDescriptor(target, key) {
    if (String(key) in native.env) {
      return { value: native.env[key], enumerable: true, configurable: true, writable: true };
    }
    return undefined;
  },
});
// Snapshot initial env values.
Object.assign(process.env, native.env);

process.exitCode = 0;

module.exports = process;
