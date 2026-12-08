'use strict';

// Node.js `http2` implementation: RFC 7540 binary framing + RFC 7541 HPACK
// over Cork's native `node:net` (h2c) and `node:tls` (h2 with ALPN) transports.

const EventEmitter = require('events');
const { Duplex, Readable } = require('stream');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const http = require('http');
const { URL } = require('url');
const { Buffer } = require('buffer');

// ---------------------------------------------------------------------------
// Constants (nghttp2-compatible)
// ---------------------------------------------------------------------------
const constants = Object.freeze({
  NGHTTP2_SESSION_SERVER: 0,
  NGHTTP2_SESSION_CLIENT: 1,
  NGHTTP2_STREAM_STATE_IDLE: 1,
  NGHTTP2_STREAM_STATE_OPEN: 2,
  NGHTTP2_STREAM_STATE_RESERVED_LOCAL: 3,
  NGHTTP2_STREAM_STATE_RESERVED_REMOTE: 4,
  NGHTTP2_STREAM_STATE_HALF_CLOSED_LOCAL: 5,
  NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE: 6,
  NGHTTP2_STREAM_STATE_CLOSED: 7,
  NGHTTP2_NO_ERROR: 0x0,
  NGHTTP2_PROTOCOL_ERROR: 0x1,
  NGHTTP2_INTERNAL_ERROR: 0x2,
  NGHTTP2_FLOW_CONTROL_ERROR: 0x3,
  NGHTTP2_SETTINGS_TIMEOUT: 0x4,
  NGHTTP2_STREAM_CLOSED: 0x5,
  NGHTTP2_FRAME_SIZE_ERROR: 0x6,
  NGHTTP2_REFUSED_STREAM: 0x7,
  NGHTTP2_CANCEL: 0x8,
  NGHTTP2_COMPRESSION_ERROR: 0x9,
  NGHTTP2_CONNECT_ERROR: 0xa,
  NGHTTP2_ENHANCE_YOUR_CALM: 0xb,
  NGHTTP2_INADEQUATE_SECURITY: 0xc,
  NGHTTP2_HTTP_1_1_REQUIRED: 0xd,
  NGHTTP2_ERR_FRAME_SIZE_ERROR: -522,
  NGHTTP2_FLAG_NONE: 0x0,
  NGHTTP2_FLAG_END_STREAM: 0x1,
  NGHTTP2_FLAG_END_HEADERS: 0x4,
  NGHTTP2_FLAG_ACK: 0x1,
  NGHTTP2_FLAG_PADDED: 0x8,
  NGHTTP2_FLAG_PRIORITY: 0x20,
  NGHTTP2_SETTINGS_HEADER_TABLE_SIZE: 0x1,
  NGHTTP2_SETTINGS_ENABLE_PUSH: 0x2,
  NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS: 0x3,
  NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE: 0x4,
  NGHTTP2_SETTINGS_MAX_FRAME_SIZE: 0x5,
  NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE: 0x6,
  NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL: 0x8,
  DEFAULT_SETTINGS_HEADER_TABLE_SIZE: 4096,
  DEFAULT_SETTINGS_ENABLE_PUSH: 1,
  DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS: 4294967295,
  DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE: 65535,
  DEFAULT_SETTINGS_MAX_FRAME_SIZE: 16384,
  DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE: 65535,
  DEFAULT_SETTINGS_ENABLE_CONNECT_PROTOCOL: 0,
  MAX_MAX_FRAME_SIZE: 16777215,
  MIN_MAX_FRAME_SIZE: 16384,
  MAX_INITIAL_WINDOW_SIZE: 2147483647,
  NGHTTP2_DEFAULT_WEIGHT: 16,
  HTTP2_HEADER_STATUS: ':status',
  HTTP2_HEADER_METHOD: ':method',
  HTTP2_HEADER_AUTHORITY: ':authority',
  HTTP2_HEADER_SCHEME: ':scheme',
  HTTP2_HEADER_PATH: ':path',
  HTTP2_HEADER_PROTOCOL: ':protocol',
  HTTP2_HEADER_ACCEPT: 'accept',
  HTTP2_HEADER_ACCEPT_CHARSET: 'accept-charset',
  HTTP2_HEADER_ACCEPT_ENCODING: 'accept-encoding',
  HTTP2_HEADER_ACCEPT_LANGUAGE: 'accept-language',
  HTTP2_HEADER_AUTHORIZATION: 'authorization',
  HTTP2_HEADER_CACHE_CONTROL: 'cache-control',
  HTTP2_HEADER_CONNECTION: 'connection',
  HTTP2_HEADER_CONTENT_ENCODING: 'content-encoding',
  HTTP2_HEADER_CONTENT_LENGTH: 'content-length',
  HTTP2_HEADER_CONTENT_TYPE: 'content-type',
  HTTP2_HEADER_COOKIE: 'cookie',
  HTTP2_HEADER_DATE: 'date',
  HTTP2_HEADER_ETAG: 'etag',
  HTTP2_HEADER_EXPECT: 'expect',
  HTTP2_HEADER_EXPIRES: 'expires',
  HTTP2_HEADER_FROM: 'from',
  HTTP2_HEADER_IF_MATCH: 'if-match',
  HTTP2_HEADER_IF_MODIFIED_SINCE: 'if-modified-since',
  HTTP2_HEADER_IF_NONE_MATCH: 'if-none-match',
  HTTP2_HEADER_IF_RANGE: 'if-range',
  HTTP2_HEADER_IF_UNMODIFIED_SINCE: 'if-unmodified-since',
  HTTP2_HEADER_LAST_MODIFIED: 'last-modified',
  HTTP2_HEADER_LINK: 'link',
  HTTP2_HEADER_MAX_FORWARDS: 'max-forwards',
  HTTP2_HEADER_PROXY_AUTHENTICATE: 'proxy-authenticate',
  HTTP2_HEADER_PROXY_AUTHORIZATION: 'proxy-authorization',
  HTTP2_HEADER_RANGE: 'range',
  HTTP2_HEADER_RETRY_AFTER: 'retry-after',
  HTTP2_HEADER_SERVER: 'server',
  HTTP2_HEADER_VARY: 'vary',
  HTTP2_HEADER_VIA: 'via',
  HTTP2_HEADER_WWW_AUTHENTICATE: 'www-authenticate',
  HTTP2_HEADER_HOST: 'host',
  HTTP2_HEADER_KEEP_ALIVE: 'keep-alive',
  HTTP2_HEADER_LOCATION: 'location',
  HTTP2_HEADER_ORIGIN: 'origin',
  HTTP2_HEADER_REFERER: 'referer',
  HTTP2_HEADER_SET_COOKIE: 'set-cookie',
  HTTP2_HEADER_TE: 'te',
  HTTP2_HEADER_TRANSFER_ENCODING: 'transfer-encoding',
  HTTP2_HEADER_UPGRADE: 'upgrade',
  HTTP2_HEADER_USER_AGENT: 'user-agent',
  HTTP2_METHOD_GET: 'GET',
  HTTP2_METHOD_HEAD: 'HEAD',
  HTTP2_METHOD_POST: 'POST',
  HTTP2_METHOD_PUT: 'PUT',
  HTTP2_METHOD_DELETE: 'DELETE',
  HTTP2_METHOD_CONNECT: 'CONNECT',
  HTTP2_METHOD_OPTIONS: 'OPTIONS',
  HTTP2_METHOD_TRACE: 'TRACE',
  HTTP2_METHOD_PATCH: 'PATCH',
  HTTP_STATUS_CONTINUE: 100,
  HTTP_STATUS_SWITCHING_PROTOCOLS: 101,
  HTTP_STATUS_OK: 200,
  HTTP_STATUS_CREATED: 201,
  HTTP_STATUS_ACCEPTED: 202,
  HTTP_STATUS_NO_CONTENT: 204,
  HTTP_STATUS_PARTIAL_CONTENT: 206,
  HTTP_STATUS_MOVED_PERMANENTLY: 301,
  HTTP_STATUS_FOUND: 302,
  HTTP_STATUS_NOT_MODIFIED: 304,
  HTTP_STATUS_BAD_REQUEST: 400,
  HTTP_STATUS_UNAUTHORIZED: 401,
  HTTP_STATUS_FORBIDDEN: 403,
  HTTP_STATUS_NOT_FOUND: 404,
  HTTP_STATUS_METHOD_NOT_ALLOWED: 405,
  HTTP_STATUS_INTERNAL_SERVER_ERROR: 500,
  HTTP_STATUS_BAD_GATEWAY: 502,
  HTTP_STATUS_SERVICE_UNAVAILABLE: 503,
});

const sensitiveHeaders = Symbol('nodejs.http2.sensitiveHeaders');

// RFC 7540 Frame Types
const FRAME_DATA = 0x0;
const FRAME_HEADERS = 0x1;
const FRAME_PRIORITY = 0x2;
const FRAME_RST_STREAM = 0x3;
const FRAME_SETTINGS = 0x4;
const FRAME_PUSH_PROMISE = 0x5;
const FRAME_PING = 0x6;
const FRAME_GOAWAY = 0x7;
const FRAME_WINDOW_UPDATE = 0x8;
const FRAME_CONTINUATION = 0x9;

const CLIENT_PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'ascii');

const NGHTTP2_ERROR_NAMES = {
  0: 'NGHTTP2_NO_ERROR',
  1: 'NGHTTP2_PROTOCOL_ERROR',
  2: 'NGHTTP2_INTERNAL_ERROR',
  3: 'NGHTTP2_FLOW_CONTROL_ERROR',
  4: 'NGHTTP2_SETTINGS_TIMEOUT',
  5: 'NGHTTP2_STREAM_CLOSED',
  6: 'NGHTTP2_FRAME_SIZE_ERROR',
  7: 'NGHTTP2_REFUSED_STREAM',
  8: 'NGHTTP2_CANCEL',
  9: 'NGHTTP2_COMPRESSION_ERROR',
  10: 'NGHTTP2_CONNECT_ERROR',
  11: 'NGHTTP2_ENHANCE_YOUR_CALM',
  12: 'NGHTTP2_INADEQUATE_SECURITY',
  13: 'NGHTTP2_HTTP_1_1_REQUIRED',
};

