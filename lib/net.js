'use strict';
const { recordNetEntry, now: perfNow } = require('internal/performance');

// Cork net module — Node-compatible net.Server / net.Socket over libuv
// (internalBinding('net')). Sockets are Duplex streams; all libuv activity is
// delivered on the JS thread through _onNetEvent (see binding_net.cpp).

const { EventEmitter } = require('events');
const { Duplex } = require('stream');
const { Buffer } = require('buffer');
const {
  validateFunction, validateNumber, validateString, validateBoolean,
} = require('internal/validators');
const { codes, AbortError } = require('internal/errors');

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
  // Node: a non number/string port is a type error (ERR_INVALID_ARG_TYPE);
  // only the value range produces ERR_SOCKET_BAD_PORT (test-net-connect-
  // options-port distinguishes the two).
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new codes.ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  if ((typeof value === 'string' && value.trim().length === 0) ||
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
const v4Frag = `(?:${v4Seg}\\.){3}${v4Seg}`;
const v4 = `(?:${v4Frag})`;
const IPv4NoFormat = new RegExp(`^${v4}$`, '');

const v6Seg = '[0-9a-fA-F]{1,4}';
// RFC 4291 address grammar, ported from Node's lib/net.js (ipv6):
//  * full:   h:h:h:h:h:h:h:h
//  * any rfc2373 address with a "::" compression of 1+ zero groups
//  * an optional %zone id (no whitespace, '@' is not allowed)
// IPv6 validity per RFC 4291 as Node's net.isIPv6 accepts it: an optional
// %zone suffix (letters/digits/-/./: — '@' and whitespace rejected), exactly
// one '::' compression covering ≥1 group, 1–4 hex digits per group, and an
// optional trailing dotted-quad IPv4 (counts as two groups). Hand-written
// instead of the original regex to keep the accepted grammar exact.
const reV6Zone = /^[0-9a-zA-Z\-.:]+$/;
const reHex = /^[0-9a-fA-F]{1,4}$/;

function isDottedQuad(str) { return IPv4NoFormat.test(str); }
// Node's isIPv4/isIPv6 coerce the input via the regex/String (test-net-isip
// passes { toString: () => '127.0.0.1' }); null/undefined/booleans/numbers
// coerce to text that cannot match.
function isIPv4(input) { return IPv4NoFormat.test(`${input}`); }

function isIPv6(input) {
  let s = `${input}`;
  const pct = s.indexOf('%');
  if (pct !== -1) {
    if (!reV6Zone.test(s.slice(pct + 1))) return false;
    s = s.slice(0, pct);
  }
  if (!/^[0-9a-fA-F:.]+$/.test(s)) return false;
  const dblCount = (s.match(/::/g) || []).length;
  if (dblCount > 1) return false;
  if (dblCount === 1) {
    const [left, right] = s.split('::');
    const leftParts = left === '' ? [] : left.split(':');
    const rightParts = right === '' ? [] : right.split(':');
    let groups = leftParts.concat(rightParts);
    if (groups.some((g) => g === '')) return false;
    let count = groups.length;
    if (groups.length && isDottedQuad(groups[groups.length - 1])) {
      // A dotted quad is only valid as the address's FINAL token; with a
      // trailing '::' the last token is the compression, not the quad
      // (test-net-isipv6 rejects '1.2.3.4::').
      if (right === '') return false;
      count += 1;
      groups = groups.slice(0, -1);
    }
    if (!groups.every((g) => reHex.test(g))) return false;
    return count <= 7;  // '::' must stand for at least one group
  }
  let groups = s.split(':');
  if (groups.some((g) => g === '')) return false;
  let count = groups.length;
  if (groups.length && isDottedQuad(groups[groups.length - 1])) {
    count += 1;
    groups = groups.slice(0, -1);
  }
  if (!groups.every((g) => reHex.test(g))) return false;
  return count === 8;
}
function isIP(input) {
  // Node isIP: a number is never an IP (avoids String(123) matching nothing
  // anyway), anything else is coerced so { toString } inputs work.
  if (typeof input === 'number') return 0;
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
// Node's getDefaultAutoSelectFamilyAttemptTimeout (lib/net.js): the
// --network-family-autoselection-attempt-timeout flag or 250
// (KDefaultAutoSelectFamilyAttemptTimeout). process.execArgv is read once.
let autoSelectFamilyAttemptTimeout = 250;
{
  const argv = process.execArgv || [];
  for (const a of argv) {
    if (a === '--no-network-family-autoselection') autoSelectFamily = false;
    else if (a.startsWith('--network-family-autoselection-attempt-timeout=')) {
      const v = Number(a.slice('--network-family-autoselection-attempt-timeout='.length));
      if (Number.isInteger(v) && v >= 1) autoSelectFamilyAttemptTimeout = v;
    }
  }
}

function setDefaultAutoSelectFamilyAttemptTimeout(value) {
  validateNumber(value, 'value');
  if (value < 1) {
    throw new codes.ERR_OUT_OF_RANGE('value', '>= 1', value);
  }
  // Node net.js: values below 10 are raised to 10.
  autoSelectFamilyAttemptTimeout = value < 10 ? 10 : value;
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

// Node's net.js uses these symbols to remember the last socket option state
// (Socket.prototype.setNoDelay / setKeepAlive deduplicate repeated calls with
// them). The handle facade (see makeSocketHandle) is the JS-visible object
// tests monkey-patch; the kSet* state keeps Cork's dedup parity with Node.
const kSetNoDelay = Symbol('kSetNoDelay');
const kSetKeepAlive = Symbol('kSetKeepAlive');
const kSetKeepAliveInitialDelay = Symbol('kSetKeepAliveInitialDelay');
const kSetKeepAliveInterval = Symbol('kSetKeepAliveInterval');
const kSetKeepAliveCount = Symbol('kSetKeepAliveCount');

function validateAbortSignal(signal, name) {
  if (signal !== undefined &&
      (signal === null || typeof signal !== 'object' || !('aborted' in signal))) {
    // Node's validateAbortSignal → validateInstance: a TypeError with code
    // ERR_INVALID_ARG_TYPE and the message 'The "options.signal" property must
    // be an instance of AbortSignal. Received type string (...)'
    const received = typeof signal === 'function' ? 'function' : typeof signal;
    const value = typeof signal === 'string' ? `'${signal}'` : String(signal);
    throw errWithCode(TypeError, 'ERR_INVALID_ARG_TYPE',
      `The "${name}" property must be an instance of AbortSignal. ` +
      `Received type ${received} (${value})`);
  }
}

// Node's StreamHandle facade: socket._handle / server._handle expose a plain
// object whose methods delegate to the numeric binding handle (this._handleId).
// The object is plain and writable so Node-parity tests can monkey-patch
// methods (e.g. `client._handle.setNoDelay = common.mustCall(...)`).
function makeSocketHandle(id) {
  return {
    __netId: id,
    setNoDelay(enable) { net.setNoDelay(id, !!enable); },
    hasPendingRead() { return net.hasPendingRead(id); },
    // Node's StreamBase.setKeepAlive contract: initialDelay/interval are in
    // SECONDS (Socket.prototype.setKeepAlive converts ms -> s via ~~(ms / 1000));
    // Cork's binding takes ms, so convert back here. Node 24's setKeepAlive
    // also takes interval/count (test-net-keepalive-interval-count asserts
    // the handle receives all four args, with interval converted ms -> s and
    // count passed through).
    setKeepAlive(enable, initialDelay, interval, count) {
      const ms = (initialDelay | 0) * 1000;
      const intMs = interval === undefined ? -1 : (interval | 0) * 1000;
      const cnt = count === undefined ? -1 : count | 0;
      net.setKeepAlive(id, !!enable, ms, intMs, cnt);
    },
    setTTL(ttl) {
      // binding_net.cpp exposes no setTTL (uv has no UDP/TTL binding path here);
      // record the value so callers/tests observing the handle see it stored.
      this._ttl = ttl;
    },
    readStart() { net.readStart(id); },
    readStop() { net.readStop(id); },
    getPeerName(cb) { process.nextTick(() => cb(null, net.getPeerName(id))); },
    getSockName(cb) { process.nextTick(() => cb(null, net.getSockName(id))); },
    close() { net.close(id); },
    reset() { net.resetAndDestroy(id); },
    ref() { net.ref(id); },
    unref() { net.unref(id); },
    get fd() { return net.fileno(id); },
  };
}

// Server handles expose onconnection (Node's StreamBase.onconnection: the
// accept callback invoked as onconnection(status, clientHandle)).
function makeServerHandle(id, server) {
  return {
    __netId: id,
    // Default onconnection (Node's net.js onconnection): accept the connection
    // carried on the facade. Tests replace this property to observe option
    // propagation, then call through to the original.
    onconnection(status, clientHandle) { server._onAccept(clientHandle.__socket, clientHandle); },
    close() { net.close(id); },
    ref() { net.ref(id); },
    unref() { net.unref(id); },
    getsockname() { return net.getSockName(id); },
    get fd() { return net.fileno(id); },
  };
}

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
    const superOpts = (options && typeof options === 'object' && options.signal !== undefined)
      ? Object.assign({ __proto__: null }, options, { signal: undefined })
      : options;
    super(superOpts);
    // Node's net.js Socket constructor sets `_writableState.autoDestroy =
    // false`; the socket tears itself down explicitly: a remote EOF (type-3
    // event) calls end() when !allowHalfOpen, and 'finish' fires
    // _checkEofTeardown. With stream auto-destroy left on, push_(null)
    // destroys the socket the instant the peer half-closes, killing the
    // writable side of a half-open socket (test-net-connect-options-ipv6
    // asserts client.writable stays true after the server end()s).
    this._readableState.autoDestroy = false;
    this._writableState.autoDestroy = false;
    if (options === null || typeof options !== 'object') {
      options = {};
    }
    if (options === undefined) options = {};
    // Node: Socket({fd}) legacy; validate fd.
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
    if (options.signal !== undefined) {
      validateAbortSignal(options.signal, 'options.signal');
      if (options.signal.aborted) {
        process.nextTick(() => {
          if (!this.destroyed) {
            this.destroy(new AbortError(undefined, { cause: options.signal.reason }));
          }
        });
      } else {
        this._signalHooked = options.signal;
        const onAbort = () => {
          if (!this.destroyed) {
            this.destroy(new AbortError(undefined, { cause: options.signal.reason }));
          }
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        this.once('close', () => options.signal.removeEventListener('abort', onAbort));
      }
    }
    this._writes = new Map();
    this._nextWriteToken = 1;
    this._socketKind = 'tcp';
    this.bytesRead = 0;
    this.bytesWritten = 0;
    this._timeout = 0;
    this._timer = null;
    // Node's Socket constructor: remember desired TCP option state (mirrors
    // net.js kSetNoDelay / kSetKeepAlive / kSetKeepAliveInitialDelay). The
    // _handle facade is lazy (prototype getter); no assignment here.
    this[kSetNoDelay] = Boolean(options.noDelay);
    this[kSetKeepAlive] = Boolean(options.keepAlive);
    this[kSetKeepAliveInitialDelay] = Math.max(0, Math.trunc((options.keepAliveInitialDelay | 0) / 1000));
    this._closeCb = null;
    this._connectingState = kNew;
    this._hadError = false;
    this.resetAndClosing = false;
    // Ref state, applied when a handle exists. Node tracks this on the
    // StreamBase wrapper, so socket.unref() BEFORE connect() takes effect
    // once the handle is created; without this, an unref'd-then-connected
    // socket keeps the event loop alive forever.
    this._refed = true;
    // Node's Socket defaults autoSelectFamily from the module-level setting
    // (net.setDefaultAutoSelectFamily / --[no-]network-family-autoselection),
    // NOT a hard-coded true (test-net-autoselectfamily-default block 2).
    this.autoSelectFamily = autoSelectFamily;
    // Per-attempt timer budget (Node's autoSelectFamilyAttemptTimeout defaults
    // to the module-level getDefaultAutoSelectFamilyAttemptTimeout()). Without
    // this a multi-address connect would schedule setTimeout(fn, undefined) and
    // race to the next address before the first attempt resolves.
    this.autoSelectFamilyAttemptTimeout = autoSelectFamilyAttemptTimeout;
    this._localAddress = options.localAddress;
    this._onread = options.onread ?? null;
    this._onreadQueue = null;
    this._onreadPendingEof = false;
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
    this.on('finish', () => {
      if (this._writableState) this._writableState.finished = true;
      process.nextTick(() => this._checkEofTeardown());
    });
    this.on('end', () => {
      process.nextTick(() => this._checkEofTeardown());
    });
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
        this._boundSource = true;
        net.setJSObject(handleId, this);
        this._socketKind = net.isPipe(handleId) ? 'pipe' : 'tcp';
        net.registerHandle(handleId,
          this._socketKind === 'pipe' ? 'PipeWrap' : 'TCPSocketWrap');
      } else if (typeof handle === 'object') {
        // Plain JS handle (Node's net.js `options.handle` path, used by
        // test-net-socket-setnodelay / test-net-end-close): the object
        // implements the StreamBase surface (setNoDelay, readStart, close,
        // ...) and delivers data through handle.onread(nread, buf).
        // Store it on _handleSet so the _handle getter returns it.
        this._handleSet = handle;
        this._handleId = null;
        handle.onread = (nread, data) => this._onHandleRead(nread, data);
        // Node's Socket constructor: options.writable === false marks the
        // writable side finished up front, so a remote EOF can tear the
        // socket down (test-net-end-close passes writable: false).
        if (options.writable === false) {
          this.writable = false;
          this._writableState.ending = true;
          this._writableState.ended = true;
          this._writableState.finished = true;
          this._writableState.needDrain = false;
          this._writableState.writing = false;
        }
      }
    }
    this.timeout = 0;
  }

  _newHandle(kind) {
    this._handleId = net.createTcp(kind === 'pipe' ? 1 : 0);
    this._socketKind = kind;
    net.setJSObject(this._handleId, this);
    // process.getActiveResourcesInfo() type for Node's C++ handle classes:
    // TCPSocketWrap / PipeWrap (test-process-getactiveresources-track-active-
    // handles.js asserts 'TCPSocketWrap' for TCP clients/connections).
    net.registerHandle(this._handleId,
                       kind === 'pipe' ? 'PipeWrap' : 'TCPSocketWrap');
    // Node's C++ TCP constructor enables TCP_NODELAY at creation (the JS
    // kSetNoDelay state stays false — it only tracks JS-level changes).
    // Mirror that here so the JS-visible facade stays untouched by the default.
    if (kind === 'tcp') net.setNoDelay(this._handleId, true);
    if (!this._refed) net.unref(this._handleId);
  }

  _detachForTransfer() {
    const fd = net.detachFd(this._handleId);
    if (fd < 0) {
      const err = new Error('Socket handle is not transferable');
      err.code = 'ERR_WORKER_HANDLE_NOT_TRANSFERABLE';
      throw err;
    }
    const isPipe = this._socketKind === 'pipe';
    this._handleId = null;
    this._connecting = false;
    this.destroyed = true;
    this.writable = false;
    this.readable = false;
    if (this._writableState) this._writableState.destroyed = true;
    if (this._readableState) this._readableState.destroyed = true;
    return { __corkNetTransfer: 'socket', fd, isPipe, allowHalfOpen: !!this.allowHalfOpen };
  }

  // ------------------------------------------------------------------ stream
  _read() {
    if (this._handleId === null) {
      // Plain JS handle: call its readStart (Node's StreamBase.readStart).
      const h = this._handleSet;
      if (this.connecting) { this._pendingRead = true; return; }
      if (h && typeof h.readStart === 'function' && !this._reading &&
          this.readable) {
        this._reading = true;
        h.readStart();
      }
      return;
    }
    if (this.connecting) { this._pendingRead = true; return; }
    if (!this._reading) { this._reading = true; net.readStart(this._handleId); }
  }

  // Node parity (net.js Socket.prototype._writev/_write path): writing after
  // end() fails the write callback synchronously with EPIPE and destroys the
  // socket asynchronously (the 'error' event fires in a later tick, so
  // `!hasError` holds inside the callback — the contract asserted by
  // test-net-write-after-end-nt).
  write(chunk, encoding, callback) {
    if (typeof encoding === 'function') { callback = encoding; encoding = null; }
    const state = this._writableState;
    if (state.ending && !this.destroyed) {
      const err = new Error('This socket has been ended by the other party');
      err.code = 'EPIPE';
      if (typeof callback === 'function') callback(err);
      // Synchronous destroy: destroyed=true prevents the pending finish()
      // autoDestroy (no error) from claiming the teardown first. 'error' is
      // still emitted asynchronously (from the _destroy callback), matching
      // Node's next-tick contract (test-net-write-after-end-nt).
      this.destroy(err);
      return false;
    }
    // Node's bytesWritten accounting (net.js _writev/_write generic path):
    // bytes are counted when the write is DISPATCHED, synchronously,
    // including corked/buffered and pre-connect writes (test-net-socket-
    // byteswritten, test-net-bytes-written-large assert the count before
    // the uv write completes). Strings count their encoded byte length;
    // invalid chunks throw in writeOrBuffer before the increment runs, and
    // destroyed streams (ERR_STREAM_DESTROYED path) count nothing.
    let len = -1;
    if (!state.destroyed) {
      if (typeof chunk === 'string') {
        len = Buffer.byteLength(chunk, encoding ?? 'utf8');
      } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
        len = chunk.length;
      }
    }
    const ret = Duplex.prototype.write.call(this, chunk, encoding, callback);
    if (len > 0) this.bytesWritten += len;
    return ret;
  }

  // Node's Socket.readyState getter: 'opening' while connecting, 'open' while
  // both sides are usable, 'readOnly'/'writeOnly' after one side ends, else
  // 'closed' (test-net-keepalive asserts 'open').
  // Node's Socket.pending: no handle yet (pre-connect / after close) or still
  // connecting (test-net-connect-buffer asserts the transitions).
  get pending() {
    return this._handle === null || this.connecting;
  }

  get readyState() {
    if (this.connecting) return 'opening';
    if (this.destroyed) return 'closed';
    if (this.readable && this.writable) return 'open';
    if (this.readable) return 'readOnly';
    if (this.writable) return 'writeOnly';
    return 'closed';
  }

  _writev(chunks, callback) {
    if (chunks.length === 2) {
      const c0 = chunks[0];
      const c1 = chunks[1];
      if (typeof c0.chunk === 'string' &&
          (c0.encoding === 'latin1' || c0.encoding === 'binary' || c0.encoding === 'ascii') &&
          (Buffer.isBuffer(c1.chunk) || c1.chunk instanceof Uint8Array)) {
        const s0 = c0.chunk;
        const l0 = s0.length;
        const b1 = c1.chunk;
        const out = Buffer.allocUnsafe(l0 + b1.byteLength);
        for (let i = 0; i < l0; i++) out[i] = s0.charCodeAt(i) & 0xff;
        out.set(b1, l0);
        this._write(out, 'buffer', callback);
        return;
      }
    }
    const bufs = [];
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (typeof c.chunk === 'string') bufs.push(Buffer.from(c.chunk, c.encoding || 'utf8'));
      else if (Buffer.isBuffer(c.chunk)) bufs.push(c.chunk);
      else bufs.push(Buffer.from(c.chunk.buffer, c.chunk.byteOffset, c.chunk.byteLength));
    }
    this._write(Buffer.concat(bufs), 'buffer', callback);
  }

  _write(chunk, encoding, callback) {
    // Node parity (_writeGeneric): a null _handle (JS-visible facade nulled by
    // a test, mirroring Node's socket._handle = null on close) yields
    // ERR_SOCKET_CLOSED; a write onto a closed uv handle fails EBADF
    // (test-net-socket-write-after-close).
    if (this._handle === null) {
      callback(new ERR_SOCKET_CLOSED());
      return;
    }
    if (this.connecting) {
      if (!this._pendingWrites) this._pendingWrites = [];
      this._pendingWrites.push({ chunk, encoding, callback });
      return;
    }
    if (this._handleId === null) {
      // Plain JS handle: write through the handle object (Node's StreamBase
      // surface: writev(buffers, [length], callback) / writev(req, buffers,
      // callback) / write(string|buffer, encoding?, callback)).
      const h = this._handleSet;
      if (h && typeof h.writev === 'function') {
        const err = h.writev([chunk], () => callback());
        if (err) callback(err);
        return;
      }
      if (h && typeof h.write === 'function') {
        const err = h.write(chunk, callback);
        if (err) callback(err);
        return;
      }
      callback(new ERR_SOCKET_CLOSED());
      return;
    }
    const token = net.write(this._handleId, chunk);
    if (token === 0) {
      this._unrefTimer();
      callback();
      return;
    }
    if (token < 0) {
      const e = new Error('write EBADF');
      e.code = 'EBADF';
      e.syscall = 'write';
      process.nextTick(callback, e);
      return;
    }
    this._unrefTimer();
    this._writes.set(token, callback);
  }

  // Plain JS handle (options.handle object) stream plumbing. Node's net.js
  // StreamBase surface: onread(nread, buf) delivers reads (nread < 0 is an
  // error, UV_EOF === -4095 means EOF), readStart/readStop toggle reading,
  // writev/write sends, shutdown ends the writable side, close releases.
  _onHandleRead(nread, data) {
    if (nread < 0) {
      this._onNetEvent(nread === -4095 ? 3 : 4, null, nread);
      return;
    }
    this._onNetEvent(0, data, 0);
  }

  _final(callback) {
    // Node parity: end() before connect() defers the shutdown until the
    // connection completes — shutting down a connecting handle sends no FIN
    // (uv returns ENOTCONN), so the peer never sees 'end' and the socket
    // hangs half-open (test-net-socket-end-before-connect).
    if (this.connecting) {
      this.once('connect', () => this._final(callback));
      return;
    }
    if (this._handleId === null) {
      const h = this._handleSet;
      if (h && typeof h.shutdown === 'function') { h.shutdown(callback); return; }
      callback();
      return;
    }
    this._finalCb = callback;
    net.shutdownWrite(this._handleId);
  }

  _destroy(err, callback) {
    if (this._netServer) {
      const srv = this._netServer;
      this._netServer = null;
      srv._connections = Math.max(0, srv._connections - 1);
      srv._emitCloseIfDrained();
    }
    if (this._writes && this._writes.size > 0) {
      const writeErr = err || new codes.ERR_STREAM_DESTROYED('write');
      for (const cb of this._writes.values()) {
        if (typeof cb === 'function') process.nextTick(cb, writeErr);
      }
      this._writes.clear();
    }
    if (this._pendingWrites && this._pendingWrites.length > 0) {
      const pw = this._pendingWrites;
      this._pendingWrites = [];
      const closeErr = err || new codes.ERR_SOCKET_CLOSED_BEFORE_CONNECTION();
      for (const w of pw) {
        if (typeof w.callback === 'function') process.nextTick(w.callback, closeErr);
      }
    }
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this._connectMultiCtx && this._connectMultiCtx.timer) {
      clearTimeout(this._connectMultiCtx.timer);
      this._connectMultiCtx = null;
    }
    this.connecting = false;
    if (this._handleId === null) {
      const h = this._handleSet;
      if (h && typeof h.close === 'function') {
        // Plain JS handle: Node calls handle.close(cb); 'close' is emitted
        // by the stream machinery when the callback runs.
        h.close(() => callback(err));
        return;
      }
      callback(err);
      return;
    }
    this._closeCb = callback;
    this._closeErr = err;
    if (err) {
      // Match Node's Socket._destroy: emit 'error' on nextTick (before Promise
      // microtasks) while 'close' waits for uv_close (event type 2). Setting
      // errorEmitted prevents destroyImpl's emitErrorNT from emitting twice.
      process.nextTick(() => {
        const r = this._readableState;
        const w = this._writableState;
        if ((w && w.errorEmitted) || (r && r.errorEmitted)) return;
        if (w) w.errorEmitted = true;
        if (r) r.errorEmitted = true;
        this.emit('error', err);
      });
    }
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
        if (this._httpAgentFree) {
          this.destroy();
          return;
        }
        this._unrefTimer();
        this.bytesRead += data.length;
        if (this._onread) {
          this._deliverOnRead(data);
        } else {
          // Always push the raw Buffer; setEncoding() installs a StringDecoder
          // on the readable state (decodeChunk), which carries a partial
          // multibyte character across the 64 KiB read boundary. Decoding each
          // chunk eagerly with .toString() would split chars at the boundary
          // (test-net-large-string: 34002 chars instead of 34000).
          if (!this.push(Buffer.from(data))) {
            if (this._reading && this._handleId !== null) {
              this._reading = false;
              net.readStop(this._handleId);
            }
          }
        }
      }
    } else if (type === 1) {
      // Stale-handle guard: a late completion for a handle we already
      // abandoned must not touch the in-flight attempt.
      if (extra !== 0 && this._handleId !== null && extra !== this._handleId) return;
      const mctx = this._connectMultiCtx;
      if (mctx) {
        // Node _unrefTimer: the per-attempt timer is cleared on EVERY
        // completion (success and failure).
        if (mctx.timer) { clearTimeout(mctx.timer); mctx.timer = null; }
        if (code < 0) {
          // This attempt failed: record it (the in-flight index is
          // ctx.current, incremented after) and try the next address.
          this.connecting = false;
          this._connecting = false;
          const failed = mctx.addresses[mctx.current];
          const fex = new Error(
            `connect ${net.errName(code)} ${failed.address}:${mctx.port}`);
          fex.code = net.errName(code);
          fex.errno = code;
          fex.syscall = 'connect';
          fex.address = failed.address;
          fex.port = mctx.port;
          mctx.errors.push(fex);
          this.emit('connectionAttemptFailed', failed.address, mctx.port,
            failed.family, fex.code);
          net.close(this._handleId);
          this._handleId = null;
          this._newHandle('tcp');
          mctx.current++;
          this._nextConnectAttempt(mctx);
          return;
        }
        // Success: abandon the remaining attempts before afterConnect runs.
        this._connectMultiCtx = null;
      }
      this.connecting = false;
      this._connecting = false;
      this._connectingState = KOPEN;
      if (code < 0) {
        const target = this._connectHost ?? '';
        const portPart = this._connectPort !== undefined ? `:${this._connectPort}` : '';
        const ex = errWithCode(Error, net.errName(code),
          `connect ${net.errName(code)} ${target}${portPart}`);
        ex.code = net.errName(code);
        ex.errno = code;
        ex.syscall = 'connect';
        ex.address = this._connectHost ?? undefined;
        if (this._connectPort !== undefined) ex.port = this._connectPort;
        process.nextTick(() => this.destroy(ex));
        return;
      }
      this._refreshRemoteName();
      this._startReading();
      // Node's afterConnect: apply the socket's stored TCP options (set via
      // connect({noDelay/keepAlive}) or setNoDelay/setKeepAlive while
      // connecting) through the _handle facade.
      if (this._pendingTos !== undefined) {
        net.setTypeOfService(this._handleId, this._pendingTos);
      }
      if (this[kSetNoDelay] && this._handle && this._handle.setNoDelay) {
        this._handle.setNoDelay(true);
      }
      if (this[kSetKeepAlive] && this._handle && this._handle.setKeepAlive) {
        this._handle.setKeepAlive(true, this[kSetKeepAliveInitialDelay],
          this[kSetKeepAliveInterval], this[kSetKeepAliveCount]);
      }
      if (this._perfConnectStart !== undefined && this._connectPort !== undefined) {
        const startTime = this._perfConnectStart;
        this._perfConnectStart = undefined;
        recordNetEntry('connect', startTime, {
          host: this._connectHost || 'localhost',
          port: this._connectPort,
          family: this._connectFamily || 4,
          localAddress: this.localAddress,
          localPort: this.localPort,
        });
      }
      this.emit('connect');
      this.emit('ready');
      if (this._connectCb) { const cb = this._connectCb; this._connectCb = null; cb.call(this); }
      // Flush writes queued by _write() while connecting (http.get writes
      // its request head before the 'connect' event; flush after connect/ready
      // so write callbacks cannot fire before the 'connect' event).
      if (this._pendingWrites && this._pendingWrites.length > 0) {
        const pw = this._pendingWrites;
        this._pendingWrites = [];
        for (const w of pw) this._write(w.chunk, w.encoding, w.callback);
      }
    } else if (type === 2) {
      // Ignore a close event for a handle we already abandoned (a failed
      // happy-eyeballs attempt whose uv handle was retired in favour of a
      // fresh one — its close arrives after the new handle is in flight and
      // must not null that handle out).
      if (extra !== 0 && this._handleId !== null && extra !== this._handleId) return;
      this._handleId = null;
      if (this._closeCb) {
        const cb = this._closeCb;
        const closeErr = this._closeErr;
        this._closeCb = null;
        this._closeErr = null;
        cb(closeErr ?? null);
      }
    } else if (type === 3) {
      if (this._onread) {
        if (typeof this._onread.buffer === 'function') {
          this._onread.buffer();
        }
        if (this._onreadQueue && this._onreadQueue.length > 0) {
          this._onreadPendingEof = true;
          return;
        }
      }
      // Readable EOF. Skip push(null) if the readable side already ended
      // (e.g. finish() ended it first via push(null) — test-net-socket-
      // byteswritten races server FIN against the local end()).
      if (!this.readableEnded) {
        this.push(null);
        this.read(0);
      }
    } else if (type === 4) {
      this._hadError = true;
      // Node's error message for a socket read error is
      // "<syscall> <CODE>" (libuv exceptionToError: `${syscall} ${code}`),
      // e.g. "read ECONNRESET" (test-net-socket-reset-send) and
      // "write EPIPE" on the write path.
      const err = new Error('read ' + net.errName(code));
      err.code = net.errName(code);
      err.errno = code;
      err.syscall = 'read';
      process.nextTick(() => this.destroy(err));
    } else if (type === 6) {
      const cb = this._writes.get(extra);
      if (cb) {
        this._writes.delete(extra);
        if (code < 0) {
          const err = errFor(code, 'write');
          cb(err);
          this.destroy(err);
        } else {
          cb();
        }
      }
    } else if (type === 7) {
      if (this._finalCb) { const cb = this._finalCb; this._finalCb = null; cb(); }
      process.nextTick(() => this._checkEofTeardown());
    }
  }

  _startReading() {
    if (this._reading || this._handleId === null) return;
    if (!this.readable) return;
    if (!this._pendingRead && this._readableState && this._readableState.flowing === false) return;
    if (this.connecting) { this._pendingRead = true; return; }
    this._pendingRead = false;
    this._reading = true;
    try {
      net.readStart(this._handleId);
    } catch (err) {
      this._reading = false;
      this.destroy(err);
    }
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
    this._perfConnectStart = perfNow();
    const opts = normalizeConnectArgs(args);
    if (this._boundSource && (opts.localAddress !== undefined || opts.localPort !== undefined)) {
      // The adopted handle already owns the local endpoint.
      throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
        "The property 'options.localAddress' is not supported. Received a bound handle");
    }
    if (opts.signal !== undefined) {
      validateAbortSignal(opts.signal, 'options.signal');
      if (opts.signal.aborted) {
        process.nextTick(() => {
          if (!this.destroyed) {
            this.destroy(new AbortError(undefined, { cause: opts.signal.reason }));
          }
        });
        return this;
      }
      if (!this._signalHooked || this._signalHooked !== opts.signal) {
        this._signalHooked = opts.signal;
        const onAbort = () => {
          if (!this.destroyed) {
            this.destroy(new AbortError(undefined, { cause: opts.signal.reason }));
          }
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        this.once('close', () => opts.signal.removeEventListener('abort', onAbort));
      }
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
    if (opts.autoSelectFamily !== undefined) this.autoSelectFamily = opts.autoSelectFamily;
    if (opts.autoSelectFamilyAttemptTimeout !== undefined) {
      const t = opts.autoSelectFamilyAttemptTimeout;
      if (typeof t !== 'number' || !(t >= 1)) {
        throw new codes.ERR_OUT_OF_RANGE('autoSelectFamilyAttemptTimeout', '>= 1', t);
      }
      this.autoSelectFamilyAttemptTimeout = t;
    }
    if (opts.blockList) this.blockList = opts.blockList;
    if (opts.onread) this._onread = opts.onread;

    if (opts.path) {
      this._connectHost = opts.path;
      this._connectPort = undefined;
      const rc = net.connectPipe(this._handleId, opts.path);
      if (rc < 0) {
        process.nextTick(() => this.destroy(errFor(rc, 'connect', opts.path)));
      }
      return this;
    }

    const host = opts.host ?? '127.0.0.1';
    this._connectHost = host;
    this._connectPort = opts.port;
    const family = opts.family || 0;
    const doConnect = (err, ip, fam, addresses) => {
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
      if (typeof ip !== 'string' || isIP(ip) === 0) {
        const e = errWithCode(TypeError, 'ERR_INVALID_IP_ADDRESS',
          `Invalid IP address: ${String(ip)}`);
        process.nextTick(() => this.destroy(e));
        return;
      }
      // Node's internalConnect: after a successful lookup the connect-failure
      // message uses the RESOLVED address (`connect ECONNREFUSED ::1:port`,
      // not the hostname) — test-net-autoselectfamily-default asserts it.
      this._connectHost = ip;
      if (this.blockList && this.blockList.check(ip, `ipv${fam}`)) {
        const e = errWithCode(Error, 'ERR_IP_BLOCKED',
          `Access to network address '${ip}' has been blocked by the NetworkInterfaces blocklist`);
        e.address = ip;
        process.nextTick(() => this.destroy(e));
        return;
      }
      // Bind local endpoint before connecting, if requested.
      if (opts.localAddress != null || opts.localPort != null) {
        const rcBind = net.bindClient(this._handleId, opts.localAddress ?? '', opts.localPort ?? 0);
        if (rcBind < 0) {
          const e = bindErr(rcBind, 'bind', opts.localAddress ?? '', opts.localPort ?? 0);
          process.nextTick(() => this.destroy(e));
          return;
        }
      }
      if (family === 0 && this.autoSelectFamily &&
          opts.localAddress == null && addresses && addresses.length > 1) {
        this._connectMultiple(addresses);
        return;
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
          doConnect(null, first.address, first.family, addresses);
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
        doConnect(null, chosen.address, chosen.family, addresses);
      });
    }
    return this;
  }

  // Node net.js lookupAndConnectMultiple (Happy Eyeballs / autoSelectFamily):
  // when family is unspecified and autoSelectFamily is on, every resolved
  // address is attempted in order with a per-attempt timer; the first
  // successful connection wins and the rest are abandoned. `addresses` is the
  // dns.lookup(all: true) result.
  _connectMultiple(addresses) {
    // Dedupe and interleave by address family (Node's calculateFamilyForList
    // + interleave): first-seen family leads, alternates thereafter.
    const seen = new Set();
    const deduped = [];
    for (const a of addresses) {
      const key = `${a.address}|${a.family}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(a);
    }
    const ipv6 = deduped.filter((a) => a.family === 6);
    const ipv4 = deduped.filter((a) => a.family !== 6);
    let list;
    if (ipv6.length && ipv4.length) {
      // totalFamilyCounts-based ordering: start with the larger family, then
      // interleave.
      const first = (addresses[0] && addresses[0].family === 6) ? ipv6 : ipv4;
      const second = first === ipv6 ? ipv4 : ipv6;
      list = [];
      for (let i = 0; i < Math.max(first.length, second.length); i++) {
        if (i < first.length) list.push(first[i]);
        if (i < second.length) list.push(second[i]);
      }
    } else {
      list = deduped;
    }
    if (list.length === 1) {
      this._connectHost = list[0].address;
      net.connect(this._handleId, list[0].address, this._connectPort, list[0].family);
      return;
    }
    const ctx = {
      addresses: list,
      current: 0,
      port: this._connectPort,
      timeout: this.autoSelectFamilyAttemptTimeout,
      timer: null,
      errors: [],
    };
    this._connectMultiCtx = ctx;
    this.autoSelectFamilyAttemptedAddresses = [];
    this._nextConnectAttempt(ctx);
  }

  _nextConnectAttempt(ctx) {
    if (ctx.current >= ctx.addresses.length) {
      // All attempts failed: Node emits ALL connection attempts failed with an
      // AggregateError whose message/code come from the first error
      // (test-net-autoselectfamily asserts err.name === 'AggregateError').
      this._connectMultiCtx = null;
      const first = ctx.errors[0];
      const msg = first ? first.message : 'All connection attempts failed';
      let err;
      if (typeof AggregateError === 'function') {
        err = new AggregateError(ctx.errors, msg);
      } else {
        err = new Error(msg);
        err.name = 'AggregateError';
        err.errors = ctx.errors;
      }
      err.code = first ? first.code : 'ECONNREFUSED';
      if (first) {
        if (first.address !== undefined) err.address = first.address;
        if (first.port !== undefined) err.port = first.port;
      }
      err.syscall = 'connect';
      process.nextTick(() => this.destroy(err));
      return;
    }
    const entry = ctx.addresses[ctx.current];
    this.autoSelectFamilyAttemptedAddresses.push(`${entry.address}:${ctx.port}`);
    this.emit('connectionAttempt', entry.address, ctx.port, entry.family);
    // Node internalConnectMultiple re-arms connecting before every attempt:
    // the type-1 handler clears it on each completion (failures included), so
    // attempt N+1's per-attempt timer callback needs it set.
    this.connecting = true;
    this._connecting = true;
    this._connectingState = KCONNECTING;
    this._connectHost = entry.address;
    this._connectAttemptIndex = ctx.current;
    // Per-attempt timer (not for the final address — Node only times attempts
    // that have a successor).
    if (ctx.current < ctx.addresses.length - 1) {
      const attemptIndex = ctx.current;
      const timer = setTimeout(() => {
        if (this._connectMultiCtx !== ctx || ctx.current !== attemptIndex) return;
        if (!this.connecting) return;
        ctx.timer = null;
        const failed = entry;
        const e = new Error(`connect ETIMEDOUT ${failed.address}:${ctx.port}`);
        e.code = 'ETIMEDOUT';
        e.address = failed.address;
        e.port = ctx.port;
        ctx.errors.push(e);
        // Abandon this handle: close it, make a fresh one for the next try.
        net.close(this._handleId);
        this._handleId = null;
        this._newHandle('tcp');
        ctx.current++;
        this._nextConnectAttempt(ctx);
      }, ctx.timeout);
      if (timer && typeof timer.unref === 'function') timer.unref();
      ctx.timer = timer;
    } else {
      ctx.timer = null;
    }
    net.connect(this._handleId, entry.address, ctx.port, entry.family);
  }

  get localAddress() {
    if (this._cachedLocalAddress !== undefined) return this._cachedLocalAddress;
    if (this._handleId === null) return undefined;
    const a = this.address();
    return typeof a === 'string' ? a : (a && typeof a === 'object' ? a.address : undefined);
  }
  set localAddress(v) { this._cachedLocalAddress = v; }

  get localPort() {
    if (this._cachedLocalPort !== undefined) return this._cachedLocalPort;
    if (this._handleId === null) return undefined;
    const a = this.address();
    return a && typeof a === 'object' ? a.port : undefined;
  }
  set localPort(v) { this._cachedLocalPort = v; }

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

  // Node parity (net.js Socket.prototype.setNoDelay): routes through the
  // _handle facade (tests monkey-patch socket._handle.setNoDelay) and dedups
  // repeated calls against the kSetNoDelay state, so a redundant
  // setNoDelay(true) does not reach the handle (test-net-server-nodelay).
  setTypeOfService(tos) {
    if (typeof tos !== 'number' || Number.isNaN(tos)) {
      const err = new TypeError('The "tos" argument must be of type number.');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    if (!Number.isInteger(tos) || tos < 0 || tos > 255) {
      const err = new RangeError('The value of "tos" is out of range. It must be >= 0 and <= 255.');
      err.code = 'ERR_OUT_OF_RANGE';
      throw err;
    }
    this._pendingTos = tos;
    if (this._handleId !== null && !this.connecting) {
      net.setTypeOfService(this._handleId, tos);
    }
    return this;
  }

  getTypeOfService() {
    if (this._handleId !== null && !this.connecting) {
      return net.getTypeOfService(this._handleId);
    }
    return this._pendingTos || 0;
  }

  setNoDelay(nodelay = true) {
    const enable = Boolean(nodelay);
    const handle = this._handle;
    if (handle === null) {
      this[kSetNoDelay] = enable;
      return this;
    }
    if (handle.setNoDelay && enable !== this[kSetNoDelay]) {
      this[kSetNoDelay] = enable;
      handle.setNoDelay(enable);
    }
    return this;
  }

  // Node parity (net.js Socket.prototype.setKeepAlive): the handle contract
  // takes the initial delay in SECONDS (Node converts ms -> s with ~~(ms/1000)
  // and the C++ binding converts back to ms). Dedup against kSetKeepAlive /
  // kSetKeepAliveInitialDelay mirrors Node's logic (test-net-server-keepalive).
  setKeepAlive(enable = true, initialDelayMsecs = 0, intervalMsecs, probeCount) {
    // Node net.js: an options object as the first argument is equivalent to
    // the positional form { enable, initialDelay, interval, count }.
    if (enable !== null && typeof enable === 'object') {
      const opts = enable;
      enable = opts.enable ?? true;
      initialDelayMsecs = opts.initialDelay ?? 0;
      intervalMsecs = opts.interval;
      probeCount = opts.count;
    }
    enable = Boolean(enable);
    const initialDelay = Math.max(0, (initialDelayMsecs / 1000) | 0);
    const interval = intervalMsecs === undefined ? undefined : (intervalMsecs / 1000) | 0;
    const count = probeCount === undefined ? undefined : probeCount | 0;
    if (this[kSetKeepAlive] === enable &&
        (!enable || (this[kSetKeepAliveInitialDelay] === initialDelay &&
                     this[kSetKeepAliveInterval] === interval &&
                     this[kSetKeepAliveCount] === count))) {
      return this;
    }
    this[kSetKeepAlive] = enable;
    this[kSetKeepAliveInitialDelay] = initialDelay;
    this[kSetKeepAliveInterval] = interval;
    this[kSetKeepAliveCount] = count;
    const handle = this._handle;
    // Before 'connect' Node records the options in the socket state; the
    // handle only sees them once afterConnect applies them.
    if (handle === null || this.connecting || !handle.setKeepAlive) return this;
    handle.setKeepAlive(enable, initialDelay, interval, count);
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

  _unrefTimer() {
    if (this.timeout > 0 && this._timer && !this.destroyed) {
      clearTimeout(this._timer);
      this._timer = setTimeout(() => {
        this._timer = null;
        this._onTimeout();
      }, this.timeout);
      this._timer.unref();
    }
  }

  // Node's net.js destroys the socket once both sides of the stream are done
  // (readable ended by the remote EOF, writable finished by end()/shutdown).
  // Without this the uv handle stays open forever after a completed
  // exchange, keeping the event loop alive (net-compat timeouts).
  _checkEofTeardown() {
    if (this.destroyed) return;
    if (this._readableState && this._readableState._didEmitEnd && this.writableFinished) {
      this.destroy();
    }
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
    if (this._handleId !== null) {
      net.ref(this._handleId);
    } else if (this._handleSet && typeof this._handleSet.ref === 'function') {
      this._handleSet.ref();
    }
    return this;
  }
  unref() {
    this._refed = false;
    if (this._handleId !== null) {
      net.unref(this._handleId);
    } else if (this._handleSet && typeof this._handleSet.unref === 'function') {
      this._handleSet.unref();
    }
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
    // An explicit resume() lifts a pauseOnConnect freeze; the automatic resume
    // triggered by attaching a 'data' listener (_autoResuming) does not.
    if (this._pauseOnConnect) {
      if (this._autoResuming === true) return this;
      this._pauseOnConnect = false;
    }
    const res = Duplex.prototype.resume.call(this);
    if (this._onread && this._onreadQueue && this._onreadQueue.length > 0) {
      this._drainOnReadQueue();
    }
    this._startReading();
    return res;
  }

  _deliverOnRead(data) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    let off = 0;
    while (off < u8.byteLength) {
      if (this._readableState && this._readableState.flowing === false) {
        if (!this._onreadQueue) this._onreadQueue = [];
        this._onreadQueue.push(u8.subarray(off));
        return;
      }
      const target = typeof this._onread.buffer === 'function'
        ? this._onread.buffer()
        : this._onread.buffer;
      const nread = Math.min(u8.byteLength - off, target.byteLength);
      if (nread === 0) break;
      target.set(u8.subarray(off, off + nread), 0);
      off += nread;
      const ret = this._onread.callback.call(this, nread, target);
      if (ret === false) {
        this.pause();
      }
    }
  }

  _drainOnReadQueue() {
    while (this._onreadQueue && this._onreadQueue.length > 0) {
      if (this._readableState && this._readableState.flowing === false) return;
      const chunk = this._onreadQueue.shift();
      this._deliverOnRead(chunk);
    }
    if (this._onreadPendingEof && (!this._onreadQueue || this._onreadQueue.length === 0)) {
      this._onreadPendingEof = false;
      if (!this.readableEnded) {
        this.push(null);
        this.read(0);
      }
    }
  }

  get bufferSize() { return this._writableState ? this._writableState.length : 0; }

  _undestroy() {
    // Reset the stream destroy bookkeeping so a destroyed socket can reconnect.
    this.destroyed = false;
    this._writableState.destroyed = false;
    this._readableState.destroyed = false;
    this._writableState.ending = false;
    this._writableState.ended = false;
    this._writableState.finished = false;
    if (this._writableState) {
      this._writableState.ending = false;
      this._writableState.ended = false;
      this._writableState.finished = false;
    }
    this._writableState.needDrain = false;
    this._writableState.length = 0;
    this._writableState.buffered = [];
    this._writableState.bufferedIndex = 0;
    this._writableState.bufferedRequestCount = 0;
    this._writableState.writing = false;
    this._writableState.corked = 0;
    this._writableState.finalCalled = false;
    this._writableState.prefinished = false;
    this._readableState.ended = false;
    this._readableState.ending = false;
    this._readableState.endEmitted = false;
    this._readableState.length = 0;
    this._readableState.buffer = [];
    if (this._readableState) {
      this._readableState.ended = false;
      this._readableState.endEmitted = false;
      this._readableState._didEmitEnd = false;
    }
    this.readable = true;
    this.writable = true;
    this._reading = false;
  }
}

class ERR_STREAM_DESTROYED2 extends Error {
  constructor() { super('Cannot call write after a stream was destroyed'); this.code = 'ERR_STREAM_DESTROYED'; }
}

// Node's ERR_SOCKET_CLOSED: a plain Error (Node's base code ctor name is
// 'Error'), code 'ERR_SOCKET_CLOSED', message 'Socket is closed'.
class ERR_SOCKET_CLOSED extends Error {
  constructor() { super('Socket is closed'); this.code = 'ERR_SOCKET_CLOSED'; }
}

function errFor(code, syscall) {
  const err = new Error(net.strError(code) + ': ' + net.errName(code));
  err.code = net.errName(code);
  err.errno = code;
  err.syscall = syscall;
  return err;
}

// Node net.js listenInCluster: binding support for `listen({ fd })`, set by the
// native binding at startup. The fd we hand to the binding is the caller's OWN
// fd, so a listen() on it fails with the real errno (EINVAL for a pipe /
// ENOTSOCK for a non-socket) and is reported asynchronously via 'error'.
function serverHasFdSupport() {
  return typeof net.listenFd === 'function';
}

// Node net.js listenInCluster/deferListen errors: EADDRNOTAVAIL/EADDRINUSE
// report syscall 'listen' plus the bound address/port (test-net-better-error-
// messages-listen asserts e.address/e.port/e.syscall on a failed listen).
function bindErr(code, syscall, address, port) {
  const err = errFor(code, 'listen');
  if (address !== undefined && address !== null) err.address = address;
  if (port !== undefined && port !== null && port >= 0) err.port = port;
  const loc = address ? (port !== undefined && port !== null && port >= 0 ? ` ${address}:${port}` : ` ${address}`) : '';
  err.message = `listen ${err.code}: ${net.strError(code)}${loc}`;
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
  const rest = (args.length === 1 && Array.isArray(args[0])) ? args[0].slice() : args.slice();
  let cb;
  if (typeof rest[rest.length - 1] === 'function') cb = rest.pop();
  const first = rest[0];
  if (first === undefined && rest.length === 0) {
    throw new ERR_MISSING_ARGS_NET();
  }
  if (typeof first === 'string') {
    const trimmed = first.trim();
    const asNum = trimmed.length > 0 ? Number(trimmed) : NaN;
    if (!Number.isNaN(asNum) && asNum >= 0) {
      opts.port = asNum;
      if (typeof rest[1] === 'string') opts.host = rest[1];
    } else {
      opts.path = first;
      if (rest[1] && typeof rest[1] === 'object') Object.assign(opts, rest[1]);
    }
  } else if (typeof first === 'number') {
    opts.port = first;
    if (typeof rest[1] === 'string') opts.host = rest[1];
  } else if (first && typeof first === 'object') {
    Object.assign(opts, first);
  } else {
    throw new codes.ERR_INVALID_ARG_TYPE('options', ['string', 'number', 'object'], first);
  }
  // An options object (connect(address) / connect({ port, host, ... })) is a
  // valid first argument on its own; only bare primitives must carry a
  // port/path (test-net-socket-connect-without-cb passes server.address()).
  if (opts.path === undefined && opts.port === undefined) {
    throw new ERR_MISSING_ARGS_NET();
  }
  // Node net.js normalizeArgs: Duplex option keys (objectMode,
  // readableObjectMode, writableObjectMode) are rejected on a socket.
  for (const invalidKey of ['objectMode', 'readableObjectMode', 'writableObjectMode']) {
    if (opts[invalidKey] !== undefined) {
      throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
        `The property 'options.${invalidKey}' is not supported. Received ${opts[invalidKey]}`);
    }
  }
  // Node validates path only in the pipe case (`!!path`); http's Agent
  // passes `path: null` for TCP connections, so null/undefined must pass.
  if (opts.path != null) validateString(opts.path, 'options.path');
  if (opts.port !== undefined) opts.port = validatePort(opts.port, 'options.port');
  // Node's getaddrinfo hints validation: only the DNS flag bits are legal.
  if (opts.hints !== undefined) {
    const dns = require('dns');
    const valid = dns.ADDRCONFIG | dns.V4MAPPED | dns.ALL | dns.VERBATIM;
    if (typeof opts.hints !== 'number' || !Number.isInteger(opts.hints) ||
        (opts.hints & ~valid) !== 0) {
      throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
        `The argument 'hints' is invalid. Received ${opts.hints}`);
    }
  }
  if (opts.host !== undefined) {
    if (typeof opts.host !== 'string') {
      throw new codes.ERR_INVALID_ARG_TYPE('options.host', 'string', opts.host);
    }
    if (opts.host.includes('\0')) {
      throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
        "The property 'options.host' must be a string without null bytes.");
    }
  }
  // server.address() reports family as the string 'IPv4'/'IPv6' (family 6
  // included); Node maps those back to numbers before validating.
  if (opts.family === 'IPv4') opts.family = 4;
  else if (opts.family === 'IPv6') opts.family = 6;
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
    this.listening = false;
    this.maxConnections = Infinity;
    this.allowHalfOpen = !!options.allowHalfOpen;
    // Node net.Server options (net.js Server constructor).
    this.noDelay = Boolean(options.noDelay);
    this.keepAlive = Boolean(options.keepAlive);
    this.keepAliveInitialDelay = Math.trunc((options.keepAliveInitialDelay | 0) / 1000);
    this.keepAliveInterval = options.keepAliveInterval === undefined
      ? undefined : Math.trunc((options.keepAliveInterval | 0) / 1000);
    this.keepAliveCount = options.keepAliveCount === undefined
      ? undefined : options.keepAliveCount | 0;
    this.pauseOnConnect = !!options.pauseOnConnect;
    this.blockList = options.blockList;
    if (options.blockList !== undefined && !BlockList.isBlockList(options.blockList)) {
      throw new codes.ERR_INVALID_ARG_TYPE('options.blockList', 'net.BlockList', options.blockList);
    }
    this._closeCallbacks = [];
    this._closing = false;
    this._handleClosed = false;
    this._listenId = 0;
    // see Socket._refed: unref() before listen() must apply to the handle
    // once it is created.
    this._refed = true;
    this._type = options.path !== undefined ? 'pipe' : 'tcp';
    this._typeExplicit = options.path !== undefined;
  }

  _newHandle(type) {
    this._closing = false;
    this._handleClosed = false;
    this._handleId = net.createTcp(type === 'pipe' ? 1 : 0);
    net.setJSObject(this._handleId, this);
    // Node's Server listens through a uv TCP/pipe server handle, exposed to
    // process.getActiveResourcesInfo() as TCPServerWrap / PipeWrap.
    net.registerHandle(this._handleId,
                       type === 'pipe' ? 'PipeWrap' : 'TCPServerWrap');
    if (!this._refed) net.unref(this._handleId);
  }

  _detachForTransfer() {
    const fd = net.detachFd(this._handleId);
    if (fd < 0) {
      const err = new Error('Server handle is not transferable');
      err.code = 'ERR_WORKER_HANDLE_NOT_TRANSFERABLE';
      throw err;
    }
    const isPipe = this._type === 'pipe';
    this._handleId = null;
    this.listening = false;
    return {
      __corkNetTransfer: 'server',
      fd,
      isPipe,
      allowHalfOpen: !!this.allowHalfOpen,
      pauseOnConnect: !!this.pauseOnConnect,
    };
  }

  // Node's StreamBase.onconnection contract: the binding accepts a connection
  // and the server handle's onconnection(status, clientHandle) is invoked with
  // the client handle (the client socket's facade). Node's net.js replaces
  // `server._handle.onconnection` in tests to observe option propagation, so
  // Cork must route accepts through the facade property (looked up per-event,
  // matching Node's C++ handle->onconnection dispatch).
  _onConnection(clientHandleId) {
    const client = new SocketImpl({ allowHalfOpen: this.allowHalfOpen });
    client._handleId = clientHandleId;
    client._socketKind = this._type === 'pipe' ? 'pipe' : 'tcp';
    client.server = this;
    net.setJSObject(clientHandleId, client);
    net.registerHandle(clientHandleId,
                       this._type === 'pipe' ? 'PipeWrap' : 'TCPSocketWrap');
    const h = this._handle;
    const oc = h ? h.onconnection : null;
    if (typeof oc === 'function') {
      // Stash the SocketImpl on the facade so the default onconnection can
      // recover it (tests pass the same facade object through).
      client._handle.__socket = client;
      oc.call(h, 0, client._handle);
    }
  }

  // The default facade onconnection handler (Node's net.js onconnection).
  _onAccept(client, clientHandle) {
    if (this._connections >= this.maxConnections) {
      // Node's StreamBase onconnection drop path emits the connection info
      // (test-net-server-drop-connections asserts all six fields). Read the
      // socket names BEFORE closing the handle — the binding returns null
      // names once the handle is closing/closed.
      client._refreshRemoteName();
      const dropData = {
        localAddress: client.localAddress,
        localPort: client.localPort,
        remoteAddress: client.remoteAddress,
        remotePort: client.remotePort,
        remoteFamily: client.remoteFamily,
        localFamily: client.localFamily,
      };
      this.emit('drop', dropData);
      client.destroy();
      return;
    }
    // Node net.js onconnection: server-level options apply to the client handle.
    if (this.noDelay && clientHandle.setNoDelay) {
      client[kSetNoDelay] = true;
      clientHandle.setNoDelay(true);
    }
    if (this.keepAlive && clientHandle.setKeepAlive) {
      client[kSetKeepAlive] = true;
      client[kSetKeepAliveInitialDelay] = this.keepAliveInitialDelay;
      clientHandle.setKeepAlive(true, this.keepAliveInitialDelay,
        this.keepAliveInterval, this.keepAliveCount);
    }
    this._connections++;
    client._netServer = this;
    client._refreshRemoteName();
    // Server-level blockList: reject connections from blocked addresses.
    if (this.blockList && client.remoteAddress) {
      const fam = isIP(client.remoteAddress);
      if (fam && this.blockList.check(client.remoteAddress, `ipv${fam}`)) {
        client.destroy();
        return;
      }
    }
    // pauseOnConnect: the socket must not read until resume() is called
    // explicitly, even if the connection handler attaches a 'data' listener
    // (test-net-server-pause-on-connect asserts no 'data' event before resume).
    client._pauseOnConnect = this.pauseOnConnect;
    this.emit('connection', client);
    if (!this.pauseOnConnect && !client.destroyed && client._handleId !== null) client._startReading();

    // Node's net.js onconnection: once the ConnectionListener returns, honor
    // a pending reads start requested by push(null) when the consumer is gone
    // (a 'readable'-only reader attaches during the callback). Deferred a tick
    // so the handler's listeners are registered first. Skipped under
    // pauseOnConnect (resume() is the only trigger).
    if (!this.pauseOnConnect) process.nextTick(() => client._startReading());
  }

  _onNetEvent(type, data, code, extra) {
    if (type === 5) {
      this._onConnection(extra);
    } else if (type === 4) {
      process.nextTick(() => this.emit('error', errFor(code, 'accept')));
    } else if (type === 2) {
      if (extra !== 0 && this._handleId !== null && extra !== this._handleId) return;
      this._handleId = null;
      this.listening = false;
      this._handleClosed = true;
      this._emitCloseIfDrained();
    }
  }

  listen(...args) {
    const parsedListen = parseListenArgs(args);
    const { port, host, path, bound, ipv6Only, signal, backlog, fd, readableAll, writableAll, reusePort } = parsedListen;
    let cb = parsedListen.cb;
    if (cb !== undefined && typeof cb !== 'function') {
      throw new codes.ERR_INVALID_ARG_TYPE('cb', 'function', cb);
    }
    if (typeof cb === 'function' && globalThis.__corkAlsHook) {
      const snap = globalThis.__corkAlsHook.capture();
      if (snap && snap.size > 0) {
        const origCb = cb;
        cb = function (...cbArgs) {
          return globalThis.__corkAlsHook.runWith(snap, () => origCb.apply(this, cbArgs));
        };
      }
    }
    // Node's addServerAbortSignalOption: validate options.signal (sync throw),
    // close the server when it aborts, clean up the listener on 'close'.
    if (signal !== undefined) {
      validateAbortSignal(signal, 'options.signal');
      if (signal.aborted) {
        process.nextTick(() => this.close());
        return this;
      }
      const onAborted = () => { this.close(); };
      signal.addEventListener('abort', onAborted, { once: true });
      this.once('close', () => signal.removeEventListener('abort', onAborted));
    }
    // options.fd: Node binds the server to an existing fd (net.js listenInCluster
    // with binding fd support). A caller's fd that is not a socket must fail
    // asynchronously with EINVAL/ENOTSOCK (test-net-listen-fd0). We hand the
    // fd to the binding as-is and report the real errno via 'error'.
    if (fd !== undefined) {
      this._type = 'tcp';
      this._newHandle('tcp');
      const rc = serverHasFdSupport() ? net.listenFd(this._handleId, fd) : -22 /* UV_EINVAL */;
      if (rc !== 0) {
        // Close the freshly created handle so the loop stays exitable
        // (Node's listenInCluster teardown path on bind/listen failure).
        net.close(this._handleId);
        this._handleId = null;
        process.nextTick(() => this.emit('error', errFor(rc, 'listen')));
        return this;
      }
      return this._finishListen(++this._listenId, cb, backlog);
    }
    if (this.listening) {
      throw errWithCode(Error, 'ERR_SERVER_ALREADY_LISTEN', 'Server is already listening');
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
      return this._finishListen(id, cb, backlog);
    }
    if (this._handleId === null) {
      this._newHandle(path ? 'pipe' : this._type);
    }
    if (reusePort && !path && typeof net.setReusePort === 'function') {
      const rcReuse = net.setReusePort(this._handleId, 1);
      if (rcReuse < 0) {
        process.nextTick(() => this.emit('error', errFor(rcReuse, 'setsockopt')));
        return this;
      }
    }
    if (path) {
      this._connectionKey = `-1:${path}:-1`;
      const rc = net.bind(this._handleId, path, 0, 0, 0);
      if (rc < 0) {
        process.nextTick(() => this.emit('error', bindErr(rc, 'bind', path, -1)));
        return this;
      }
      if (readableAll || writableAll) {
        net.pipeChmod(this._handleId, readableAll ? 1 : 0, writableAll ? 1 : 0);
      }
      return this._finishListen(id, cb, backlog);
    }
    const fam = !host ? 6 : (isIP(host) === 6 || ipv6Only ? 6 : 0);
    if (!host || isIP(host)) {
      const bindHost = host || (fam === 6 ? '::' : '0.0.0.0');
      this._connectionKey = `${fam === 6 ? 6 : 4}:${bindHost}:${port ?? 0}`;
      const rc = net.bind(this._handleId, bindHost,
        port ?? 0, ipv6Only ? 1 : 0, fam);
      if (rc < 0) {
        process.nextTick(() => this.emit('error', bindErr(rc, 'bind', bindHost, port)));
        return this;
      }
      return this._finishListen(id, cb, backlog);
    }
    const dns = require('dns');
    dns.lookup(host, { family: fam || 0, all: true }, (err, addresses) => {
      if (this._listenId !== id) return;
      if (err) { this.emit('error', err); return; }
      const chosen = (addresses && addresses[0]) || null;
      if (!chosen) {
        this.emit('error', errForCode('ENOTFOUND', 'getaddrinfo', host));
        return;
      }
      const keyFam = chosen.family === 6 ? 6 : 4;
      this._connectionKey = `${keyFam}:${chosen.address}:${port ?? 0}`;
      const rc = net.bind(this._handleId, chosen.address, port ?? 0,
        ipv6Only ? 1 : 0, chosen.family === 6 ? 6 : 0);
      if (rc < 0) {
        this.emit('error', bindErr(rc, 'bind', chosen.address, port));
        return;
      }
      this._finishListen(id, cb, backlog);
    });
    return this;
  }

  _finishListen(id, cb, backlog) {
    if (this._listenId !== id) return this;
    // Node passes backlog || 511 (kernel rounds up to a power of two).
    const rc = net.listen(this._handleId, (backlog && backlog > 0) ? backlog : 511);
    if (rc !== 0) {
      process.nextTick(() => this.emit('error', errFor(rc, 'listen')));
      return this;
    }
    this.listening = true;
    process.nextTick(() => {
      // Node's emitListeningNT guards on `self._handle`: a close() before the
      // tick suppresses BOTH 'listening' and the listen callback
      // (test-net-listen-close-server{,-callback-is-not-function}).
      if (this._handleId === null) return;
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

  _emitCloseIfDrained() {
    if (!this._closing || !this._handleClosed || this._connections > 0) return;
    this._closing = false;
    process.nextTick(() => {
      const cbs = this._closeCallbacks;
      this._closeCallbacks = [];
      this.emit('close');
      for (const cb of cbs) cb();
    });
  }

  close(cb) {
    if (typeof cb === 'function') this._closeCallbacks.push(cb);
    if (this._handleId !== null) {
      this._closing = true;
      this._handleClosed = false;
      net.close(this._handleId);
      // Node net.js: close() sets server._handle = null synchronously so a
      // queued 'listening' emit is suppressed (emitListeningNT guard) and
      // server.listening becomes false immediately.
      this._handleId = null;
      this.listening = false;
    } else if (!this._closing) {
      process.nextTick(() => {
        const cbs = this._closeCallbacks;
        this._closeCallbacks = [];
        this.emit('close');
        for (const fn of cbs) fn();
      });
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
  async [Symbol.asyncDispose]() {
    await new Promise((resolve) => this.close(resolve));
  }
}

// Lazy prototype accessors for socket._handle / server._handle: return the
// SAME facade object across calls for a given _handleId, null once the handle
// is closed. Internal call sites keep using _handleId; the facade exists for
// JS-visible parity with Node's StreamHandle. The setter mirrors Node (plain
// property): tests assign `socket._handle = null` to simulate a closed handle
// (write-after-close). Defined after the class declarations (class declarations
// are TDZ-bound; a getter referencing SocketImpl before its declaration throws
// "Cannot access 'SocketImpl' before initialization" at module init).
const _origDuplexEmit = Duplex.prototype.emit;
SocketImpl.prototype.emit = function(event, ...args) {
  if (event === 'close' && args.length === 0) {
    const hadErr = Boolean(this._hadError || this._errored || (this._writableState && this._writableState.errored) || (this._readableState && this._readableState.errored));
    return _origDuplexEmit.call(this, 'close', hadErr);
  }
  return _origDuplexEmit.call(this, event, ...args);
};

Object.defineProperty(SocketImpl.prototype, '_handle', {
  get() {
    if ('_handleSet' in this) return this._handleSet;
    const id = this._handleId;
    if (id === null || id === undefined) return null;
    let c = this._handleCache;
    if (!c || c.__id !== id) {
      c = { __id: id, handle: makeSocketHandle(id) };
      this._handleCache = c;
    }
    return c.handle;
  },
  set(v) { this._handleSet = v; },
  configurable: true,
  enumerable: false,
});

Object.defineProperty(ServerImpl.prototype, '_handle', {
  get() {
    if ('_handleSet' in this) return this._handleSet;
    const id = this._handleId;
    if (id === null || id === undefined) return null;
    let c = this._handleCache;
    if (!c || c.__id !== id) {
      c = { __id: id, handle: makeServerHandle(id, this) };
      this._handleCache = c;
    }
    return c.handle;
  },
  set(v) { this._handleSet = v; },
  configurable: true,
  enumerable: false,
});

// net.Server is callable with and without `new`.
ServerImpl.prototype[EventEmitter.captureRejectionSymbol] = function(err, event, sock) {
  if (event === 'connection' && sock) {
    sock.destroy(err);
  } else {
    this.emit('error', err);
  }
};

const Server = makeCallable(ServerImpl);
Server.prototype.listen = ServerImpl.prototype.listen;
Server.prototype.address = ServerImpl.prototype.address;
Server.prototype.close = ServerImpl.prototype.close;
Server.prototype.getConnections = ServerImpl.prototype.getConnections;
Server.prototype.ref = ServerImpl.prototype.ref;
Server.prototype.unref = ServerImpl.prototype.unref;

// Node's toNumber: finite numbers pass through (|0), anything else → 0.
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? (value | 0) : 0;
  return 0;
}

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
  let port, host, path, ipv6Only, backlog, signal, exclusive, fd, readableAll, writableAll, reusePort;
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
    const hasValidFd = typeof first.fd === 'number' && Number.isInteger(first.fd) && first.fd >= 0;
    if (!('port' in first) && !('path' in first) && !hasValidFd) {
      throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
        `The argument 'options' must have the property "port" or "path". Received ${String(first)}`);
    }
    port = first.port;
    host = first.host;
    path = first.path;
    ipv6Only = first.ipv6Only;
    signal = first.signal;
    backlog = first.backlog;
    exclusive = first.exclusive;
    fd = first.fd;
    readableAll = first.readableAll;
    writableAll = first.writableAll;
    reusePort = first.reusePort;
    if (typeof port === 'boolean' || (port === undefined && path !== undefined && typeof path !== 'string') ||
        (fd !== undefined && (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0))) {
      throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
        `The argument 'options' is invalid. Received ${String(first)}`);
    }
  } else if (first !== undefined && first !== null) {
    throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
      `The argument 'options' is invalid. Received ${String(first)}`);
  }
  const backlogFromArgs = toNumber(rest[1]) || toNumber(rest[2]);
  if (backlog === undefined) backlog = backlogFromArgs;
  if (port === null) port = undefined;
  if (port !== undefined) validatePort(port, 'options.port');
  out.port = port;
  out.host = host;
  out.path = path;
  out.ipv6Only = !!ipv6Only;
  out.signal = signal;
  out.backlog = backlog;
  out.exclusive = exclusive; // accepted, ignored (cluster-only semantics)
  out.fd = fd;
  out.readableAll = !!readableAll;
  out.writableAll = !!writableAll;
  out.reusePort = !!reusePort;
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
    // Node treats a null path as "not a pipe" (truthiness check in
    // Server.prototype.listen), so null must not trigger the pipe path.
    for (const key of ['host', 'port', 'ipv6Only', 'reusePort']) {
      if (options.path && options[key] !== undefined) {
        throw errWithCode(TypeError, 'ERR_INVALID_ARG_VALUE',
          `The property 'options.${key}' is not supported when 'options.path' is specified. Received ${JSON.stringify(options[key])}`);
      }
    }
    if (options.path) {
      validateString(options.path, 'options.path');
      this._path = options.path;
      this._isPipe = true;
      this._newHandle('pipe');
      const rc = net.bind(this._handleId, options.path, 0, 0, 0);
      this._checkBindRc(rc, options.path);
    } else {
      const host = options.host === undefined ? (options.ipv6Only ? '::' : '0.0.0.0') : options.host;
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
  }

  _detachForTransfer() {
    const fd = net.detachFd(this._handleId);
    if (fd < 0) {
      const err = new Error('BoundSocket handle is not transferable');
      err.code = 'ERR_WORKER_HANDLE_NOT_TRANSFERABLE';
      throw err;
    }
    const isPipe = !!this._isPipe;
    const p = this._path;
    this._consume();
    return { __corkNetTransfer: 'bound', fd, isPipe, path: p };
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
    return this.destroy();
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
  // Node's createConnection: new Socket(options) carries noDelay/keepAlive
  // into the socket's kSet* state (applied on connect), then .connect(args).
  let opts = null;
  try { opts = normalizeConnectArgs(args); } catch { opts = null; }
  const socket = new SocketImpl(opts ? {
    noDelay: opts.noDelay,
    keepAlive: opts.keepAlive,
    keepAliveInitialDelay: opts.keepAliveInitialDelay,
    allowHalfOpen: opts.allowHalfOpen,
    signal: opts.signal,
    highWaterMark: opts.highWaterMark,
    readableHighWaterMark: opts.readableHighWaterMark,
    writableHighWaterMark: opts.writableHighWaterMark,
  } : {});
  if (args.length >= 1 && args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    return socket.connect(args);
  }
  return socket.connect(...args);
}
const createConnection = connect;

function _adoptTransferred(info) {
  if (info.type) info = info; // unused
  if (info.__corkNetTransfer === 'socket') {
    const sock = new SocketImpl({ allowHalfOpen: info.allowHalfOpen });
    sock._newHandle(info.isPipe ? 'pipe' : 'tcp');
    const rc = net.openFd(sock._handleId, info.fd, false);
    if (rc < 0) throw errFor(rc, 'openFd');
    sock._connectingState = KOPEN;
    sock._refreshRemoteName();
    sock._startReading();
    return sock;
  }
  if (info.__corkNetTransfer === 'server') {
    const srv = new ServerImpl({ allowHalfOpen: info.allowHalfOpen, pauseOnConnect: info.pauseOnConnect });
    srv._type = info.isPipe ? 'pipe' : 'tcp';
    srv._newHandle(srv._type);
    const rc = net.openFd(srv._handleId, info.fd, true);
    if (rc < 0) throw errFor(rc, 'openFd');
    srv.listening = true;
    return srv;
  }
  if (info.__corkNetTransfer === 'bound') {
    const b = Object.create(BoundSocketExport.prototype);
    Duplex.call(b, {});
    b._handleId = null;
    b._reading = false;
    b._refed = true;
    b._adopted = false;
    b._isPipe = !!info.isPipe;
    b._path = info.path;
    b._localAddressSet = false;
    b._newHandle(b._isPipe ? 'pipe' : 'tcp');
    const rc = net.openFd(b._handleId, info.fd, false);
    if (rc < 0) throw errFor(rc, 'openFd');
    return b;
  }
  throw new Error('Unknown net transfer type');
}

module.exports = {
  _adoptTransferred,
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
  setDefaultAutoSelectFamily: setAutoSelectFamily,
  getDefaultAutoSelectFamily,
  setFamilyAddressStrategy,
  getDefaultFamilyAddressStrategy,
  // Internal helpers (used by tls.js / tests).
  _internal: { net },
  kNew, KOPEN, KCONNECTING, KCLOSING,
};
