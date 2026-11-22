'use strict';

// Cork net module — Node-compatible net.Server / net.Socket over libuv
// (internalBinding('net')). Sockets are Duplex streams; all libuv activity is
// delivered on the JS thread through _onNetEvent (see binding_net.cpp).

const { EventEmitter } = require('events');
const { Duplex } = require('stream');
const { Buffer } = require('buffer');
const {
  validateFunction, validateNumber, validateString, validateBoolean,
} = require('internal/validators');
const { codes } = require('internal/errors');

const net = internalBinding('net');

// ---------------------------------------------------------------------------
// Error helpers (Node-compatible codes/messages).
// ---------------------------------------------------------------------------

function errWithCode(Ctor, code, message, props) {
  const err = new Ctor(message);
  err.code = code;
  if (props) Object.assign(err, props);
  return err;
}

class ERR_SOCKET_BAD_PORT extends RangeError {
  constructor(name, value, allowZero) {
    super(`${name} should be >= 0 and < 65536. Received type ${typeof value} (${value}).`);
    this.code = 'ERR_SOCKET_BAD_PORT';
  }
}

class ERR_MISSING_ARGS_NET extends TypeError {
  constructor() {
    super('The "options" or "port" or "path" argument must be specified');
    this.code = 'ERR_MISSING_ARGS';
  }
}

function validatePort(value, name = 'Port', allowZero = true) {
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && value.trim().length === 0) ||
      +value !== (+value >>> 0) ||
      value > 0xFFFF ||
      (value === 0 && !allowZero)) {
    throw new ERR_SOCKET_BAD_PORT(name, value, allowZero);
  }
  return value | 0;
}

// Node's getTimerDuration(msecs, name) semantics.
function getTimerDuration(msecs, name) {
  if (typeof msecs !== 'number') {
    throw new codes.ERR_INVALID_ARG_TYPE(name, 'number', msecs);
  }
  if (!Number.isFinite(msecs) || msecs < 0) {
    throw new codes.ERR_OUT_OF_RANGE(name, 'a non-negative finite number', msecs);
  }
  return msecs;
}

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
  if (typeof input !== 'string') return 0;
  if (isIPv4(input)) return 4;
  if (isIPv6(input)) return 6;
  return 0;
}

// ---------------------------------------------------------------------------
// Address parsing for BlockList (IPv4 -> uint32, IPv6 -> BigInt 128-bit).
// ---------------------------------------------------------------------------

function parseIPv4ToU32(addr) {
  const parts = addr.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

function parseIPv6ToBig(addr) {
  if (typeof addr !== 'string') return null;
  let text = addr;
  const zIdx = text.indexOf('::');
  let head, tail;
  if (zIdx >= 0) {
    head = text.slice(0, zIdx).split(':').filter((s) => s !== '');
    tail = text.slice(zIdx + 2).split(':').filter((s) => s !== '');
    if (text.indexOf('::', zIdx + 1) >= 0) return null;
  } else {
    head = text.split(':');
    tail = [];
  }
  const groups = [];
  for (const g of head.concat(tail)) {
    if (g.includes('.')) {
      const v4 = parseIPv4ToU32(g);
      if (v4 === null) return null;
      groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
  }
  const total = head.length === 0 && tail.length === 0 ? 8 : groups.length;
  if (zIdx >= 0) {
    const fill = 8 - groups.length;
    if (fill < 0) return null;
    const headCount = head.filter((s) => s !== '').length;
    const before = headCount;
    const padded = groups.slice(0, before)
      .concat(new Array(fill).fill(0))
      .concat(groups.slice(before));
    groups.length = 0;
    groups.push(...padded);
  }
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) n = (n << 16n) | BigInt(g);
  return n;
}

function normalizeIPv6(n) {
  // RFC 5952 canonical form (lowercase, longest-zero-run compression).
  const groups = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((n >> BigInt(i * 16)) & 0xffffn));
  let bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart < 0) curStart = i;
      curLen++;
      if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
    } else { curStart = -1; curLen = 0; }
  }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(':');
  }
  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
  const tail = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
  return `${head}::${tail}`;
}

function normalizeIPv4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

// ---------------------------------------------------------------------------
// autoSelectFamily (API compatibility; Cork resolves via getaddrinfo)
// ---------------------------------------------------------------------------

let defaultFamily = 0;
let autoSelectFamily = true;
let autoSelectFamilyAttemptTimeout = 10;

function setDefaultAutoSelectFamilyAttemptTimeout(value) {
  validateNumber(value, 'value');
  if (value < 1) {
    throw new codes.ERR_OUT_OF_RANGE('value', '>= 1', value);
  }
  autoSelectFamilyAttemptTimeout = value;
}
function getDefaultAutoSelectFamilyAttemptTimeout() { return autoSelectFamilyAttemptTimeout; }
function setAutoSelectFamily(value) { autoSelectFamily = !!value; }
function getDefaultAutoSelectFamily() { return autoSelectFamily; }
function setFamilyAddressStrategy(value) {
  if (value !== 'ipv4first' && value !== 'ipv6first' && value !== 'verbatim') {
    throw new codes.ERR_INVALID_ARG_VALUE('value', value, "must be one of 'ipv4first', 'ipv6first' or 'verbatim'");
  }
  defaultFamily = value === 'ipv6first' ? 6 : 0;
}
function getDefaultFamilyAddressStrategy() { return 'ipv4first'; }

