'use strict';

const EventEmitter = require('events');
const path = require('path');
const { Readable } = require('stream');
const { validateString } = require('internal/validators');
const { encodeForTransfer, decodeFromTransfer } = require('internal/structured-clone');
const binding = internalBinding('worker');

const kUntransferable = Symbol('cork.untransferable');
const kEnvData = new Map();
const kChannels = new Map();

function markAsUntransferable(obj) {
  if (obj && (typeof obj === 'object' || typeof obj === 'function')) {
    obj[kUntransferable] = true;
  }
}

function isMarkedAsUntransferable(obj) {
  return !!(obj && (obj[kUntransferable] || obj.__corkUntransferable ||
                    (obj.buffer && obj.buffer.__corkUntransferable)));
}

function encodeMsg(value, transferList) {
  const transferSet = new Set();
  if (Array.isArray(transferList)) {
    for (const item of transferList) {
      if (isMarkedAsUntransferable(item)) {
        const err = new Error('Cannot transfer object marked as untransferable');
        err.name = 'DataCloneError';
        err.code = 25;
        throw err;
      }
      transferSet.add(item);
    }
  }

  const tbufs = [];
  const sbufs = [];
  const tports = [];
  const detachedPorts = [];
  const seen = new WeakMap();

  function prep(v) {
    if (v === null || typeof v !== 'object') return v;
    if (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer) {
      let idx = sbufs.indexOf(v);
      if (idx === -1) { idx = sbufs.length; sbufs.push(v); }
      return { __corkSabIdx: idx };
    }
    if (v instanceof ArrayBuffer && transferSet.has(v)) {
      let idx = tbufs.indexOf(v);
      if (idx === -1) { idx = tbufs.length; tbufs.push(v); }
      return { __corkAbIdx: idx };
    }
    if (ArrayBuffer.isView(v)) {
      const buf = v.buffer;
      if ((typeof SharedArrayBuffer !== 'undefined' && buf instanceof SharedArrayBuffer) ||
          transferSet.has(buf)) {
        const ctor = v.constructor.name;
        const replaced = prep(buf);
        return {
          __corkView: {
            ctor,
            buf: replaced,
            byteOffset: v.byteOffset,
            byteLength: v.byteLength,
            length: typeof v.length === 'number' ? v.length : undefined,
          },
        };
      }
      return v;
    }
    if (v && typeof v === 'object' && transferSet.has(v)) {
      const ctorName = v.constructor && v.constructor.name;
      if (ctorName === 'BoundSocket') {
        if (v._isPipe || v._adopted || v._closed || v._handleId == null || v.destroyed) {
          const err = new Error('BoundSocket handle is not transferable');
          err.code = 'ERR_WORKER_HANDLE_NOT_TRANSFERABLE';
          throw err;
        }
      } else if (ctorName === 'Server' || ctorName === 'ServerImpl') {
        if (!v.listening || !v._handle || v._handleId == null) {
          const err = new Error('Server handle is not transferable');
          err.code = 'ERR_WORKER_HANDLE_NOT_TRANSFERABLE';
          throw err;
        }
      } else if (ctorName === 'Socket' || ctorName === 'SocketImpl') {
        if (v.destroyed || !v._handle || v._handleId == null || v.bytesRead > 0 || (v._readableState && v._readableState.dataEmitted)) {
          const err = new Error('Socket handle is not transferable');
          err.code = 'ERR_WORKER_HANDLE_NOT_TRANSFERABLE';
          throw err;
        }
      }
      if (typeof v._detachForTransfer === 'function') {
        return v._detachForTransfer();
      }
    }
    if (v instanceof MessagePort) {
      if (!transferSet.has(v)) {
        const err = new Error('MessagePort must be in transferList');
        err.name = 'DataCloneError';
        throw err;
      }
      let idx = tports.indexOf(v._portId);
      if (idx === -1) {
        idx = tports.length;
        tports.push(v._portId);
        detachedPorts.push(v);
      }
      return { __corkPortIdx: idx };
    }
    if (seen.has(v)) return seen.get(v);
    if (Array.isArray(v)) {
      const out = [];
      seen.set(v, out);
      for (let i = 0; i < v.length; i++) out[i] = prep(v[i]);
      return out;
    }
    if (v instanceof Date || v instanceof RegExp || v instanceof Error ||
        v instanceof Map || v instanceof Set) {
      return v;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) {
      const out = {};
      seen.set(v, out);
      for (const k of Object.keys(v)) out[k] = prep(v[k]);
      return out;
    }
    return v;
  }

  const prepped = prep(value);
  for (const item of transferSet) {
    if (item instanceof MessagePort && tports.indexOf(item._portId) === -1) {
      tports.push(item._portId);
      detachedPorts.push(item);
    }
  }
  const payload = encodeForTransfer(prepped);
  for (const p of detachedPorts) {
    binding.detachPort(p._portId);
    p._closed = true;
  }
  return { payload, tbufs, sbufs, tports };
}