function makeH2Error(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function makeH2StreamError(rstCode) {
  const name = NGHTTP2_ERROR_NAMES[rstCode] || String(rstCode);
  const err = new Error(`Stream closed with error code ${name}`);
  err.code = 'ERR_HTTP2_STREAM_ERROR';
  err.toString = function toString() {
    return `Error [${this.code}]: ${this.message}`;
  };
  return err;
}

// ---------------------------------------------------------------------------
// Settings pack / unpack (RFC 7540 Section 6.5.1)
// ---------------------------------------------------------------------------
function getDefaultSettings() {
  return {
    headerTableSize: constants.DEFAULT_SETTINGS_HEADER_TABLE_SIZE,
    enablePush: true,
    initialWindowSize: constants.DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE,
    maxFrameSize: constants.DEFAULT_SETTINGS_MAX_FRAME_SIZE,
    maxConcurrentStreams: constants.DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS,
    maxHeaderListSize: constants.DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE,
    maxHeaderSize: constants.DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE,
    enableConnectProtocol: false,
  };
}

function getPackedSettings(settings = {}) {
  if (settings === null || typeof settings !== 'object') {
    throw makeH2Error('ERR_INVALID_ARG_TYPE', 'settings must be an object');
  }
  const pairs = [];
  if (settings.headerTableSize !== undefined) {
    pairs.push([constants.NGHTTP2_SETTINGS_HEADER_TABLE_SIZE, settings.headerTableSize >>> 0]);
  }
  if (settings.enablePush !== undefined) {
    pairs.push([constants.NGHTTP2_SETTINGS_ENABLE_PUSH, settings.enablePush ? 1 : 0]);
  }
  if (settings.maxConcurrentStreams !== undefined) {
    pairs.push([constants.NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS, settings.maxConcurrentStreams >>> 0]);
  }
  if (settings.initialWindowSize !== undefined) {
    const v = settings.initialWindowSize;
    if (v < 0 || v > constants.MAX_INITIAL_WINDOW_SIZE) {
      throw makeH2Error('ERR_HTTP2_INVALID_SETTING_VALUE', `Invalid value for setting "initialWindowSize": ${v}`);
    }
    pairs.push([constants.NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE, v >>> 0]);
  }
  if (settings.maxFrameSize !== undefined) {
    const v = settings.maxFrameSize;
    if (v < constants.MIN_MAX_FRAME_SIZE || v > constants.MAX_MAX_FRAME_SIZE) {
      throw makeH2Error('ERR_HTTP2_INVALID_SETTING_VALUE', `Invalid value for setting "maxFrameSize": ${v}`);
    }
    pairs.push([constants.NGHTTP2_SETTINGS_MAX_FRAME_SIZE, v >>> 0]);
  }
  if (settings.maxHeaderListSize !== undefined || settings.maxHeaderSize !== undefined) {
    const v = settings.maxHeaderListSize !== undefined ? settings.maxHeaderListSize : settings.maxHeaderSize;
    pairs.push([constants.NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE, v >>> 0]);
  }
  if (settings.enableConnectProtocol !== undefined) {
    pairs.push([constants.NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL, settings.enableConnectProtocol ? 1 : 0]);
  }
  const buf = Buffer.allocUnsafe(pairs.length * 6);
  for (let i = 0; i < pairs.length; i++) {
    buf.writeUInt16BE(pairs[i][0], i * 6);
    buf.writeUInt32BE(pairs[i][1], i * 6 + 2);
  }
  return buf;
}

function getUnpackedSettings(buf, options = {}) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    throw makeH2Error('ERR_INVALID_ARG_TYPE', 'buf must be a Buffer or Uint8Array');
  }
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length % 6 !== 0) {
    throw makeH2Error('ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH', 'Packed settings length must be a multiple of six');
  }
  const out = options.validate ? getDefaultSettings() : Object.create(null);
  for (let i = 0; i < b.length; i += 6) {
    const id = b.readUInt16BE(i);
    const val = b.readUInt32BE(i + 2);
    switch (id) {
      case constants.NGHTTP2_SETTINGS_HEADER_TABLE_SIZE:
        out.headerTableSize = val;
        break;
      case constants.NGHTTP2_SETTINGS_ENABLE_PUSH:
        out.enablePush = val === 1;
        break;
      case constants.NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS:
        out.maxConcurrentStreams = val;
        break;
      case constants.NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE:
        out.initialWindowSize = val;
        break;
      case constants.NGHTTP2_SETTINGS_MAX_FRAME_SIZE:
        out.maxFrameSize = val;
        break;
      case constants.NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE:
        out.maxHeaderListSize = val;
        out.maxHeaderSize = val;
        break;
      case constants.NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL:
        out.enableConnectProtocol = val === 1;
        break;
      default:
        break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// RFC 7541 HPACK Static Table (indices 1..61)
// ---------------------------------------------------------------------------
const HPACK_STATIC_TABLE = [
  null,
  [':authority', ''],
  [':method', 'GET'],
  [':method', 'POST'],
  [':path', '/'],
  [':path', '/index.html'],
  [':scheme', 'http'],
  [':scheme', 'https'],
  [':status', '200'],
  [':status', '204'],
  [':status', '206'],
  [':status', '304'],
  [':status', '400'],
  [':status', '404'],
  [':status', '500'],
  ['accept-charset', ''],
  ['accept-encoding', 'gzip, deflate'],
  ['accept-language', ''],
  ['accept-ranges', ''],
  ['accept', ''],
  ['access-control-allow-origin', ''],
  ['age', ''],
  ['allow', ''],
  ['authorization', ''],
  ['cache-control', ''],
  ['content-disposition', ''],
  ['content-encoding', ''],
  ['content-language', ''],
  ['content-length', ''],
  ['content-location', ''],
  ['content-range', ''],
  ['content-type', ''],
  ['cookie', ''],
  ['date', ''],
  ['etag', ''],
  ['expect', ''],
  ['expires', ''],
  ['from', ''],
  ['host', ''],
  ['if-match', ''],
  ['if-modified-since', ''],
  ['if-none-match', ''],
  ['if-range', ''],
  ['if-unmodified-since', ''],
  ['last-modified', ''],
  ['link', ''],
  ['location', ''],
  ['max-forwards', ''],
  ['proxy-authenticate', ''],
  ['proxy-authorization', ''],
  ['range', ''],
  ['referer', ''],
  ['refresh', ''],
  ['retry-after', ''],
  ['server', ''],
  ['set-cookie', ''],
  ['strict-transport-security', ''],
  ['transfer-encoding', ''],
  ['user-agent', ''],
  ['vary', ''],
  ['via', ''],
  ['www-authenticate', ''],
];

// RFC 7541 Appendix B Huffman codes [code, bitLength] for symbols 0..256 (256 = EOS)
const HUFFMAN_TABLE = [
  [0x1ff8,13],[0x7fffd8,23],[0xfffffe2,28],[0xfffffe3,28],[0xfffffe4,28],[0xfffffe5,28],[0xfffffe6,28],[0xfffffe7,28],
  [0xfffffe8,28],[0xffffea,24],[0x3ffffffc,30],[0xfffffe9,28],[0xfffffea,28],[0x3ffffffd,30],[0xfffffeb,28],[0xfffffec,28],
  [0xfffffed,28],[0xfffffee,28],[0xfffffef,28],[0xffffff0,28],[0xffffff1,28],[0xffffff2,28],[0x3ffffffe,30],[0xffffff3,28],
  [0xffffff4,28],[0xffffff5,28],[0xffffff6,28],[0xffffff7,28],[0xffffff8,28],[0xffffff9,28],[0xffffffa,28],[0xffffffb,28],
  [0x14,6],[0x3f8,10],[0x3f9,10],[0xffa,12],[0x1ff9,13],[0x15,6],[0xf8,8],[0x7fa,11],
  [0x3fa,10],[0x3fb,10],[0xf9,8],[0x7fb,11],[0xfa,8],[0x16,6],[0x17,6],[0x18,6],
  [0x0,5],[0x1,5],[0x2,5],[0x19,6],[0x1a,6],[0x1b,6],[0x1c,6],[0x1d,6],
  [0x1e,6],[0x1f,6],[0x5c,7],[0xfb,8],[0x7ffc,15],[0x20,6],[0xffb,12],[0x3fc,10],
  [0x1ffa,13],[0x21,6],[0x5d,7],[0x5e,7],[0x5f,7],[0x60,7],[0x61,7],[0x62,7],
  [0x63,7],[0x64,7],[0x65,7],[0x66,7],[0x67,7],[0x68,7],[0x69,7],[0x6a,7],
  [0x6b,7],[0x6c,7],[0x6d,7],[0x6e,7],[0x6f,7],[0x70,7],[0x71,7],[0x72,7],
  [0xfc,8],[0x73,7],[0xfd,8],[0x1ffb,13],[0x7fff0,19],[0x1ffc,13],[0x3ffc,14],[0x22,6],
  [0x7ffd,15],[0x3,5],[0x23,6],[0x4,5],[0x24,6],[0x5,5],[0x25,6],[0x26,6],
  [0x27,6],[0x6,5],[0x74,7],[0x75,7],[0x28,6],[0x29,6],[0x2a,6],[0x7,5],
  [0x2b,6],[0x76,7],[0x2c,6],[0x8,5],[0x9,5],[0x2d,6],[0x77,7],[0x78,7],
  [0x79,7],[0x7a,7],[0x7b,7],[0x7ffe,15],[0x7fc,11],[0x3ffd,14],[0x1ffd,13],[0xffffffc,28],
  [0xfffe6,20],[0x3fffd2,22],[0xfffe7,20],[0xfffe8,20],[0x3fffd3,22],[0x3fffd4,22],[0x3fffd5,22],[0x7fffd9,23],
  [0x3fffd6,22],[0x7fffda,23],[0x7fffdb,23],[0x7fffdc,23],[0x7fffdd,23],[0x7fffde,23],[0xffffeb,24],[0x7fffdf,23],
  [0xffffec,24],[0xffffed,24],[0x3fffd7,22],[0x7fffe0,23],[0xffffee,24],[0x7fffe1,23],[0x7fffe2,23],[0x7fffe3,23],
  [0x7fffe4,23],[0x1fffdc,21],[0x3fffd8,22],[0x7fffe5,23],[0x3fffd9,22],[0x7fffe6,23],[0x7fffe7,23],[0xffffef,24],
  [0x3fffda,22],[0x1fffdd,21],[0xfffe9,20],[0x3fffdb,22],[0x3fffdc,22],[0x7fffe8,23],[0x7fffe9,23],[0x1fffde,21],
  [0x7fffea,23],[0x3fffdd,22],[0x3fffde,22],[0xfffff0,24],[0x1fffdf,21],[0x3fffdf,22],[0x7fffeb,23],[0x7fffec,23],
  [0x1fffe0,21],[0x1fffe1,21],[0x3fffe0,22],[0x1fffe2,21],[0x7fffed,23],[0x3fffe1,22],[0x7fffee,23],[0x7fffef,23],
  [0xfffea,20],[0x3fffe2,22],[0x3fffe3,22],[0x3fffe4,22],[0x7ffff0,23],[0x3fffe5,22],[0x3fffe6,22],[0x7ffff1,23],
  [0x3ffffe0,26],[0x3ffffe1,26],[0xfffeb,20],[0x7fff1,19],[0x3fffe7,22],[0x7ffff2,23],[0x3fffe8,22],[0x1ffffec,25],
  [0x3ffffe2,26],[0x3ffffe3,26],[0x3ffffe4,26],[0x7ffffde,27],[0x7ffffdf,27],[0x3ffffe5,26],[0xfffff1,24],[0x1ffffed,25],
  [0x7fff2,19],[0x1fffe3,21],[0x3ffffe6,26],[0x7ffffe0,27],[0x7ffffe1,27],[0x3ffffe7,26],[0x7ffffe2,27],[0xfffff2,24],
  [0x1fffe4,21],[0x1fffe5,21],[0x3ffffe8,26],[0x3ffffe9,26],[0xffffffd,28],[0x7ffffe3,27],[0x7ffffe4,27],[0x7ffffe5,27],
  [0xfffec,20],[0xfffff3,24],[0xfffed,20],[0x1fffe6,21],[0x3fffe9,22],[0x1fffe7,21],[0x1fffe8,21],[0x7ffff3,23],
  [0x3fffea,22],[0x3fffeb,22],[0x1ffffee,25],[0x1ffffef,25],[0xfffff4,24],[0xfffff5,24],[0x3ffffea,26],[0x7ffff4,23],
  [0x3ffffeb,26],[0x7ffffe6,27],[0x3ffffec,26],[0x3ffffed,26],[0x7ffffe7,27],[0x7ffffe8,27],[0x7ffffe9,27],[0x7ffffea,27],
  [0x7ffffeb,27],[0xffffffe,28],[0x7ffffec,27],[0x7ffffed,27],[0x7ffffee,27],[0x7ffffef,27],[0x7fffff0,27],[0x3ffffee,26],
  [0x3fffffff,30],
];

let huffmanTrie = null;
function getHuffmanTrie() {
  if (huffmanTrie) return huffmanTrie;
  const root = { c0: null, c1: null, sym: -1 };
  for (let sym = 0; sym < HUFFMAN_TABLE.length; sym++) {
    const [code, bits] = HUFFMAN_TABLE[sym];
    let node = root;
    for (let b = bits - 1; b >= 0; b--) {
      const bit = (code >>> b) & 1;
      if (bit === 0) {
        if (!node.c0) node.c0 = { c0: null, c1: null, sym: -1 };
        node = node.c0;
      } else {
        if (!node.c1) node.c1 = { c0: null, c1: null, sym: -1 };
        node = node.c1;
      }
    }
    node.sym = sym;
  }
  huffmanTrie = root;
  return root;
}

function decodeHuffman(buf) {
  const root = getHuffmanTrie();
  const out = [];
  let node = root;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i];
    for (let b = 7; b >= 0; b--) {
      node = ((byte >>> b) & 1) ? node.c1 : node.c0;
      if (!node) throw makeH2Error('ERR_HTTP2_COMPRESSION_ERROR', 'Invalid Huffman sequence');
      if (node.sym >= 0) {
        if (node.sym === 256) throw makeH2Error('ERR_HTTP2_COMPRESSION_ERROR', 'Unexpected Huffman EOS');
        out.push(node.sym);
        node = root;
      }
    }
  }
  return Buffer.from(out).toString('utf8');
}

