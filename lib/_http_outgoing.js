'use strict';

const { Stream } = require('stream');
const { Buffer } = require('buffer');
const {
  codes: {
    ERR_HTTP_BODY_NOT_ALLOWED,
    ERR_HTTP_CONTENT_LENGTH_MISMATCH,
    ERR_HTTP_HEADERS_SENT,
    ERR_HTTP_INVALID_HEADER_VALUE,
    ERR_HTTP_TRAILER_INVALID,
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_INVALID_CHAR,
    ERR_INVALID_HTTP_TOKEN,
    ERR_METHOD_NOT_IMPLEMENTED,
    ERR_STREAM_ALREADY_FINISHED,
    ERR_STREAM_DESTROYED,
    ERR_STREAM_NULL_VALUES,
    ERR_STREAM_WRITE_AFTER_END,
    ERR_UNKNOWN_ENCODING,
  },
} = require('internal/errors');
const { validateObject } = require('internal/validators');
const { _checkInvalidHeaderChar: checkInvalidHeaderChar, _checkIsHttpToken: checkIsHttpToken, CRLF } = require('_http_common');

const kOutHeaders = Symbol('kOutHeaders');
const kUniqueHeaders = Symbol('kUniqueHeaders');
const kHighWaterMark = Symbol('kHighWaterMark');
const kNeedDrain = Symbol('kNeedDrain');
const kBytesWritten = Symbol('kBytesWritten');
const kErrored = Symbol('kErrored');
const kCorked = Symbol('kCorked');

let utcCache;
function utcDate() {
  if (!utcCache) {
    utcCache = new Date().toUTCString();
    const t = setTimeout(() => { utcCache = undefined; }, 1000);
    if (typeof t.unref === 'function') t.unref();
  }
  return utcCache;
}

function validateHeaderName(name, label = 'Header name') {
  if (typeof name !== 'string' || !name || !checkIsHttpToken(name)) {
    throw new ERR_INVALID_HTTP_TOKEN(label, name);
  }
}

const RELAXED_INVALID_HEADER_CHAR_RE = /[\x00\r\n]/;
function checkHeaderVal(str, relaxed) {
  return relaxed ? RELAXED_INVALID_HEADER_CHAR_RE.test(str) : checkInvalidHeaderChar(str);
}

function validateHeaderValue(name, value, label = 'header content', relaxed = false) {
  if (value === undefined) {
    throw new ERR_HTTP_INVALID_HEADER_VALUE(value, name);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (checkHeaderVal(String(value[i]), relaxed)) {
        throw new ERR_INVALID_CHAR(label, name);
      }
    }
    return;
  }
  if (checkHeaderVal(String(value), relaxed)) {
    throw new ERR_INVALID_CHAR(label, name);
  }
}

class OutgoingMessage extends Stream {
  constructor(options) {
    super();
    this.outputData = [];
    this.outputSize = 0;
    this.writable = true;
    this.destroyed = false;
    this._last = false;
    this.chunkedEncoding = false;
    this.shouldKeepAlive = true;
    this.maxRequestsOnConnectionReached = false;
    this._defaultKeepAlive = true;
    this.useChunkedEncodingByDefault = true;
    this.sendDate = false;
    this._removedConnection = false;
    this._removedContLen = false;
    this._removedTE = false;
    this.strictContentLength = false;
    this[kBytesWritten] = 0;
    this._contentLength = null;
    this._hasBody = true;
    this._trailer = '';
    this[kNeedDrain] = false;
    this.finished = false;
    this._headerSent = false;
    this[kCorked] = 0;
    this._closed = false;
    this[kErrored] = undefined;
    this.socket = null;
    this._header = null;
    this[kOutHeaders] = null;
    this._keptAlive = false;
    this._onPendingData = nop;
    this[kHighWaterMark] = (options && options.highWaterMark) || 16384;
    this[kUniqueHeaders] = options && options.uniqueHeaders ? new Set(options.uniqueHeaders.map((h) => String(h).toLowerCase())) : null;
    this.rejectNonStandardBodyWrites = Boolean(options && options.rejectNonStandardBodyWrites);
    this._httpValidation = (options && options.httpValidation) || 'strict';
  }