function restoreVal(v, msg) {
  if (v === null || typeof v !== 'object') return v;
  if (Object.prototype.hasOwnProperty.call(v, '__corkSabIdx')) {
    return msg.sharedBuffers[v.__corkSabIdx];
  }
  if (Object.prototype.hasOwnProperty.call(v, '__corkAbIdx')) {
    return msg.transferredBuffers[v.__corkAbIdx];
  }
  if (Object.prototype.hasOwnProperty.call(v, '__corkPortIdx')) {
    return msg._restoredPorts[v.__corkPortIdx];
  }
  if (Object.prototype.hasOwnProperty.call(v, '__corkNetTransfer')) {
    return require('net')._adoptTransferred(v);
  }
  if (Object.prototype.hasOwnProperty.call(v, '__corkFileHandleTransfer')) {
    return require('fs')._adoptFileHandle(v);
  }
  if (Object.prototype.hasOwnProperty.call(v, '__corkView')) {
    const info = v.__corkView;
    const buf = restoreVal(info.buf, msg);
    const Ctor = globalThis[info.ctor];
    if (info.ctor === 'DataView') {
      return new Ctor(buf, info.byteOffset, info.byteLength);
    }
    return new Ctor(buf, info.byteOffset, info.length);
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = restoreVal(v[i], msg);
    return v;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null) {
    for (const k of Object.keys(v)) v[k] = restoreVal(v[k], msg);
  }
  return v;
}

function decodeMsgWithPorts(msg) {
  msg._restoredPorts = (msg.transferredPorts || []).map((id) => MessagePort._fromId(id));
  const val = decodeFromTransfer(msg.payload);
  return { data: restoreVal(val, msg), ports: Object.freeze(msg._restoredPorts.slice()) };
}

function decodeMsg(msg) {
  return decodeMsgWithPorts(msg).data;
}

class MessagePort extends EventEmitter {
  constructor(portId) {
    super();
    this._portId = typeof portId === 'number' ? portId : 0;
    this._closed = false;
    this._started = false;
    this._onmessage = null;
    this._onmessageerror = null;
    this._etListeners = new Map();
    if (this._portId > 0) {
      binding.attachPort(
        this._portId,
        (msg) => {
          if (this._closed) return;
          try {
            const { data, ports } = decodeMsgWithPorts(msg);
            if (typeof this._onmessage === 'function' ||
                (this._etListeners.get('message') && this._etListeners.get('message').length > 0)) {
              const { MessageEvent } = require('internal/event-target');
              const ev = new MessageEvent('message', { data, ports });
              this.dispatchEvent(ev);
            }
            this.emit('message', data);
          } catch (err) {
            if (typeof this._onmessageerror === 'function' ||
                (this._etListeners.get('messageerror') && this._etListeners.get('messageerror').length > 0)) {
              const { MessageEvent } = require('internal/event-target');
              this.dispatchEvent(new MessageEvent('messageerror', { data: err }));
            }
            this.emit('messageerror', err);
          }
        },
        () => {
          if (!this._closed) {
            this._closed = true;
            this.emit('close');
          }
        },
      );
    }
  }

  get [Symbol.toStringTag]() { return 'MessagePort'; }