class HpackCodec {
  constructor(maxSize = 4096) {
    this.dynTable = []; // newest at index 0
    this.dynSize = 0;
    this.maxSize = maxSize;
  }

  setMaxSize(size) {
    this.maxSize = size;
    this._evict();
  }

  _evict() {
    while (this.dynSize > this.maxSize && this.dynTable.length > 0) {
      const removed = this.dynTable.pop();
      this.dynSize -= removed[2];
    }
  }

  _insert(name, value) {
    const entrySize = Buffer.byteLength(name) + Buffer.byteLength(value) + 32;
    if (entrySize > this.maxSize) {
      this.dynTable = [];
      this.dynSize = 0;
      return;
    }
    this.dynTable.unshift([name, value, entrySize]);
    this.dynSize += entrySize;
    this._evict();
  }

  _getEntry(index) {
    if (index <= 0) throw makeH2Error('ERR_HTTP2_COMPRESSION_ERROR', 'Invalid HPACK index 0');
    if (index < HPACK_STATIC_TABLE.length) return HPACK_STATIC_TABLE[index];
    const dynIdx = index - HPACK_STATIC_TABLE.length;
    if (dynIdx >= this.dynTable.length) {
      throw makeH2Error('ERR_HTTP2_COMPRESSION_ERROR', `HPACK index out of range: ${index}`);
    }
    return this.dynTable[dynIdx];
  }

  _findExactOrName(name, value) {
    let nameIdx = 0;
    for (let i = 1; i < HPACK_STATIC_TABLE.length; i++) {
      if (HPACK_STATIC_TABLE[i][0] === name) {
        if (HPACK_STATIC_TABLE[i][1] === value) return [i, true];
        if (!nameIdx) nameIdx = i;
      }
    }
    for (let i = 0; i < this.dynTable.length; i++) {
      if (this.dynTable[i][0] === name) {
        const idx = HPACK_STATIC_TABLE.length + i;
        if (this.dynTable[i][1] === value) return [idx, true];
        if (!nameIdx) nameIdx = idx;
      }
    }
    return [nameIdx, false];
  }

  static _encodeInt(out, value, prefixBits, firstByteMask) {
    const maxPrefix = (1 << prefixBits) - 1;
    if (value < maxPrefix) {
      out.push(firstByteMask | value);
      return;
    }
    out.push(firstByteMask | maxPrefix);
    let rem = value - maxPrefix;
    while (rem >= 128) {
      out.push((rem & 0x7f) | 0x80);
      rem = Math.floor(rem / 128);
    }
    out.push(rem);
  }

  static _encodeStr(out, str) {
    const b = Buffer.from(String(str), 'utf8');
    HpackCodec._encodeInt(out, b.length, 7, 0x00);
    for (let i = 0; i < b.length; i++) out.push(b[i]);
  }

  encode(headersObj) {
    const out = [];
    const sensitive = new Set(
      (headersObj && Array.isArray(headersObj[sensitiveHeaders]))
        ? headersObj[sensitiveHeaders].map((k) => String(k).toLowerCase())
        : []
    );
    const entries = [];
    const keys = Object.keys(headersObj || {});
    // Pseudo-headers must come first per RFC 7540 Section 8.1.2.1
    const pseudo = [];
    const regular = [];
    for (const rawKey of keys) {
      const k = rawKey.toLowerCase();
      const val = headersObj[rawKey];
      if (val === undefined) continue;
      if (k.startsWith(':')) {
        pseudo.push([k, String(val)]);
      } else if (Array.isArray(val)) {
        for (const v of val) regular.push([k, String(v)]);
      } else {
        regular.push([k, String(val)]);
      }
    }
    for (const e of pseudo) entries.push(e);
    for (const e of regular) entries.push(e);

    for (const [name, value] of entries) {
      const isSens = sensitive.has(name);
      if (isSens) {
        // Literal Header Field Never Indexed (0001xxxx)
        const [nameIdx] = this._findExactOrName(name, value);
        if (nameIdx > 0) {
          HpackCodec._encodeInt(out, nameIdx, 4, 0x10);
        } else {
          out.push(0x10);
          HpackCodec._encodeStr(out, name);
        }
        HpackCodec._encodeStr(out, value);
        continue;
      }
      const [idx, exact] = this._findExactOrName(name, value);
      if (exact) {
        HpackCodec._encodeInt(out, idx, 7, 0x80);
      } else if (idx > 0) {
        // Literal with incremental indexing (01xxxxxx)
        HpackCodec._encodeInt(out, idx, 6, 0x40);
        HpackCodec._encodeStr(out, value);
        this._insert(name, value);
      } else {
        out.push(0x40);
        HpackCodec._encodeStr(out, name);
        HpackCodec._encodeStr(out, value);
        this._insert(name, value);
      }
    }
    return Buffer.from(out);
  }

  decode(buf) {
    const headers = Object.create(null);
    const rawHeaders = [];
    let pos = 0;
    const readInt = (prefixBits) => {
      const maxPrefix = (1 << prefixBits) - 1;
      let val = buf[pos++] & maxPrefix;
      if (val < maxPrefix) return val;
      let m = 0;
      while (pos < buf.length) {
        const b = buf[pos++];
        val += (b & 0x7f) * Math.pow(2, m);
        m += 7;
        if ((b & 0x80) === 0) break;
      }
      return val;
    };
    const readStr = () => {
      const huff = (buf[pos] & 0x80) !== 0;
      const len = readInt(7);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      return huff ? decodeHuffman(slice) : slice.toString('utf8');
    };
    const addHeader = (name, value) => {
      rawHeaders.push(name, value);
      if (name === ':status') {
        headers[name] = Number(value) || value;
      } else if (name === 'set-cookie') {
        if (headers[name] === undefined) headers[name] = [value];
        else headers[name].push(value);
      } else if (headers[name] !== undefined) {
        const sep = name === 'cookie' ? '; ' : ', ';
        headers[name] = `${headers[name]}${sep}${value}`;
      } else {
        headers[name] = value;
      }
    };

    while (pos < buf.length) {
      const b = buf[pos];
      if ((b & 0x80) !== 0) {
        // Indexed Header Field
        const idx = readInt(7);
        const [name, value] = this._getEntry(idx);
        addHeader(name, value);
      } else if ((b & 0xc0) === 0x40) {
        // Literal Header Field with Incremental Indexing
        const idx = readInt(6);
        const name = idx > 0 ? this._getEntry(idx)[0] : readStr();
        const value = readStr();
        this._insert(name, value);
        addHeader(name, value);
      } else if ((b & 0xe0) === 0x20) {
        // Dynamic Table Size Update
        const newSize = readInt(5);
        this.setMaxSize(newSize);
      } else {
        // Literal Without Indexing (0000xxxx) or Never Indexed (0001xxxx)
        const idx = readInt(4);
        const name = idx > 0 ? this._getEntry(idx)[0] : readStr();
        const value = readStr();
        addHeader(name, value);
      }
    }
    return { headers, rawHeaders };
  }
}

// ---------------------------------------------------------------------------
// Frame encoding helper
// ---------------------------------------------------------------------------
function encodeFrame(type, flags, streamId, payload) {
  const body = payload ? (Buffer.isBuffer(payload) ? payload : Buffer.from(payload)) : Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(9 + body.length);
  frame[0] = (body.length >>> 16) & 0xff;
  frame[1] = (body.length >>> 8) & 0xff;
  frame[2] = body.length & 0xff;
  frame[3] = type & 0xff;
  frame[4] = flags & 0xff;
  frame.writeUInt32BE(streamId & 0x7fffffff, 5);
  if (body.length > 0) body.copy(frame, 9);
  return frame;
}

// ---------------------------------------------------------------------------
// Http2Stream / ClientHttp2Stream / ServerHttp2Stream
// ---------------------------------------------------------------------------
class Http2Stream extends Duplex {
  constructor(session, id, options = {}) {
    super({ allowHalfOpen: true });
    this.session = session;
    this._id = id;
    this.rstCode = constants.NGHTTP2_NO_ERROR;
    this._h2Closed = false;
    this.aborted = false;
    this.endAfterHeaders = !!options.endStream;
    this.sentHeaders = null;
    this.sentInfoHeaders = [];
    this.sentTrailers = null;
    this.headersSent = false;
    this.state = {
      localWindowSize: session.localSettings.initialWindowSize,
      state: constants.NGHTTP2_STREAM_STATE_OPEN,
      localClose: 0,
      remoteClose: 0,
      sumDependencyWeight: 0,
      weight: constants.NGHTTP2_DEFAULT_WEIGHT,
    };
    this._localEnded = false;
    this._remoteEnded = false;
    this._waitForTrailers = !!options.waitForTrailers;
    this._timer = null;
    this._remoteWindowSize = (session && session.remoteSettings && session.remoteSettings.initialWindowSize) || 65535;
    this._windowWaiter = null;
    this._streamRecvBytes = 0;
  }

  get id() { return this._id; }
  get closed() { return this._h2Closed; }

  _flushRecvWindow() {
    if (!this.closed && !this.destroyed && !this._remoteEnded && this.session && !this.session.destroyed) {
      const threshold = this.session.type === constants.NGHTTP2_SESSION_CLIENT ? Math.min(1024, Math.max(1, (this.session.localSettings.initialWindowSize || 65535) >>> 1)) : 1;
      if (this._streamRecvBytes >= threshold) {
        const inc = this._streamRecvBytes;
        this._streamRecvBytes = 0;
        this.session._sendWindowUpdate(this.id, inc);
      }
    }
  }

  _read() {
    if (this.readableFlowing !== false) this._flushRecvWindow();
  }

  resume() {
    const r = super.resume();
    this._flushRecvWindow();
    return r;
  }

  _onWindowUpdate(increment) {
    this._remoteWindowSize += increment;
    if (this._remoteWindowSize > 0 && this._windowWaiter) {
      const fn = this._windowWaiter;
      this._windowWaiter = null;
      setImmediate(fn);
    }
  }

