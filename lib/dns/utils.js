'use strict';

// Cork — dns shared internals.
//
// Ported from Node's lib/internal/dns/utils.js with one architectural
// substitution: Cork has no c-ares, so the ChannelWrap (Node's C++
// c-ares channel) is implemented here in JS over lib/dgram.js with a
// from-scratch DNS wire codec. The JS surface (ResolverBase, validate*,
// DNSException, resolverKeys, createResolverClass) mirrors Node exactly,
// including error codes and messages verified against Node v24.14.

const dgram = require('dgram');
const fs = require('fs');
const { isIP } = require('net');
const { codes } = require('internal/errors');
const {
  validateString, validateFunction, validateNumber,
} = require('internal/validators');

const {
  ERR_INVALID_ARG_TYPE,
  ERR_INVALID_ARG_VALUE,
  ERR_OUT_OF_RANGE,
} = codes;

const IANA_DNS_PORT = 53;
const IPv6RE = /^\[([^[[\]]*)\]/;
const addrSplitRE = /(^.+?)(?::(\d+))?$/;
const validDnsOrders = ['verbatim', 'ipv4first', 'ipv6first'];
const validFamilies = [0, 4, 6];
const kSetServersInternal = Symbol('kSetServersInternal');

// ---------------------------------------------------------------------------
// Local validators (internal/validators.js is shared with other modules;
// these are dns/dgram-specific enough to live here).
// ---------------------------------------------------------------------------

function validateInt32(value, name, min = -2147483648, max = 2147483647) {
  if (typeof value !== 'number') {
    throw new ERR_INVALID_ARG_TYPE(name, 'number', value);
  }
  if (!Number.isInteger(value)) {
    throw new ERR_OUT_OF_RANGE(name, 'an integer', value);
  }
  if (value < min) {
    throw new ERR_OUT_OF_RANGE(name, `>= ${min}`, value);
  }
  if (value > max) {
    throw new ERR_OUT_OF_RANGE(name, `<= ${max}`, value);
  }
}

function validateUint32(value, name) {
  validateInt32(value, name, 0, 4294967295);
}

function validatePort(value, name = 'Port', { allowZero = true } = {}) {
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && value.trim().length === 0) ||
      +value !== (+value >>> 0) ||
      value > 0xffff ||
      (value === 0 && !allowZero)) {
    const err = new RangeError(
      `${name} should be >= ${allowZero ? 0 : 1} and < 65536. ` +
      `Received type ${typeof value} (${value}).`);
    err.code = 'ERR_SOCKET_BAD_PORT';
    throw err;
  }
  return +value >>> 0;
}

function validateStringNoNullBytes(value, name) {
  if (typeof value === 'string' && value.includes('\u0000')) {
    const err = new TypeError(
      `The argument '${name}' must be a string without null bytes. ` +
      `Received ${JSON.stringify(value)}`);
    err.code = 'ERR_INVALID_ARG_VALUE';
    throw err;
  }
}

function validateArray(value, name) {
  if (!Array.isArray(value)) {
    const err = new ERR_INVALID_ARG_TYPE(name, 'Array', value);
    // Node phrases Array expectations as "an instance of Array." followed by
    // the "Received ..." tail of ERR_INVALID_ARG_TYPE.
    const idx = err.message.indexOf(' Received ');
    err.message =
      `The "${name}" argument must be an instance of Array.` +
      (idx === -1 ? '' : err.message.slice(idx));
    throw err;
  }
}

function validateHints(hints) {
  // Mirrors Node: hints may only set the AI_ADDRCONFIG | AI_ALL | AI_V4MAPPED
  // bits (their C-ares values: 32 | 16 | 8).
  const cares = internalBinding('cares_wrap');
  if ((hints & ~(cares.AI_ADDRCONFIG | cares.AI_ALL | cares.AI_V4MAPPED)) !== 0) {
    throw new ERR_INVALID_ARG_VALUE('hints', hints);
  }
}

// ---------------------------------------------------------------------------
// getSystemErrorName — uv code -> name. Verified against Node v24.14
// (only a small set of negative codes is mapped; everything else is
// "Unknown system error N").
// ---------------------------------------------------------------------------

const UV_NAMES = {
  [-1]: 'EPERM', [-2]: 'ENOENT', [-3]: 'ESRCH', [-4]: 'EINTR',
  [-5]: 'EIO', [-6]: 'ENXIO', [-7]: 'E2BIG', [-8]: 'ENOEXEC',
  [-9]: 'EBADF', [-10]: 'ECHILD', [-11]: 'EAGAIN', [-12]: 'ENOMEM',
  [-13]: 'EACCES', [-14]: 'EFAULT', [-16]: 'EBUSY', [-17]: 'EEXIST',
  [-18]: 'EXDEV', [-19]: 'ENODEV', [-20]: 'ENOTDIR', [-21]: 'EISDIR',
  [-22]: 'EINVAL', [-23]: 'ENFILE', [-24]: 'EMFILE', [-25]: 'ENOTTY',
  [-26]: 'ETXTBSY', [-27]: 'EFBIG', [-28]: 'ENOSPC', [-29]: 'ESPIPE',
  [-30]: 'EROFS', [-31]: 'EMLINK', [-32]: 'EPIPE', [-34]: 'ERANGE',
  [-36]: 'ENAMETOOLONG', [-38]: 'ENOSYS', [-39]: 'ENOTEMPTY',
  [-40]: 'ELOOP', [-49]: 'EUNATCH', [-61]: 'ENODATA', [-64]: 'ENONET',
  [-71]: 'EPROTO', [-75]: 'EOVERFLOW', [-84]: 'EILSEQ',
  [-88]: 'ENOTSOCK', [-89]: 'EDESTADDRREQ', [-90]: 'EMSGSIZE',
  [-91]: 'EPROTOTYPE', [-92]: 'ENOPROTOOPT', [-93]: 'EPROTONOSUPPORT',
  [-95]: 'ENOTSUP', [-97]: 'EAFNOSUPPORT', [-98]: 'EADDRINUSE',
  [-99]: 'EADDRNOTAVAIL', [-100]: 'ENETDOWN', [-101]: 'ENETUNREACH',
  [-103]: 'ECONNABORTED', [-104]: 'ECONNRESET', [-105]: 'ENOBUFS',
  [-106]: 'EISCONN', [-107]: 'ENOTCONN', [-108]: 'ESHUTDOWN',
  [-110]: 'ETIMEDOUT', [-111]: 'ECONNREFUSED', [-112]: 'EHOSTDOWN',
  [-113]: 'EHOSTUNREACH', [-114]: 'EALREADY', [-121]: 'EREMOTEIO',
  [-125]: 'ECANCELED',
  [-3000]: 'EAI_ADDRFAMILY', [-3001]: 'EAI_AGAIN', [-3002]: 'EAI_BADFLAGS',
  [-3003]: 'EAI_CANCELED', [-3004]: 'EAI_FAIL', [-3005]: 'EAI_FAMILY',
  [-3006]: 'EAI_MEMORY', [-3007]: 'ENOTFOUND', [-3008]: 'ENOTFOUND',
  [-3009]: 'EAI_OVERFLOW', [-3010]: 'EAI_SERVICE', [-3011]: 'EAI_SOCKTYPE',
  [-3013]: 'EAI_BADHINTS', [-3014]: 'EAI_PROTOCOL',
  [-4095]: 'EOF', [-4094]: 'UNKNOWN', [-4080]: 'ECHARSET',
  [-4028]: 'EFTYPE',
};

