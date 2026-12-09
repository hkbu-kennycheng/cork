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
  if (env === undefined || env === null) return null;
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
  const len = Math.max(3, stdio.length);
  const out = ['pipe', 'pipe', 'pipe'];
  for (let i = 3; i < len; i++) out.push('ignore');
  for (let i = 0; i < stdio.length; i++) {
    out[i] = normalizeSlot(stdio[i]);
  }
  return out;
}

function normalizeSlot(slot) {
  if (slot === 'pipe' || slot === 'overlapped') return 'pipe';
  if (slot === 'ipc') return 'ipc';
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
    shell: o.shell || false,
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
    this._pid = undefined;
    this._fd = -1;
  }
  _pushData(str) {
    if (!this.destroyed && str.length) this.push(Buffer.from(str, 'utf8'));
  }
  _pushEnd() {
    if (!this._ended) {
      this._ended = true;
      this.push(null);
    }
  }
  _destroy(err, cb) {
    if (this._pid !== undefined && this._fd >= 0 && binding.closeStdio) {
      binding.closeStdio(this._pid, this._fd);
    }
    cb(err);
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
    let signum = sig;
    if (typeof sig === 'string') {
      const signals = require('os').constants.signals;
      signum = signals[sig];
      if (signum === undefined && !sig.startsWith('SIG')) signum = signals['SIG' + sig];
      if (signum === undefined) {
        const err = new Error('Unknown signal: ' + sig);
        err.code = 'ERR_UNKNOWN_SIGNAL';
        throw err;
      }
    }
    const rc = binding.kill(this.pid, signum);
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
  if (opts.shell) {
    const sh = typeof opts.shell === 'string' ? opts.shell : SHELL;
    const cmd = args.length ? `${file} ${args.join(' ')}` : file;
    file = sh;
    args = ['-c', cmd];
  }
  const child = new ChildProcess();
  child.spawnfile = file;
  child.spawnargs = [file, ...args];

  const wantsOut = opts.stdio[1] === 'pipe';
  const wantsErr = opts.stdio[2] === 'pipe';
  const hasIpc = opts.stdio.includes('ipc');
  const advancedIpc = options && options.serialization === 'advanced';
  if (hasIpc && advancedIpc) {
    if (Array.isArray(opts.env)) {
      opts.env = [...opts.env, 'NODE_CHANNEL_SERIALIZATION_MODE=advanced'];
    } else {
      opts.env = { ...(opts.env || process.env), NODE_CHANNEL_SERIALIZATION_MODE: 'advanced' };
    }
  }
  if (wantsOut) child.stdout = new ProcessStream();
  if (wantsErr) child.stderr = new ProcessStream();

  const onData = (fd, data) => {
    if (fd === 1 && child.stdout) child.stdout._pushData(data);
    else if (fd === 2 && child.stderr) child.stderr._pushData(data);
  };
  const onExit = (status, signal) => child._handleExit(status, signal);
  const onIpc = hasIpc ? (line) => {
    if (line === null) {
      if (child.connected) {
        child.connected = false;
        child.emit('disconnect');
      }
      return;
    }
    try {
      const { deserializeIpc } = require('internal/ipc_codec');
      child.emit('message', deserializeIpc(line));
    } catch {}
  } : undefined;

  const pid = binding.spawn(file, args, opts, onExit, onData, onIpc);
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
  if (child.stdout) { child.stdout._pid = pid; child.stdout._fd = 1; }
  if (child.stderr) { child.stderr._pid = pid; child.stderr._fd = 2; }
  if (hasIpc) {
    child.connected = true;
    child.channel = {
      ref() { binding.ipcRef(pid, true); },
      unref() { binding.ipcRef(pid, false); },
    };
    child.send = function send(message, sendHandle, options, callback) {
      let cb = callback;
      if (typeof sendHandle === 'function') cb = sendHandle;
      else if (typeof options === 'function') cb = options;
      if (!child.connected) {
        const err = new Error('Channel closed');
        err.code = 'ERR_IPC_CHANNEL_CLOSED';
        if (typeof cb === 'function') process.nextTick(() => cb(err));
        else process.nextTick(() => child.emit('error', err));
        return false;
      }
      if (message === undefined) {
        throw new TypeError('The "message" argument must not be undefined');
      }
      const { serializeIpc } = require('internal/ipc_codec');
      const line = serializeIpc(message, advancedIpc);
      if (line === undefined) {
        throw new TypeError('The "message" argument must not be undefined');
      }
      const rc = binding.ipcSend(pid, `${line}\n`);
      if (typeof cb === 'function') process.nextTick(() => cb(null));
      return rc >= 0;
    };
    child.disconnect = function disconnect() {
      if (!child.connected) return;
      child.connected = false;
      binding.ipcClose(pid);
      process.nextTick(() => child.emit('disconnect'));
    };
  }
  if (opts.stdio[0] === 'pipe') {
    child.stdin = {
      write: (data) => binding.write(pid, String(data)) >= 0,
      end: (data) => {
        if (data !== undefined) binding.write(pid, String(data));
        if (binding.endStdin) binding.endStdin(pid);
      },
      destroy: () => { if (binding.endStdin) binding.endStdin(pid); },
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
  // The binding builds `output` as a plain object with indices 0/1/2
  // (putDirectIndex on a JSObject — not a JSArray), holding raw Uint8Arrays.
  const rawOut = result.output;
  if (rawOut) {
    const outArr = Array.isArray(rawOut)
      ? rawOut
      : [rawOut[0] ?? null, rawOut[1] ?? null, rawOut[2] ?? null];
    if (opts.encoding && opts.encoding !== 'buffer') {
      const enc = opts.encoding;
      const dec = (b) => (b == null ? null : toBuf(b).toString(enc));
      result.output = outArr.map(dec);
      result.stdout = result.output[1] ?? '';
      result.stderr = result.output[2] ?? '';
    } else {
      result.output = [null, toBuf(outArr[1]), toBuf(outArr[2])];
      result.stdout = result.output[1];
      result.stderr = result.output[2];
    }
  }
  return result;
}

function toBuf(b) {
  if (b === null || b === undefined) return Buffer.alloc(0);
  if (Buffer.isBuffer(b)) return b;
  if (ArrayBuffer.isView(b)) {
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  }
  return Buffer.from(b);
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
  const child = spawn(file, args, options);
  return withShell(child, cmd, file, options, callback);
}

function withShell(child, cmd, file, options, callback) {
  const encoding = options.encoding || 'utf8';
  const outChunks = [];
  const errChunks = [];
  if (child.stdout) child.stdout.on('data', (chunk) => { outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
  if (child.stderr) child.stderr.on('data', (chunk) => { errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });

  let settled = false;
  let timeoutId = null;
  let timedOut = false;
  const killSignal = options.killSignal || 'SIGTERM';
  if (options.timeout > 0) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      child.kill(killSignal);
    }, options.timeout);
    if (typeof timeoutId.unref === 'function') timeoutId.unref();
  }
  const finish = (cbErr, code, signal) => {
    if (settled) return;
    settled = true;
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    const outBuf = Buffer.concat(outChunks);
    const errBuf = Buffer.concat(errChunks);
    const out = encoding === 'buffer' ? outBuf : outBuf.toString(encoding);
    const errOut = encoding === 'buffer' ? errBuf : errBuf.toString(encoding);
    if (cbErr) {
      cbErr.stdout = out;
      cbErr.stderr = errOut;
      if (callback) callback(cbErr, out, errOut);
      return;
    }
    if (code === 0 && !timedOut) {
      if (callback) callback(null, out, errOut);
    } else {
      const err = new Error(`Command failed: ${cmd}\n${errOut}`);
      err.code = timedOut ? null : code;
      err.killed = timedOut || Boolean(child.killed);
      err.signal = signal || (timedOut ? killSignal : null);
      err.cmd = cmd;
      if (file && file !== cmd) err.path = file;
      err.stdout = out;
      err.stderr = errOut;
      if (callback) callback(err, out, errOut);
    }
  };
  child.on('close', (code, signal) => finish(null, code, signal));
  child.on('error', (e) => finish(e));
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
  let stdio;
  if (typeof options.stdio === 'string') {
    stdio = [options.stdio, options.stdio, options.stdio, 'ipc'];
  } else if (Array.isArray(options.stdio)) {
    stdio = options.stdio.includes('ipc') ? [...options.stdio] : [...options.stdio, 'ipc'];
  } else {
    stdio = options.silent
      ? ['pipe', 'pipe', 'pipe', 'ipc']
      : ['inherit', 'inherit', 'inherit', 'ipc'];
  }
  const env = options.serialization === 'advanced'
    ? { ...(options.env || process.env), NODE_CHANNEL_SERIALIZATION_MODE: 'advanced' }
    : options.env;
  const child = spawn(process.execPath, [...execArgv, modulePath, ...args], {
    ...options,
    env,
    stdio,
  });
  if (!child.channel) child.connected = false;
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
