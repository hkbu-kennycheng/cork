'use strict';

// Cork child_process — Tier 3 implementation over internalBinding('child_process').
//
// The native binding provides spawn/spawnSync/write/kill. This module builds the
// Node API on top: option normalization (env objects -> "K=V" arrays, stdio
// specs, cwd/uid/gid), ChildProcess construction with stdout/stderr streams,
// and the exec/execFile/fork convenience wrappers.

const { EventEmitter } = require('events');
const { Readable } = require('stream');
const path = require('path');

const binding = internalBinding('child_process');

// ---------------------------------------------------------------------------
// Option normalization
// ---------------------------------------------------------------------------

// Convert a Node `env` object to the array of "KEY=VALUE" strings the binding
// expects. `undefined`/`null` means "inherit" (empty array).
function envToArray(env) {
  if (env === undefined || env === null) return [];
  if (Array.isArray(env)) return env.map(String);
  const out = [];
  for (const key of Object.keys(env)) {
    const v = env[key];
    if (v === undefined) continue;
    out.push(`${key}=${v}`);
  }
  return out;
}

// Normalize a Node `stdio` option to the binding's 3-slot array form, where
// each slot is 'pipe' | 'inherit' | 'ignore' | 'fd:<n>' | 'overlapped'.
function normalizeStdio(stdio) {
  if (stdio === undefined || stdio === null) return ['pipe', 'pipe', 'pipe'];
  if (typeof stdio === 'string' || typeof stdio === 'number') {
    const slot = normalizeSlot(stdio);
    return [slot, slot, slot];
  }
  const out = ['pipe', 'pipe', 'pipe'];
  for (let i = 0; i < 3 && i < stdio.length; i++) {
    out[i] = normalizeSlot(stdio[i]);
  }
  return out;
}

function normalizeSlot(slot) {
  if (slot === 'pipe' || slot === 'overlapped') return 'pipe';
  if (slot === 'inherit' || slot === 'ignore' || slot === null) {
    return slot === null ? 'ignore' : slot;
  }
  if (typeof slot === 'number') return `fd:${slot}`;
  if (typeof slot === 'object' && slot !== null) {
    if (slot === process.stdin) return 'inherit';
    if (slot === process.stdout) return 'inherit';
    if (slot === process.stderr) return 'inherit';
    if (typeof slot.fd === 'number') return `fd:${slot.fd}`;
  }
  return 'pipe';
}