// Positive c-ares codes map to the DNS error names Node exposes as
// dns.NOTFOUND / dns.TIMEOUT / ... (Node's DNSException passes these
// through as `E`-prefixed constants).
const ARES_NAMES = {
  1: 'ENODATA', 2: 'EFORMERR', 3: 'ESERVFAIL', 4: 'ENOTFOUND',
  5: 'ENOTIMP', 6: 'EREFUSED', 7: 'EBADQUERY', 8: 'EBADNAME',
  9: 'EBADFAMILY', 10: 'EBADRESP', 11: 'ECONNREFUSED', 12: 'ETIMEOUT',
  13: 'EOF', 14: 'EFILE', 15: 'ENOMEM', 16: 'EDESTRUCTION',
  17: 'EBADSTR', 18: 'EBADFLAGS', 19: 'ENONAME', 20: 'EBADHINTS',
  21: 'ENOTINITIALIZED', 22: 'ELOADIPHLPAPI', 23: 'EADDRGETNETWORKPARAMS',
  24: 'ECANCELLED', 25: 'ESERVICE', 26: 'ENOSERVERS',
};

function uvCodeName(code) {
  return UV_NAMES[code] ?? `Unknown system error ${code}`;
}

function dnsCodeName(code) {
  if (typeof code === 'string') return code;
  if (code > 0) return ARES_NAMES[code] ?? `Unknown system error ${code}`;
  return uvCodeName(code);
}

// Node's internal/errors DNSException: message `${syscall} ${code}
// ${hostname}`; the message property is non-enumerable (Error default).
class DNSException extends Error {
  constructor(code, message, hostname) {
    const name = dnsCodeName(code);
    super(`${message} ${name}${hostname ? ' ' + hostname : ''}`);
    this.name = 'Error';
    this.code = name;
    this.errno = code;
    this.syscall = message;
    if (hostname) this.hostname = hostname;
  }
}

const DNS_ERROR_CODES = {
  NODATA: 'ENODATA', FORMERR: 'EFORMERR', SERVFAIL: 'ESERVFAIL',
  NOTFOUND: 'ENOTFOUND', NOTIMP: 'ENOTIMP', REFUSED: 'EREFUSED',
  BADQUERY: 'EBADQUERY', BADNAME: 'EBADNAME', BADFAMILY: 'EBADFAMILY',
  BADRESP: 'EBADRESP', CONNREFUSED: 'ECONNREFUSED', TIMEOUT: 'ETIMEOUT',
  EOF: 'EOF', FILE: 'EFILE', NOMEM: 'ENOMEM', DESTRUCTION: 'EDESTRUCTION',
  BADSTR: 'EBADSTR', BADFLAGS: 'EBADFLAGS', NONAME: 'ENONAME',
  BADHINTS: 'EBADHINTS', NOTINITIALIZED: 'ENOTINITIALIZED',
  LOADIPHLPAPI: 'ELOADIPHLPAPI', ADDRGETNETWORKPARAMS: 'EADDRGETNETWORKPARAMS',
  CANCELLED: 'ECANCELLED',
};

// ---------------------------------------------------------------------------
// DNS wire codec.
// ---------------------------------------------------------------------------

const TYPES = {
  A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16,
  AAAA: 28, SRV: 33, NAPTR: 35, TLSA: 52, ANY: 255, CAA: 257,
};
const TYPE_NAMES = {};
for (const k of Object.keys(TYPES)) TYPE_NAMES[TYPES[k]] = k;

function encodeName(name) {
  const parts = name === '' ? [] : name.split('.');
  let out = [];
  for (const label of parts) {
    if (label === '') continue;
    out.push(label.length);
    for (let i = 0; i < label.length; i++) out.push(label.charCodeAt(i) & 0xff);
  }
  out.push(0);
  return out;
}

function decodeName(buf, offset) {
  let name = '';
  let jumps = 0;
  let o = offset;
  let nextOffset = -1;
  while (true) {
    if (o >= buf.length) return null;
    const len = buf[o];
    if (len === 0) { o += 1; break; }
    if ((len & 0xC0) === 0xC0) {
      if (o + 1 >= buf.length) return null;
      const ptr = ((len & 0x3F) << 8) | buf[o + 1];
      if (ptr >= o) return null;  // reject forward/self pointers
      if (nextOffset < 0) nextOffset = o + 2;
      if (++jumps > 128) return null;
      o = ptr;
      continue;
    }
    if ((len & 0xC0) !== 0) return null;  // reserved label types
    o += 1;
    if (o + len > buf.length) return null;
    let label = '';
    for (let i = 0; i < len; i++) label += String.fromCharCode(buf[o + i]);
    name += (name ? '.' : '') + label;
    o += len;
  }
  return { name, offset: nextOffset >= 0 ? nextOffset : o };
}