// ---------------------------------------------------------------------------
// BlockList (JS implementation of Node's net.BlockList).
// ---------------------------------------------------------------------------

class BlockList {
  constructor() {
    this._addresses = new Map(); // family -> Set(normalized string)
    this._ranges = [];            // { family, start, end } (bigint/u32)
    this._subnets = [];           // { family, network, prefix }
  }

  static isBlockList(value) {
    return value instanceof BlockList;
  }

  _family(family) {
    validateString(family, 'family');
    if (family !== 'ipv4' && family !== 'ipv6') {
      throw new codes.ERR_INVALID_ARG_VALUE('family', family, "must be 'ipv4' or 'ipv6'");
    }
    return family;
  }

  _parse(address, family) {
    const fam = this._family(family);
    validateString(address, 'address');
    if (address.includes('\0')) {
      throw new codes.ERR_INVALID_ARG_VALUE('address', address, 'must be a string without null bytes');
    }
    const isV4 = isIPv4(address);
    const isV6 = isIPv6(address);
    if (fam === 'ipv4') {
      if (!isV4) {
        throw new codes.ERR_INVALID_ARG_VALUE('address', address, 'must be a valid IPv4 address');
      }
      return { fam: 4, n: BigInt(parseIPv4ToU32(address)) };
    }
    if (!isV6) {
      throw new codes.ERR_INVALID_ARG_VALUE('address', address, 'must be a valid IPv6 address');
    }
    return { fam: 6, n: parseIPv6ToBig(address) };
  }

  addAddress(address, family = 'ipv4') {
    const { fam, n } = this._parse(address, family);
    const key = fam === 4 ? String(n) : n.toString(36);
    const famKey = `ipv${fam}`;
    let set = this._addresses.get(famKey);
    if (!set) { set = new Set(); this._addresses.set(famKey, set); }
    set.add(key);
  }

  addRange(start, end, family = 'ipv4') {
    const a = this._parse(start, family);
    const b = this._parse(end, family);
    if (a.n > b.n) {
      throw new codes.ERR_INVALID_ARG_VALUE('start', start, 'must come before end');
    }
    this._ranges.push({ fam: a.fam, start: a.n, end: b.n });
  }

  addSubnet(network, prefix, family = 'ipv4') {
    const a = this._parse(network, family);
    const max = a.fam === 4 ? 32 : 128;
    if (typeof prefix !== 'number' || !Number.isInteger(prefix) ||
        prefix < 0 || prefix > max) {
      throw new codes.ERR_OUT_OF_RANGE('prefix', `>= 0 and <= ${max}`, prefix);
    }
    this._subnets.push({
      fam: a.fam,
      network: a.n >> BigInt(max - prefix),
      prefix,
      max,
    });
  }

  check(address, family = 'ipv4') {
    let parsed;
    try {
      parsed = this._parse(address, family);
    } catch {
      return false;
    }
    const famKey = `ipv${parsed.fam}`;
    const key = parsed.fam === 4 ? String(parsed.n) : parsed.n.toString(36);
    const set = this._addresses.get(famKey);
    if (set && set.has(key)) return true;
    for (const r of this._ranges) {
      if (r.fam === parsed.fam && parsed.n >= r.start && parsed.n <= r.end) return true;
    }
    for (const s of this._subnets) {
      if (s.fam !== parsed.fam) continue;
      if ((parsed.n >> BigInt(s.max - s.prefix)) === s.network) return true;
    }
    return false;
  }

  get rules() {
    const out = [];
    for (const [famKey, set] of this._addresses) {
      for (const key of set) {
        const addr = famKey === 'ipv4' ? normalizeIPv4(Number(key)) : normalizeIPv6(BigInt(key));
        out.push(`Address: ${famKey === 'ipv4' ? 'IPv4' : 'IPv6'} ${addr}`);
      }
    }
    for (const r of this._ranges) {
      const f = r.fam === 4 ? 'IPv4' : 'IPv6';
      const s = r.fam === 4 ? normalizeIPv4(r.start) : normalizeIPv6(r.start);
      const e = r.fam === 4 ? normalizeIPv4(r.end) : normalizeIPv6(r.end);
      out.push(`Range: ${f} ${s}-${e}`);
    }
    for (const s of this._subnets) {
      const f = s.fam === 4 ? 'IPv4' : 'IPv6';
      const bits = BigInt(s.max - s.prefix);
      const base = s.network << bits;
      const addr = s.fam === 4 ? normalizeIPv4(Number(base)) : normalizeIPv6(base);
      out.push(`Subnet: ${f} ${addr}/${s.prefix}`);
    }
    return out;
  }

  toJSON() { return this.rules; }

