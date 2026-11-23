'use strict';

const { EventEmitter } = require('events');
const { Writable } = require('stream');
const { Buffer } = require('buffer');
const net = require('net');
const { IncomingMessage } = require('_http_incoming');
const { kIncomingMessage } = require('_http_common');
const { validateObject } = require('internal/validators');

const METHODS = [
  'ACL', 'BIND', 'CHECKOUT', 'CONNECT', 'COPY', 'DELETE', 'GET', 'HEAD',
  'LINK', 'LOCK', 'M-SEARCH', 'MERGE', 'MKACTIVITY', 'MKCALENDAR', 'MKCOL',
  'MOVE', 'NOTIFY', 'OPTIONS', 'PATCH', 'POST', 'PROPFIND', 'PROPPATCH',
  'PURGE', 'PUT', 'REBIND', 'REPORT', 'SEARCH', 'SOURCE', 'SUBSCRIBE',
  'TRACE', 'UNBIND', 'UNLINK', 'UNLOCK', 'UNSUBSCRIBE',
];

const STATUS_CODES = {
  100: 'Continue',
  101: 'Switching Protocols',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  206: 'Partial Content',
  301: 'Moved Permanently',
  302: 'Found',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

class Agent extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.keepAlive = !!options.keepAlive;
    this.maxSockets = options.maxSockets ?? Infinity;
  }
  destroy() {}
}
const globalAgent = new Agent();

function parseHeaders(rawLines) {
  const headers = {};
  const rawHeaders = [];
  for (const line of rawLines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    rawHeaders.push(name, val);
    const lower = name.toLowerCase();
    if (lower === 'set-cookie') {
      if (!Array.isArray(headers[lower])) headers[lower] = [];
      headers[lower].push(val);
    } else if (headers[lower] !== undefined) {
      headers[lower] = headers[lower] + ', ' + val;
    } else {
      headers[lower] = val;
    }
  }
  return { headers, rawHeaders };
}

// Incremental HTTP/1.1 message parser for both requests and responses.
class HttpParser {
  constructor(isResponse, onHead, onBody, onEnd, onError) {
    this.isResponse = isResponse;
    this.onHead = onHead;
    this.onBody = onBody;
    this.onEnd = onEnd;
    this.onError = onError;
    this.reset();
  }

  reset() {
    this.buf = Buffer.alloc(0);
    this.state = 'HEAD';
    this.chunked = false;
    this.remaining = 0; // Content-Length remaining, or current chunk bytes remaining
    this.chunkState = 'SIZE'; // SIZE | DATA | CRLF
    this.eofBody = false;
  }