function formatIPv6(bytes, off) {
  const groups = [];
  for (let i = 0; i < 8; i++) {
    groups.push(((bytes[off + i * 2] << 8) | bytes[off + i * 2 + 1]) & 0xffff);
  }
  // RFC 5952: compress the longest run of >=2 zero groups, first wins.
  let bestStart = -1, bestLen = 0, start = -1;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (start < 0) start = i;
    } else {
      if (start >= 0 && i - start > bestLen) { bestStart = start; bestLen = i - start; }
      start = -1;
    }
  }
  if (start >= 0 && 8 - start > bestLen) { bestStart = start; bestLen = 8 - start; }
  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(':');
  }
  const left = groups.slice(0, bestStart).map((g) => g.toString(16));
  const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16));
  return (left.join(':') + '::' + right.join(':')) || '::';
}

function buildQuery(id, name, qtype) {
  const nameBytes = encodeName(name);
  const msg = new Uint8Array(12 + nameBytes.length + 4);
  msg[0] = (id >> 8) & 0xff; msg[1] = id & 0xff;
  msg[2] = 0x01; msg[3] = 0x00;              // standard query, RD
  msg[4] = 0; msg[5] = 1;                    // QDCOUNT = 1
  msg.set(nameBytes, 12);
  const qOff = 12 + nameBytes.length;
  msg[qOff] = (qtype >> 8) & 0xff; msg[qOff + 1] = qtype & 0xff;
  msg[qOff + 2] = 0; msg[qOff + 3] = 1;      // class IN
  return msg;
}

// Parses a DNS response. Returns { id, rcode, answers } (answers already
// mapped to Node-shaped record objects) or null for malformed packets.
function parseResponse(buf) {
  if (buf.length < 12) return null;
  const id = (buf[0] << 8) | buf[1];
  const flags = (buf[2] << 8) | buf[3];
  const qd = (buf[4] << 8) | buf[5];
  const an = (buf[6] << 8) | buf[7];
  const rcode = flags & 0x0f;
  let offset = 12;
  for (let i = 0; i < qd; i++) {
    const q = decodeName(buf, offset);
    if (q === null) return null;
    offset = q.offset + 4;
    if (offset > buf.length) return null;
  }
  const answers = [];
  for (let i = 0; i < an; i++) {
    const q = decodeName(buf, offset);
    if (q === null) return null;
    offset = q.offset;
    if (offset + 10 > buf.length) return null;
    const type = (buf[offset] << 8) | buf[offset + 1];
    const ttl = ((buf[offset + 4] << 24) | (buf[offset + 5] << 16) |
                 (buf[offset + 6] << 8) | buf[offset + 7]) >>> 0;
    const rdLen = (buf[offset + 8] << 8) | buf[offset + 9];
    const rdStart = offset + 10;
    const rdEnd = rdStart + rdLen;
    if (rdEnd > buf.length) return null;
    offset = rdEnd;
    answers.push(parseRecord(q.name, type, ttl, buf, rdStart, rdLen));
    // parseRecord returning null means "unsupported/unparseable" — keep
    // parsing subsequent records (c-ares skips what it can't parse).
  }
  return { id, rcode, answers };
}

function readString(buf, off, len) {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(buf[off + i]);
  return s;
}

function parseRecord(name, type, ttl, buf, off, rdLen) {
  switch (type) {
    case TYPES.A: {
      if (rdLen !== 4) return { type: 'A', name, ttl, address: null };
      const address = `${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}`;
      return { type: 'A', name, ttl, address };
    }
    case TYPES.AAAA: {
      if (rdLen !== 16) return { type: 'AAAA', name, ttl, address: null };
      return { type: 'AAAA', name, ttl, address: formatIPv6(buf, off) };
    }
    case TYPES.NS: {
      const d = decodeName(buf, off);
      return d === null ? null : { type: 'NS', name, ttl, value: d.name };
    }
    case TYPES.CNAME: {
      const d = decodeName(buf, off);
      return d === null ? null : { type: 'CNAME', name, ttl, value: d.name };
    }
    case TYPES.PTR: {
      const d = decodeName(buf, off);
      return d === null ? null : { type: 'PTR', name, ttl, value: d.name };
    }
    case TYPES.MX: {
      if (rdLen < 3) return null;
      const priority = (buf[off] << 8) | buf[off + 1];
      const d = decodeName(buf, off + 2);
      return d === null ? null : { type: 'MX', name, ttl, exchange: d.name, priority };
    }
    case TYPES.TXT: {
      const entries = [];
      let p = off;
      while (p < off + rdLen) {
        const len = buf[p];
        if (p + 1 + len > off + rdLen) return null;
        entries.push(readString(buf, p + 1, len));
        p += 1 + len;
      }
      return { type: 'TXT', name, ttl, entries };
    }
    case TYPES.SOA: {
      const mname = decodeName(buf, off);
      if (mname === null) return null;
      const rname = decodeName(buf, mname.offset);
      if (rname === null) return null;
      const t = rname.offset;
      if (t + 20 > off + rdLen) return null;
      const u32 = (i) => ((buf[t + i] << 24) | (buf[t + i + 1] << 16) |
                           (buf[t + i + 2] << 8) | buf[t + i + 3]) >>> 0;
      return {
        type: 'SOA', name, ttl,
        nsname: mname.name, hostmaster: rname.name,
        serial: u32(0), refresh: u32(4), retry: u32(8),
        expire: u32(12), minttl: u32(16),
      };
    }
    case TYPES.SRV: {
      if (rdLen < 7) return null;
      const d = decodeName(buf, off + 6);
      if (d === null) return null;
      return {
        type: 'SRV', name, ttl,
        priority: (buf[off] << 8) | buf[off + 1],
        weight: (buf[off + 2] << 8) | buf[off + 3],
        port: (buf[off + 4] << 8) | buf[off + 5],
        name: d.name,
      };
    }
    case TYPES.CAA: {
      if (rdLen < 3) return null;
      const critical = buf[off];
      const tagLen = buf[off + 1];
      if (2 + tagLen > rdLen) return null;
      const tag = readString(buf, off + 2, tagLen);
      const value = readString(buf, off + 2 + tagLen, rdLen - 2 - tagLen);
      const rec = { type: 'CAA', name, ttl, critical, [tag]: value };
      return rec;
    }
    case TYPES.NAPTR: {
      if (rdLen < 8) return null;
      let p = off;
      const order = (buf[p] << 8) | buf[p + 1]; p += 2;
      const preference = (buf[p] << 8) | buf[p + 1]; p += 2;
      const fields = [];
      for (let i = 0; i < 4; i++) {
        const d = readLengthString(buf, p, off + rdLen);
        if (d === null) return null;
        fields.push(d.value); p = d.offset;
      }
      const d = decodeName(buf, p);
      if (d === null) return null;
      return {
        type: 'NAPTR', name, ttl, order, preference,
        flags: fields[0], service: fields[1], regexp: fields[2],
        replacement: d.name,
      };
    }
    case TYPES.TLSA: {
      if (rdLen < 4) return null;
      const data = [];
      for (let i = off + 3; i < off + rdLen; i++) {
        data.push(buf[i].toString(16).padStart(2, '0'));
      }
      return {
        type: 'TLSA', name, ttl,
        usage: buf[off], selector: buf[off + 1],
        matching_type: buf[off + 2], data: data.join(''),
      };
    }
    default:
      return null;
  }
}