  fromJSON(data) {
    if (Array.isArray(data)) {
      for (const n of data) {
        if (typeof n !== 'string') {
          throw new codes.ERR_INVALID_ARG_TYPE('data', ['string', 'string[]'], data);
        }
      }
    } else if (typeof data === 'string') {
      let parsed;
      try { parsed = JSON.parse(data); } catch { parsed = null; }
      if (!Array.isArray(parsed)) {
        throw new codes.ERR_INVALID_ARG_TYPE('data', ['string', 'string[]'], data);
      }
      for (const n of parsed) {
        if (typeof n !== 'string') {
          throw new codes.ERR_INVALID_ARG_TYPE('data', ['string', 'string[]'], data);
        }
      }
      data = parsed;
    } else {
      throw new codes.ERR_INVALID_ARG_TYPE('data', ['string', 'string[]'], data);
    }
    for (const item of data) {
      if (typeof item !== 'string') continue;
      let m;
      if (item.includes('IPv4')) {
        if ((m = item.match(/Subnet: IPv4 (\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})/))) {
          this.addSubnet(m[1], Number.parseInt(m[2], 10));
        } else if ((m = item.match(/Address: IPv4 (\d{1,3}(?:\.\d{1,3}){3})/))) {
          this.addAddress(m[1]);
        } else if ((m = item.match(/Range: IPv4 (\d{1,3}(?:\.\d{1,3}){3})-(\d{1,3}(?:\.\d{1,3}){3})/))) {
          this.addRange(m[1], m[2]);
        }
      } else if (item.includes('IPv6')) {
        if ((m = item.match(/Subnet: IPv6 ([0-9a-fA-F:]{1,39})\/([0-9]{1,3})/i))) {
          this.addSubnet(m[1], Number.parseInt(m[2], 10), 'ipv6');
        } else if ((m = item.match(/Address: IPv6 ([0-9a-fA-F:]{1,39})/i))) {
          this.addAddress(m[1], 'ipv6');
        } else if ((m = item.match(/Range: IPv6 ([0-9a-fA-F:]{1,39})-([0-9a-fA-F:]{1,39})/i))) {
          this.addRange(m[1], m[2], 'ipv6');
        }
      }
    }
  }

  [Symbol.for('nodejs.util.inspect.custom')](depth, options) {
    if (depth < 0) return this;
    const opts = { ...options, depth: options.depth == null ? null : options.depth - 1 };
    return `BlockList ${JSON.stringify({ rules: this.rules }, null, opts.indentationLvl ? ' '.repeat(opts.indentationLvl) : undefined)}`;
  }
}

// ---------------------------------------------------------------------------
// Socket
// ---------------------------------------------------------------------------

const kNew = 0, KOPEN = 1, KCONNECTING = 2, KCLOSING = 3;

function makeCallable(ClassImpl) {
  // Returns a function that works with and without `new` (Node's legacy
  // `!(this instanceof X) return new X(...)` pattern).
  function Callable(...args) {
    return new ClassImpl(...args);
  }
  Callable.prototype = ClassImpl.prototype;
  Object.defineProperty(Callable, 'name', { value: ClassImpl.name, configurable: true });
  Object.defineProperty(Callable, 'length', { value: ClassImpl.length, configurable: true });
  return Callable;
}