  feed(chunk) {
    if (chunk && chunk.length > 0) {
      this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, Buffer.from(chunk)]);
    }
    while (true) {
      if (this.state === 'HEAD') {
        const sep = this.buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const headStr = this.buf.slice(0, sep).toString('latin1');
        this.buf = this.buf.slice(sep + 4);
        const lines = headStr.split('\r\n');
        const startLine = lines.shift() || '';
        const { headers, rawHeaders } = parseHeaders(lines);

        let meta;
        if (this.isResponse) {
          const m = /^HTTP\/(\d+)\.(\d+)\s+(\d+)\s*(.*)$/.exec(startLine);
          if (!m) { this.onError(new Error('Invalid HTTP response line')); return; }
          meta = {
            httpVersion: `${m[1]}.${m[2]}`,
            statusCode: parseInt(m[3], 10),
            statusMessage: m[4] || STATUS_CODES[parseInt(m[3], 10)] || '',
            headers,
            rawHeaders,
          };
        } else {
          const sp1 = startLine.indexOf(' ');
          const sp2 = startLine.lastIndexOf(' ');
          if (sp1 <= 0 || sp2 <= sp1) { this.onError(new Error('Invalid HTTP request line')); return; }
          const method = startLine.slice(0, sp1);
          const url = startLine.slice(sp1 + 1, sp2);
          const ver = startLine.slice(sp2 + 1).replace(/^HTTP\//, '');
          meta = { method, url, httpVersion: ver || '1.1', headers, rawHeaders };
        }

        const te = (headers['transfer-encoding'] || '').toLowerCase();
        const cl = headers['content-length'];
        if (te.includes('chunked')) {
          this.chunked = true;
          this.chunkState = 'SIZE';
          this.state = 'BODY';
        } else if (cl !== undefined) {
          this.remaining = parseInt(cl, 10) || 0;
          this.state = this.remaining === 0 ? 'DONE' : 'BODY';
        } else if (this.isResponse && meta.statusCode !== 204 && meta.statusCode !== 304) {
          this.eofBody = true;
          this.state = 'BODY';
        } else {
          this.remaining = 0;
          this.state = 'DONE';
        }

        this.onHead(meta);
        if (this.state === 'DONE') {
          const leftover = this.buf;
          this.buf = Buffer.alloc(0);
          this.state = 'HEAD';
          this.onEnd();
          if (leftover.length > 0) {
            this.buf = leftover;
            continue;
          }
          return;
        }
      } else if (this.state === 'BODY') {
        if (this.chunked) {
          if (this.chunkState === 'SIZE') {
            const crlf = this.buf.indexOf('\r\n');
            if (crlf === -1) return;
            const sizeLine = this.buf.slice(0, crlf).toString('latin1').split(';')[0].trim();
            this.buf = this.buf.slice(crlf + 2);
            const size = parseInt(sizeLine, 16);
            if (Number.isNaN(size)) { this.onError(new Error('Invalid chunk size')); return; }
            if (size === 0) {
              // Consume trailing CRLF (or trailers)
              const endIdx = this.buf.indexOf('\r\n');
              if (endIdx !== -1) this.buf = this.buf.slice(endIdx + 2);
              const leftover = this.buf;
              this.buf = Buffer.alloc(0);
              this.state = 'HEAD';
              this.chunked = false;
              this.onEnd();
              if (leftover.length > 0) { this.buf = leftover; continue; }
              return;
            }
            this.remaining = size;
            this.chunkState = 'DATA';
          } else if (this.chunkState === 'DATA') {
            if (this.buf.length === 0) return;
            const take = Math.min(this.remaining, this.buf.length);
            const piece = this.buf.slice(0, take);
            this.buf = this.buf.slice(take);
            this.remaining -= take;
            this.onBody(piece);
            if (this.remaining === 0) this.chunkState = 'CRLF';
          } else if (this.chunkState === 'CRLF') {
            if (this.buf.length < 2) return;
            this.buf = this.buf.slice(2);
            this.chunkState = 'SIZE';
          }
        } else if (this.eofBody) {
          if (this.buf.length === 0) return;
          const piece = this.buf;
          this.buf = Buffer.alloc(0);
          this.onBody(piece);
          return;
        } else {
          if (this.buf.length === 0) return;
          const take = Math.min(this.remaining, this.buf.length);
          const piece = this.buf.slice(0, take);
          this.buf = this.buf.slice(take);
          this.remaining -= take;
          this.onBody(piece);
          if (this.remaining === 0) {
            const leftover = this.buf;
            this.buf = Buffer.alloc(0);
            this.state = 'HEAD';
            this.onEnd();
            if (leftover.length > 0) { this.buf = leftover; continue; }
            return;
          }
        }
      } else {
        return;
      }
    }
  }

  finish() {
    if (this.state === 'BODY' && this.eofBody) {
      this.eofBody = false;
      this.state = 'HEAD';
      this.onEnd();
    }
  }
}

class ServerResponse extends Writable {
  constructor(req, socket) {
    super();
    this.req = req;
    this.socket = socket;
    this.statusCode = 200;
    this.statusMessage = undefined;
    this.sendDate = true;
    this.headersSent = false;
    this._headers = new Map();
    this._headerNames = new Map();
    this._chunked = false;
    this._keepAlive = (req.headers['connection'] || '').toLowerCase() !== 'close';
  }

  setHeader(name, value) {
    const key = String(name).toLowerCase();
    this._headerNames.set(key, String(name));
    this._headers.set(key, value);
    return this;
  }
  getHeader(name) { return this._headers.get(String(name).toLowerCase()); }
  getHeaders() {
    const out = {};
    for (const [k, v] of this._headers) out[k] = v;
    return out;
  }
  hasHeader(name) { return this._headers.has(String(name).toLowerCase()); }
  removeHeader(name) {
    const key = String(name).toLowerCase();
    this._headers.delete(key);
    this._headerNames.delete(key);
  }