  _write(chunk, encoding, callback) {
    if (this.closed || this.destroyed || !this.session || this.session.destroyed) {
      callback(makeH2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed'));
      return;
    }
    if (this.session.connecting) {
      this.session.once('connect', () => this._write(chunk, encoding, callback));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding || 'utf8');
    if (buf.length === 0) {
      callback();
      return;
    }
    const SLICE = 65536;
    let off = 0;
    const pumpSlice = () => {
      if (this.closed || this.destroyed || !this.session || this.session.destroyed) {
        this._windowWaiter = null;
        callback();
        return;
      }
      const avail = this._remoteWindowSize;
      if (avail <= 0) {
        this._windowWaiter = pumpSlice;
        return;
      }
      const toSend = Math.min(buf.length - off, SLICE, avail);
      this._remoteWindowSize -= toSend;
      this.session._sendData(this.id, buf.subarray(off, off + toSend), false);
      off += toSend;
      if (off < buf.length) {
        if (this._remoteWindowSize > 0) {
          setImmediate(pumpSlice);
        } else {
          this._windowWaiter = pumpSlice;
        }
      } else {
        this._windowWaiter = null;
        callback();
      }
    };
    pumpSlice();
  }

  _final(callback) {
    if (this.session && this.session.connecting && !this.closed && !this.destroyed && !this.session.destroyed) {
      this.session.once('connect', () => this._final(callback));
      return;
    }
    if (!this._localEnded && !this.closed && !this.destroyed && this.session && !this.session.destroyed) {
      if (this._waitForTrailers) {
        this.emit('wantTrailers');
        if (!this._localEnded) {
          this._localEnded = true;
          this.session._sendData(this.id, Buffer.alloc(0), true);
        }
      } else {
        this._localEnded = true;
        this.session._sendData(this.id, Buffer.alloc(0), true);
      }
      this._checkClose();
    }
    callback();
  }

  sendTrailers(headers) {
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed');
    }
    this.sentTrailers = Object.assign(Object.create(null), headers);
    this._localEnded = true;
    this.session._sendHeaders(this.id, headers, true);
    this._checkClose();
  }

  priority() {}

  setTimeout(msecs, callback) {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (typeof callback === 'function') this.once('timeout', callback);
    if (msecs > 0) {
      this._timer = setTimeout(() => this.emit('timeout'), msecs);
      if (this._timer.unref) this._timer.unref();
    }
    return this;
  }

  close(code = constants.NGHTTP2_NO_ERROR, callback) {
    if (typeof code === 'function') {
      callback = code;
      code = constants.NGHTTP2_NO_ERROR;
    }
    if (typeof callback === 'function') {
      if (this.closed) process.nextTick(callback);
      else this.once('close', callback);
    }
    if (this.closed) return;
    this.rstCode = code;
    if ((code !== constants.NGHTTP2_NO_ERROR || !this._localEnded || !this._remoteEnded) && this.session && !this.session.destroyed) {
      this.session._sendRstStream(this.id, code);
      if (code !== constants.NGHTTP2_NO_ERROR) this.aborted = true;
    }
    this._finishClose();
  }

  _destroy(err, cb) {
    if (!this.closed) {
      this.close(err ? constants.NGHTTP2_INTERNAL_ERROR : (!this._localEnded ? constants.NGHTTP2_CANCEL : constants.NGHTTP2_NO_ERROR));
    }
    cb(err);
  }

  _onRemoteData(buf, endStream) {
    if (this.closed || this.destroyed) return;
    if (buf.length > 0) {
      const wantMore = this.push(buf);
      const threshold = this.session.type === constants.NGHTTP2_SESSION_CLIENT ? Math.min(1024, Math.max(1, (this.session.localSettings.initialWindowSize || 65535) >>> 1)) : 1;
      this.session._connRecvBytes = (this.session._connRecvBytes || 0) + buf.length;
      if (this.session._connRecvBytes >= threshold) {
        const inc = this.session._connRecvBytes;
        this.session._connRecvBytes = 0;
        this.session._sendWindowUpdate(0, inc);
      }
      this._streamRecvBytes = (this._streamRecvBytes || 0) + buf.length;
      const allowWinUpd = this.session.type === constants.NGHTTP2_SESSION_SERVER || wantMore || this.readableFlowing !== false;
      if (allowWinUpd && (threshold === 1 || !endStream) && this._streamRecvBytes >= threshold) {
        const inc = this._streamRecvBytes;
        this._streamRecvBytes = 0;
        this.session._sendWindowUpdate(this.id, inc);
      }
    }
    if (endStream) {
      this._remoteEnded = true;
      this.state.remoteClose = 1;
      this.push(null);
      this._checkClose();
    }
  }

  _onRemoteRst(code) {
    if (this.closed) return;
    this.rstCode = code;
    if (code === constants.NGHTTP2_CANCEL && !this._remoteEnded) {
      this._remoteEnded = true;
      this.push(null);
      if (!this._responseReceived) this.resume();
      if (!this.readableEnded) {
        this.once('end', () => {
          this.aborted = true;
          this.destroyed = true;
          this.emit('aborted');
          this._finishClose();
        });
        return;
      }
    }
    this.aborted = true;
    this.destroyed = true;
    this.emit('aborted');
    if (code !== constants.NGHTTP2_NO_ERROR && code !== constants.NGHTTP2_CANCEL) {
      const err = makeH2StreamError(code);
      if (this.listenerCount('error') > 0) this.emit('error', err);
    }
    this._finishClose();
  }

  _checkClose() {
    if (this._localEnded && this._remoteEnded && !this.closed) {
      if (!this.readableEnded && this.readableLength > 0 && (this instanceof ClientHttp2Stream || this.readableFlowing || this.listenerCount('data') > 0 || this.listenerCount('readable') > 0)) {
        if (!this._waitingReadableEnd) {
          this._waitingReadableEnd = true;
          this.once('end', () => this._finishClose());
        }
        return;
      }
      this._finishClose();
    }
  }

  _finishClose() {
    if (this._h2Closed) return;
    this._h2Closed = true;
    this.state.state = constants.NGHTTP2_STREAM_STATE_CLOSED;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._windowWaiter = null;
    if (this.session) {
      this.session._streams.delete(this.id);
      this.session._checkGracefulClose();
    }
    if (!this._remoteEnded) {
      this._remoteEnded = true;
      this.push(null);
    }
    if (!this.readableEnded && !this.aborted && this.listenerCount('end') > 0) {
      this.once('end', () => process.nextTick(() => this.emit('close')));
    } else {
      process.nextTick(() => this.emit('close'));
    }
  }
}

class ClientHttp2Stream extends Http2Stream {
  constructor(session, id, options) {
    super(session, id, options);
  }
}

class ServerHttp2Stream extends Http2Stream {
  constructor(session, id, options) {
    super(session, id, options);
    this.pushAllowed = !!session.remoteSettings.enablePush;
  }