function readLengthString(buf, off, end) {
  if (off >= end) return null;
  const len = buf[off];
  if (off + 1 + len > end) return null;
  return { value: readString(buf, off + 1, len), offset: off + 1 + len };
}

// reverse('123.45.67.89') -> '89.67.45.123.in-addr.arpa'; IPv6 uses the
// nibble format per RFC 1035 (c-ares parity).
function reverseName(ip) {
  if (isIP(ip) === 4) {
    return ip.split('.').reverse().join('.') + '.in-addr.arpa';
  }
  // IPv6: expand to 32 hex nibbles, reverse, join with '.'.
  const parts = [];
  const groups = [];
  let s = ip;
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  const dbl = s.indexOf('::');
  let left, right;
  if (dbl >= 0) {
    left = s.slice(0, dbl) === '' ? [] : s.slice(0, dbl).split(':');
    right = s.slice(dbl + 2) === '' ? [] : s.slice(dbl + 2).split(':');
  } else {
    left = s.split(':');
    right = [];
  }
  const groupsL = left.map((g) => parseInt(g, 16));
  const groupsR = right.map((g) => parseInt(g, 16));
  const fill = 8 - groupsL.length - groupsR.length;
  for (const g of groupsL) groups.push(g);
  for (let i = 0; i < (fill > 0 ? fill : 0); i++) groups.push(0);
  for (const g of groupsR) groups.push(g);
  for (const g of groups) {
    const h = g.toString(16).padStart(4, '0');
    for (let i = 0; i < 4; i++) parts.push(h[i]);
  }
  return parts.reverse().join('.') + '.ip6.arpa';
}

// ---------------------------------------------------------------------------
// ChannelWrap — the c-ares channel substitute. One instance per Resolver.
// ---------------------------------------------------------------------------

// Query record types by binding name.
const BINDING_TO_TYPE = {
  queryA: TYPES.A, queryAaaa: TYPES.AAAA, queryNs: TYPES.NS,
  queryCname: TYPES.CNAME, querySoa: TYPES.SOA, queryPtr: TYPES.PTR,
  queryMx: TYPES.MX, queryTxt: TYPES.TXT, querySrv: TYPES.SRV,
  queryNaptr: TYPES.NAPTR, queryTlsa: TYPES.TLSA,
  queryAny: TYPES.ANY, queryCaa: TYPES.CAA,
};
// Result extraction per binding name (which record types are collected
// and how they're mapped to the public result shape).
function extractResult(bindingName, answers) {
  switch (bindingName) {
    case 'queryA':
      return {
        values: answers.filter((r) => r && r.type === 'A').map((r) => r.address),
        ttls: answers.filter((r) => r && r.type === 'A').map((r) => r.ttl),
      };
    case 'queryAaaa':
      return {
        values: answers.filter((r) => r && r.type === 'AAAA').map((r) => r.address),
        ttls: answers.filter((r) => r && r.type === 'AAAA').map((r) => r.ttl),
      };
    case 'queryNs':
      return { values: answers.filter((r) => r && r.type === 'NS').map((r) => r.value) };
    case 'queryCname':
      return { values: answers.filter((r) => r && r.type === 'CNAME').map((r) => r.value) };
    case 'queryPtr':
      return { values: answers.filter((r) => r && r.type === 'PTR').map((r) => r.value) };
    case 'querySoa': {
      const rec = answers.find((r) => r && r.type === 'SOA');
      if (!rec) return { values: [] };
      return {
        values: [{
          nsname: rec.nsname, hostmaster: rec.hostmaster,
          serial: rec.serial, refresh: rec.refresh, retry: rec.retry,
          expire: rec.expire, minttl: rec.minttl,
        }],
      };
    }
    case 'queryMx':
      return {
        values: answers.filter((r) => r && r.type === 'MX').map(
          (r) => ({ exchange: r.exchange, priority: r.priority })),
      };
    case 'queryTxt':
      return { values: answers.filter((r) => r && r.type === 'TXT').map((r) => r.entries) };
    case 'querySrv':
      return {
        values: answers.filter((r) => r && r.type === 'SRV').map(
          (r) => ({ name: r.name, port: r.port, priority: r.priority, weight: r.weight })),
      };
    case 'queryNaptr':
      return {
        values: answers.filter((r) => r && r.type === 'NAPTR').map(
          (r) => ({
            order: r.order, preference: r.preference, flags: r.flags,
            service: r.service, regexp: r.regexp, replacement: r.replacement,
          })),
      };
    case 'queryTlsa':
      return {
        values: answers.filter((r) => r && r.type === 'TLSA').map(
          (r) => ({
            usage: r.usage, selector: r.selector,
            matching_type: r.matching_type, data: r.data,
          })),
      };
    case 'queryCaa':
      return {
        values: answers.filter((r) => r && r.type === 'CAA').map((r) => {
          const { type: t, name: n, ttl, critical, ...rest } = r;
          return { critical, ...rest };
        }),
      };
    case 'queryAny':
      return {
        values: answers.filter((r) => r).map((r) => {
          const { name: n, ...rest } = r;
          return rest;
        }),
      };
    default:
      return { values: [] };
  }
}