  writeHead(statusCode, statusMessage, headers) {
    if (typeof statusMessage === 'object' && statusMessage !== null) {
      headers = statusMessage;
      statusMessage = undefined;
    }
    this.statusCode = statusCode;
    if (statusMessage !== undefined) this.statusMessage = statusMessage;
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
    }
    return this;
  }

  flushHeaders(hasKnownLength) {
    if (this.headersSent) return;
    this.headersSent = true;
    if (!this._headers.has('content-length') && !this._headers.has('transfer-encoding') && !hasKnownLength) {
      this._chunked = true;
      this.setHeader('Transfer-Encoding', 'chunked');
    }
    if (!this._headers.has('connection')) {
      this.setHeader('Connection', this._keepAlive ? 'keep-alive' : 'close');
    }
    const msg = this.statusMessage || STATUS_CODES[this.statusCode] || '';
    let head = `HTTP/1.1 ${this.statusCode} ${msg}\r\n`;
    if (this.sendDate && !this._headers.has('date')) {
      head += `Date: ${new Date().toUTCString()}\r\n`;
    }
    for (const [k, v] of this._headers) {
      const name = this._headerNames.get(k) || k;
      if (Array.isArray(v)) {
        for (const item of v) head += `${name}: ${item}\r\n`;
      } else {
        head += `${name}: ${v}\r\n`;
      }
    }
    head += '\r\n';
    this.socket.write(head);
  }

  _write(chunk, encoding, cb) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk);
    this.flushHeaders(false);
    if (buf.length === 0) { cb(); return; }
    if (this._chunked) {
      const hdr = buf.length.toString(16) + '\r\n';
      this.socket.write(Buffer.concat([Buffer.from(hdr), buf, Buffer.from('\r\n')]), cb);
    } else {
      this.socket.write(buf, cb);
    }
  }

  end(chunk, encoding, cb) {
    if (typeof chunk === 'function') { cb = chunk; chunk = null; encoding = null; }
    if (typeof encoding === 'function') { cb = encoding; encoding = null; }
    if (!this.headersSent) {
      const buf = chunk !== undefined && chunk !== null
        ? (typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk))
        : Buffer.alloc(0);
      if (!this._headers.has('content-length') && !this._headers.has('transfer-encoding')) {
        this.setHeader('Content-Length', String(buf.length));
      }
      this.flushHeaders(true);
      if (buf.length > 0) this.socket.write(buf);
      return super.end(null, null, cb);
    }
    return super.end(chunk, encoding, cb);
  }

  _final(cb) {
    if (!this.headersSent) this.flushHeaders(true);
    if (this._chunked) {
      this.socket.write('0\r\n\r\n', cb);
    } else {
      cb();
    }
  }
}

class Server extends EventEmitter {
  constructor(options = {}, requestListener) {
    super();
    if (typeof options === 'function') { requestListener = options; options = {}; }
    // Node: validateObject(options, 'options') — new http.Server('foo') throws.
    if (options !== null && options !== undefined)
      validateObject(options, 'options');
    this._options = options || {};
    if (requestListener) this.on('request', requestListener);

    this[kIncomingMessage] = options.IncomingMessage || IncomingMessage;

    const createTransport = this._options._createTransport || ((onConn) => net.createServer(onConn));
    this._transport = createTransport((socket) => this._onConnection(socket));
    this._transport.on('listening', () => this.emit('listening'));
    this._transport.on('error', (e) => this.emit('error', e));
    this._transport.on('close', () => this.emit('close'));
  }

