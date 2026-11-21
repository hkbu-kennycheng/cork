'use strict';

// Cork net module — Node-compatible net.Server / net.Socket over libuv
// (internalBinding('net')). Sockets are Duplex streams; all libuv activity is
// delivered on the JS thread through _onNetEvent (see binding_net.cpp).

const { EventEmitter } = require('events');
const { Duplex } = require('stream');
const { Buffer } = require('buffer');
const { validateFunction, validateNumber } = require('internal/validators');

const net = internalBinding('net');

// ---------------------------------------------------------------------------
// Address validation (ported from Node's lib/net.js).
// ---------------------------------------------------------------------------

const v4Seg = '(?:[0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])';
const IPv4NoSegment = `(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)`;
const IPv4NoFormat = new RegExp(`^${IPv4NoSegment}$`, 'i');
const ipv6Block = '[0-9A-Fa-f]{1,4}';
const ipv6H16 = ipv6Block;
const ipv6LS32 = `${ipv6H16}:${ipv6H16}|${IPv4NoSegment}`;
const ipv6Compressed = `(:(${ipv6H16}(:${ipv6H16}){0,5}:)?${ipv6LS32})?::(:(${ipv6H16}(:${ipv6H16}){0,5}:)?${ipv6LS32})?`;
const IPv6NoZone = new RegExp(`^(?:${ipv6Compressed})$`, 'i');

function isIPv4(input) { return IPv4NoFormat.test(input); }
function isIPv6(input) { return IPv6NoZone.test(input); }
function isIP(input) {
  if (isIPv4(input)) return 4;
  if (isIPv6(input)) return 6;
  return 0;
}

// ---------------------------------------------------------------------------
// autoSelectFamily (API compatibility; Cork resolves IPv4 via getaddrinfo)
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
function getDefaultAutoSelectFamilyAttemptTimeout() { return autoSelectFamilyAttemptTimeout; }
function setAutoSelectFamily(value) { autoSelectFamily = !!value; }
function getDefaultAutoSelectFamily() { return autoSelectFamily; }
function setFamilyAddressStrategy(value) {
  if (value !== 'ipv4first' && value !== 'ipv6first' && value !== 'verbatim') {
    throw new TypeError(`Invalid value: ${value}`);
  }
  defaultFamily = value === 'ipv6first' ? 6 : 0;
}
function getDefaultFamilyAddressStrategy() { return 'ipv4first'; }

// ---------------------------------------------------------------------------
// Socket
// ---------------------------------------------------------------------------

const kNew = 0, KOPEN = 1, KCONNECTING = 2, KCLOSING = 3;

class Socket extends Duplex {
  constructor(options = {}) {
    super(options);
    this._handleId = null;
    this.connecting = false;
    this._connecting = false;
    this.server = null;
    this.allowHalfOpen = false;
    this._encoding = null;
    this._writes = new Map();
    this._nextWriteToken = 1;
    this._socketKind = 'tcp'; // 'tcp' | 'pipe'
    this.bytesRead = 0;
    this.bytesWritten = 0;
    this._timeout = null;
    this._timer = null;
    this._handle = null;
    this._closeCb = null;
    this._connectingState = kNew;
    this._hadError = false;
    this._handle = null;
    // Ref state, applied when a handle exists. Node tracks this on the
    // StreamBase wrapper, so socket.unref() BEFORE connect()/listen() takes
    // effect once the handle is created; without this, an unref'd-then-
    // listened server keeps the event loop alive forever (test-net-socket-
    // end-callback and the whole unref-before-listen timeout class).
    this._refed = true;
    this.autoSelectFamily = true;
    this.setEncoding2 = (enc) => { this._encoding = enc; return this; };
  }

  _newHandle(kind) {
    this._handleId = net.createTcp(kind === 'pipe' ? 1 : 0);
    this._socketKind = kind;
    net.setJSObject(this._handleId, this);
    this._handle = this._handleId;
    if (!this._refed) net.unref(this._handleId);
  }