  get onmessage() { return this._onmessage; }
  set onmessage(fn) {
    this._onmessage = typeof fn === 'function' ? fn : null;
    if (this._onmessage) {
      if (!this._started) this.start();
      this.ref();
    } else if (this.listenerCount('message') === 0 &&
               !(this._etListeners.get('message') && this._etListeners.get('message').length > 0)) {
      this.unref();
    }
  }

  get onmessageerror() { return this._onmessageerror; }
  set onmessageerror(fn) { this._onmessageerror = typeof fn === 'function' ? fn : null; }

  addEventListener(type, listener, opts) {
    type = `${type}`;
    if (typeof listener !== 'function' && (!listener || typeof listener.handleEvent !== 'function')) return;
    let list = this._etListeners.get(type);
    if (!list) { list = []; this._etListeners.set(type, list); }
    if (!list.some((e) => e.listener === listener)) {
      list.push({ listener, once: !!(opts && typeof opts === 'object' && opts.once) });
    }
    if (type === 'message') {
      if (!this._started) this.start();
      this.ref();
    }
  }

  removeEventListener(type, listener) {
    type = `${type}`;
    const list = this._etListeners.get(type);
    if (!list) return;
    const idx = list.findIndex((e) => e.listener === listener);
    if (idx !== -1) list.splice(idx, 1);
    if (type === 'message' && !this._onmessage && this.listenerCount('message') === 0 && list.length === 0) {
      this.unref();
    }
  }

  dispatchEvent(ev) {
    const type = ev && ev.type;
    if (!type) return true;
    if (type === 'message' && typeof this._onmessage === 'function') {
      this._onmessage.call(this, ev);
    } else if (type === 'messageerror' && typeof this._onmessageerror === 'function') {
      this._onmessageerror.call(this, ev);
    }
    const list = this._etListeners.get(type);
    if (list && list.length) {
      for (const entry of list.slice()) {
        if (entry.once) this.removeEventListener(type, entry.listener);
        if (typeof entry.listener === 'function') entry.listener.call(this, ev);
        else entry.listener.handleEvent(ev);
      }
    }
    return true;
  }

  on(ev, fn) {
    const res = super.on(ev, fn);
    if (ev === 'message') {
      if (!this._started) this.start();
      this.ref();
    }
    return res;
  }

  addListener(ev, fn) {
    return this.on(ev, fn);
  }

  off(ev, fn) {
    const res = super.off(ev, fn);
    if (ev === 'message' && this.listenerCount('message') === 0) {
      this.unref();
    }
    return res;
  }

  removeListener(ev, fn) {
    return this.off(ev, fn);
  }

  static _fromId(id) {
    return new MessagePort(id);
  }

  postMessage(value, transferList) {
    if (this._closed || this._portId <= 0) return;
    const { payload, tbufs, sbufs, tports } = encodeMsg(value, transferList);
    binding.postMessage(this._portId, payload, tbufs, sbufs, tports);
  }

  start() {
    if (this._closed || this._started || this._portId <= 0) return;
    this._started = true;
    binding.startPort(this._portId);
  }

  close(cb) {
    if (typeof cb === 'function') this.once('close', cb);
    if (this._closed) return;
    this._closed = true;
    if (this._portId > 0) binding.closePort(this._portId);
    process.nextTick(() => this.emit('close'));
  }

  ref() {
    if (this._portId > 0) binding.refPort(this._portId, true);
    return this;
  }

  unref() {
    if (this._portId > 0) binding.refPort(this._portId, false);
    return this;
  }
}

class MessageChannel {
  constructor() {
    const [id1, id2] = binding.createChannel();
    this.port1 = new MessagePort(id1);
    this.port2 = new MessagePort(id2);
  }
}

class BroadcastChannel extends EventEmitter {
  constructor(name) {
    super();
    if (arguments.length === 0) {
      throw new TypeError('The "name" argument is required');
    }
    name = `${name}`;
    this.name = name;
    this._closed = false;
    this._onmessage = null;
    this._onmessageerror = null;
    this._etListeners = new Map();
    let set = kChannels.get(name);
    if (!set) { set = new Set(); kChannels.set(name, set); }
    set.add(this);
  }