  _onConnection(socket) {
    this.emit('connection', socket);
    let currentReq = null;
    let currentRes = null;

    const parser = new HttpParser(
      false,
      (meta) => {
        const req = new IncomingMessage(socket);
        req.method = meta.method;
        req.url = meta.url;
        req.httpVersion = meta.httpVersion;
        req.headers = meta.headers;
        req.rawHeaders = meta.rawHeaders;
        const res = new ServerResponse(req, socket);
        currentReq = req;
        currentRes = res;
        res.on('finish', () => {
          if (!res._keepAlive && !socket.destroyed) {
            socket.end();
          }
        });
        this.emit('request', req, res);
      },
      (chunk) => {
        if (currentReq) currentReq.push(chunk);
      },
      () => {
        if (currentReq) {
          currentReq.complete = true;
          currentReq.push(null);
          currentReq = null;
        }
      },
      (err) => {
        this.emit('clientError', err, socket);
        socket.destroy(err);
      }
    );

    socket.on('data', (chunk) => parser.feed(chunk));
    socket.on('end', () => parser.finish());
    socket.on('error', () => {});
  }

  listen(...args) { this._transport.listen(...args); return this; }
  address() { return this._transport.address(); }
  close(cb) { this._transport.close(cb); return this; }
  setTimeout(ms, cb) { if (cb) this.on('timeout', cb); return this; }
  ref() { this._transport.ref(); return this; }
  unref() { this._transport.unref(); return this; }
}

function createServer(options, requestListener) {
  return new Server(options, requestListener);
}

class ClientRequest extends Writable {
  constructor(options, cb) {
    super({ autoDestroy: false });
    if (typeof cb === 'function') this.once('response', cb);
    this.method = (options.method || 'GET').toUpperCase();
    this.path = options.path || '/';
    const host = options.hostname || options.host || '127.0.0.1';
    const defaultPort = options.protocol === 'https:' ? 443 : 80;
    const port = options.port ? Number(options.port) : defaultPort;

    this._headers = new Map();
    this._headerNames = new Map();
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) this.setHeader(k, v);
    }
    if (!this._headers.has('host')) {
      this.setHeader('Host', port === defaultPort ? host : `${host}:${port}`);
    }
    if (!this._headers.has('connection')) {
      this.setHeader('Connection', 'close');
    }

    this._headSent = false;
    this._pendingChunks = [];
    this._ended = false;
    this._res = null;

    const createConn = options.createConnection || ((opts) => net.connect(opts));
    this.socket = createConn({
      host,
      port,
      servername: options.servername || (net.isIP(host) ? '' : host),
      rejectUnauthorized: options.rejectUnauthorized,
      ca: options.ca,
      cert: options.cert,
      key: options.key,
    });

    const parser = new HttpParser(
      true,
      (meta) => {
        const res = new IncomingMessage(this.socket);
        res.httpVersion = meta.httpVersion;
        res.statusCode = meta.statusCode;
        res.statusMessage = meta.statusMessage;
        res.headers = meta.headers;
        res.rawHeaders = meta.rawHeaders;
        this._res = res;
        this.emit('response', res);
      },
      (chunk) => {
        if (this._res) this._res.push(chunk);
      },
      () => {
        if (this._res) {
          this._res.complete = true;
          this._res.push(null);
          this._res = null;
        }
        if (!this.socket.destroyed) this.socket.end();
      },
      (err) => this.destroy(err)
    );

    this.socket.on('data', (chunk) => parser.feed(chunk));
    this.socket.on('end', () => parser.finish());
    this.socket.on('error', (err) => this.emit('error', err));
    this.emit('socket', this.socket);
  }

  setHeader(name, value) {
    const key = String(name).toLowerCase();
    this._headerNames.set(key, String(name));
    this._headers.set(key, value);
  }
  getHeader(name) { return this._headers.get(String(name).toLowerCase()); }
  removeHeader(name) {
    const key = String(name).toLowerCase();
    this._headers.delete(key);
    this._headerNames.delete(key);
  }

  _sendHead(bodyLen) {
    if (this._headSent) return;
    this._headSent = true;
    if (bodyLen !== undefined && !this._headers.has('content-length') && !this._headers.has('transfer-encoding')) {
      if (bodyLen > 0 || this.method === 'POST' || this.method === 'PUT' || this.method === 'PATCH') {
        this.setHeader('Content-Length', String(bodyLen));
      }
    }
    let head = `${this.method} ${this.path} HTTP/1.1\r\n`;
    for (const [k, v] of this._headers) {
      const name = this._headerNames.get(k) || k;
      head += `${name}: ${v}\r\n`;
    }
    head += '\r\n';
    this.socket.write(head);
  }

  _write(chunk, encoding, cb) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk);
    if (!this._headSent) {
      if (!this._headers.has('content-length') && !this._headers.has('transfer-encoding')) {
        this.setHeader('Transfer-Encoding', 'chunked');
        this._chunked = true;
      }
      this._sendHead();
    }
    if (buf.length === 0) { cb(); return; }
    if (this._chunked) {
      this.socket.write(Buffer.concat([Buffer.from(buf.length.toString(16) + '\r\n'), buf, Buffer.from('\r\n')]), cb);
    } else {
      this.socket.write(buf, cb);
    }
  }

  end(chunk, encoding, cb) {
    if (typeof chunk === 'function') { cb = chunk; chunk = null; encoding = null; }
    if (typeof encoding === 'function') { cb = encoding; encoding = null; }
    if (!this._headSent) {
      const buf = chunk !== undefined && chunk !== null
        ? (typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk))
        : Buffer.alloc(0);
      this._sendHead(buf.length);
      if (buf.length > 0) this.socket.write(buf);
      return super.end(null, null, cb);
    }
    return super.end(chunk, encoding, cb);
  }

  _final(cb) {
    if (!this._headSent) this._sendHead(0);
    if (this._chunked) {
      this.socket.write('0\r\n\r\n', cb);
    } else {
      cb();
    }
  }

  setTimeout(ms, cb) { if (this.socket) this.socket.setTimeout(ms, cb); return this; }
  abort() { this.destroy(); }
  _destroy(err, cb) { if (this.socket && !this.socket.destroyed) this.socket.destroy(); cb(err); }
}