  // ------------------------------------------------------------------ stream
  _read() {
    if (this._handleId === null) return;
    if (this.connecting) { this._pendingRead = true; return; }
    if (!this._reading) { this._reading = true; net.readStart(this._handleId); }
  }

  _write(chunk, encoding, callback) {
    if (this._handleId === null) {
      callback(new ERR_STREAM_DESTROYED2());
      return;
    }
    if (this.connecting) {
      if (!this._pendingWrites) this._pendingWrites = [];
      this._pendingWrites.push({ chunk, encoding, callback });
      return;
    }
    const token = net.write(this._handleId, chunk);
    if (token < 0) { callback(new Error('write failed')); return; }
    this._writes.set(token, callback);
    this.bytesWritten += chunk.length;
  }

  _final(callback) {
    if (this._handleId === null) { callback(); return; }
    this._finalCb = callback;
    net.shutdownWrite(this._handleId);
  }

  _destroy(err, callback) {
    if (this._handleId === null) { callback(err); return; }
    this._closeCb = callback;
    net.close(this._handleId);
    // 'close' is emitted by the binding's uv_close callback (event type 2).
  }

  // --------------------------------------------------------- binding events
  // type: 0 data, 1 connect, 2 close, 3 EOF, 4 error, 5 connection, 6 write, 7 shutdown
  _onNetEvent(type, data, code, extra) {
    if (type === 0) {
      if (data) {
        this.bytesRead += data.length;
        this.push(this._encoding ? Buffer.from(data).toString(this._encoding) : Buffer.from(data));
      }
    } else if (type === 1) {
      this.connecting = false;
      this._connecting = false;
      this._connectingState = KOPEN;
      this._refreshRemoteName();
      if ((this._pendingRead || this._readableState.flowing) && !this._reading && this._handleId !== null) {
        this._pendingRead = false;
        this._reading = true;
        net.readStart(this._handleId);
      }
      if (this._pendingWrites && this._pendingWrites.length > 0) {
        const pw = this._pendingWrites;
        this._pendingWrites = [];
        for (const w of pw) this._write(w.chunk, w.encoding, w.callback);
      }
      this.emit('connect');
      this.emit('ready');
      if (this._connectCb) { const cb = this._connectCb; this._connectCb = null; cb(); }
    } else if (type === 2) {
      this._handleId = null;
      this._handle = null;
      if (this._closeCb) { const cb = this._closeCb; this._closeCb = null; cb(null); }
    } else if (type === 3) {
      this.push(null);
      if (!this.allowHalfOpen && !this.destroyed) this.end();
    } else if (type === 4) {
      this._hadError = true;
      const err = new Error(net.strError(code) + ': ' + net.errName(code));
      err.code = net.errName(code);
      err.errno = code;
      err.syscall = 'socket';
      if (this.listenerCount('error') > 0) this.emit('error', err);
      this.destroy(err);
    } else if (type === 6) {
      const cb = this._writes.get(extra);
      if (cb) {
        this._writes.delete(extra);
        if (code < 0) cb(errFor(code, 'write'));
        else cb();
      }
    } else if (type === 7) {
      if (this._finalCb) { const cb = this._finalCb; this._finalCb = null; cb(); }
    }
  }

  _refreshRemoteName() {
    const peer = net.getPeerName(this._handleId);
    if (peer) {
      this.remoteAddress = peer.address;
      this.remoteFamily = 'IPv' + peer.family;
      this.remotePort = peer.port;
    }
    const local = net.getSockName(this._handleId);
    if (local) {
      this.localAddress = local.address;
      this.localFamily = 'IPv' + local.family;
      this.localPort = local.port;
    }
  }

  // ------------------------------------------------------------------- API

  connect(...args) {
    const { port, host, path, cb } = parseConnectArgs(args);
    if (typeof cb === 'function') this._connectCb = cb;
    if (this._handleId === null) this._newHandle(path ? 'pipe' : 'tcp');
    this.connecting = true;
    this._connecting = true;
    this._connectingState = KCONNECTING;
    this.setNoDelay(true);
    if (path) {
      net.connectPipe(this._handleId, path);
    } else {
      net.connect(this._handleId, host ?? '127.0.0.1', port);
    }
    return this;
  }