class SocketImpl extends Duplex {
  constructor(options = {}) {
    super(options);
    if (options === null || typeof options !== 'object') {
      options = {};
    }
    if (options === undefined) options = {};
    // Node: Socket({fd}) legacy; validate fd.
    this.fd = undefined;
    if (options.fd !== undefined) {
      if (typeof options.fd !== 'number') {
        throw new codes.ERR_INVALID_ARG_TYPE('options.fd', 'number', options.fd);
      }
      if (!Number.isInteger(options.fd) || options.fd < 0) {
        throw new codes.ERR_OUT_OF_RANGE('options.fd', '>= 0', options.fd);
      }
      this.fd = options.fd;
    }
    // Node rejects objectMode variants on Socket.
    for (const key of ['objectMode', 'readableObjectMode', 'writableObjectMode']) {
      if (options[key]) {
        const err = new TypeError(
          `The property 'options.${key}' is not supported. Received ${JSON.stringify(options[key])}`);
        err.code = 'ERR_INVALID_ARG_VALUE';
        throw err;
      }
    }
    // options.handle: adopt an existing (BoundSocket / raw) handle id.
    const handle = options.handle;
    this._handleId = null;
    this.connecting = false;
    this._connecting = false;
    this.server = null;
    this.allowHalfOpen = false;
    this._encoding = null;
    this._writes = new Map();
    this._nextWriteToken = 1;
    this._socketKind = 'tcp';
    this.bytesRead = 0;
    this.bytesWritten = 0;
    this._timeout = 0;
    this._timer = null;
    this._handle = null;
    this._closeCb = null;
    this._connectingState = kNew;
    this._hadError = false;
    this.resetAndClosing = false;
    // Ref state, applied when a handle exists. Node tracks this on the
    // StreamBase wrapper, so socket.unref() BEFORE connect() takes effect
    // once the handle is created; without this, an unref'd-then-connected
    // socket keeps the event loop alive forever.
    this._refed = true;
    this.autoSelectFamily = true;
    this._localAddress = options.localAddress;
    this._localPort = options.localPort;
    this.blockList = null;
    if (options.allowHalfOpen !== undefined) this.allowHalfOpen = !!options.allowHalfOpen;
    if (options.readable !== undefined) this.readable = !!options.readable;
    if (options.writable !== undefined) this.writable = !!options.writable;
    this._boundSource = false;
    // Mirror Node's net.js: when the writable side finishes (end() completed
    // after a remote EOF), tear the socket down so the uv handle closes and
    // the event loop can exit. allowHalfOpen sockets never finish locally, so
    // they are untouched by _checkEofTeardown.
    this.on('finish', () => this._checkEofTeardown());
    if (handle !== undefined && handle !== null) {
      let handleId;
      if (handle instanceof BoundSocket) {
        // Client adoption of a BoundSocket: take over its bound handle.
        if (handle._adopted) {
          throw errWithCode(Error, 'ERR_SOCKET_HANDLE_ADOPTED',
            'The handle has been transferred to a net.Socket');
        }
        handleId = handle._handleId;
        handle._consume();
      } else if (typeof handle === 'number' && Number.isInteger(handle)) {
        handleId = handle;
      }
      if (handleId !== undefined) {
        this._handleId = handleId;
        this._handle = handleId;
        this._boundSource = true;
        net.setJSObject(handleId, this);
        this._socketKind = net.isPipe(handleId) ? 'pipe' : 'tcp';
      }
    }
    this.timeout = 0;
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
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this.connecting = false;
    if (this._handleId === null) { callback(err); return; }
    this._closeCb = callback;
    this._closeErr = err;
    if (this.resetAndClosing) {
      this.resetAndClosing = false;
      net.resetAndDestroy(this._handleId);
    } else {
      net.close(this._handleId);
    }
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
      if (code < 0) {
        // Connection failed: report with a host:port-tagged error, async.
        const ex = errWithCode(Error, net.errName(code),
          `${net.strError(code)}: ${net.errName(code)} ${this._connectHost ?? ''}${this._connectPort !== undefined ? ':' + this._connectPort : ''}`);
        ex.code = net.errName(code);
        ex.errno = code;
        ex.syscall = 'connect';
        ex.address = this._connectHost ?? undefined;
        ex.port = this._connectPort;
        process.nextTick(() => this.destroy(ex));
        return;
      }
      this._refreshRemoteName();
      this._startReading();
      // Flush writes queued by _write() while connecting (http.get writes
      // its request head before the 'connect' event; without this flush the
      // request bytes are never sent).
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
      if (this._closeCb) {
        const cb = this._closeCb;
        const closeErr = this._closeErr;
        this._closeCb = null;
        this._closeErr = null;
        cb(closeErr ?? null);
      }
    } else if (type === 3) {
      this.push(null);
      if (!this.allowHalfOpen && !this.destroyed) this.end();
      this._checkEofTeardown();
    } else if (type === 4) {
      this._hadError = true;
      const err = new Error(net.strError(code) + ': ' + net.errName(code));
      err.code = net.errName(code);
      err.errno = code;
      err.syscall = 'socket';
      process.nextTick(() => this.destroy(err));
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

  _startReading() {
    if (this._reading || this._handleId === null) return;
    if (!this.readable) return;
    if (this.connecting) { this._pendingRead = true; return; }
    this._reading = true;
    net.readStart(this._handleId);
  }

  _refreshRemoteName() {
    const peer = net.getPeerName(this._handleId);
    if (peer) {
      if (typeof peer === 'string') {
        this.remoteAddress = peer;
        this.remoteFamily = undefined;
        this.remotePort = undefined;
      } else {
        this.remoteAddress = peer.address;
        this.remoteFamily = 'IPv' + peer.family;
        this.remotePort = peer.port;
      }
    }
    const local = net.getSockName(this._handleId);
    if (local) {
      if (typeof local === 'string') {
        this.localAddress = local;
        this.localFamily = undefined;
        this.localPort = undefined;
      } else {
        this.localAddress = local.address;
        this.localFamily = 'IPv' + local.family;
        this.localPort = local.port;
      }
    }
  }

  // ------------------------------------------------------------------- API

  connect(...args) {
    const opts = normalizeConnectArgs(args);
    if (this._boundSource && (opts.localAddress !== undefined || opts.localPort !== undefined)) {
      // The adopted handle already owns the local endpoint.
      throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
        "The property 'options.localAddress' is not supported. Received a bound handle");
    }
    if (typeof opts.cb === 'function') this._connectCb = opts.cb;
    if (this.connecting) {
      throw new codes.ERR_INVALID_STATE('Socket is connecting');
    }
    if (this.destroyed) this._undestroy();
    if (this._handleId === null) {
      this._newHandle(opts.path ? 'pipe' : 'tcp');
    }
    this.connecting = true;
    this._connecting = true;
    this._connectingState = KCONNECTING;
    this.setNoDelay(true);
    if (opts.autoSelectFamily !== undefined) this.autoSelectFamily = opts.autoSelectFamily;
    if (opts.blockList) this.blockList = opts.blockList;

    if (opts.path) {
      net.connectPipe(this._handleId, opts.path);
      return this;
    }

    const host = opts.host ?? '127.0.0.1';
    this._connectHost = host;
    this._connectPort = opts.port;
    const family = opts.family || 0;
    const doConnect = (err, ip, fam) => {
      this.emit('lookup', err ?? null, ip, fam, host);
      if (err) {
        process.nextTick(() => this.destroy(err));
        return;
      }
      if (fam !== 4 && fam !== 6) {
        const e = errWithCode(TypeError, 'ERR_INVALID_ADDRESS_FAMILY',
          `Invalid address family: ${fam} ${host}:${opts.port}`);
        e.host = host; e.port = opts.port;
        process.nextTick(() => this.destroy(e));
        return;
      }
      if (this.blockList && this.blockList.check(ip, `ipv${fam}`)) {
        const e = errWithCode(Error, 'ERR_IP_BLOCKED',
          `Access to network address '${ip}' has been blocked by the NetworkInterfaces blocklist`);
        e.address = ip;
        process.nextTick(() => this.destroy(e));
        return;
      }
      // Bind local endpoint before connecting, if requested.
      if (opts.localAddress !== undefined || opts.localPort !== undefined) {
        net.bindClient(this._handleId, opts.localAddress ?? '', opts.localPort ?? 0);
      }
      net.connect(this._handleId, ip, opts.port, fam);
    };

    if (opts.lookup) {
      // Custom lookup: Node signature (host, dnsopts, cb).
      const dnsopts = { family: family || 0, all: true, hints: 0 };
      opts.lookup(host, dnsopts, (err, addresses, addressType) => {
        if (err) { doConnect(err, undefined, undefined); return; }
        if (Array.isArray(addresses)) {
          const first = addresses[0];
          doConnect(null, first.address, first.family);
        } else {
          doConnect(null, addresses, addressType);
        }
      });
    } else if (isIP(host)) {
      doConnect(null, host, isIP(host));
    } else {
      // DNS resolution via lib/dns.js (Node's default lookup is dns.lookup).
      const dns = require('dns');
      const hints = family === 0 ? 8 /* ADDRCONFIG */ : 0;
      dns.lookup(host, { family: family || 0, all: true, hints }, (err, addresses) => {
        if (err) { doConnect(err, undefined, undefined); return; }
        if (!Array.isArray(addresses) || addresses.length === 0) {
          doConnect(errForCode('ENOTFOUND', 'getaddrinfo', host), undefined, undefined);
          return;
        }
        // Honour the family strategy: prefer requested family when given.
        let chosen = addresses[0];
        if (family === 4 || family === 6) {
          chosen = addresses.find((a) => a.family === family) || addresses[0];
        }
        doConnect(null, chosen.address, chosen.family);
      });
    }
    return this;
  }