function normalizeRequestArgs(urlOrOptions, optionsOrCb, cb) {
  let opts = {};
  if (typeof urlOrOptions === 'string') {
    const u = new URL(urlOrOptions);
    opts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port ? Number(u.port) : undefined,
      path: u.pathname + u.search,
    };
    if (typeof optionsOrCb === 'function') { cb = optionsOrCb; }
    else if (optionsOrCb && typeof optionsOrCb === 'object') { Object.assign(opts, optionsOrCb); }
  } else if (urlOrOptions instanceof URL) {
    opts = {
      protocol: urlOrOptions.protocol,
      hostname: urlOrOptions.hostname,
      port: urlOrOptions.port ? Number(urlOrOptions.port) : undefined,
      path: urlOrOptions.pathname + urlOrOptions.search,
    };
    if (typeof optionsOrCb === 'function') { cb = optionsOrCb; }
    else if (optionsOrCb && typeof optionsOrCb === 'object') { Object.assign(opts, optionsOrCb); }
  } else {
    opts = Object.assign({}, urlOrOptions);
    if (typeof optionsOrCb === 'function') cb = optionsOrCb;
  }
  return { opts, cb };
}

function request(urlOrOptions, optionsOrCb, cb) {
  const norm = normalizeRequestArgs(urlOrOptions, optionsOrCb, cb);
  return new ClientRequest(norm.opts, norm.cb);
}

function get(urlOrOptions, optionsOrCb, cb) {
  const req = request(urlOrOptions, optionsOrCb, cb);
  req.end();
  return req;
}

// Node's legacy classes support bare calls: `http.Server(opts, cb)` works
// without `new` (the constructor body does
// `if (!(this instanceof Server)) return new Server(...)`). JSC class
// constructors throw when called without `new`, so export a wrapper function
// with the same prototype (mirrors net.js makeCallable).
function makeCallable(ClassImpl) {
  function Callable(...args) {
    return new ClassImpl(...args);
  }
  Callable.prototype = ClassImpl.prototype;
  Object.defineProperty(Callable, 'name', { value: ClassImpl.name, configurable: true });
  Object.defineProperty(Callable, 'length', { value: ClassImpl.length, configurable: true });
  return Callable;
}

module.exports = {
  METHODS,
  STATUS_CODES,
  Agent: makeCallable(Agent),
  globalAgent,
  IncomingMessage,
  ServerResponse,
  ClientRequest,
  Server: makeCallable(Server),
  createServer,
  request,
  get,
};