  address() {
    if (this._handleId === null) return null;
    const name = net.getSockName(this._handleId);
    return name;
  }

  setEncoding(encoding) {
    this._encoding = encoding ?? null;
    return this;
  }

  setNoDelay(nodelay = true) {
    if (this._handleId !== null) net.setNoDelay(this._handleId, !!nodelay);
    return this;
  }

  setKeepAlive(enable = true, initialDelay = 0) {
    if (this._handleId !== null) net.setKeepAlive(this._handleId, !!enable, initialDelay);
    return this;
  }

  setTimeout(msecs, callback) {
    if (typeof callback === 'function') this.once('timeout', callback);
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._timeout = msecs;
    if (msecs > 0) {
      this._timer = setTimeout(() => {
        this._timer = null;
        this.emit('timeout');
      }, msecs);
      this._timer.unref();
    }
    return this;
  }

  ref() {
    this._refed = true;
    if (this._handleId !== null) net.ref(this._handleId);
    return this;
  }
  unref() {
    this._refed = false;
    if (this._handleId !== null) net.unref(this._handleId);
    return this;
  }

  end(chunk, encoding, callback) {
    return Duplex.prototype.end.call(this, chunk, encoding, callback);
  }

  _unrefTimer() {}

  get bufferSize() { return this._writableState ? this._writableState.length : 0; }
}

class ERR_STREAM_DESTROYED2 extends Error {
  constructor() { super('Cannot call write after a stream was destroyed'); this.code = 'ERR_STREAM_DESTROYED'; }
}

function errFor(code, syscall) {
  const err = new Error(net.strError(code) + ': ' + net.errName(code));
  err.code = net.errName(code);
  err.errno = code;
  err.syscall = syscall;
  return err;
}