  get writableFinished() { return Boolean(this._finishEmitted && this.outputSize === 0); }
  get writableObjectMode() { return false; }
  get writableLength() {
    let batchLen = 0;
    if (this._chunkBatch && this._chunkBatch.length > 0) {
      let total = 0;
      for (let i = 0; i < this._chunkBatch.length; i++) total += this._chunkBatch[i].buf.length;
      batchLen = total.toString(16).length + 2 + total + 2;
      if (!this._headerSent && this._header) batchLen += Buffer.byteLength(this._header, 'latin1');
    }
    return this.outputSize + batchLen + (this.socket ? this.socket.writableLength : 0);
  }
  get writableHighWaterMark() { return this.socket ? this.socket.writableHighWaterMark : this[kHighWaterMark]; }
  get writableCorked() { return this[kCorked]; }
  get writableEnded() { return this.finished; }
  get writableNeedDrain() { return !this.destroyed && !this.finished && this[kNeedDrain]; }
  _clearNeedDrain() { this[kNeedDrain] = false; }
  get headersSent() { return Boolean(this._header); }
  get errored() { return this[kErrored]; }
  get closed() { return this._closed; }
  get connection() { return this.socket; }
  set connection(val) { this.socket = val; }

  cork() { if (this._batchingChunks) this._flushChunkBatch(); this[kCorked]++; if (this.socket && typeof this.socket.cork === 'function') this.socket.cork(); }
  uncork() { if (this[kCorked] > 0) this[kCorked]--; if (this.socket && typeof this.socket.uncork === 'function') this.socket.uncork(); }

  setHeader(name, value) {
    if (this._header) throw new ERR_HTTP_HEADERS_SENT('set');
    validateHeaderName(name);
    validateHeaderValue(name, value, 'header content', this._httpValidation === 'relaxed' || this._httpValidation === 'insecure');
    let headers = this[kOutHeaders];
    if (headers === null) this[kOutHeaders] = headers = { __proto__: null };
    headers[name.toLowerCase()] = [name, value];
    return this;
  }

  appendHeader(name, value) {
    if (this._header) throw new ERR_HTTP_HEADERS_SENT('append');
    validateHeaderName(name);
    validateHeaderValue(name, value, 'header content', this._httpValidation === 'relaxed' || this._httpValidation === 'insecure');
    const field = name.toLowerCase();
    const headers = this[kOutHeaders];
    if (headers === null || !headers[field]) return this.setHeader(name, value);
    const existing = headers[field][1];
    if (Array.isArray(existing)) {
      if (Array.isArray(value)) existing.push(...value); else existing.push(value);
    } else if (Array.isArray(value)) {
      headers[field][1] = [existing, ...value];
    } else {
      headers[field][1] = [existing, value];
    }
    return this;
  }

