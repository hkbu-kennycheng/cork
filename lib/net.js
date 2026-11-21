'use strict';

// Cork net module — Tier 3 bootstrap. Implements the API surface that
// Node's test/common/index.js and common.js touch: the address validators
// (pure JS, ported from Node's net.js), the auto-select-family timeout
// getters/setters, and EventEmitter-based Socket/Server classes that are
// inert stubs (no sockets are bound — networking lands in Wave 4).

const { EventEmitter } = require('events');

// ---------------------------------------------------------------------------
// Address validation (port of net.isIPv4/isIPv6/isIP from Node's lib/net.js)
// ---------------------------------------------------------------------------

const v4Seg = '(?:[0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])';
const IPv4SegmentFormat = `v?4\\(\\d+\\)|${v4Seg}`;
const IPv4NoSegment = `(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)`;
const IPv4NoFormat = new RegExp(`^${IPv4NoSegment}$`, 'i');

const ipv6Block = '[0-9A-Fa-f]{1,4}';
const ipv6H16 = ipv6Block;
const ipv6LS32 = `${ipv6H16}:${ipv6H16}|${IPv4NoSegment}`;
const ipv6Full = `${ipv6H16}(:${ipv6H16}){7}:${ipv6LS32}`;
const ipv6Compressed = `(:(${ipv6H16}(:${ipv6H16}){0,5}:)?${ipv6LS32})?::(:(${ipv6H16}(:${ipv6H16}){0,5}:)?${ipv6LS32})?`;
const ipv6Zone = '%[0-9A-Za-z-]+';
const ipv6 = `(?:${ipv6Compressed})`;
const IPv6NoZone = new RegExp(`^${ipv6}$`, 'i');

function isIPv4(input) {
  return IPv4NoFormat.test(input);
}
function isIPv6(input) {
  return IPv6NoZone.test(input);
}
function isIP(input) {
  if (isIPv4(input)) return 4;
  if (isIPv6(input)) return 6;
  return 0;
}

// ---------------------------------------------------------------------------
// autoSelectFamily
// ---------------------------------------------------------------------------

let defaultFamily = 0;
let autoSelectFamily = true;
let autoSelectFamilyAttemptTimeout = 10;

function setDefaultAutoSelectFamilyAttemptTimeout(value) {
  if (typeof value !== 'number' || value < 1) {
    throw new TypeError('The value of "value" is out of range. It must be a number >= 1.');
  }
  autoSelectFamilyAttemptTimeout = value;
}
function getDefaultAutoSelectFamilyAttemptTimeout() {
  return autoSelectFamilyAttemptTimeout;
}
function setAutoSelectFamily(value) { autoSelectFamily = !!value; }
function getDefaultAutoSelectFamily() { return autoSelectFamily; }
function setFamilyAddressStrategy(value) {
  if (value !== 'ipv4first' && value !== 'ipv6first' && value !== 'verbatim') {
    throw new TypeError(`Invalid value: ${value}`);
  }
  // Accepted for API compatibility; selection strategy is inert in the
  // bootstrap implementation (no name resolution is performed).
  defaultFamily = value === 'ipv6first' ? 6 : 0;
}
function getDefaultFamilyAddressStrategy() { return 'ipv4first'; }

// ---------------------------------------------------------------------------
// Socket / Server stubs
// ---------------------------------------------------------------------------

class Socket extends EventEmitter {
  constructor(options = {}) {
    super();
    this.readable = true;
    this.writable = true;
    this.connecting = false;
    this.localAddress = null;
    this.localPort = 0;
    this.remoteAddress = null;
    this.remotePort = 0;
    this.bufferSize = 0;
    this._handle = null;
  }

  address() { return null; }
  setEncoding() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  ref() { return this; }
  unref() { return this; }
  setNoDelay2() { return this; }
  resetAndDestroy() { return this; }

  connect(...args) {
    // Callback-only connect: emit 'connect' on next tick like Node.
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    process.nextTick(() => {
      this.connecting = false;
      this.emit('connect');
      if (cb) cb();
    });
    return this;
  }

  write() { return true; }
  end() { this.endEmitted = true; return this; }
  destroy() {
    if (!this.destroyed) {
      this.destroyed = true;
      process.nextTick(() => this.emit('close'));
    }
    return this;
  }

  read() { return null; }
  setEncoding2() { return this; }
  setTimeout(timeout, callback) {
    if (typeof callback === 'function') this.once('timeout', callback);
    return this;
  }
  ref2() { return this; }
}

class Server extends EventEmitter {
  constructor(options, connectionListener) {
    super();
    if (typeof options === 'function') {
      connectionListener = options;
      options = {};
    }
    if (connectionListener) this.on('connection', connectionListener);
    this._connections = 0;
    this._handle = null;
    this._connecting = false;
    this.listening = false;
    this.maxConnections = Infinity;
  }

  listen(...args) {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    process.nextTick(() => {
      this.listening = true;
      this.emit('listening');
      if (cb) cb();
    });
    return this;
  }

  address() { return null; }
  close(cb) {
    process.nextTick(() => {
      this.listening = false;
      this.emit('close');
      if (cb) cb();
    });
    return this;
  }

  address2() { return null; }
  ref() { return this; }
  unref() { return this; }
  getConnections(cb) {
    if (typeof cb === 'function') process.nextTick(cb, null, 0);
    return this;
  }
  ref2() { return this; }
  unref2() { return this; }
}

function createServer(options, connectionListener) {
  return new Server(options, connectionListener);
}

function connect(...args) {
  const socket = new Socket();
  return socket.connect(...args);
}
const createConnection = connect;

function isIPWithLocal(ip) { return isIP(ip); }

module.exports = {
  isIP,
  isIPv4,
  isIPv6,
  Socket,
  Server,
  createServer,
  connect,
  createConnection,
  setDefaultAutoSelectFamilyAttemptTimeout,
  getDefaultAutoSelectFamilyAttemptTimeout,
  setAutoSelectFamily,
  getDefaultAutoSelectFamily,
  setFamilyAddressStrategy,
  getDefaultFamilyAddressStrategy,
  isIPWithLocal,
  // Socket constants.
  isIPv4Segment: (s) => IPv4NoFormat.test(s),
  isIPv6Segment: (s) => IPv6NoZone.test(s),
  // Internal: the default address strategy used by Socket.
  kDefaultFamily: () => defaultFamily,
};