// c-ares channel_init parity: read nameservers from /etc/resolv.conf.
function loadResolvConfServers() {
  // Tuples match setServers()'s normalized shape: [ip, port, family].
  const servers = [];
  try {
    const contents = fs.readFileSync('/etc/resolv.conf', 'utf8');
    for (const line of contents.split('\n')) {
      const m = /^\s*nameserver\s+(\S+)/.exec(line);
      if (m && isIP(m[1]) !== 0) {
        servers.push([m[1], IANA_DNS_PORT, isIP(m[1])]);
      }
    }
  } catch {
    // No resolv.conf: queries will fail with ENOSERVERS.
  }
  return servers;
}

class ChannelWrapImpl {
  constructor(timeout, tries, maxTimeout) {
    // c-ares channel defaults: 5000ms timeout, 3 tries (Node passes -1 /
    // c-ares's own defaults through).
    this.timeout = timeout === -1 ? 5000 : timeout;
    // c-ares default retry count is 3 when Node passes -1 through.
    this.tries = tries === -1 || tries === undefined ? 3 : tries;
    this.maxTimeout = maxTimeout;
    this.servers = [];          // [[ip, port, family], ...]
    this.pending = new Map();   // id -> query entry
    this.nextId = 1;
    this.sockets = new Map();   // 'ip:port' -> channel socket state
    this.localAddressV4 = null;
    this.localAddressV6 = null;
    this.destroyed = false;
    // c-ares channel_init parses /etc/resolv.conf at channel creation.
    this.servers = loadResolvConfServers();
  }

  getServers() {
    return this.servers.map(([ip, port]) => [ip, port]);
  }

  // Node semantics: setting servers while queries are in flight fails with
  // ARES_EBADQUERY (7) and the JS layer surfaces "There are pending queries.".
  setServers(list) {
    if (this.pending.size > 0) return 7;
    this.servers = list.map(([ver, ip, port]) => [ip, port, ver]);
    return 0;
  }

  cancel() {
    for (const entry of Array.from(this.pending.values())) {
      this._complete(entry, 24 /* ECANCELLED */);
    }
  }

  setLocalAddress(ipv4, ipv6) {
    this.localAddressV4 = ipv4;
    this.localAddressV6 = ipv6 ?? null;
  }

  // c-ares ChannelWrap queryX entry points (Node's cares_wrap). Each maps to
  // a DNS record type via BINDING_TO_TYPE and sends over the JS dgram path.
  queryA(req, name) { return this._query(req, name, 'queryA'); }
  queryAaaa(req, name) { return this._query(req, name, 'queryAaaa'); }
  queryNs(req, name) { return this._query(req, name, 'queryNs'); }
  queryCname(req, name) { return this._query(req, name, 'queryCname'); }
  querySoa(req, name) { return this._query(req, name, 'querySoa'); }
  queryPtr(req, name) { return this._query(req, name, 'queryPtr'); }
  queryMx(req, name) { return this._query(req, name, 'queryMx'); }
  queryTxt(req, name) { return this._query(req, name, 'queryTxt'); }
  querySrv(req, name) { return this._query(req, name, 'querySrv'); }
  queryNaptr(req, name) { return this._query(req, name, 'queryNaptr'); }
  queryTlsa(req, name) { return this._query(req, name, 'queryTlsa'); }
  queryAny(req, name) { return this._query(req, name, 'queryAny'); }
  queryCaa(req, name) { return this._query(req, name, 'queryCaa'); }

  _query(req, name, bindingName) {
    if (this.destroyed) return 16;  // EDESTRUCTION
    const qtype = BINDING_TO_TYPE[bindingName];
    if (qtype === undefined) return 7;  // EBADQUERY
    const server = this.servers[0];
    if (server === undefined) return 26;  // ENOSERVERS

    let id = this.nextId++;
    if (this.nextId > 0xffff) this.nextId = 1;
    while (this.pending.has(id)) {
      id = this.nextId++;
      if (this.nextId > 0xffff) this.nextId = 1;
    }

    const entry = {
      req, id, name, bindingName,
      packet: buildQuery(id, name, qtype),
      attempt: 0,
      timer: null,
    };
    this.pending.set(id, entry);
    this._send(entry);
    this._ref();
    this._schedule(entry);
    return 0;
  }

  // Keep the process alive while queries are in flight (c-ares uv handles
  // are ref'd for the duration of a query). Recompute from pending.size for
  // EVERY socket so the counter stays consistent regardless of which socket
  // objects existed when the query started / the response arrived (a
  // per-socket ++/-- drifts when a retry re-sends to a socket created later,
  // leaking a ref'd socket and hanging the process).
  _ref() {
    this._syncRefs();
  }

  _unref() {
    this._syncRefs();
  }

  _syncRefs() {
    const wantRef = this.pending.size > 0;
    for (const st of this.sockets.values()) {
      if (wantRef) st.socket.ref();
      else st.socket.unref();
    }
  }

  _serverSocket(server) {
    const key = `${server[0]}:${server[1]}`;
    let st = this.sockets.get(key);
    if (st !== undefined) return st;
    st = { socket: null, bound: false, queue: [] };
    this.sockets.set(key, st);
    const family = server[2] === 6 ? 6 : 4;
    const sock = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
    // Node's c-ares keeps the process alive while queries are in flight: the
    // channel socket is ref'd per active query and unref'd when idle (so a
    // completed query never keeps the loop alive). Mirror that with an
    // active-query counter.
    st.active = 0;
    sock.unref();
    st.socket = sock;
    sock.on('message', (msg, rinfo) => {
      this._onMessage(msg, rinfo);
    });
    sock.bind(0, family === 6 ? '::' : '0.0.0.0', () => {
      st.bound = true;
      for (const q of st.queue) {
        this._rawSend(st, q);
      }
      st.queue.length = 0;
    });
    return st;
  }