  setHeaders(headers) {
    if (this._header) throw new ERR_HTTP_HEADERS_SENT('set');
    if (headers == null || typeof headers !== 'object' || typeof headers[Symbol.iterator] !== 'function') {
      throw new ERR_INVALID_ARG_TYPE('headers', ['Headers', 'Map'], headers);
    }
    if (typeof headers.forEach === 'function' && headers.constructor && headers.constructor.name === 'Headers') {
      for (const [k, v] of headers) {
        if (k.toLowerCase() !== 'set-cookie') this.setHeader(k, v);
      }
      if (typeof headers.getSetCookie === 'function') {
        const cookies = headers.getSetCookie();
        if (cookies.length) this.setHeader('set-cookie', cookies);
      }
      return this;
    }
    for (const entry of headers) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new ERR_INVALID_ARG_TYPE('headers', ['Headers', 'Map'], headers);
      }
      this.setHeader(entry[0], entry[1]);
    }
    return this;
  }

  getHeader(name) {
    if (typeof name !== 'string') throw new ERR_INVALID_ARG_TYPE('name', 'string', name);
    const headers = this[kOutHeaders];
    if (headers === null) return;
    const entry = headers[name.toLowerCase()];
    return entry && entry[1];
  }

  getHeaderNames() {
    return this[kOutHeaders] !== null ? Object.keys(this[kOutHeaders]) : [];
  }

  getRawHeaderNames() {
    const headers = this[kOutHeaders];
    if (headers === null) return [];
    const out = [];
    for (const k of Object.keys(headers)) out.push(headers[k][0]);
    return out;
  }

  getHeaders() {
    const headers = this[kOutHeaders];
    const out = { __proto__: null };
    if (headers !== null) {
      for (const k of Object.keys(headers)) out[k] = headers[k][1];
    }
    return out;
  }

  hasHeader(name) {
    if (typeof name !== 'string') throw new ERR_INVALID_ARG_TYPE('name', 'string', name);
    return Boolean(this[kOutHeaders] && this[kOutHeaders][name.toLowerCase()]);
  }

  removeHeader(name) {
    if (typeof name !== 'string') throw new ERR_INVALID_ARG_TYPE('name', 'string', name);
    if (this._header) throw new ERR_HTTP_HEADERS_SENT('remove');
    const key = name.toLowerCase();
    switch (key) {
      case 'connection': this._removedConnection = true; break;
      case 'content-length': this._removedContLen = true; break;
      case 'transfer-encoding': this._removedTE = true; break;
      case 'date': this.sendDate = false; break;
    }
    if (this[kOutHeaders] !== null) delete this[kOutHeaders][key];
  }

  _renderHeaders() {
    if (this._header) throw new ERR_HTTP_HEADERS_SENT('render');
    const headersMap = this[kOutHeaders];
    const ret = { __proto__: null };
    if (headersMap !== null) {
      for (const key of Object.keys(headersMap)) {
        ret[headersMap[key][0]] = headersMap[key][1];
      }
    }
    return ret;
  }

  _storeHeader(firstLine, headers) {
    const state = { connection: false, contLen: false, te: false, date: false, expect: false, trailer: false };
    let headerStr = firstLine;
    if (headers) {
      if (Array.isArray(headers)) {
        if (headers.length && Array.isArray(headers[0])) {
          for (let i = 0; i < headers.length; i++) {
            const pair = headers[i];
            if (!Array.isArray(pair) || pair.length < 2) continue;
            const key = pair[0];
            const val = pair[1];
            if (val === undefined) continue;
            const lower = String(key).toLowerCase();
            this._matchHeader(state, lower, val);
            headerStr += this._formatHeader(key, val, lower);
          }
        } else {
          for (let i = 0; i + 1 < headers.length; i += 2) {
            const key = headers[i];
            const val = headers[i + 1];
            if (val === undefined) continue;
            const lower = String(key).toLowerCase();
            this._matchHeader(state, lower, val);
            headerStr += this._formatHeader(key, val, lower);
          }
        }
      } else {
        for (const key of Object.keys(headers)) {
          const val = headers[key];
          if (val === undefined) continue;
          const lower = key.toLowerCase();
          this._matchHeader(state, lower, val);
          headerStr += this._formatHeader(key, val, lower);
        }
      }
    }
    if (!state.date && this.sendDate) {
      headerStr += 'Date: ' + utcDate() + CRLF;
    }
    if (state.expect) {
      this._expect_continue = true;
    }
    if (!this._hasBody && state.te) {
      this.chunkedEncoding = false;
      this.shouldKeepAlive = false;
      this._last = true;
    }
    if (!state.connection && !this._removedConnection) {
      if (this.shouldKeepAlive && (this._last || !this._defaultKeepAlive)) {
        headerStr += 'Connection: close' + CRLF;
      } else if (!this.shouldKeepAlive) {
        headerStr += 'Connection: close' + CRLF;
      } else {
        headerStr += 'Connection: keep-alive' + CRLF;
        if (this._keepAliveTimeout > 0 && !state.keepAlive) {
          headerStr += `Keep-Alive: timeout=${this._keepAliveTimeout}${this._maxRequestsRemaining > 0 ? `, max=${this._maxRequestsRemaining}` : ''}${CRLF}`;
        }
      }
    }
    if (!state.contLen && !state.te && this._hasBody) {
      if (!this._removedTE && this.useChunkedEncodingByDefault) {
        headerStr += 'Transfer-Encoding: chunked' + CRLF;
        this.chunkedEncoding = true;
      } else {
        this.shouldKeepAlive = false;
        this._last = true;
      }
    }
    if (state.trailer && !this.chunkedEncoding) {
      throw new ERR_HTTP_TRAILER_INVALID();
    }
    this._header = headerStr + CRLF;
    this._headerSent = false;
  }

  _matchHeader(state, lower, val) {
    if (lower === 'connection') {
      state.connection = true;
      const s = String(val).toLowerCase();
      if (s === 'close') { this._last = true; this.shouldKeepAlive = false; }
      else if (s === 'keep-alive') this.shouldKeepAlive = true;
    } else if (lower === 'keep-alive') {
      state.keepAlive = true;
    } else if (lower === 'content-length') {
      state.contLen = true;
      this._contentLength = Number(val);
    } else if (lower === 'transfer-encoding') {
      state.te = true;
      if (this._hasBody && String(val).toLowerCase().includes('chunked')) this.chunkedEncoding = true;
    } else if (lower === 'date') {
      state.date = true;
    } else if (lower === 'expect') {
      state.expect = true;
    } else if (lower === 'trailer') {
      state.trailer = true;
    }
  }

  _formatHeader(name, value, lower) {
    if (Array.isArray(value)) {
      if (this[kUniqueHeaders] && this[kUniqueHeaders].has(lower)) {
        return `${name}: ${value.join('; ')}${CRLF}`;
      }
      let out = '';
      for (let i = 0; i < value.length; i++) out += `${name}: ${value[i]}${CRLF}`;
      return out;
    }
    return `${name}: ${value}${CRLF}`;
  }

  _implicitHeader() {
    throw new ERR_METHOD_NOT_IMPLEMENTED('_implicitHeader()');
  }

  flushHeaders() {
    if (!this._header) this._implicitHeader();
    if (this._header && !this._headerSent) {
      this._send('');
    }
  }

  _flushChunkBatch(endSuffix, endCb) {
    this._batchingChunks = false;
    const batch = this._chunkBatch;
    if (!batch || batch.length === 0) return true;
    this._chunkBatch = null;
    const bufs = [];
    const cbs = [];
    let total = 0;
    for (let i = 0; i < batch.length; i++) {
      bufs.push(batch[i].buf);
      total += batch[i].buf.length;
      if (typeof batch[i].cb === 'function') cbs.push(batch[i].cb);
    }
    if (typeof endCb === 'function') cbs.push(endCb);
    const hdr = total.toString(16) + CRLF;
    const parts = [Buffer.from(hdr, 'latin1'), ...bufs, Buffer.from(CRLF, 'latin1')];
    if (endSuffix) parts.push(Buffer.from(endSuffix, 'latin1'));
    const framed = Buffer.concat(parts);
    const combinedCb = cbs.length === 0 ? undefined : (err) => {
      for (let i = 0; i < cbs.length; i++) cbs[i](err);
    };
    return this._send(framed, null, combinedCb);
  }

  _send(data, encoding, callback, byteLength) {
    if (this._batchingChunks && this._chunkBatch && this._chunkBatch.length > 0) {
      if ((data === '' || (Buffer.isBuffer(data) && data.length === 0)) && !callback) {
        return true;
      }
      this._flushChunkBatch();
    }
    if (!this._headerSent && this._header !== null) {
      if (typeof data === 'string' && (!encoding || encoding === 'latin1' || encoding === 'ascii')) {
        data = this._header + data;
        encoding = 'latin1';
      } else if (Buffer.isBuffer(data) && data.length === 0) {
        data = this._header;
        encoding = 'latin1';
      } else {
        const headerBuf = Buffer.from(this._header, 'latin1');
        if (typeof data === 'string') {
          const b = Buffer.from(data, encoding);
          data = Buffer.concat([headerBuf, b]);
        } else {
          data = Buffer.concat([headerBuf, data]);
        }
        encoding = null;
      }
      this._headerSent = true;
    }
    return this._writeRaw(data, encoding, callback);
  }

  _writeRaw(data, encoding, callback) {
    const conn = this.socket;
    if (conn && conn.destroyed) {
      if (typeof callback === 'function') process.nextTick(callback);
      return false;
    }
    if (conn && conn._httpMessage === this && conn.writable) {
      if (!this.finished && !conn._httpCorked && typeof conn.cork === 'function') {
        conn._httpCorked = true;
        conn.cork();
        process.nextTick(() => {
          conn._httpCorked = false;
          if (!conn.destroyed && conn.writableCorked > 0) conn.uncork();
        });
      }
      if (this.outputData.length) this._flushOutput(conn);
      const wrappedCb = typeof callback === 'function'
        ? (err) => { if (err && !this[kErrored]) this[kErrored] = err; callback(err); }
        : (err) => { if (err && !this[kErrored]) this[kErrored] = err; };
      const ret = conn.write(data, encoding, wrappedCb);
      if (!ret) {
        this[kNeedDrain] = true;
        if (this.statusCode !== undefined && !conn._httpPaused && typeof conn.pause === 'function') {
          conn._httpPaused = true;
          conn.pause();
        }
      }
      return ret;
    }
    if (typeof data === 'string' || Buffer.isBuffer(data)) {
      this.outputData.push({ data, encoding, callback });
      this.outputSize += typeof data === 'string' ? Buffer.byteLength(data, encoding) : data.length;
    } else if (typeof callback === 'function') {
      process.nextTick(callback);
    }
    this._onPendingData(typeof data === 'string' ? Buffer.byteLength(data, encoding) : (data ? data.length : 0));
    if (this.outputSize >= this[kHighWaterMark]) {
      this[kNeedDrain] = true;
      return false;
    }
    return true;
  }

  _flushOutput(socket) {
    if (!socket || !socket.writable) return;
    while (this.outputData.length > 0) {
      const item = this.outputData.shift();
      this.outputSize -= typeof item.data === 'string' ? Buffer.byteLength(item.data, item.encoding) : item.data.length;
      const isLast = this.outputData.length === 0;
      let cb = item.callback;
      if (isLast && this[kNeedDrain] && this.outputSize === 0) {
        const origCb = cb;
        cb = (err) => {
          if (typeof origCb === 'function') origCb(err);
          if (!err && this[kNeedDrain] && this.outputSize === 0 && socket.writableLength === 0 && !this.destroyed) {
            this[kNeedDrain] = false;
            this.emit('drain');
          }
        };
      }
      socket.write(item.data, item.encoding, cb);
    }
    if (this[kNeedDrain] && this.outputSize === 0 && !socket.writableNeedDrain && socket.writableLength === 0) {
      this[kNeedDrain] = false;
      process.nextTick(() => {
        if (!this.destroyed) this.emit('drain');
      });
    }
  }

  write(chunk, encoding, callback) {
    if (typeof encoding === 'function') { callback = encoding; encoding = null; }
    if (this.destroyed && !this._finishEmitted) {
      if (typeof callback === 'function') process.nextTick(callback, new ERR_STREAM_DESTROYED('write'));
      return false;
    }
    if (this.finished) {
      const err = new ERR_STREAM_WRITE_AFTER_END();
      if (typeof callback === 'function') {
        process.nextTick(callback, err);
      } else {
        process.nextTick(() => this.emit('error', err));
      }
      return false;
    }
    if (chunk === null) throw new ERR_STREAM_NULL_VALUES();
    if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
      throw new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Buffer', 'Uint8Array'], chunk);
    }
    if (typeof chunk === 'string' && encoding && !Buffer.isEncoding(encoding)) {
      throw new ERR_UNKNOWN_ENCODING(encoding);
    }
    const len = typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding || 'utf8') : chunk.length;
    if (!this._header) {
      if (this.statusCode === undefined && len > 0 &&
          this.method !== 'CONNECT' && this.method !== 'HEAD' && this.method !== 'DELETE' &&
          !this.hasHeader('content-length') && !this.hasHeader('transfer-encoding') && !this._removedTE) {
        this.useChunkedEncodingByDefault = true;
      }
      this._implicitHeader();
    }
    if (!this._hasBody && (this.rejectNonStandardBodyWrites || this.statusCode !== undefined)) {
      if (this.rejectNonStandardBodyWrites) throw new ERR_HTTP_BODY_NOT_ALLOWED();
      if (!this._headerSent) return this._send('', 'latin1', callback);
      if (typeof callback === 'function') process.nextTick(callback);
      return true;
    }
    if (this.strictContentLength && this._contentLength !== null && (this[kBytesWritten] + len > this._contentLength)) {
      throw new ERR_HTTP_CONTENT_LENGTH_MISMATCH(this[kBytesWritten] + len, this._contentLength);
    }
    this[kBytesWritten] += len;
    if (len === 0) {
      if (!this._headerSent || (this.socket && this.socket.writableCorked > 0)) {
        return this._send('', 'latin1', callback);
      }
      if (typeof callback === 'function') process.nextTick(callback);
      return true;
    }
    if (this.chunkedEncoding) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      if (this._batchingChunks && this[kCorked] === 0) {
        if (!this._chunkBatch) this._chunkBatch = [];
        this._chunkBatch.push({ buf, cb: callback });
        let batchedLen = 0;
        for (let i = 0; i < this._chunkBatch.length; i++) batchedLen += this._chunkBatch[i].buf.length;
        if (batchedLen >= this.writableHighWaterMark) {
          return this._flushChunkBatch();
        }
        return true;
      }
      const hdr = len.toString(16) + CRLF;
      return this._send(Buffer.concat([Buffer.from(hdr, 'latin1'), buf, Buffer.from(CRLF, 'latin1')]), null, callback);
    }
    return this._send(chunk, encoding || 'utf8', callback);
  }

  addTrailers(headers) {
    if (headers == null || typeof headers !== 'object') {
      throw new ERR_INVALID_ARG_TYPE('headers', 'object', headers);
    }
    let trailerStr = '';
    if (Array.isArray(headers)) {
      for (let i = 0; i < headers.length; i++) {
        const entry = headers[i];
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const key = entry[0];
        const val = entry[1];
        validateHeaderName(key, 'Trailer name');
        validateHeaderValue(key, val, 'trailer content', this._httpValidation === 'relaxed' || this._httpValidation === 'insecure');
        trailerStr += this._formatHeader(key, val, String(key).toLowerCase());
      }
    } else {
      const keys = Object.keys(headers);
      for (const key of keys) {
        validateHeaderName(key, 'Trailer name');
        validateHeaderValue(key, headers[key], 'trailer content', this._httpValidation === 'relaxed' || this._httpValidation === 'insecure');
        trailerStr += this._formatHeader(key, headers[key], key.toLowerCase());
      }
    }
    this._trailer = trailerStr;
  }

  end(chunk, encoding, callback) {
    if (typeof chunk === 'function') { callback = chunk; chunk = null; encoding = null; }
    else if (typeof encoding === 'function') { callback = encoding; encoding = null; }
    if (this.destroyed && !this._finishEmitted) {
      if (typeof callback === 'function') process.nextTick(callback, this[kErrored] || new ERR_STREAM_DESTROYED('end'));
      return this;
    }
    if (this.finished) {
      if (this._batchingChunks) this._flushChunkBatch();
      if (chunk !== null && chunk !== undefined) {
        if (this._finishEmitted) {
          if (typeof callback === 'function') process.nextTick(callback, new ERR_STREAM_WRITE_AFTER_END());
          return this;
        }
        const err = new ERR_STREAM_WRITE_AFTER_END();
        if (!this[kErrored]) this[kErrored] = err;
        if (typeof callback === 'function') {
          process.nextTick(callback, err);
          process.nextTick(() => this.emit('error', err));
        }
        return this;
      }
      if (this._finishEmitted) {
        if (typeof callback === 'function') process.nextTick(callback, new ERR_STREAM_ALREADY_FINISHED('end'));
        return this;
      }
      if (this[kErrored]) {
        if (typeof callback === 'function') process.nextTick(callback, this[kErrored]);
        return this;
      }
      if (typeof callback === 'function') this.once('finish', () => callback(null));
      return this;
    }
    if (this.destroyed) {
      if (typeof callback === 'function') process.nextTick(callback, this[kErrored] || new ERR_STREAM_DESTROYED('end'));
      return this;
    }
    if (chunk !== null && chunk !== undefined) {
      if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
        throw new ERR_INVALID_ARG_TYPE('chunk', ['string', 'Buffer', 'Uint8Array'], chunk);
      }
      if (typeof chunk === 'string' && encoding && !Buffer.isEncoding(encoding)) {
        throw new ERR_UNKNOWN_ENCODING(encoding);
      }
    }
    if (chunk !== null && chunk !== undefined) {
      const len = typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding || 'utf8') : chunk.length;
      if (this.strictContentLength && this._contentLength !== null && (this[kBytesWritten] + len !== this._contentLength)) {
        throw new ERR_HTTP_CONTENT_LENGTH_MISMATCH(this[kBytesWritten] + len, this._contentLength);
      }
      if (!this._header) {
        if (this._hasBody && (this[kBytesWritten] + len > 0 || this.useChunkedEncodingByDefault) && !this._removedContLen && !this.hasHeader('content-length') && !this.hasHeader('transfer-encoding') && !this.hasHeader('trailer') && !this._trailer && !this.chunkedEncoding) {
          this._contentLength = this[kBytesWritten] + len;
          this.setHeader('Content-Length', String(this._contentLength));
        }
        this._implicitHeader();
      }
      if (this._hasBody && len > 0) {
        this[kBytesWritten] += len;
        if (this.chunkedEncoding) {
          const onEndDone = (err) => {
            if (err) {
              this[kErrored] = err;
              if (typeof callback === 'function') callback(err);
              this.destroy(err);
              return;
            }
            this._finishEmitted = true;
            if (typeof callback === 'function') callback();
            this.emit('finish');
          };
          if (this[kCorked] > 0) {
            this.finished = true;
            if (!this._headerSent && this._header !== null) {
              this._headerSent = true;
              this._writeRaw(this._header, 'latin1');
            }
            this._writeRaw(len.toString(16) + CRLF, 'latin1');
            this._writeRaw(chunk, encoding || 'utf8');
            this._writeRaw(CRLF, 'latin1');
            this._writeRaw('0' + CRLF + this._trailer + CRLF, 'latin1', onEndDone);
            while (this[kCorked] > 0) this.uncork();
            return this;
          }
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          const endBuf = Buffer.concat([Buffer.from(len.toString(16) + CRLF, 'latin1'), buf, Buffer.from(CRLF + '0' + CRLF + this._trailer + CRLF, 'latin1')]);
          while (this[kCorked] > 0) this.uncork();
          this.finished = true;
          this._send(endBuf, null, (err) => {
            if (err) {
              this[kErrored] = err;
              if (typeof callback === 'function') callback(err);
              this.destroy(err);
              return;
            }
            this._finishEmitted = true;
            if (typeof callback === 'function') callback();
            this.emit('finish');
          });
          return this;
        } else if (this._header !== null) {
          while (this[kCorked] > 0) this.uncork();
          this.finished = true;
          this._send(chunk, encoding || 'utf8', (err) => {
            if (err) {
              this[kErrored] = err;
              if (typeof callback === 'function') callback(err);
              return;
            }
            if (typeof callback === 'function') callback();
            this._finishEmitted = true;
            this.emit('finish');
          });
          return this;
        } else {
          this._send(chunk, encoding || 'utf8');
        }
      } else if (this.rejectNonStandardBodyWrites && !this._hasBody && len > 0) {
        throw new ERR_HTTP_BODY_NOT_ALLOWED();
      }
    } else {
      if (this.strictContentLength && this._contentLength !== null && this[kBytesWritten] !== this._contentLength) {
        throw new ERR_HTTP_CONTENT_LENGTH_MISMATCH(this[kBytesWritten], this._contentLength);
      }
      if (!this._header) {
        if (this._hasBody && (this[kBytesWritten] > 0 || this.useChunkedEncodingByDefault) && !this._removedContLen && !this.hasHeader('content-length') && !this.hasHeader('transfer-encoding') && !this.hasHeader('trailer') && !this._trailer && !this.chunkedEncoding) {
          this._contentLength = this[kBytesWritten];
          this.setHeader('Content-Length', String(this._contentLength));
        }
        this._implicitHeader();
      }
    }

    while (this[kCorked] > 0) this.uncork();
    this.finished = true;
    if (this[kErrored]) {
      process.nextTick(() => {
        if (typeof callback === 'function') callback(this[kErrored]);
        this.destroy(this[kErrored]);
      });
      return this;
    }
    const finish = (err) => {
      if (err) {
        this[kErrored] = err;
        if (typeof callback === 'function') callback(err);
        this.destroy(err);
        return;
      }
      if (this.destroyed || (this.socket && this.socket.destroyed)) {
        if (typeof callback === 'function') callback();
        return;
      }
      this._finishEmitted = true;
      if (typeof callback === 'function') callback();
      this.emit('finish');
    };
    if (this.chunkedEncoding) {
      const endChunk = '0' + CRLF + this._trailer + CRLF;
      if (this._batchingChunks && this._chunkBatch && this._chunkBatch.length > 0) {
        this._flushChunkBatch(endChunk, finish);
      } else {
        this._send(endChunk, 'latin1', finish);
      }
    } else if (!this._headerSent) {
      this._send('', 'latin1', finish);
    } else if (this.socket && this.socket._httpMessage === this && this.socket.writable) {
      if (this.outputData.length) this._flushOutput(this.socket);
      process.nextTick(finish);
    } else {
      process.nextTick(finish);
    }
    return this;
  }

  setTimeout(msecs, callback) {
    if (callback) this.on('timeout', callback);
    if (this.socket) this.socket.setTimeout(msecs);
    else this.once('socket', (sock) => sock.setTimeout(msecs));
    return this;
  }

  destroy(error) {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (error) this[kErrored] = error;
    this._batchingChunks = false;
    if (this._chunkBatch && this._chunkBatch.length > 0) {
      const batch = this._chunkBatch;
      this._chunkBatch = null;
      const err = error || new ERR_STREAM_DESTROYED('write');
      for (let i = 0; i < batch.length; i++) {
        if (typeof batch[i].cb === 'function') process.nextTick(batch[i].cb, err);
      }
    }
    if (!this.req && error && this.listenerCount('error') > 0) {
      process.nextTick(() => {
        if (this.listenerCount('error') > 0) this.emit('error', error);
      });
    }
    const emitClose = () => {
      if (!this._closed) {
        this._closed = true;
        this.emit('close');
      }
    };
    if (this.socket) {
      const sock = this.socket;
      const alreadyClosed = sock._closed || sock.destroyed;
      sock.destroy(error);
      if (alreadyClosed) {
        process.nextTick(emitClose);
      } else {
        sock.once('close', emitClose);
      }
    } else {
      process.nextTick(emitClose);
    }
    return this;
  }

  [Symbol.for('nodejs.rejection')](err) {
    if (this.req && this.socket) {
      this.socket.destroy(err);
    } else {
      this.destroy(err);
    }
  }
}

function nop() {}

module.exports = {
  OutgoingMessage,
  validateHeaderName,
  validateHeaderValue,
  kUniqueHeaders,
  kHighWaterMark,
};