  address() {
    if (this._handleId === null) return null;
    const name = net.getSockName(this._handleId);
    if (name && typeof name === 'object' && typeof name.family === 'number') {
      return { address: name.address, family: `IPv${name.family}`, port: name.port };
    }
    return name;
  }

  setEncoding(encoding) {
    this._encoding = encoding ?? null;
    // Node's Socket.setEncoding delegates to the readable stream state, which
    // installs a StringDecoder so 'data' events arrive decoded as strings.
    Duplex.prototype.setEncoding.call(this, encoding ?? undefined);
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
    if (this.destroyed) return this;
    msecs = getTimerDuration(msecs, 'msecs');
    this.timeout = msecs;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (msecs === 0) {
      if (callback !== undefined) {
        validateFunction(callback, 'callback');
        this.removeListener('timeout', callback);
      }
      return this;
    }
    if (callback !== undefined) {
      validateFunction(callback, 'callback');
      this.once('timeout', callback);
    }
    this._timer = setTimeout(() => {
      this._timer = null;
      this._onTimeout();
    }, msecs);
    this._timer.unref();
    return this;
  }

  _onTimeout() {
    this.emit('timeout');
  }

  // Node's net.js destroys the socket once both sides of the stream are done
  // (readable ended by the remote EOF, writable finished by end()/shutdown).
  // Without this the uv handle stays open forever after a completed
  // exchange, keeping the event loop alive (net-compat timeouts).
  _checkEofTeardown() {
    if (this.destroyed) return;
    if (this.readableEnded && this.writableFinished) this.destroy();
  }

  resetAndDestroy() {
    if (this._handleId !== null) {
      if (this.connecting) {
        this.once('connect', () => this._reset());
      } else {
        this._reset();
      }
    } else {
      // Emit an error if the socket is not connecting/connected (async, so
      // listeners attached after the call still receive it — Node parity).
      process.nextTick(() => this.destroy(
        errWithCode(Error, 'ERR_SOCKET_CLOSED', 'Socket is closed')));
    }
    return this;
  }