  _rawSend(st, entry) {
    st.socket.send(entry.packet, st.serverPort ?? undefined, st.serverIp, (err) => {
      // Send failures: uv send errors surface as ECONNREFUSED-style errno
      // codes on the query (c-ares maps socket send failures to the
      // socket's last error). UDP send on a bound socket rarely fails.
      if (err) this._complete(entry, 11 /* ECONNREFUSED */);
    });
  }

  // c-ares rotates servers across retries (ares_send's server state
  // machine); on retry attempt N, send to servers[N % servers.length].
  _serverForAttempt(attempt) {
    const idx = attempt % this.servers.length;
    return this.servers[idx];
  }

  _send(entry) {
    const server = this._serverForAttempt(entry.attempt);
    if (server === undefined) { this._complete(entry, 26); return; }
    const st = this._serverSocket(server);
    st.serverIp = server[0];
    st.serverPort = server[1];
    if (st.bound) {
      this._rawSend(st, entry);
    } else {
      st.queue.push(entry);
    }
  }

  _schedule(entry) {
    // c-ares query_timeout with exponential backoff, capped by maxTimeout
    // (when set). Node's resolver-max-timeout test exercises this.
    let delay = this.timeout * Math.pow(2, entry.attempt);
    if (this.maxTimeout > 0 && delay > this.maxTimeout) delay = this.maxTimeout;
    if (delay < 0) delay = 0;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      entry.attempt++;
      if (entry.attempt < this.tries) {
        this._send(entry);
        this._schedule(entry);
      } else {
        this._complete(entry, 12);  // ETIMEOUT
      }
    }, delay);
    if (entry.timer && typeof entry.timer.unref === 'function') {
      entry.timer.unref();
    }
  }

  _complete(entry, status, result, ttls) {
    if (!this.pending.has(entry.id)) return;
    this.pending.delete(entry.id);
    if (entry.timer !== null) clearTimeout(entry.timer);
    this._unref();
    const req = entry.req;
    const oncomplete = req.oncomplete;
    if (typeof oncomplete === 'function') {
      try {
        oncomplete.call(req, status, result, ttls);
      } catch {
        // Node's C++ clears JS exceptions from the complete callback.
      }
    }
  }

  _onMessage(msg, rinfo) {
    const parsed = parseResponse(msg);
    if (parsed === null) return;
    const entry = this.pending.get(parsed.id);
    if (entry === undefined) return;
    // c-ares (>= 1.21) discards responses whose answer count doesn't
    // match the records actually present (test-dns-resolveany-bad-ancount).
    if (entry.bindingName === 'queryAny') {
      const expected = (msg[6] << 8) | msg[7];
      if (parsed.answers.length !== expected) return;  // wait for a retry
    }
    // rcode -> ares status.
    switch (parsed.rcode) {
      case 0: break;
      case 2: this._complete(entry, 3); return;   // SERVFAIL
      case 3: this._complete(entry, 4); return;   // NXDOMAIN -> ENOTFOUND
      case 5: this._complete(entry, 6); return;   // REFUSED
      default: this._complete(entry, 10); return; // EBADRESP
    }
    const extracted = extractResult(entry.bindingName, parsed.answers);
    // NOERROR with zero matching answers: c-ares reports ENODATA (1).
    if (extracted.values.length === 0) {
      this._complete(entry, 1);
      return;
    }
    this._complete(entry, 0, extracted.values, extracted.ttls);
  }
}

// ---------------------------------------------------------------------------
// ResolverBase (Node's class of the same name, sans snapshot support).
// ---------------------------------------------------------------------------

function validateTimeout(options) {
  const { timeout = -1 } = { ...options };
  validateInt32(timeout, 'options.timeout', -1);
  return timeout;
}

function validateMaxTimeout(options) {
  const { maxTimeout = 0 } = { ...options };
  validateUint32(maxTimeout, 'options.maxTimeout');
  return maxTimeout;
}

function validateTries(options) {
  const { tries = 4 } = { ...options };
  validateInt32(tries, 'options.tries', 1);
  return tries;
}

class ResolverBase {
  constructor(options = undefined) {
    const timeout = validateTimeout(options);
    const tries = validateTries(options);
    const maxTimeout = validateMaxTimeout(options);
    this._handle = new ChannelWrapImpl(timeout, tries, maxTimeout);
  }

  cancel() {
    this._handle.cancel();
  }

  getServers() {
    return Array.prototype.map.call(this._handle.getServers() || [], (val) => {
      if (!val[1] || val[1] === IANA_DNS_PORT) return val[0];
      const host = isIP(val[0]) === 6 ? `[${val[0]}]` : val[0];
      return `${host}:${val[1]}`;
    });
  }