function parseConnectArgs(args) {
  let port, host, path, cb;
  if (typeof args[args.length - 1] === 'function') cb = args.pop();
  const first = args[0];
  if (typeof first === 'number') {
    port = first;
    host = typeof args[1] === 'string' ? args[1] : '127.0.0.1';
  } else if (typeof first === 'string') {
    if (first.includes('/') || first.startsWith('\\\\.\\pipe\\')) {
      path = first;
    } else if (typeof args[1] === 'number') {
      host = first; port = args[1];
    } else {
      host = first;
    }
  } else if (first && typeof first === 'object') {
    port = first.port;
    host = first.host ?? '127.0.0.1';
    path = first.path;
    if (first.family === 6) host = first.host ?? '::1';
  }
  if (port !== undefined) validateNumber(port, 'options.port', 0, 65535);
  return { port, host, path, cb };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

class Server extends EventEmitter {
  constructor(options, connectionListener) {
    super();
    if (typeof options === 'function') { connectionListener = options; options = {}; }
    options = options || {};
    this._handleId = null;
    this._connectionListener = connectionListener;
    if (connectionListener) this.on('connection', connectionListener);
    this._connections = 0;
    this._handle = null;
    this.listening = false;
    this.maxConnections = Infinity;
    this.allowHalfOpen = !!options.allowHalfOpen;
    this.pauseOnConnect = !!options.pauseOnConnect;
    this._closeCallbacks = [];
    this._refed = true;  // see Socket._refed: unref() before listen() must apply to the handle once created
    this._type = options.path !== undefined ? 'pipe' : (options.type === 'udp' ? 'udp' : 'tcp');
  }

  _newHandle() {
    this._handleId = net.createTcp(this._type === 'pipe' ? 1 : 0);
    this._handle = this._handleId;
    net.setJSObject(this._handleId, this);
    if (!this._refed) net.unref(this._handleId);
  }

  _onNetEvent(type, data, code, extra) {
    if (type === 5) {
      const client = new Socket({ allowHalfOpen: this.allowHalfOpen });
      client._handleId = extra;
      client._socketKind = this._type === 'pipe' ? 'pipe' : 'tcp';
      client.server = this;
      net.setJSObject(extra, client);
      this._connections++;
      client.on('close', () => { this._connections--; });
      this.emit('connection', client);
      this.emit('secureConnection', client);
    } else if (type === 4) {
      this.emit('error', errFor(code, 'accept'));
    } else if (type === 2) {
      this._handleId = null;
      this._handle = null;
      this.listening = false;
      const cbs = this._closeCallbacks;
      this._closeCallbacks = [];
      this.emit('close');
      for (const cb of cbs) cb();
    }
  }

  listen(...args) {
    const { port, host, path, cb } = parseListenArgs(args);
    if (this._handleId === null) this._newHandle();
    if (cb) this._closeCallbacks.push(cb);
    // Node defers the bind/listen to the next tick and reports bind failures
    // (EADDRINUSE, EACCES, EADDRNOTAVAIL, ...) asynchronously via the 'error'
    // event — never via a synchronous throw out of listen(). A synchronous
    // throw escapes into the calling stack and, from inside a 'listening'
    // callback, becomes an uncaught exception.
    process.nextTick(() => {
      let err = null;
      try {
        if (path) {
          net.bind(this._handleId, path, 0);
        } else {
          net.bind(this._handleId, host ?? '0.0.0.0', port ?? 0);
        }
        const rc = net.listen(this._handleId, 511);
        if (rc < 0) err = errFor(rc, 'listen');
      } catch (e) {
        err = e;
      }
      if (err) {
        // Node emits the listen error async; the listening callback never runs.
        // The server transitions to a closed state.
        this.listening = false;
        this._handleId = null;
        this._handle = null;
        this.emit('error', err);
        return;
      }
      this.listening = true;
      this.emit('listening');
      if (cb) {
        const idx = this._closeCallbacks.indexOf(cb);
        if (idx >= 0) this._closeCallbacks.splice(idx, 1);
        // Node invokes the listen callback with `this` bound to the server.
        cb.call(this);
      }
    });
    return this;
  }

  address() {
    if (this._handleId === null) return null;
    return net.getSockName(this._handleId);
  }

  close(cb) {
    if (cb) this._closeCallbacks.push(cb);
    if (this._handleId !== null) net.close(this._handleId);
    else process.nextTick(() => this.emit('close'));
    return this;
  }

  getConnections(cb) {
    process.nextTick(cb, null, this._connections);
    return this;
  }

  ref() {
    this._refed = true;
    if (this._handleId !== null) net.ref(this._handleId);
    return this;
  }
  unref() {
    this._refed = false;
    if (this._handleId !== null) net.unref(this._handleId);
    return this;
  }
}

function parseListenArgs(args) {
  let port, host, path, cb;
  if (typeof args[args.length - 1] === 'function') cb = args.pop();
  const first = args[0];
  if (typeof first === 'number') {
    port = first;
    host = typeof args[1] === 'string' ? args[1] : undefined;
  } else if (typeof first === 'string' && !first.includes(':')) {
    // listen(path) — unix socket
    if (first.includes('/') || first.includes('\\')) { path = first; }
    else if (typeof args[1] === 'number') { host = first; port = args[1]; }
  } else if (typeof first === 'string' && first.includes('/')) {
    path = first;
  } else if (first && typeof first === 'object') {
    port = first.port;
    host = first.host;
    path = first.path;
  }
  return { port, host, path, cb };
}

// ---------------------------------------------------------------------------
// Module API
// ---------------------------------------------------------------------------

function createServer(options, connectionListener) {
  return new Server(options, connectionListener);
}

function connect(...args) {
  const socket = new Socket();
  return socket.connect(...args);
}
const createConnection = connect;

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
  // Internal helpers (used by tls.js / tests).
  _internal: { net },
  kNew, KOPEN, KCONNECTING, KCLOSING,
};