  _reset() {
    this.resetAndClosing = true;
    this.destroy();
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

  pause() {
    if (this._reading && this._handleId !== null) {
      this._reading = false;
      net.readStop(this._handleId);
    }
    return Duplex.prototype.pause.call(this);
  }

  resume() {
    const res = Duplex.prototype.resume.call(this);
    this._startReading();
    return res;
  }

  _unrefTimer() {}

  get bufferSize() { return this._writableState ? this._writableState.length : 0; }

  _undestroy() {
    // Reset the stream destroy bookkeeping so a destroyed socket can reconnect.
    this.destroyed = false;
    this._writableState.destroyed = false;
    this._readableState.destroyed = false;
    this._writableState.ending = false;
    this._writableState.ended = false;
    this._writableState.finished = false;
    this.writableEnded = false;
    this.writableFinished = false;
    this._writableState.needDrain = false;
    this._writableState.length = 0;
    this._writableState.buffer = [];
    this._writableState.writing = false;
    this._writableState.corked = 0;
    this._writableState.finalCalled = false;
    this._writableState.prefinished = false;
    this._readableState.ended = false;
    this._readableState.ending = false;
    this._readableState.length = 0;
    this._readableState.buffer = [];
    this.readableEnded = false;
    this.readable = true;
    this.writable = true;
    this._reading = false;
  }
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

function errForCode(code, syscall, address) {
  const err = new Error(`${code}: ${code} ${address ?? ''}`);
  err.code = code;
  err.syscall = syscall;
  err.address = address;
  return err;
}

function normalizeConnectArgs(args) {
  const opts = {};
  const rest = args.slice();
  let cb;
  if (typeof rest[rest.length - 1] === 'function') cb = rest.pop();
  const first = rest[0];
  if (first === undefined && rest.length === 0) {
    throw new ERR_MISSING_ARGS_NET();
  }
  if (typeof first === 'string') {
    opts.path = first;
    if (rest[1] && typeof rest[1] === 'object') Object.assign(opts, rest[1]);
  } else if (typeof first === 'number') {
    opts.port = first;
    if (typeof rest[1] === 'string') opts.host = rest[1];
  } else if (first && typeof first === 'object') {
    Object.assign(opts, first);
  } else {
    throw new codes.ERR_INVALID_ARG_TYPE('options', ['string', 'number', 'object'], first);
  }
  if (opts.path !== undefined && opts.port !== undefined) {
    throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
      "The property 'options.port' is exclusively one of: options.port, options.path");
  }
  if (opts.path === undefined && opts.port === undefined) {
    throw new ERR_MISSING_ARGS_NET();
  }
  if (opts.path !== undefined) validateString(opts.path, 'options.path');
  if (opts.port !== undefined) validatePort(opts.port, 'options.port');
  if (opts.host !== undefined) {
    if (typeof opts.host !== 'string') {
      throw new codes.ERR_INVALID_ARG_TYPE('options.host', 'string', opts.host);
    }
    if (opts.host.includes('\0')) {
      throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
        "The property 'options.host' must be a string without null bytes.");
    }
  }
  if (opts.family !== undefined && opts.family !== 0 && opts.family !== 4 && opts.family !== 6) {
    throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
      `The property 'options.family' must be one of: 0, 4, 6. Received ${JSON.stringify(opts.family)}`);
  }
  if (opts.lookup !== undefined) validateFunction(opts.lookup, 'options.lookup');
  if (opts.autoSelectFamily !== undefined) {
    validateBoolean(opts.autoSelectFamily, 'options.autoSelectFamily');
  }
  if (opts.autoSelectFamilyAttemptTimeout !== undefined) {
    validateNumber(opts.autoSelectFamilyAttemptTimeout, 'options.autoSelectFamilyAttemptTimeout');
    if (!(opts.autoSelectFamilyAttemptTimeout >= 1)) {
      throw new codes.ERR_OUT_OF_RANGE('options.autoSelectFamilyAttemptTimeout', '>= 1',
        opts.autoSelectFamilyAttemptTimeout);
    }
  }
  if (opts.localAddress) {
    if (typeof opts.localAddress !== 'string') {
      throw new codes.ERR_INVALID_ARG_TYPE('options.localAddress', 'string', opts.localAddress);
    }
    if (isIP(opts.localAddress) === 0) {
      throw errWithCode(TypeError, 'ERR_INVALID_IP_ADDRESS',
        `Invalid IP address: ${opts.localAddress}`);
    }
  }
  if (opts.localPort !== undefined && opts.localPort !== 0) {
    validateNumber(opts.localPort, 'options.localPort');
  }
  opts.cb = cb;
  return opts;
}

const Socket = makeCallable(SocketImpl);

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

class ServerImpl extends EventEmitter {
  constructor(options, connectionListener) {
    super();
    if (typeof options === 'function') { connectionListener = options; options = {}; }
    if (options !== undefined && options !== null && typeof options !== 'object') {
      throw new codes.ERR_INVALID_ARG_TYPE('options', 'object', options);
    }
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
    this.blockList = options.blockList;
    if (options.blockList !== undefined && !BlockList.isBlockList(options.blockList)) {
      throw new codes.ERR_INVALID_ARG_TYPE('options.blockList', 'net.BlockList', options.blockList);
    }
    this._closeCallbacks = [];
    this._listenId = 0;
    // see Socket._refed: unref() before listen() must apply to the handle
    // once it is created.
    this._refed = true;
    this._type = options.path !== undefined ? 'pipe' : 'tcp';
    this._typeExplicit = options.path !== undefined;
  }

  _newHandle(type) {
    this._handleId = net.createTcp(type === 'pipe' ? 1 : 0);
    this._handle = this._handleId;
    net.setJSObject(this._handleId, this);
    if (!this._refed) net.unref(this._handleId);
  }