  get onmessage() { return this._onmessage; }
  set onmessage(fn) { this._onmessage = typeof fn === 'function' ? fn : null; }
  get onmessageerror() { return this._onmessageerror; }
  set onmessageerror(fn) { this._onmessageerror = typeof fn === 'function' ? fn : null; }

  addEventListener(type, listener, opts) {
    type = `${type}`;
    if (typeof listener !== 'function' && (!listener || typeof listener.handleEvent !== 'function')) return;
    let list = this._etListeners.get(type);
    if (!list) { list = []; this._etListeners.set(type, list); }
    if (!list.some((e) => e.listener === listener)) {
      list.push({ listener, once: !!(opts && typeof opts === 'object' && opts.once) });
    }
  }

  removeEventListener(type, listener) {
    const list = this._etListeners.get(`${type}`);
    if (!list) return;
    const idx = list.findIndex((e) => e.listener === listener);
    if (idx !== -1) list.splice(idx, 1);
  }

  dispatchEvent(ev) {
    const type = ev && ev.type;
    if (!type) return true;
    if (type === 'message' && typeof this._onmessage === 'function') {
      this._onmessage.call(this, ev);
    } else if (type === 'messageerror' && typeof this._onmessageerror === 'function') {
      this._onmessageerror.call(this, ev);
    }
    const list = this._etListeners.get(type);
    if (list && list.length) {
      for (const entry of list.slice()) {
        if (entry.once) this.removeEventListener(type, entry.listener);
        if (typeof entry.listener === 'function') entry.listener.call(this, ev);
        else entry.listener.handleEvent(ev);
      }
    }
    return true;
  }

  postMessage(value) {
    if (this._closed) return;
    const data = decodeFromTransfer(encodeForTransfer(value));
    const set = kChannels.get(this.name);
    if (!set) return;
    const { MessageEvent } = require('internal/event-target');
    for (const ch of Array.from(set)) {
      if (ch === this || ch._closed) continue;
      process.nextTick(() => {
        if (ch._closed) return;
        const ev = new MessageEvent('message', { data });
        ch.dispatchEvent(ev);
        ch.emit('message', ev);
      });
    }
  }

  close() {
    this._closed = true;
    const set = kChannels.get(this.name);
    if (set) set.delete(this);
    process.nextTick(() => this.emit('close'));
  }

  ref() {}
  unref() {}
}

