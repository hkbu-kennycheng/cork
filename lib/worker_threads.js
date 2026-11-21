'use strict';

// Cork worker_threads — Tier 3 bootstrap. Cork is single-threaded (no
// per-worker JSC VM yet), so this module exposes the main-thread constants and
// EventEmitter-based MessagePort/MessageChannel that work within one thread.
// `new Worker(...)` is accepted for API shape but never runs user code.

const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { validateString } = require('internal/validators');

const isMainThread = true;
const isInternalThread = false;
const threadId = 0;
const resourceLimits = Object.freeze({});
const SHARE_ENV = Symbol('nodejs.worker_threads.SHARE_ENV');

const kEnvironmentData = new Map();

function getEnvironmentData(key) {
  return kEnvironmentData.get(key);
}
function setEnvironmentData(key, value) {
  if (value === undefined) kEnvironmentData.delete(key);
  else kEnvironmentData.set(key, value);
}

// ---------------------------------------------------------------------------
// MessagePort / MessageChannel
// ---------------------------------------------------------------------------

let nextPortId = 1;

class MessagePort extends EventEmitter {
  constructor() {
    super();
    this._refed = true;
    this._started = false;
    this._closed = false;
    this._peer = null;
    this._messages = [];
  }

  postMessage(value, transferList) {
    const data = structuredCloneSafe(value);
    if (this._peer && !this._peer._closed) {
      this._peer._deliver(data);
    }
    return undefined;
  }

  _deliver(data) {
    this._messages.push(data);
    if (this._started) this._flush();
  }

  _flush() {
    const queue = this._messages;
    this._messages = [];
    for (const item of queue) {
      if (this._closed) break;
      this.emit('message', item);
    }
  }

  start() {
    if (this._started) return;
    this._started = true;
    process.nextTick(() => this._flush());
  }

  close() {
    this._closed = true;
    process.nextTick(() => this.emit('close'));
  }

  ref() { this._refed = true; }
  unref() { this._refed = false; }
  hasRef() { return this._refed; }
  [Symbol.dispose]() { this.close(); }

  onmessage() { return this._onmessage; }
  set onmessage(fn) {
    this._onmessage = fn;
    if (typeof fn === 'function') {
      this.on('message', fn);
      this.start();
    }
  }

  addEventListener(type, listener) {
    if (type === 'message') this.start();
    this.on(type, listener);
  }
  removeEventListener(type, listener) { this.off(type, listener); }
}

function structuredCloneSafe(value) {
  // Prefer the global structuredClone when available; otherwise pass the
  // value through (single-threaded, so reference sharing is harmless).
  if (typeof globalThis.structuredClone === 'function') {
    try { return globalThis.structuredClone(value); } catch { /* fallthrough */ }
  }
  return value;
}

class MessageChannel {
  constructor() {
    this.port1 = new MessagePort();
    this.port2 = new MessagePort();
    this.port1._peer = this.port2;
    this.port2._peer = this.port1;
  }
}

// ---------------------------------------------------------------------------
// BroadcastChannel
// ---------------------------------------------------------------------------

const kChannels = new Map();

class BroadcastChannel extends EventEmitter {
  constructor(name) {
    super();
    validateString(name, 'name');
    this.name = name;
    this._closed = false;
    let set = kChannels.get(name);
    if (!set) { set = new Set(); kChannels.set(name, set); }
    set.add(this);
  }

  postMessage(value) {
    if (this._closed) return;
    const data = structuredCloneSafe(value);
    const set = kChannels.get(this.name);
    if (!set) return;
    for (const ch of set) {
      if (ch === this || ch._closed) continue;
      process.nextTick(() => {
        if (!ch._closed) ch.emit('message', { data });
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

// ---------------------------------------------------------------------------
// Worker (inert)
// ---------------------------------------------------------------------------

class Worker extends EventEmitter {
  constructor(filename, options = {}) {
    super();
    validateString(filename, 'filename');
    this.filename = filename;
    this.options = options;
    this.threadId = -1;
    this.stdin = null;
    this.stdout = new Readable({ read() { this.push(null); } });
    this.stderr = new Readable({ read() { this.push(null); } });
    this.performance = globalThis.performance;
    process.nextTick(() => {
      const err = new Error('Worker threads are not supported by Cork yet');
      err.code = 'ERR_WORKER_NOT_RUNNING';
      err.name = 'Error [ERR_WORKER_NOT_RUNNING]';
      this.emit('error', err);
      this.emit('exit', 1);
    });
  }

  postMessage() {}
  terminate() { return Promise.resolve(0); }
  ref() {}
  unref() {}
  getHeapSnapshot() { return Promise.resolve(null); }
}

module.exports = {
  isMainThread,
  isInternalThread,
  threadId,
  parentPort: null,
  workerData: null,
  resourceLimits,
  SHARE_ENV,
  MessagePort,
  MessageChannel,
  BroadcastChannel,
  Worker,
  getEnvironmentData,
  setEnvironmentData,
  markAsUntransferable() {},
  isMarkedAsUntransferable() { return false; },
  moveMessagePortToContext(port) { return port; },
  receiveMessageOnPort(port) {
    if (port._messages && port._messages.length > 0) {
      return { message: port._messages.shift() };
    }
    return undefined;
  },
  setEnvironmentData2: setEnvironmentData,
};