  respond(headers = {}, options = {}) {
    if (this.headersSent) {
      throw makeH2Error('ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.');
    }
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed');
    }
    const out = Object.assign(Object.create(null), headers);
    if (out[':status'] === undefined) out[':status'] = 200;
    const endStream = !!options.endStream;
    this._waitForTrailers = !!options.waitForTrailers;
    this.sentHeaders = out;
    this.headersSent = true;
    this.endAfterHeaders = endStream;
    this.session._sendHeaders(this.id, out, endStream);
    if (endStream) {
      this._localEnded = true;
      this._checkClose();
    }
  }

  additionalHeaders(headers = {}) {
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed');
    }
    this.sentInfoHeaders.push(headers);
    this.session._sendHeaders(this.id, headers, false);
  }

  respondWithFile(filePath, headers = {}, options = {}) {
    if (this.headersSent) {
      throw makeH2Error('ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.');
    }
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed');
    }
    if (typeof filePath !== 'string' && !Buffer.isBuffer(filePath) && !(filePath instanceof URL)) {
      const err = new TypeError('The "path" argument must be of type string or an instance of Buffer or URL.');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    const status = headers && headers[':status'] !== undefined ? Number(headers[':status']) : 200;
    if (status === 204 || status === 205 || status === 304) {
      throw makeH2Error('ERR_HTTP2_PAYLOAD_FORBIDDEN', `Responses with ${status} status must not have a payload`);
    }
    const onError = options && typeof options.onError === 'function' ? options.onError : null;
    const statCheck = options && typeof options.statCheck === 'function' ? options.statCheck : null;
    process.nextTick(() => {
      if (this.closed || this.destroyed) return;
      try {
        const stat = fs.statSync(filePath);
        if (stat.isDirectory()) {
          const e = new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`);
          e.code = 'EISDIR';
          throw e;
        }
        const out = Object.assign(Object.create(null), headers);
        if (out['content-length'] === undefined && stat.isFile()) {
          out['content-length'] = String(stat.size);
        }
        if (statCheck) {
          const statOptions = {};
          const res = statCheck.call(this, stat, out, statOptions);
          if (res === false) return;
        }
        const offset = (options && typeof options.offset === 'number') ? options.offset : 0;
        const length = (options && typeof options.length === 'number') ? options.length : -1;
        let data = fs.readFileSync(filePath);
        if (offset > 0 || length >= 0) {
          const end = length >= 0 ? offset + length : data.length;
          data = data.subarray(offset, end);
          out['content-length'] = String(data.length);
        }
        this.respond(out, { endStream: false, waitForTrailers: !!(options && options.waitForTrailers) });
        this.end(data);
      } catch (err) {
        if (onError) {
          onError.call(this, err);
        } else if (!this.destroyed) {
          this.destroy(err);
        }
      }
    });
  }

  respondWithFD(fd, headers = {}, options = {}) {
    if (this.headersSent) {
      throw makeH2Error('ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.');
    }
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed');
    }
    let numFd = fd;
    if (fd && typeof fd === 'object' && typeof fd.fd === 'number') {
      numFd = fd.fd;
    }
    if (typeof numFd !== 'number') {
      const err = new TypeError('The "fd" argument must be of type number or an instance of FileHandle.');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    const status = headers && headers[':status'] !== undefined ? Number(headers[':status']) : 200;
    if (status === 204 || status === 205 || status === 304) {
      throw makeH2Error('ERR_HTTP2_PAYLOAD_FORBIDDEN', `Responses with ${status} status must not have a payload`);
    }
    const onError = options && typeof options.onError === 'function' ? options.onError : null;
    const statCheck = options && typeof options.statCheck === 'function' ? options.statCheck : null;
    process.nextTick(() => {
      if (this.closed || this.destroyed) return;
      try {
        const stat = fs.fstatSync(numFd);
        const out = Object.assign(Object.create(null), headers);
        const offset = (options && typeof options.offset === 'number') ? options.offset : 0;
        const length = (options && typeof options.length === 'number') ? options.length : -1;
        if (stat.isFile()) {
          const readLen = length >= 0 ? Math.min(length, Math.max(0, stat.size - offset)) : Math.max(0, stat.size - offset);
          if (out['content-length'] === undefined) out['content-length'] = String(readLen);
          if (statCheck && statCheck.call(this, stat, out, {}) === false) return;
          const buf = Buffer.alloc(readLen);
          const n = readLen > 0 ? fs.readSync(numFd, buf, 0, readLen, offset) : 0;
          this.respond(out, { endStream: false, waitForTrailers: !!(options && options.waitForTrailers) });
          this.end(buf.subarray(0, n));
        } else {
          if (offset > 0) {
            const e = new Error('ESPIPE: invalid seek, read');
            e.code = 'ESPIPE';
            throw e;
          }
          if (statCheck && statCheck.call(this, stat, out, {}) === false) return;
          this.respond(out, { endStream: false, waitForTrailers: !!(options && options.waitForTrailers) });
          const rs = fs.createReadStream(null, { fd: numFd, autoClose: false });
          rs.on('error', (err) => {
            if (onError) onError.call(this, err);
            else if (!this.destroyed) this.destroy(err);
          });
          rs.pipe(this);
        }
      } catch (err) {
        if (onError) {
          onError.call(this, err);
        } else if (!this.destroyed) {
          this.destroy(err);
        }
      }
    });
  }

  pushStream(headers, options, callback) {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (typeof callback !== 'function') {
      const err = new TypeError('The "callback" argument must be of type function.');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    if (headers === null || typeof headers !== 'object') {
      const err = new TypeError('The "headers" argument must be of type object.');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    if (this.id % 2 === 0) {
      throw makeH2Error('ERR_HTTP2_NESTED_PUSH', 'Unable to initiate a nested push stream');
    }
    if (this.destroyed || this.closed) {
      throw makeH2Error('ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed');
    }
    if (!this.session || this.session.destroyed || this.session.closed) {
      throw makeH2Error('ERR_HTTP2_INVALID_SESSION', 'The session has been destroyed');
    }
    if (!this.pushAllowed || !this.session.remoteSettings.enablePush) {
      throw makeH2Error('ERR_HTTP2_PUSH_DISABLED', 'HTTP/2 client has disabled push streams');
    }
    const out = Object.assign(Object.create(null), headers);
    if (!out[':method']) out[':method'] = 'GET';
    if (!out[':scheme']) out[':scheme'] = (this._requestHeaders && this._requestHeaders[':scheme']) || (this.session.encrypted ? 'https' : 'http');
    if (!out[':authority'] && this._requestHeaders && this._requestHeaders[':authority']) {
      out[':authority'] = this._requestHeaders[':authority'];
    }
    if (!out[':path']) out[':path'] = '/';
    const promisedId = this.session._nextPushStreamId;
    this.session._nextPushStreamId += 2;
    const pushStream = new ServerHttp2Stream(this.session, promisedId, { endStream: true });
    pushStream._remoteEnded = true;
    pushStream._requestHeaders = out;
    this.session._streams.set(promisedId, pushStream);
    this.session._sendPushPromise(this.id, promisedId, out);
    process.nextTick(() => {
      if (pushStream.destroyed) return;
      callback(null, pushStream, out);
    });
  }
}

// ---------------------------------------------------------------------------
// Http2Session / ClientHttp2Session / ServerHttp2Session
// ---------------------------------------------------------------------------
class Http2Session extends EventEmitter {
  constructor(type, socket, options = {}) {
    super();
    this.type = type;
    this.socket = socket;
    this.encrypted = Boolean(socket && socket.encrypted);
    this.alpnProtocol = (socket && socket.alpnProtocol) || (this.encrypted ? 'h2' : 'h2c');
    this.closed = false;
    this.destroyed = false;
    this._goawayReceived = false;
    this.connecting = Boolean(socket && (this.encrypted ? socket.secureConnecting : socket.connecting));
    this.localSettings = Object.assign(getDefaultSettings(), options.settings || {});
    this._nextPushStreamId = 2;
    this._localWindowSize = this.localSettings.initialWindowSize || 65535;
    this.remoteSettings = getDefaultSettings();
    this.originSet = undefined;
    this._maxOutstandingPings = options.maxOutstandingPings || 10;
    this._pendingPings = [];
    this._pendingSettingsAcks = [];
    this._streams = new Map();
    this._nextStreamId = type === constants.NGHTTP2_SESSION_CLIENT ? 1 : 2;
    this._lastRemoteStreamId = 0;
    this._recvBuf = Buffer.alloc(0);
    this._prefaceReceived = type === constants.NGHTTP2_SESSION_CLIENT;
    this._prefaceSent = false;
    this._pendingWrites = [];
    this._hpackEnc = new HpackCodec(this.remoteSettings.headerTableSize);
    this._hpackDec = new HpackCodec(this.localSettings.headerTableSize);
    this._closing = false;
    this._timer = null;
    this._continuationStreamId = 0;
    this._continuationChunks = [];
    this._continuationEndStream = false;

    this._bindSocket();
  }

  get state() {
    return {
      effectiveLocalWindowSize: this.localSettings.initialWindowSize,
      effectiveRecvDataLength: 0,
      nextStreamID: this._nextStreamId,
      localWindowSize: this.localSettings.initialWindowSize,
      lastProcStreamID: this._lastRemoteStreamId,
      remoteWindowSize: this.remoteSettings.initialWindowSize,
      outboundQueueSize: 0,
      deflateDynamicTableSize: this._hpackEnc.dynSize,
      inflateDynamicTableSize: this._hpackDec.dynSize,
    };
  }

  _bindSocket() {
    const sock = this.socket;
    if (!sock) return;

    const startSession = () => {
      if (this.destroyed || this._prefaceSent) return;
      this.connecting = false;
      this._prefaceSent = true;
      if (this.type === constants.NGHTTP2_SESSION_CLIENT) {
        sock.write(CLIENT_PREFACE);
      }
      this._sendSettings(this.localSettings);
      while (this._pendingWrites.length > 0) {
        sock.write(this._pendingWrites.shift());
      }
      this.emit('connect', this, sock);
    };

    if (this.encrypted ? sock.secureConnecting : sock.connecting) {
      sock.once(this.encrypted ? 'secureConnect' : 'connect', () => {
        if (sock.alpnProtocol) this.alpnProtocol = sock.alpnProtocol;
        startSession();
      });
    } else {
      process.nextTick(startSession);
    }

    sock.on('data', (chunk) => this._onSocketData(chunk));
    sock.on('error', (err) => {
      if (!this.destroyed) {
        this.destroy(err);
      }
    });
    sock.on('close', () => {
      if (this._pendingGoaways && this._pendingGoaways.length > 0) {
        const q = this._pendingGoaways.splice(0);
        for (const fn of q) fn();
      }
      if (!this.closed) {
        this._finishDestroy();
      }
    });
  }

  _writeRaw(buf) {
    if (this.destroyed || !this.socket || this.socket.destroyed) return;
    if (!this._prefaceSent) {
      this._pendingWrites.push(buf);
      return;
    }
    this.socket.write(buf);
  }

  _sendSettings(settings) {
    const payload = getPackedSettings(settings);
    this._writeRaw(encodeFrame(FRAME_SETTINGS, 0, 0, payload));
  }

  _sendPushPromise(parentStreamId, promisedStreamId, headers) {
    const encoded = this._hpackEnc.encode(headers);
    const idBuf = Buffer.allocUnsafe(4);
    idBuf.writeUInt32BE(promisedStreamId & 0x7fffffff, 0);
    const full = Buffer.concat([idBuf, encoded]);
    const maxLen = this.remoteSettings.maxFrameSize || 16384;
    if (full.length <= maxLen) {
      this._writeRaw(encodeFrame(FRAME_PUSH_PROMISE, constants.NGHTTP2_FLAG_END_HEADERS, parentStreamId, full));
      return;
    }
    let offset = 0;
    let first = true;
    while (offset < full.length) {
      const end = Math.min(offset + maxLen, full.length);
      const isLast = end >= full.length;
      const slice = full.subarray(offset, end);
      if (first) {
        const flags = isLast ? constants.NGHTTP2_FLAG_END_HEADERS : 0;
        this._writeRaw(encodeFrame(FRAME_PUSH_PROMISE, flags, parentStreamId, slice));
        first = false;
      } else {
        const flags = isLast ? constants.NGHTTP2_FLAG_END_HEADERS : 0;
        this._writeRaw(encodeFrame(FRAME_CONTINUATION, flags, parentStreamId, slice));
      }
      offset = end;
    }
  }

  setLocalWindowSize(windowSize) {
    if (typeof windowSize !== 'number' || !Number.isInteger(windowSize) || windowSize < 0 || windowSize > 0x7fffffff) {
      const err = new RangeError('The value of "windowSize" is out of range.');
      err.code = 'ERR_OUT_OF_RANGE';
      throw err;
    }
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_SESSION', 'The session has been destroyed');
    }
    if (this._goawayReceived) {
      throw makeH2Error('ERR_HTTP2_GOAWAY_SESSION', 'New streams cannot be created after receiving a GOAWAY');
    }
    const delta = windowSize - this._localWindowSize;
    this._localWindowSize = windowSize;
    if (delta > 0) this._sendWindowUpdate(0, delta);
  }

  setNextStreamID(id) {
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || id > 0x7fffffff) {
      const err = new RangeError('The value of "id" is out of range.');
      err.code = 'ERR_OUT_OF_RANGE';
      throw err;
    }
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_SESSION', 'The session has been destroyed');
    }
    this._nextStreamId = id;
  }

  _sendHeaders(streamId, headers, endStream) {
    const encoded = this._hpackEnc.encode(headers);
    const maxLen = this.remoteSettings.maxFrameSize || 16384;
    if (encoded.length <= maxLen) {
      const flags = constants.NGHTTP2_FLAG_END_HEADERS | (endStream ? constants.NGHTTP2_FLAG_END_STREAM : 0);
      this._writeRaw(encodeFrame(FRAME_HEADERS, flags, streamId, encoded));
      return;
    }
    let offset = 0;
    let first = true;
    while (offset < encoded.length) {
      const end = Math.min(offset + maxLen, encoded.length);
      const isLast = end >= encoded.length;
      const slice = encoded.subarray(offset, end);
      if (first) {
        const flags = (isLast ? constants.NGHTTP2_FLAG_END_HEADERS : 0) |
          (endStream ? constants.NGHTTP2_FLAG_END_STREAM : 0);
        this._writeRaw(encodeFrame(FRAME_HEADERS, flags, streamId, slice));
        first = false;
      } else {
        const flags = isLast ? constants.NGHTTP2_FLAG_END_HEADERS : 0;
        this._writeRaw(encodeFrame(FRAME_CONTINUATION, flags, streamId, slice));
      }
      offset = end;
    }
  }

  _sendData(streamId, buf, endStream) {
    const maxLen = this.remoteSettings.maxFrameSize || 16384;
    if (buf.length === 0) {
      if (endStream) {
        this._writeRaw(encodeFrame(FRAME_DATA, constants.NGHTTP2_FLAG_END_STREAM, streamId, buf));
      }
      return;
    }
    let offset = 0;
    while (offset < buf.length) {
      const end = Math.min(offset + maxLen, buf.length);
      const isLast = end >= buf.length;
      const flags = (isLast && endStream) ? constants.NGHTTP2_FLAG_END_STREAM : 0;
      this._writeRaw(encodeFrame(FRAME_DATA, flags, streamId, buf.subarray(offset, end)));
      offset = end;
    }
  }

  _sendRstStream(streamId, code) {
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt32BE(code >>> 0, 0);
    this._writeRaw(encodeFrame(FRAME_RST_STREAM, 0, streamId, payload));
  }

  _sendWindowUpdate(streamId, increment) {
    if (increment <= 0) return;
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt32BE(increment & 0x7fffffff, 0);
    this._writeRaw(encodeFrame(FRAME_WINDOW_UPDATE, 0, streamId, payload));
  }

  settings(settings = {}, callback) {
    if (typeof settings === 'function') {
      callback = settings;
      settings = {};
    }
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_SESSION', 'The session has been destroyed');
    }
    Object.assign(this.localSettings, settings);
    if (settings.headerTableSize !== undefined) {
      this._hpackDec.setMaxSize(settings.headerTableSize);
    }
    if (typeof callback === 'function') {
      this._pendingSettingsAcks.push(callback);
    }
    this._sendSettings(settings);
  }

  ping(payload, callback) {
    if (typeof payload === 'function') {
      callback = payload;
      payload = Buffer.alloc(8);
    }
    if (typeof callback !== 'function') {
      throw makeH2Error('ERR_INVALID_ARG_TYPE', 'callback must be a function');
    }
    if (this.closed || this.destroyed) {
      process.nextTick(() => callback(makeH2Error('ERR_HTTP2_PING_CANCEL', 'HTTP2 ping cancelled'), 0, Buffer.alloc(0)));
      return false;
    }
    const buf = Buffer.isBuffer(payload)
      ? payload
      : ArrayBuffer.isView(payload)
        ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
        : Buffer.from(payload);
    if (buf.length !== 8) {
      throw makeH2Error('ERR_HTTP2_PING_LENGTH', 'HTTP2 ping payload must be 8 bytes');
    }
    if (this._pendingPings.length >= this._maxOutstandingPings) {
      process.nextTick(() => callback(makeH2Error('ERR_HTTP2_PING_CANCEL', 'HTTP2 ping cancelled'), 0, buf));
      return false;
    }
    this._pendingPings.push({ start: Date.now(), payload: Buffer.from(buf), callback });
    this._writeRaw(encodeFrame(FRAME_PING, 0, 0, buf));
    return true;
  }

  goaway(code = constants.NGHTTP2_NO_ERROR, lastStreamID = this._lastRemoteStreamId, opaqueData) {
    if (this.destroyed) return;
    if (this.type === constants.NGHTTP2_SESSION_SERVER) {
      const lim = lastStreamID & 0x7fffffff;
      if (this._sentGoawayLastStreamId === undefined || lim < this._sentGoawayLastStreamId) {
        this._sentGoawayLastStreamId = lim;
      }
    }
    const extra = opaqueData ? (Buffer.isBuffer(opaqueData) ? opaqueData : Buffer.from(opaqueData)) : Buffer.alloc(0);
    const payload = Buffer.allocUnsafe(8 + extra.length);
    payload.writeUInt32BE(lastStreamID & 0x7fffffff, 0);
    payload.writeUInt32BE(code >>> 0, 4);
    if (extra.length > 0) extra.copy(payload, 8);
    this._writeRaw(encodeFrame(FRAME_GOAWAY, 0, 0, payload));
  }

  setTimeout(msecs, callback) {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (typeof callback === 'function') this.once('timeout', callback);
    if (msecs > 0) {
      this._timer = setTimeout(() => this.emit('timeout'), msecs);
      if (this._timer.unref) this._timer.unref();
    }
    return this;
  }

  ref() {
    if (this.socket && this.socket.ref) this.socket.ref();
  }

  unref() {
    if (this.socket && this.socket.unref) this.socket.unref();
  }

  close(callback) {
    if (typeof callback === 'function') {
      if (this.closed) process.nextTick(callback);
      else this.once('close', callback);
    }
    if (this.closed || this._closing) return;
    this._closing = true;
    this.goaway(constants.NGHTTP2_NO_ERROR, this._lastRemoteStreamId);
    this._checkGracefulClose();
  }

  _checkGracefulClose() {
    if (!this._closing || this.closed) return;
    if (this._streams.size === 0) {
      this._finishDestroy(undefined, true);
      return;
    }
    for (const st of this._streams.values()) {
      if (!st.closed && !(st._localEnded && st._remoteEnded)) return;
    }
    this._finishDestroy(undefined, true);
  }

  destroy(error, code = constants.NGHTTP2_NO_ERROR) {
    if (this.destroyed) return;
    if (code !== constants.NGHTTP2_NO_ERROR) {
      this.goaway(code, this._lastRemoteStreamId);
    }
    this._finishDestroy(error);
  }

  _finishDestroy(error, graceful = false) {
    if (this.closed) return;
    this.closed = true;
    this.destroyed = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    while (this._pendingPings.length > 0) {
      const p = this._pendingPings.shift();
      process.nextTick(() => p.callback(makeH2Error('ERR_HTTP2_PING_CANCEL', 'HTTP2 ping cancelled'), 0, p.payload));
    }
    for (const stream of Array.from(this._streams.values())) {
      if (error && typeof error.errno === 'number' && !stream.closed) {
        stream.rstCode = error.errno;
      }
      if (error && !stream.closed && stream.listenerCount('error') > 0) {
        stream.emit('error', error);
      }
      stream._finishClose();
    }
    if (this.socket && !this.socket.destroyed) {
      const sock = this.socket;
      if (graceful && !error && sock.writable && !sock.writableEnded) {
        sock.end(() => {
          if (!sock.destroyed) sock.destroy();
        });
      } else {
        sock.end();
        sock.destroy();
      }
    }
    if (error && this.listenerCount('error') > 0) {
      this.emit('error', error);
    }
    process.nextTick(() => this.emit('close'));
  }

  _onSocketData(chunk) {
    if (this.destroyed) return;
    this._recvBuf = this._recvBuf.length > 0 ? Buffer.concat([this._recvBuf, chunk]) : Buffer.from(chunk);

    if (!this._prefaceReceived) {
      if (this._recvBuf.length < CLIENT_PREFACE.length) return;
      const head = this._recvBuf.subarray(0, CLIENT_PREFACE.length);
      if (!head.equals(CLIENT_PREFACE)) {
        this.destroy(makeH2Error('ERR_HTTP2_ERROR', 'Invalid HTTP/2 connection preface'), constants.NGHTTP2_PROTOCOL_ERROR);
        return;
      }
      this._prefaceReceived = true;
      this._recvBuf = this._recvBuf.subarray(CLIENT_PREFACE.length);
    }

    while (this._recvBuf.length >= 9) {
      const len = (this._recvBuf[0] << 16) | (this._recvBuf[1] << 8) | this._recvBuf[2];
      if (this._recvBuf.length < 9 + len) return;
      const type = this._recvBuf[3];
      const flags = this._recvBuf[4];
      const streamId = this._recvBuf.readUInt32BE(5) & 0x7fffffff;
      const payload = this._recvBuf.subarray(9, 9 + len);
      this._recvBuf = this._recvBuf.subarray(9 + len);
      this._handleFrame(type, flags, streamId, payload);
      if (this.destroyed) return;
    }
  }

  _handleFrame(type, flags, streamId, payload) {
    switch (type) {
      case FRAME_SETTINGS: {
        if ((flags & constants.NGHTTP2_FLAG_ACK) !== 0) {
          if (payload.length !== 0) {
            this.destroy(makeH2Error('ERR_HTTP2_ERROR', 'SETTINGS ACK must be empty'), constants.NGHTTP2_FRAME_SIZE_ERROR);
            return;
          }
          const cb = this._pendingSettingsAcks.shift();
          if (cb) cb(null, this.localSettings, 0);
          this.emit('localSettings', this.localSettings);
          return;
        }
        if (payload.length % 6 !== 0) {
          this.destroy(makeH2Error('ERR_HTTP2_ERROR', 'Invalid SETTINGS length'), constants.NGHTTP2_FRAME_SIZE_ERROR);
          return;
        }
        const oldInitialWin = this.remoteSettings.initialWindowSize;
        const unpacked = getUnpackedSettings(payload);
        Object.assign(this.remoteSettings, unpacked);
        if (unpacked.initialWindowSize !== undefined && unpacked.initialWindowSize !== oldInitialWin) {
          const delta = unpacked.initialWindowSize - oldInitialWin;
          for (const st of this._streams.values()) {
            st._onWindowUpdate(delta);
          }
        }
        if (unpacked.headerTableSize !== undefined) {
          this._hpackEnc.setMaxSize(unpacked.headerTableSize);
        }
        // Send SETTINGS ACK
        this._writeRaw(encodeFrame(FRAME_SETTINGS, constants.NGHTTP2_FLAG_ACK, 0, null));
        this.emit('remoteSettings', this.remoteSettings);
        break;
      }
      case FRAME_PING: {
        if (payload.length !== 8) {
          this.destroy(makeH2Error('ERR_HTTP2_ERROR', 'Invalid PING length'), constants.NGHTTP2_FRAME_SIZE_ERROR);
          return;
        }
        if ((flags & constants.NGHTTP2_FLAG_ACK) !== 0) {
          const pending = this._pendingPings.shift();
          if (pending) {
            const duration = Date.now() - pending.start;
            pending.callback(null, duration, Buffer.from(payload));
          }
        } else {
          this._writeRaw(encodeFrame(FRAME_PING, constants.NGHTTP2_FLAG_ACK, 0, payload));
          this.emit('ping', Buffer.from(payload));
        }
        break;
      }
      case FRAME_HEADERS: {
        let block = payload;
        let padLen = 0;
        if ((flags & constants.NGHTTP2_FLAG_PADDED) !== 0) {
          padLen = block[0];
          block = block.subarray(1);
        }
        if ((flags & constants.NGHTTP2_FLAG_PRIORITY) !== 0) {
          block = block.subarray(5);
        }
        if (padLen > 0) {
          block = block.subarray(0, block.length - padLen);
        }
        const endStream = (flags & constants.NGHTTP2_FLAG_END_STREAM) !== 0;
        const endHeaders = (flags & constants.NGHTTP2_FLAG_END_HEADERS) !== 0;
        if (endHeaders) {
          this._onHeaderBlock(streamId, block, endStream, flags);
        } else {
          this._continuationStreamId = streamId;
          this._continuationChunks = [Buffer.from(block)];
          this._continuationEndStream = endStream;
        }
        break;
      }
      case FRAME_PUSH_PROMISE: {
        let block = payload;
        let padLen = 0;
        if ((flags & constants.NGHTTP2_FLAG_PADDED) !== 0) {
          padLen = block[0];
          block = block.subarray(1);
        }
        if (padLen > 0) {
          block = block.subarray(0, block.length - padLen);
        }
        if (block.length < 4) {
          this.destroy(makeH2Error('ERR_HTTP2_ERROR', 'Invalid PUSH_PROMISE frame'), constants.NGHTTP2_FRAME_SIZE_ERROR);
          return;
        }
        const promisedId = block.readUInt32BE(0) & 0x7fffffff;
        const hdrBlock = block.subarray(4);
        const endHeaders = (flags & constants.NGHTTP2_FLAG_END_HEADERS) !== 0;
        if (endHeaders) {
          this._onPushPromiseBlock(promisedId, hdrBlock, flags);
        } else {
          this._continuationStreamId = streamId;
          this._continuationPushId = promisedId;
          this._continuationChunks = [Buffer.from(hdrBlock)];
          this._continuationEndStream = false;
        }
        break;
      }
      case FRAME_CONTINUATION: {
        if (streamId !== this._continuationStreamId) {
          this.destroy(makeH2Error('ERR_HTTP2_ERROR', 'Unexpected CONTINUATION frame'), constants.NGHTTP2_PROTOCOL_ERROR);
          return;
        }
        this._continuationChunks.push(Buffer.from(payload));
        if ((flags & constants.NGHTTP2_FLAG_END_HEADERS) !== 0) {
          const full = Buffer.concat(this._continuationChunks);
          const endStream = this._continuationEndStream;
          const pushId = this._continuationPushId || 0;
          this._continuationStreamId = 0;
          this._continuationPushId = 0;
          this._continuationChunks = [];
          if (pushId) {
            this._onPushPromiseBlock(pushId, full, flags);
          } else {
            this._onHeaderBlock(streamId, full, endStream, flags);
          }
        }
        break;
      }
      case FRAME_DATA: {
        let data = payload;
        if ((flags & constants.NGHTTP2_FLAG_PADDED) !== 0) {
          const padLen = data[0];
          data = data.subarray(1, data.length - padLen);
        }
        const endStream = (flags & constants.NGHTTP2_FLAG_END_STREAM) !== 0;
        const stream = this._streams.get(streamId);
        if (stream) {
          stream._onRemoteData(Buffer.from(data), endStream);
        }
        break;
      }
      case FRAME_RST_STREAM: {
        if (payload.length !== 4) return;
        const code = payload.readUInt32BE(0);
        const stream = this._streams.get(streamId);
        if (stream) stream._onRemoteRst(code);
        break;
      }
      case FRAME_GOAWAY: {
        if (payload.length < 8) return;
        const lastStreamID = payload.readUInt32BE(0) & 0x7fffffff;
        const errorCode = payload.readUInt32BE(4);
        const opaqueData = Buffer.from(payload.subarray(8));
        let handled = false;
        const handleGoaway = () => {
          if (handled || this.closed) return;
          handled = true;
          this._closing = true;
          this._goawayReceived = true;
          this.emit('goaway', errorCode, lastStreamID, opaqueData);
          if (errorCode !== constants.NGHTTP2_NO_ERROR) {
            const sessErr = makeH2Error('ERR_HTTP2_SESSION_ERROR', `Session closed with error code ${errorCode}`);
            sessErr.errno = errorCode;
            this._finishDestroy(sessErr);
            return;
          }
          if (this.type === constants.NGHTTP2_SESSION_CLIENT) {
            for (const stream of Array.from(this._streams.values())) {
              if (stream.id > lastStreamID && !stream.closed) {
                stream._onRemoteRst(constants.NGHTTP2_REFUSED_STREAM);
              }
            }
          }
          this._checkGracefulClose();
        };
        if (this.type === constants.NGHTTP2_SESSION_CLIENT) {
          if (!this._pendingGoaways) this._pendingGoaways = [];
          this._pendingGoaways.push(handleGoaway);
          setImmediate(() => {
            if (this._pendingGoaways) {
              const idx = this._pendingGoaways.indexOf(handleGoaway);
              if (idx !== -1) this._pendingGoaways.splice(idx, 1);
            }
            handleGoaway();
          });
        } else {
          handleGoaway();
        }
        break;
      }
      case FRAME_WINDOW_UPDATE: {
        if (payload.length !== 4) break;
        const inc = payload.readUInt32BE(0) & 0x7fffffff;
        if (inc === 0) break;
        if (streamId > 0) {
          const stream = this._streams.get(streamId);
          if (stream) stream._onWindowUpdate(inc);
        }
        break;
      }
      case FRAME_PRIORITY:
      default:
        break;
    }
  }

  _onPushPromiseBlock(promisedId, block, flags) {
    let decoded;
    try {
      decoded = this._hpackDec.decode(block);
    } catch (err) {
      this.destroy(err, constants.NGHTTP2_COMPRESSION_ERROR);
      return;
    }
    const { headers, rawHeaders } = decoded;
    if (promisedId > this._lastRemoteStreamId) this._lastRemoteStreamId = promisedId;
    const pushStream = new ClientHttp2Stream(this, promisedId, { endStream: true });
    pushStream._localEnded = true;
    this._streams.set(promisedId, pushStream);
    this.emit('stream', pushStream, headers, flags, rawHeaders);
  }

  _onHeaderBlock(streamId, block, endStream, flags) {
    let decoded;
    try {
      decoded = this._hpackDec.decode(block);
    } catch (err) {
      this.destroy(err, constants.NGHTTP2_COMPRESSION_ERROR);
      return;
    }
    const { headers, rawHeaders } = decoded;
    if (this.type === constants.NGHTTP2_SESSION_SERVER) {
      let stream = this._streams.get(streamId);
      if (!stream) {
        if (this._sentGoawayLastStreamId !== undefined && streamId > this._sentGoawayLastStreamId) {
          this._sendRstStream(streamId, constants.NGHTTP2_REFUSED_STREAM);
          return;
        }
        if (this._streams.size >= this.localSettings.maxConcurrentStreams) {
          this._sendRstStream(streamId, constants.NGHTTP2_REFUSED_STREAM);
          return;
        }
        if (streamId > this._lastRemoteStreamId) this._lastRemoteStreamId = streamId;
        stream = new ServerHttp2Stream(this, streamId, { endStream });
        stream._requestHeaders = headers;
        this._streams.set(streamId, stream);
        this.emit('stream', stream, headers, flags, rawHeaders);
        if (endStream) {
          stream._onRemoteData(Buffer.alloc(0), true);
        }
      } else {
        // Trailers on existing stream
        stream.emit('trailers', headers, flags, rawHeaders);
        if (endStream) stream._onRemoteData(Buffer.alloc(0), true);
      }
    } else {
      const stream = this._streams.get(streamId);
      if (!stream) return;
      if (!stream._responseReceived) {
        const status = Number(headers[':status']);
        if (status >= 100 && status < 200) {
          if (status === 100) stream.emit('continue');
          stream.emit('headers', headers, flags, rawHeaders);
        } else {
          stream._responseReceived = true;
          if (streamId % 2 === 0) {
            stream.emit('push', headers, flags, rawHeaders);
          } else {
            stream.emit('response', headers, flags, rawHeaders);
          }
        }
      } else {
        if (stream.readableLength > 0 && !stream.readableEnded) {
          stream.prependOnceListener('end', () => {
            stream.emit('trailers', headers, flags, rawHeaders);
          });
        } else {
          stream.emit('trailers', headers, flags, rawHeaders);
        }
      }
      if (endStream) {
        stream._onRemoteData(Buffer.alloc(0), true);
      }
    }
  }
}

class ClientHttp2Session extends Http2Session {
  constructor(socket, options = {}) {
    super(constants.NGHTTP2_SESSION_CLIENT, socket, options);
    this._authority = options._authority || '';
    this._scheme = options._scheme || (this.encrypted ? 'https' : 'http');
    this._strictSingleValueFields = options.strictSingleValueFields !== false;
  }

  request(headers = {}, options = {}) {
    if (this.closed || this.destroyed) {
      throw makeH2Error('ERR_HTTP2_INVALID_SESSION', 'The session has been destroyed');
    }
    if (this._goawayReceived) {
      throw makeH2Error('ERR_HTTP2_GOAWAY_SESSION', 'New streams cannot be created after receiving a GOAWAY');
    }
    const SINGLE_VALUE_HEADERS = new Set([
      'age', 'authorization', 'content-length', 'content-type', 'etag',
      'expires', 'from', 'host', 'if-modified-since', 'if-unmodified-since',
      'last-modified', 'location', 'max-forwards', 'proxy-authorization',
      'referer', 'retry-after', 'server', 'user-agent',
    ]);
    const out = Object.create(null);
    if (headers && typeof headers === 'object') {
      for (const k of Object.keys(headers)) {
        const lk = k.toLowerCase();
        const v = headers[k];
        if (v === undefined) continue;
        if (this._strictSingleValueFields && SINGLE_VALUE_HEADERS.has(lk)) {
          if (out[lk] !== undefined || (Array.isArray(v) && v.length > 1)) {
            throw makeH2Error('ERR_HTTP2_HEADER_SINGLE_VALUE', `Header field "${lk}" must only have a single value`);
          }
          out[lk] = Array.isArray(v) ? v[0] : v;
        } else if (out[lk] !== undefined) {
          out[lk] = Array.isArray(out[lk]) ? out[lk].concat(v) : [out[lk], v];
        } else {
          out[lk] = v;
        }
      }
    }
    if (out[':method'] === undefined) out[':method'] = 'GET';
    if (out[':path'] === undefined) out[':path'] = '/';
    if (out[':scheme'] === undefined) out[':scheme'] = this._scheme;
    if (out[':authority'] === undefined && this._authority) out[':authority'] = this._authority;

    const method = String(out[':method']).toUpperCase();
    const defaultEnd = (method === 'GET' || method === 'HEAD' || method === 'DELETE' || method === 'OPTIONS');
    const endStream = options.endStream !== undefined ? !!options.endStream : defaultEnd;

    const id = this._nextStreamId;
    this._nextStreamId += 2;
    const stream = new ClientHttp2Stream(this, id, {
      endStream,
      waitForTrailers: !!options.waitForTrailers,
    });
    stream.sentHeaders = out;
    stream.headersSent = true;
    this._streams.set(id, stream);

    const send = () => {
      if (this.destroyed || stream.closed) return;
      this._sendHeaders(id, out, endStream);
      if (endStream) {
        stream._localEnded = true;
        stream._checkClose();
      }
    };
    if (this.connecting) {
      this.once('connect', send);
    } else {
      send();
    }
    return stream;
  }
}

class ServerHttp2Session extends Http2Session {
  constructor(socket, options = {}) {
    super(constants.NGHTTP2_SESSION_SERVER, socket, options);
  }

  altsvc() {}
  origin() {}
}

// ---------------------------------------------------------------------------
// Compatibility API: Http2ServerRequest & Http2ServerResponse
// ---------------------------------------------------------------------------
class Http2ServerRequest extends Readable {
  constructor(stream, headers, rawHeaders) {
    super();
    this.stream = stream;
    this.headers = headers;
    this.rawHeaders = rawHeaders || [];
    this.httpVersion = '2.0';
    this.httpVersionMajor = 2;
    this.httpVersionMinor = 0;
    this.method = headers[':method'] || 'GET';
    this.url = headers[':path'] || '/';
    this.authority = headers[':authority'] || '';
    this.scheme = headers[':scheme'] || 'http';
    this.socket = stream.session ? stream.session.socket : null;
    this.complete = false;
    this.aborted = false;
    this.trailers = Object.create(null);

    stream.on('data', (chunk) => this.push(chunk));
    stream.on('end', () => {
      this.complete = true;
      this.push(null);
    });
    stream.on('trailers', (t) => Object.assign(this.trailers, t));
    stream.on('aborted', () => {
      this.aborted = true;
      this.emit('aborted');
    });
    stream.on('close', () => this.emit('close'));
  }

  _read() {}

  setTimeout(msecs, callback) {
    this.stream.setTimeout(msecs, callback);
    return this;
  }
}

class Http2ServerResponse extends EventEmitter {
  constructor(stream) {
    super();
    this.stream = stream;
    this.statusCode = 200;
    this.statusMessage = '';
    this.headersSent = false;
    this.writableEnded = false;
    this.finished = false;
    this.socket = stream.session ? stream.session.socket : null;
    this._headers = Object.create(null);

    stream.on('drain', () => this.emit('drain'));
    stream.on('close', () => this.emit('close'));
    stream.on('finish', () => {
      this.finished = true;
      this.emit('finish');
    });
  }

  setHeader(name, value) {
    this._headers[String(name).toLowerCase()] = value;
    return this;
  }

  getHeader(name) {
    return this._headers[String(name).toLowerCase()];
  }

  getHeaders() {
    return Object.assign(Object.create(null), this._headers);
  }

  hasHeader(name) {
    return this._headers[String(name).toLowerCase()] !== undefined;
  }

  removeHeader(name) {
    delete this._headers[String(name).toLowerCase()];
  }

  getHeaderNames() {
    return Object.keys(this._headers);
  }

  flushHeaders() {
    this._ensureHeadersSent(false);
  }

  addTrailers(headers) {
    if (!headers || typeof headers !== 'object') return;
    if (!this._trailers) this._trailers = Object.create(null);
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) this._trailers[k.toLowerCase()] = v;
    }
  }

  setTimeout(msecs, callback) {
    if (this.stream && typeof this.stream.setTimeout === 'function') {
      this.stream.setTimeout(msecs, callback);
    }
    return this;
  }

  get destroyed() {
    return Boolean(this.stream && this.stream.destroyed);
  }

  get writableFinished() {
    return this.finished;
  }

  writeEarlyHints(hints, cb) {
    if (hints === null || typeof hints !== 'object') {
      const err = new TypeError('The "hints" argument must be of type object.');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    const out = Object.assign(Object.create(null), hints);
    out[':status'] = 103;
    this.stream.additionalHeaders(out);
    if (typeof cb === 'function') process.nextTick(cb);
  }

  createPushResponse(headers, callback) {
    if (typeof callback !== 'function') {
      const err = new TypeError('The "callback" argument must be of type function.');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    try {
      this.stream.pushStream(headers, (err, pushStream) => {
        if (err) { callback(err); return; }
        callback(null, new Http2ServerResponse(pushStream));
      });
    } catch (err) {
      process.nextTick(() => callback(err));
    }
  }

  destroy(err) {
    if (this.stream) {
      if (err && typeof this.stream.listenerCount === 'function' && this.stream.listenerCount('error') === 0) {
        this.stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      } else if (typeof this.stream.destroy === 'function') {
        this.stream.destroy(err);
      }
    }
    return this;
  }

  writeContinue(cb) {
    if (this.stream && !this.stream.closed && !this.stream.destroyed) {
      this.stream.additionalHeaders({ ':status': 100 });
    }
    if (typeof cb === 'function') process.nextTick(cb);
    return this;
  }

  writeHead(statusCode, statusMessage, headers) {
    if (typeof statusMessage === 'object' && statusMessage !== null) {
      headers = statusMessage;
      statusMessage = '';
    }
    this.statusCode = statusCode;
    if (headers) {
      for (const k of Object.keys(headers)) {
        this.setHeader(k, headers[k]);
      }
    }
    this._ensureHeadersSent(false);
    return this;
  }

  _ensureHeadersSent(endStream) {
    if (this.headersSent) return;
    this.headersSent = true;
    const out = Object.assign(Object.create(null), this._headers);
    out[':status'] = this.statusCode;
    this.stream.respond(out, { endStream });
  }

  write(chunk, encoding, callback) {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = 'utf8';
    }
    this._ensureHeadersSent(false);
    return this.stream.write(chunk, encoding, callback);
  }

  end(chunk, encoding, callback) {
    if (typeof chunk === 'function') {
      callback = chunk;
      chunk = undefined;
      encoding = undefined;
    } else if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }
    if (this.writableEnded) {
      if (typeof callback === 'function') process.nextTick(callback);
      return this;
    }
    this.writableEnded = true;
    if (this._trailers) {
      this._ensureHeadersSent(false);
      if (chunk !== undefined) {
        this.stream.write(chunk, encoding);
      }
      const trailers = this._trailers;
      this._trailers = null;
      this.stream.sendTrailers(trailers);
      this.finished = true;
      if (typeof callback === 'function') process.nextTick(callback);
      process.nextTick(() => this.emit('finish'));
    } else if (chunk !== undefined) {
      this._ensureHeadersSent(false);
      this.stream.end(chunk, encoding, callback);
    } else if (!this.headersSent) {
      this._ensureHeadersSent(true);
      this.finished = true;
      if (typeof callback === 'function') process.nextTick(callback);
      process.nextTick(() => this.emit('finish'));
    } else {
      this.stream.end(callback);
    }
    return this;
  }

  addTrailers(headers) {
    this.stream.sendTrailers(headers);
  }

  setTimeout(msecs, callback) {
    this.stream.setTimeout(msecs, callback);
    return this;
  }
}

// ---------------------------------------------------------------------------
// Servers & Client connect()
// ---------------------------------------------------------------------------
function attachServerSession(server, socket, options) {
  const session = new ServerHttp2Session(socket, options);
  if (server._h2Sessions) {
    server._h2Sessions.add(session);
    session.once('close', () => server._h2Sessions.delete(session));
  }
  server.emit('session', session);
  session.on('stream', (stream, headers, flags, rawHeaders) => {
    server.emit('stream', stream, headers, flags, rawHeaders);
    if (server.listenerCount('request') > 0 || server.listenerCount('checkContinue') > 0) {
      const ReqCtor = (options && options.Http2ServerRequest) || Http2ServerRequest;
      const ResCtor = (options && options.Http2ServerResponse) || Http2ServerResponse;
      const req = new ReqCtor(stream, headers, rawHeaders);
      const res = new ResCtor(stream);
      if (headers.expect && String(headers.expect).toLowerCase() === '100-continue') {
        if (server.listenerCount('checkContinue') > 0) {
          server.emit('checkContinue', req, res);
        } else {
          res.writeContinue();
          server.emit('request', req, res);
        }
      } else {
        server.emit('request', req, res);
      }
    }
  });
  session.on('error', (err) => {
    if (server.listenerCount('sessionError') > 0) {
      server.emit('sessionError', err, session);
    }
  });
  return session;
}

function validateServerOptions(options) {
  if (options === undefined) return {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    const err = new TypeError('The "options" argument must be of type object.');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  return options;
}

class Http2Server extends net.Server {
  constructor(options = {}, onRequestHandler) {
    options = validateServerOptions(options);
    super(options);
    Object.setPrototypeOf(this, new.target.prototype);
    this._h2Options = options;
    this._h2Sessions = new Set();
    this.timeout = 0;
    if (typeof onRequestHandler === 'function') {
      this.on('request', onRequestHandler);
    }
    this.on('connection', (socket) => {
      const session = attachServerSession(this, socket, this._h2Options);
      if (this.timeout > 0) {
        session.setTimeout(this.timeout, () => this.emit('timeout', session));
      }
    });
  }

  setTimeout(msecs = 120000, callback) {
    if (typeof msecs === 'function') {
      callback = msecs;
      msecs = 120000;
    }
    this.timeout = msecs;
    if (typeof callback === 'function') this.on('timeout', callback);
    return this;
  }

  close(cb) {
    const active = Array.from(this._h2Sessions).filter((s) => !s.closed && !s.destroyed);
    if (active.length === 0) {
      return super.close(cb);
    }
    let remaining = active.length + 1;
    const done = () => {
      remaining--;
      if (remaining === 0 && typeof cb === 'function') cb();
    };
    for (const s of active) {
      const sock = s.socket;
      if (sock && !sock.destroyed) {
        sock.once('close', done);
      } else {
        s.once('close', done);
      }
      s.close();
    }
    return super.close(done);
  }

  updateSettings(settings = {}) {
    this._h2Options = Object.assign({}, this._h2Options, {
      settings: Object.assign({}, this._h2Options.settings || {}, settings),
    });
  }
}

class Http2SecureServer extends tls.Server {
  constructor(options = {}, onRequestHandler) {
    options = validateServerOptions(options);
    const tlsOpts = Object.assign({}, options);
    const alpn = Array.isArray(tlsOpts.ALPNProtocols) ? tlsOpts.ALPNProtocols.slice() : ['h2'];
    if (!alpn.includes('h2')) alpn.unshift('h2');
    if (options.allowHTTP1 && !alpn.includes('http/1.1')) alpn.push('http/1.1');
    tlsOpts.ALPNProtocols = alpn;
    super(tlsOpts);
    Object.setPrototypeOf(this, new.target.prototype);
    this._h2Options = options;
    this._h2Sessions = new Set();
    this.timeout = 0;
    if (typeof onRequestHandler === 'function') {
      this.on('request', onRequestHandler);
    }
    this.on('secureConnection', (socket) => {
      if (this._h2Options.allowHTTP1 && socket.alpnProtocol && socket.alpnProtocol !== 'h2') {
        const fallback = http.createServer((req, res) => this.emit('request', req, res));
        fallback.emit('connection', socket);
        return;
      }
      const session = attachServerSession(this, socket, this._h2Options);
      if (this.timeout > 0) {
        session.setTimeout(this.timeout, () => this.emit('timeout', session));
      }
    });
  }

  setTimeout(msecs = 120000, callback) {
    if (typeof msecs === 'function') {
      callback = msecs;
      msecs = 120000;
    }
    this.timeout = msecs;
    if (typeof callback === 'function') this.on('timeout', callback);
    return this;
  }

  close(cb) {
    const active = Array.from(this._h2Sessions).filter((s) => !s.closed && !s.destroyed);
    if (active.length === 0) {
      return super.close(cb);
    }
    let remaining = active.length + 1;
    const done = () => {
      remaining--;
      if (remaining === 0 && typeof cb === 'function') cb();
    };
    for (const s of active) {
      const sock = s.socket;
      if (sock && !sock.destroyed) {
        sock.once('close', done);
      } else {
        s.once('close', done);
      }
      s.close();
    }
    return super.close(done);
  }

  updateSettings(settings = {}) {
    this._h2Options = Object.assign({}, this._h2Options, {
      settings: Object.assign({}, this._h2Options.settings || {}, settings),
    });
  }
}

function createServer(options, onRequestHandler) {
  if (typeof options === 'function') {
    onRequestHandler = options;
    options = {};
  }
  return new Http2Server(options, onRequestHandler);
}

function createSecureServer(options, onRequestHandler) {
  if (typeof options === 'function') {
    onRequestHandler = options;
    options = {};
  }
  return new Http2SecureServer(options, onRequestHandler);
}

function performServerHandshake(socket, options = {}) {
  return new ServerHttp2Session(socket, options);
}

function connect(authority, options, listener) {
  if (typeof options === 'function') {
    listener = options;
    options = {};
  }
  options = Object.assign({}, options);

  const parsed = typeof authority === 'string'
    ? new URL(authority.includes('://') ? authority : `http://${authority}`)
    : authority;
  const isSecure = parsed.protocol === 'https:';
  const host = parsed.hostname || '127.0.0.1';
  const port = Number(parsed.port) || (isSecure ? 443 : 80);

  let socket;
  if (typeof options.createConnection === 'function') {
    socket = options.createConnection(parsed, options);
  } else if (isSecure) {
    const tlsOpts = Object.assign({}, options, {
      host,
      port,
      ALPNProtocols: options.ALPNProtocols || ['h2'],
    });
    if (!tlsOpts.servername && host && !net.isIP(host)) {
      tlsOpts.servername = host;
    }
    socket = tls.connect(tlsOpts);
  } else {
    socket = net.connect({ host, port });
  }

  options._authority = parsed.host;
  options._scheme = isSecure ? 'https' : 'http';

  const session = new ClientHttp2Session(socket, options);
  if (typeof listener === 'function') {
    session.once('connect', listener);
  }
  return session;
}

connect[Symbol.for('nodejs.util.promisify.custom')] = function connectAsync(authority, options) {
  return new Promise((resolve, reject) => {
    const session = connect(authority, options);
    const onError = (err) => {
      session.removeListener('connect', onConnect);
      reject(err);
    };
    const onConnect = () => {
      session.removeListener('error', onError);
      resolve(session);
    };
    session.once('connect', onConnect);
    session.once('error', onError);
  });
};

module.exports = {
  constants,
  sensitiveHeaders,
  getDefaultSettings,
  getPackedSettings,
  getUnpackedSettings,
  createServer,
  createSecureServer,
  connect,
  performServerHandshake,
  Http2Session,
  ClientHttp2Session,
  ServerHttp2Session,
  Http2Stream,
  ClientHttp2Stream,
  ServerHttp2Stream,
  Http2Server,
  Http2SecureServer,
  Http2ServerRequest,
  Http2ServerResponse,
};