function normalizeOptions(options) {
  const o = options || {};
  return {
    cwd: o.cwd || '',
    env: envToArray(o.env),
    stdio: normalizeStdio(o.stdio),
    detached: !!o.detached,
    uid: typeof o.uid === 'number' ? o.uid : -1,
    gid: typeof o.gid === 'number' ? o.gid : -1,
    input: o.input !== undefined && o.input !== null ? String(o.input) : '',
    timeout: typeof o.timeout === 'number' ? o.timeout : 0,
    maxBuffer: typeof o.maxBuffer === 'number' ? o.maxBuffer : 1024 * 1024,
    killSignal: typeof o.killSignal === 'string' ? o.killSignal : (o.killSignal || 'SIGTERM'),
  };
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

class ProcessStream extends Readable {
  constructor() {
    super();
    this._chunks = [];
    this._ended = false;
  }
  _pushData(str) {
    if (str.length) this.push(Buffer.from(str, 'utf8'));
  }
  _pushEnd() {
    if (!this._ended) {
      this._ended = true;
      this.push(null);
    }
  }
  _read() {}
}

// ---------------------------------------------------------------------------
// ChildProcess
// ---------------------------------------------------------------------------

class ChildProcess extends EventEmitter {
  constructor() {
    super();
    this.pid = undefined;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.stdin = null;
    this.stdout = null;
    this.stderr = null;
    this.connected = false;
    this.spawnargs = [];
    this.spawnfile = '';
    this._exitEmitted = false;
  }

  kill(sig = 'SIGTERM') {
    if (this.pid === undefined) return false;
    const rc = binding.kill(this.pid, sig);
    if (rc === 0) this.killed = true;
    return rc === 0;
  }

  ref() { if (this.pid !== undefined) binding.ref(this.pid); }
  unref() { if (this.pid !== undefined) binding.unref(this.pid); }

  _handleExit(status, signal) {
    if (this._exitEmitted) return;
    this._exitEmitted = true;
    if (this.stdout) this.stdout._pushEnd();
    if (this.stderr) this.stderr._pushEnd();
    this.exitCode = status === null || status === undefined ? null : status;
    this.signalCode = signal || null;
    this.emit('exit', this.exitCode, this.signalCode);
    process.nextTick(() => this.emit('close', this.exitCode, this.signalCode));
  }
}

// ---------------------------------------------------------------------------
// spawn
// ---------------------------------------------------------------------------

function spawn(file, args, options) {
  if (args && !Array.isArray(args)) {
    options = args;
    args = [];
  }
  args = args || [];
  const opts = normalizeOptions(options);
  const child = new ChildProcess();
  child.spawnfile = file;
  child.spawnargs = [file, ...args];

  const wantsOut = opts.stdio[1] === 'pipe';
  const wantsErr = opts.stdio[2] === 'pipe';
  if (wantsOut) child.stdout = new ProcessStream();
  if (wantsErr) child.stderr = new ProcessStream();

  const onData = (fd, data) => {
    if (fd === 1 && child.stdout) child.stdout._pushData(data);
    else if (fd === 2 && child.stderr) child.stderr._pushData(data);
  };
  const onExit = (status, signal) => child._handleExit(status, signal);

  const pid = binding.spawn(file, args, opts, onExit, onData);
  if (pid < 0) {
    const err = new Error(`spawn ${file} ${binding.errnoName(pid)}`);
    err.code = binding.errnoName(pid);
    err.errno = pid;
    err.syscall = `spawn ${file}`;
    err.path = file;
    process.nextTick(() => child.emit('error', err));
    return child;
  }
  child.pid = pid;
  if (opts.stdio[0] === 'pipe') {
    child.stdin = {
      write: (data) => binding.write(pid, String(data)) >= 0,
      end: (data) => { if (data !== undefined) binding.write(pid, String(data)); },
      destroy: () => {},
      on: () => child.stdin,
    };
  }
  return child;
}

// ---------------------------------------------------------------------------
// spawnSync
// ---------------------------------------------------------------------------

function spawnSync(file, args, options) {
  if (args && !Array.isArray(args)) {
    options = args;
    args = [];
  }
  args = args || [];
  const opts = normalizeOptions(options);
  opts.encoding = (options && options.encoding) || null;
  const result = binding.spawnSync(file, args, opts);
  // Decode the raw output buffers to strings when an encoding was requested.
  if (opts.encoding && result.output) {
    const enc = opts.encoding;
    const dec = (b) => (b == null ? null : Buffer.from(b.buffer || b).toString(enc));
    const out = Array.isArray(result.output) ? result.output : [];
    result.output = out.map((b) => dec(b));
    result.stdout = result.output[1] || '';
    result.stderr = result.output[2] || '';
  } else if (result.output) {
    // The binding builds `output` as a plain object with indices 0/1/2
    // (putDirectIndex on a JSObject — not a JSArray), holding raw Uint8Arrays.
    // Node's spawnSync returns output = [null, Buffer, Buffer]; a raw
    // Uint8Array's .toString('utf8') is the comma-joined number list, so we
    // rebuild the array with Buffer views.
    const out = result.output;
    const isArr = Array.isArray(out);
    result.output = [null, toBuf(isArr ? out[1] : out[1]), toBuf(isArr ? out[2] : out[2])];
    result.stdout = result.output[1];
    result.stderr = result.output[2];
  }
  return result;
}

function toBuf(b) {
  if (b === null || b === undefined) return Buffer.alloc(0);
  if (Buffer.isBuffer(b)) return b;
  // The binding returns a Uint8Array; wrap it as a Buffer view.
  return Buffer.from(b.buffer ? new Uint8Array(b.buffer) : b);
}

// ---------------------------------------------------------------------------
// exec / execFile / execSync / execFileSync
// ---------------------------------------------------------------------------

const SHELL = process.env.SHELL || '/bin/sh';

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function makeCommand(command, args) {
  if (args && args.length) {
    return `${command} ${args.map(shellQuote).join(' ')}`;
  }
  return command;
}

function exec(command, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  options = { ...(options || {}) };
  const child = spawn(command, [], { ...options, shell: true });
  return withShell(child, command, '', options, callback);
}

function execFile(file, args, options, callback) {
  if (typeof args === 'function') {
    callback = args;
    args = [];
    options = {};
  } else if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  args = args || [];
  options = options || {};
  const cmd = makeCommand(file, args);
  const child = spawn(SHELL, ['-c', cmd], options);
  return withShell(child, cmd, file, options, callback);
}

function withShell(child, cmd, file, options, callback) {
  const encoding = options.encoding || 'utf8';
  let out = '';
  let errOut = '';
  if (child.stdout) child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
  if (child.stderr) child.stderr.on('data', (chunk) => { errOut += chunk.toString('utf8'); });

  child.on('exit', (code, signal) => {
    if (code === 0) {
      if (callback) callback(null, out, errOut);
    } else {
      const err = new Error(`Command failed: ${cmd}\n${errOut}`);
      err.code = code;
      err.killed = false;
      err.signal = signal;
      err.cmd = cmd;
      if (file && file !== cmd) err.path = file;
      err.stdout = out;
      err.stderr = errOut;
      if (callback) callback(err, out, errOut);
    }
  });
  child.on('error', (e) => { if (callback) callback(e, out, errOut); });
  return child;
}

function execSync(command, options) {
  options = options || {};
  const result = spawnSync(SHELL, ['-c', command], {
    ...options,
    encoding: options.encoding || 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const err = new Error(`Command failed: ${command}\n${result.stderr || ''}`);
    err.status = result.status;
    err.signal = result.signal;
    err.stdout = result.stdout;
    err.stderr = result.stderr;
    throw err;
  }
  return result.stdout;
}

function execFileSync(file, args, options) {
  if (args && !Array.isArray(args)) {
    options = args;
    args = [];
  }
  args = args || [];
  options = options || {};
  const result = spawnSync(file, args, {
    ...options,
    encoding: options.encoding || 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const err = new Error(`Command failed: ${file} ${args.join(' ')}\n${result.stderr || ''}`);
    err.status = result.status;
    err.signal = result.signal;
    err.stdout = result.stdout;
    err.stderr = result.stderr;
    throw err;
  }
  return result.stdout;
}

// ---------------------------------------------------------------------------
// fork (stub: spawns the same executable with the module path)
// ---------------------------------------------------------------------------

function fork(modulePath, args, options) {
  if (args && !Array.isArray(args)) {
    options = args;
    args = [];
  }
  args = args || [];
  options = options || {};
  const execArgv = options.execArgv || process.execArgv || [];
  const child = spawn(process.execPath, [...execArgv, modulePath, ...args], {
    ...options,
    stdio: options.stdio || ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  child.connected = false;
  return child;
}

module.exports = {
  ChildProcess,
  spawn,
  spawnSync,
  exec,
  execSync,
  execFile,
  execFileSync,
  fork,
};