  setServers(servers) {
    validateArray(servers, 'servers');

    const newSet = [];
    // Node uses ArrayPrototypeForEach: holes are skipped and a length change
    // mid-iteration is respected.
    const len = servers.length;
    for (let i = 0; i < len; i++) {
      if (!(i in servers)) continue;
      const serv = servers[i];
      validateString(serv, `servers[${i}]`);
      let ipVersion = isIP(serv);
      if (ipVersion !== 0) {
        newSet.push([ipVersion, serv, IANA_DNS_PORT]);
        continue;
      }
      const match = IPv6RE.exec(serv);
      if (match) {
        ipVersion = isIP(match[1]);
        if (ipVersion !== 0) {
          const port = Number.parseInt(serv.replace(addrSplitRE, '$2'), 10) || IANA_DNS_PORT;
          if (port < 0 || port > 65535) {
            const err = new RangeError(
              `Port should be >= 0 and < 65536. Received type number (${port}).`);
            err.code = 'ERR_SOCKET_BAD_PORT';
            throw err;
          }
          newSet.push([ipVersion, match[1], port]);
          continue;
        }
      }
      const addrSplitMatch = addrSplitRE.exec(serv);
      if (addrSplitMatch) {
        const hostIP = addrSplitMatch[1];
        const portStr = addrSplitMatch[2];
        ipVersion = isIP(hostIP);
        if (ipVersion !== 0) {
          let port = IANA_DNS_PORT;
          if (portStr !== undefined) {
            port = Number.parseInt(portStr, 10);
            if (Number.isNaN(port)) {
              throw new ERR_INVALID_IP_ADDRESS(serv);
            }
            if (port < 0 || port > 65535) {
              const err = new RangeError(
                `Port should be >= 0 and < 65536. Received type number (${port}).`);
              err.code = 'ERR_SOCKET_BAD_PORT';
              throw err;
            }
          }
          newSet.push([ipVersion, hostIP, port]);
          continue;
        }
      }
      throw new ERR_INVALID_IP_ADDRESS(serv);
    }

    this[kSetServersInternal](newSet, servers);
  }

  [kSetServersInternal](newSet, servers) {
    const orig = Array.prototype.map.call(this._handle.getServers() || [], (val) => {
      val.unshift(isIP(val[0]));
      return val;
    });
    const errorNumber = this._handle.setServers(newSet);
    if (errorNumber !== 0) {
      this._handle.setServers(orig);
      const msg = ARES_STRERROR[errorNumber] ?? 'unknown';
      const err = new Error(
        `c-ares failed to set servers: "${msg}" [${inspectServers(servers)}]`);
      err.code = 'ERR_DNS_SET_SERVERS_FAILED';
      throw err;
    }
  }

  setLocalAddress(ipv4, ipv6) {
    // Node's Resolver.prototype.setLocalAddress: an IPv4 ipv4 and an IPv6
    // ipv6 are normal; a single address is classified by family; two
    // same-family addresses are rejected.
    if (ipv4 !== undefined) {
      validateString(ipv4, 'ipv4');
      validateStringNoNullBytes(ipv4, 'ipv4');
    }
    if (ipv6 !== undefined) {
      validateString(ipv6, 'ipv6');
      validateStringNoNullBytes(ipv6, 'ipv6');
    }
    const ipv4Family = ipv4 !== undefined ? isIP(ipv4) : 0;
    const ipv6Family = ipv6 !== undefined ? isIP(ipv6) : 0;
    if ((ipv4Family === 4 && ipv6Family === 6)) {
      // Normal pairing.
    } else if (ipv6 === undefined) {
      if (ipv4Family === 4) ipv6 = undefined;
      else if (ipv4Family === 6) { ipv6 = ipv4; ipv4 = undefined; }
      else throw new ERR_INVALID_ARG_VALUE('ipv4', ipv4, 'Invalid IP address.');
    } else if (ipv4 === undefined) {
      if (ipv6Family !== 6)
        throw new ERR_INVALID_ARG_VALUE('ipv6', ipv6, 'Invalid IP address.');
    } else if (ipv4Family === 4 && ipv6Family === 4) {
      throw new ERR_INVALID_ARG_VALUE('ipv4', ipv4,
        'Cannot specify two IPv4 addresses.');
    } else if (ipv4Family === 6 && ipv6Family === 6) {
      throw new ERR_INVALID_ARG_VALUE('ipv6', ipv6,
        'Cannot specify two IPv6 addresses.');
    } else {
      throw new ERR_INVALID_ARG_VALUE('ipv4', ipv4, 'Invalid IP address.');
    }
    this._handle.setLocalAddress(ipv4, ipv6);
  }
}

function inspectServers(servers) {
  // Node embeds util.inspect(servers) in the message, e.g.
  //   c-ares failed to set servers: "There are pending queries." [[ '127.0.0.1' ]]
  // A plain String(array) also satisfies the tests' /\[.+\]/ contract.
  try {
    const { inspect } = require('util');
    return inspect(servers);
  } catch {
    return String(servers);
  }
}

// Node's cares_wrap.strerror table (c-ares ares_strerror; verified against
// Node v24.14).
const ARES_STRERROR = {
  0: 'Successful completion',
  1: 'DNS server returned answer with no data',
  2: 'DNS server claims query was misformatted',
  3: 'DNS server returned general failure',
  4: 'Domain name not found',
  5: 'DNS server does not implement requested operation',
  6: 'DNS server refused query',
  7: 'Misformatted DNS query',
  8: 'Misformatted domain name',
  9: 'Unsupported address family',
  10: 'Misformatted DNS reply',
  11: 'Could not contact DNS servers',
  12: 'Timeout while contacting DNS servers',
  13: 'End of file',
  14: 'Error reading file',
  15: 'Out of memory',
  16: 'Channel is being destroyed',
  17: 'Misformatted string',
  18: 'Illegal flags specified',
  19: 'Given hostname is not numeric',
  20: 'Illegal hints flags specified',
  21: 'c-ares library initialization not yet performed',
  22: 'Error loading iphlpapi.dll',
  23: 'Could not find GetNetworkParams function',
  24: 'DNS query cancelled',
  25: 'Invalid service name or number',
  26: 'No DNS servers were configured',
};

// c-ares error code 7 with the pending-queries sentinel message (Node's
// ChannelWrap surfaces this exact string through strerror for pending).
const PENDING_QUERIES_MSG = 'There are pending queries.';
ARES_STRERROR[7] = PENDING_QUERIES_MSG;

// ---------------------------------------------------------------------------
// Default resolver / module binding.
// ---------------------------------------------------------------------------

let defaultResolver;
let dnsOrder;

function getDefaultResolver() {
  if (defaultResolver === undefined) {
    // ChannelWrapImpl seeds servers from /etc/resolv.conf (c-ares parity).
    defaultResolver = new ResolverBase();
  }
  return defaultResolver;
}

function setDefaultResolver(resolver) {
  defaultResolver = resolver;
}