class Worker extends EventEmitter {
  constructor(filename, options = {}) {
    super();
    const isEval = !!options.eval;
    let resolvedFile = '';
    let evalCode = '';
    if (isEval) {
      validateString(filename, 'filename');
      evalCode = filename;
      resolvedFile = '[worker eval]';
    } else if (filename && typeof filename === 'object' && filename.href) {
      resolvedFile = filename.pathname || String(filename);
    } else {
      validateString(filename, 'filename');
      resolvedFile = path.resolve(filename);
    }

    const opts = {
      filename: resolvedFile,
      eval: isEval,
      evalCode,
      stdout: !!options.stdout,
      stderr: !!options.stderr,
      envDataPayload: kEnvData.size > 0
        ? encodeForTransfer(Array.from(kEnvData.entries()))
        : '',
    };

    if (options.env && typeof options.env === 'object') {
      const envPairs = [];
      for (const [k, v] of Object.entries(options.env)) {
        if (v !== undefined) {
          envPairs.push(k, String(v));
        }
      }
      opts.envPairs = envPairs;
    }

    if (Array.isArray(options.execArgv)) {
      const ea = [];
      for (let i = 0; i < options.execArgv.length; i++) {
        validateString(options.execArgv[i], `options.execArgv[${i}]`);
        ea.push(options.execArgv[i]);
      }
      opts.execArgv = ea;
    }

    if (options.workerData !== undefined) {
      const enc = encodeMsg(options.workerData, options.transferList);
      opts.workerDataPayload = enc.payload;
      opts.workerDataTBufs = enc.tbufs;
      opts.workerDataSBufs = enc.sbufs;
      opts.workerDataTPorts = enc.tports;
    }

    this._exited = false;
    this._exitCode = null;
    this._exitResolvers = [];
    this.stdin = null;
    this.stdout = opts.stdout ? new Readable({ read() {} }) : null;
    this.stderr = opts.stderr ? new Readable({ read() {} }) : null;
    this.performance = globalThis.performance;

    const info = binding.spawnWorker(opts, (evType, arg) => {
      if (evType === 'online') {
        this.emit('online');
      } else if (evType === 'stdout') {
        if (this.stdout && arg) {
          this.stdout.push(Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength));
        }
      } else if (evType === 'stderr') {
        if (this.stderr && arg) {
          this.stderr.push(Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength));
        }
      } else if (evType === 'error') {
        const err = arg instanceof Error ? arg : new Error(String(arg));
        this.emit('error', err);
      } else if (evType === 'exit') {
        this._exited = true;
        this._exitCode = arg;
        if (this.stdout) this.stdout.push(null);
        if (this.stderr) this.stderr.push(null);
        if (this._port && !this._port._closed) {
          let pending;
          while ((pending = receiveMessageOnPort(this._port)) !== undefined) {
            this.emit('message', pending.message);
          }
          this._port.close();
        }
        for (const r of this._exitResolvers) r(arg);
        this._exitResolvers = [];
        this.emit('exit', arg);
      }
    });

    this.threadId = info.threadId;
    this._port = new MessagePort(info.parentPortId);
    this._port.on('message', (msg) => this.emit('message', msg));
    this._port.on('messageerror', (err) => this.emit('messageerror', err));
    this._port.unref();
  }

  postMessage(value, transferList) {
    if (this._exited || !this._port) return;
    this._port.postMessage(value, transferList);
  }

  terminate() {
    if (this._exited) return Promise.resolve(this._exitCode);
    return new Promise((resolve) => {
      this._exitResolvers.push(resolve);
      binding.terminateWorker(this.threadId);
    });
  }

  ref() {
    binding.refWorker(this.threadId, true);
    if (this._port) this._port.ref();
  }

  unref() {
    binding.refWorker(this.threadId, false);
    if (this._port) this._port.unref();
  }

  getHeapSnapshot() { return Promise.resolve(null); }
}

function getEnvironmentData(key) {
  return kEnvData.get(key);
}

function setEnvironmentData(key, value) {
  if (value === undefined) kEnvData.delete(key);
  else kEnvData.set(key, value);
}

function receiveMessageOnPort(port) {
  if (!port || port._portId <= 0) return undefined;
  const msg = binding.receiveMessageOnPort(port._portId);
  if (!msg) return undefined;
  return { message: decodeMsg(msg) };
}

const ctx = binding.getThreadContext();
const isMainThread = ctx.isMainThread;
const threadId = ctx.threadId;
const parentPort = ctx.parentPortId > 0 ? new MessagePort(ctx.parentPortId) : null;
if (parentPort) parentPort.unref();
const workerData = ctx.workerData ? decodeMsg(ctx.workerData) : null;
if (ctx.envDataPayload) {
  for (const [k, v] of decodeFromTransfer(ctx.envDataPayload)) {
    kEnvData.set(k, v);
  }
}

const kUncloneable = Symbol.for('cork.uncloneable');
const uncloneableObjects = new WeakSet();
function markAsUncloneable(object) {
  if (object !== null && (typeof object === 'object' || typeof object === 'function')) {
    uncloneableObjects.add(object);
    try {
      Object.defineProperty(object, kUncloneable, { value: true, enumerable: false, configurable: true });
    } catch {}
  }
}

module.exports = {
  markAsUncloneable,
  isMainThread,
  isInternalThread: false,
  threadId,
  parentPort,
  workerData,
  resourceLimits: {},
  SHARE_ENV: Symbol.for('nodejs.worker_threads.SHARE_ENV'),
  MessagePort,
  MessageChannel,
  BroadcastChannel,
  Worker,
  getEnvironmentData,
  setEnvironmentData,
  markAsUntransferable,
  isMarkedAsUntransferable,
  moveMessagePortToContext(port) { return port; },
  receiveMessageOnPort,
};