  _onNetEvent(type, data, code, extra) {
    if (type === 5) {
      if (this._connections >= this.maxConnections) {
        net.close(extra);
        this.emit('drop');
        return;
      }
      const client = new SocketImpl({ allowHalfOpen: this.allowHalfOpen });
      client._handleId = extra;
      client._handle = extra;
      client._socketKind = this._type === 'pipe' ? 'pipe' : 'tcp';
      client.server = this;
      net.setJSObject(extra, client);
      this._connections++;
      client.on('close', () => { this._connections--; });
      client._refreshRemoteName();
      // Server-level blockList: reject connections from blocked addresses.
      if (this.blockList && client.remoteAddress) {
        const fam = isIP(client.remoteAddress);
        if (fam && this.blockList.check(client.remoteAddress, `ipv${fam}`)) {
          client.destroy();
          return;
        }
      }
      if (!this.pauseOnConnect) client._startReading();
      this.emit('connection', client);
    } else if (type === 4) {
      process.nextTick(() => this.emit('error', errFor(code, 'accept')));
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
    const { port, host, path, cb, bound, ipv6Only } = parseListenArgs(args);
    if (cb !== undefined && typeof cb !== 'function') {
      throw new codes.ERR_INVALID_ARG_TYPE('cb', 'function', cb);
    }
    if (this.listening) {
      process.nextTick(() => this.emit('error',
        errWithCode(Error, 'ERR_SERVER_ALREADY_LISTEN', 'Server is already listening')));
      return this;
    }
    const id = ++this._listenId;
    if (bound !== undefined) {
      // Adopt a pre-bound BoundSocket handle.
      this._type = bound.isPipe ? 'pipe' : 'tcp';
      this._newHandle(this._type);
      const rc = net.adoptHandle(this._handleId, bound._handleId);
      if (rc !== 0) {
        process.nextTick(() => this.emit('error', errFor(rc, 'bind')));
        return this;
      }
      bound._consume();
      return this._finishListen(id, cb);
    }
    if (this._handleId === null) {
      this._newHandle(path ? 'pipe' : this._type);
    }
    if (path) {
      const rc = net.bind(this._handleId, path, 0, 0, 0);
      if (rc < 0) {
        process.nextTick(() => this.emit('error', errFor(rc, 'bind')));
        return this;
      }
      return this._finishListen(id, cb);
    }
    // Node's default listen host is '::' (dual-stack IPv6): binding '::' with
    // IPV6ONLY off also accepts IPv4 (v4-mapped) connections. Binding
    // '0.0.0.0' is IPv4-only, so clients resolving 'localhost' to ::1 get
    // ECONNREFUSED and the server's 'connection' handler (which usually calls
    // close()) never runs — the listening handle then keeps the loop alive.
    const fam = !host ? 6 : (isIP(host) === 6 || ipv6Only ? 6 : 0);
    if (!host || isIP(host)) {
      const rc = net.bind(this._handleId, host || (fam === 6 ? '::' : '0.0.0.0'),
        port ?? 0, ipv6Only ? 1 : 0, fam);
      if (rc < 0) {
        process.nextTick(() => this.emit('error', errFor(rc, 'bind')));
        return this;
      }
      return this._finishListen(id, cb);
    }
    // Hostname: resolve via DNS, then bind+listen (Node's lookupAndListen).
    const dns = require('dns');
    dns.lookup(host, { family: fam || 0, all: true }, (err, addresses) => {
      // close() during resolution cancels (generation counter).
      if (this._listenId !== id) return;
      if (err) { this.emit('error', err); return; }
      const chosen = (addresses && addresses[0]) || null;
      if (!chosen) {
        this.emit('error', errForCode('ENOTFOUND', 'getaddrinfo', host));
        return;
      }
      const rc = net.bind(this._handleId, chosen.address, port ?? 0,
        ipv6Only ? 1 : 0, chosen.family === 6 ? 6 : 0);
      if (rc < 0) {
        this.emit('error', errFor(rc, 'bind'));
        return;
      }
      this._finishListen(id, cb);
    });
    return this;
  }

  _finishListen(id, cb) {
    if (this._listenId !== id) return this;
    const rc = net.listen(this._handleId, 511);
    if (rc !== 0) {
      process.nextTick(() => this.emit('error', errFor(rc, 'listen')));
      return this;
    }
    this.listening = true;
    process.nextTick(() => {
      this.emit('listening');
      if (cb) cb.call(this);
    });
    return this;
  }

  address() {
    if (this._handleId === null) return null;
    const name = net.getSockName(this._handleId);
    if (name && typeof name === 'object' && typeof name.family === 'number') {
      return { address: name.address, family: `IPv${name.family}`, port: name.port };
    }
    return name;
  }

  close(cb) {
    if (cb !== undefined && typeof cb !== 'function') {
      throw new codes.ERR_INVALID_ARG_TYPE('cb', 'function', cb);
    }
    if (cb) this._closeCallbacks.push(cb);
    if (this._handleId !== null) {
      net.close(this._handleId);
    } else {
      process.nextTick(() => this.emit('close'));
    }
    return this;
  }

  getConnections(cb) {
    validateFunction(cb, 'cb');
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

// net.Server is callable with and without `new`.
const Server = makeCallable(ServerImpl);
Server.prototype.listen = ServerImpl.prototype.listen;
Server.prototype.address = ServerImpl.prototype.address;
Server.prototype.close = ServerImpl.prototype.close;
Server.prototype.getConnections = ServerImpl.prototype.getConnections;
Server.prototype.ref = ServerImpl.prototype.ref;
Server.prototype.unref = ServerImpl.prototype.unref;

function parseListenArgs(args) {
  const out = {};
  const rest = args.slice();
  let cb;
  if (typeof rest[rest.length - 1] === 'function') cb = rest.pop();
  const first = rest[0];
  if (first !== null && typeof first === 'object' && first instanceof BoundSocket) {
    out.bound = first;
    out.cb = cb;
    return out;
  }
  let port, host, path, ipv6Only;
  if (typeof first === 'number') {
    port = first;
    if (typeof rest[1] === 'string') host = rest[1];
    if (rest[2] && typeof rest[2] === 'object') Object.assign(out, rest[2]);
  } else if (typeof first === 'string') {
    // Node's isPipeName: a string is a pipe path unless it's numeric.
    const num = Number(first);
    const isNumeric = first.trim() !== '' && num >= 0;
    if (isNumeric) {
      port = num;
      if (typeof rest[1] === 'string') host = rest[1];
    } else if (typeof rest[1] === 'number') {
      host = first; port = rest[1];
    } else {
      path = first;
    }
  } else if (first && typeof first === 'object') {
    port = first.port;
    host = first.host;
    path = first.path;
    ipv6Only = first.ipv6Only;
  }
  if (port !== undefined) validatePort(port, 'options.port');
  out.port = port;
  out.host = host;
  out.path = path;
  out.ipv6Only = !!ipv6Only;
  out.cb = cb;
  return out;
}

// ---------------------------------------------------------------------------
// BoundSocket: a synchronously-bound net.Socket (net.BoundSocket).
// ---------------------------------------------------------------------------

class BoundSocket extends SocketImpl {
  constructor(options = {}) {
    super({});
    this._adopted = false;
    this._isPipe = false;
    this._path = undefined;
    this._localAddressSet = false;
    if (options === null || typeof options !== 'object') {
      throw new codes.ERR_INVALID_ARG_TYPE('options', 'object', options);
    }
    for (const key of ['host', 'port', 'ipv6Only', 'reusePort']) {
      if (options.path !== undefined && options[key] !== undefined) {
        throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
          `The property 'options.${key}' is not supported when 'options.path' is specified. Received ${JSON.stringify(options[key])}`);
      }
    }
    if (options.path !== undefined) {
      validateString(options.path, 'options.path');
      this._path = options.path;
      this._isPipe = true;
      this._newHandle('pipe');
      const rc = net.bind(this._handleId, options.path, 0, 0, 0);
      this._checkBindRc(rc, options.path);
    } else {
      const host = options.host === undefined ? '0.0.0.0' : options.host;
      if (typeof host !== 'string') {
        throw new codes.ERR_INVALID_ARG_TYPE('options.host', 'string', host);
      }
      const fam = isIP(host);
      if (fam === 0 && host !== '0.0.0.0' && host !== '::' && host !== '') {
        throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
          `The property 'options.host' must be a valid IP address. Received '${host}'`);
      }
      const port = options.port === undefined ? 0 : options.port;
      validatePort(port, 'options.port');
      this._newHandle('tcp');
      const ipv6Only = !!options.ipv6Only;
      const family = fam === 6 ? 6 : (ipv6Only ? 6 : 0);
      if (options.reusePort) net.setReusePort(this._handleId, true);
      const flags = ipv6Only ? 1 : 0;
      const rc = net.bind(this._handleId, host, port, flags, family);
      this._checkBindRc(rc, host);
    }
  }

  _checkBindRc(rc, host) {
    if (rc < 0) {
      const err = errFor(rc, 'bind');
      err.address = host;
      throw err;
    }
  }

  get isPipe() { return this._isPipe; }

  _consume() {
    this._adopted = true;
    this._handleId = null;
    this._handle = null;
  }

  _adoptedCheck(what) {
    if (this._adopted) {
      throw errWithCode(Error, 'ERR_SOCKET_HANDLE_ADOPTED',
        `The handle has been transferred to a ${what}`);
    }
  }

  address() {
    this._adoptedCheck('net.Server');
    const name = super.address();
    return name;
  }

  fd() {
    this._adoptedCheck('net.Server');
    if (this._handleId === null) return -1;
    return net.fileno(this._handleId);
  }

  close() {
    this._adoptedCheck('net.Server');
    return super.close();
  }

  connect(...args) {
    const opts = args.length > 0 && args[0] !== null && typeof args[0] === 'object' &&
      typeof args[0] !== 'function' && !Array.isArray(args[0]) ? args[0] : undefined;
    if (opts && opts.path) {
      // A bound pipe handle: the pipe-ness comes from the path (the adopted
      // handle is gone after client adoption — reconnect must stay a pipe).
      this._socketKind = 'pipe';
    }
    return super.connect(...args);
  }
}

const BoundSocketExport = makeCallable(BoundSocket);

// ---------------------------------------------------------------------------
// Module API
// ---------------------------------------------------------------------------

function createServer(options, connectionListener) {
  return new ServerImpl(options, connectionListener);
}

function connect(...args) {
  const socket = new SocketImpl();
  return socket.connect(...args);
}
const createConnection = connect;

module.exports = {
  isIP,
  isIPv4,
  isIPv6,
  Socket,
  Server,
  Stream: Socket,
  BlockList,
  BoundSocket: BoundSocketExport,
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