const resolverKeys = [
  'getServers', 'resolve', 'resolve4', 'resolve6', 'resolveAny',
  'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNs', 'resolveTlsa',
  'resolveTxt', 'resolveSrv', 'resolvePtr', 'resolveNaptr', 'resolveSoa',
  'reverse',
];

function bindDefaultResolver(target, source) {
  const resolver = getDefaultResolver();
  for (const key of resolverKeys) {
    target[key] = Function.prototype.bind.call(source[key], resolver);
  }
}

let invalidHostnameWarningEmitted = false;
function emitInvalidHostnameWarning(hostname) {
  if (!invalidHostnameWarningEmitted) {
    invalidHostnameWarningEmitted = true;
    // Cork: process.emitWarning does not exist; DEP0118 is a no-op here.
    if (typeof process.emitWarning !== 'function') return;
    process.emitWarning(
      `The provided hostname "${hostname}" is not a valid hostname, ` +
      'and is supported in the dns module solely for compatibility.',
      'DeprecationWarning',
      'DEP0118',
    );
  }
}

function setDefaultResultOrder(value) {
  validateOneOfValue(value, 'dnsOrder', validDnsOrders);
  dnsOrder = value;
}

function getDefaultResultOrder() {
  return dnsOrder;
}

function validateOneOfValue(value, name, possibleValues) {
  if (!possibleValues.includes(value)) {
    throw new ERR_INVALID_ARG_VALUE(name, value,
      `must be one of: ${JSON.stringify(possibleValues)}`);
  }
}

// ERR_INVALID_IP_ADDRESS: Node's message is `Invalid IP address: ${ip}`
// (a TypeError carrying the code).
class ERR_INVALID_IP_ADDRESS extends TypeError {
  constructor(ip) {
    super(`Invalid IP address: ${ip}`);
    this.code = 'ERR_INVALID_IP_ADDRESS';
  }
}

const { Resolver, resolveMap } = createResolverClass();

function createResolverClass(resolverFactory) {
  const resolveMap = { __proto__: null };

  class Resolver extends ResolverBase {}

  // Node passes a per-flavor factory (callback-based in lib/dns.js,
  // promise-based in lib/dns/promises.js).
  const make = typeof resolverFactory === 'function' ? resolverFactory : resolver;
  Resolver.prototype.resolveAny = resolveMap.ANY = make('queryAny');
  Resolver.prototype.resolve4 = resolveMap.A = make('queryA');
  Resolver.prototype.resolve6 = resolveMap.AAAA = make('queryAaaa');
  Resolver.prototype.resolveCaa = resolveMap.CAA = make('queryCaa');
  Resolver.prototype.resolveCname = resolveMap.CNAME = make('queryCname');
  Resolver.prototype.resolveMx = resolveMap.MX = make('queryMx');
  Resolver.prototype.resolveNs = resolveMap.NS = make('queryNs');
  Resolver.prototype.resolveTlsa = resolveMap.TLSA = make('queryTlsa');
  Resolver.prototype.resolveTxt = resolveMap.TXT = make('queryTxt');
  Resolver.prototype.resolveSrv = resolveMap.SRV = make('querySrv');
  Resolver.prototype.resolvePtr = resolveMap.PTR = make('queryPtr');
  Resolver.prototype.resolveNaptr = resolveMap.NAPTR = make('queryNaptr');
  Resolver.prototype.resolveSoa = resolveMap.SOA = make('querySoa');
  Resolver.prototype.reverse = make('getHostByAddr');

  return { Resolver, resolveMap };
}

// Callback-based resolver factory (Node's lib/internal/dns/callback_resolver.js
// `resolver()`; the promises counterpart lives in lib/dns/promises.js).
function resolver(bindingName) {
  function query(name, /* options, */ callback) {
    let options;
    if (arguments.length > 2) {
      options = callback;
      callback = arguments[2];
    }

    validateString(name, 'name');
    validateStringNoNullBytes(name, 'name');
    validateFunction(callback, 'callback');

    const req = {};
    req.bindingName = bindingName;
    req.callback = callback;
    req.hostname = name;
    req.oncomplete = onresolve;
    req.ttl = !!(options && options.ttl);
    // Node's getHostByAddr accepts an IP (converted to the reverse DNS
    // name) or a hostname (queried as PTR directly, c-ares parity).
    const qname = bindingName === 'getHostByAddr' && isIP(name) !== 0
      ? reverseName(name)
      : name;
    const err = this._handle[bindingName === 'getHostByAddr' ? 'queryPtr' : bindingName](
      req, qname);
    if (err) throw new DNSException(err, bindingName, name);
    return req;
  }
  Object.defineProperty(query, 'name', { value: bindingName });
  return query;
}

function onresolve(err, result, ttls) {
  if (ttls && this.ttl) {
    result = Array.prototype.map.call(result, (address, index) => ({
      address, ttl: ttls[index],
    }));
  }
  if (err) {
    this.callback(new DNSException(err, this.bindingName, this.hostname));
  } else {
    this.callback(null, result);
  }
}

// Node's default result order (v17+): 'ipv4first'.
dnsOrder = 'ipv4first';
// bindDefaultResolver is called by lib/dns.js / lib/dns/promises.js on their
// own module.exports (Node's pattern); binding to this module's exports here
// would be a no-op (and throws in strict mode, module.exports is sealed).

module.exports = {
  bindDefaultResolver,
  getDefaultResolver,
  setDefaultResolver,
  validateHints,
  validateTimeout,
  validateTries,
  validateMaxTimeout,
  validatePort,
  validateInt32,
  validateUint32,
  validateArray,
  validateStringNoNullBytes,
  emitInvalidHostnameWarning,
  getDefaultResultOrder,
  setDefaultResultOrder,
  DNSException,
  ERR_INVALID_IP_ADDRESS,
  errorCodes: DNS_ERROR_CODES,
  createResolverClass,
  validDnsOrders,
  validFamilies,
  Resolver,
  resolveMap,
  onresolve,
  reverseName,
  TYPES,
  // Internal: used by lib/dns.js / lib/dns/promises.js.
  ChannelWrapImpl,
};
