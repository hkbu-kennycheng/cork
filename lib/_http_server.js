'use strict';
const { recordHttpEntry, now: perfNow } = require('internal/performance');

const { EventEmitter } = require('events');
const net = require('net');
const { validateBoolean, validateInteger, validateObject } = require('internal/validators');
const {
  codes: {
    ERR_HTTP_HEADERS_SENT,
    ERR_HTTP_SOCKET_ENCODING,
    ERR_SERVER_NOT_RUNNING,
    ERR_HTTP_INVALID_STATUS_CODE,
    ERR_HTTP_SOCKET_ASSIGNED,
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_INVALID_CHAR,
    ERR_OUT_OF_RANGE,
  },
} = require('internal/errors');
const {
  _checkInvalidHeaderChar: checkInvalidHeaderChar,
  continueExpression,
  freeParser,
  HTTPParser,
  kIncomingMessage,
  parsers,
  CRLF,
} = require('_http_common');
const { IncomingMessage } = require('_http_incoming');
const { OutgoingMessage, validateHeaderName, validateHeaderValue, kUniqueHeaders } = require('_http_outgoing');

const STATUS_CODES = {
  100: 'Continue', 101: 'Switching Protocols', 102: 'Processing', 103: 'Early Hints',
  200: 'OK', 201: 'Created', 202: 'Accepted', 203: 'Non-Authoritative Information',
  204: 'No Content', 205: 'Reset Content', 206: 'Partial Content',
  207: 'Multi-Status', 208: 'Already Reported', 226: 'IM Used',
  300: 'Multiple Choices', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other',
  304: 'Not Modified', 305: 'Use Proxy', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
  400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden',
  404: 'Not Found', 405: 'Method Not Allowed', 406: 'Not Acceptable',
  407: 'Proxy Authentication Required', 408: 'Request Timeout', 409: 'Conflict',
  410: 'Gone', 411: 'Length Required', 412: 'Precondition Failed',
  413: 'Payload Too Large', 414: 'URI Too Long', 415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable', 417: 'Expectation Failed', 418: 'I\'m a Teapot',
  421: 'Misdirected Request', 422: 'Unprocessable Entity', 423: 'Locked',
  424: 'Failed Dependency', 425: 'Too Early', 426: 'Upgrade Required',
  428: 'Precondition Required', 429: 'Too Many Requests',
  431: 'Request Header Fields Too Large', 451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway',
  503: 'Service Unavailable', 504: 'Gateway Timeout', 505: 'HTTP Version Not Supported',
  506: 'Variant Also Negotiates', 507: 'Insufficient Storage', 508: 'Loop Detected',
  509: 'Bandwidth Limit Exceeded', 510: 'Not Extended', 511: 'Network Authentication Required',
};

const kServerResponse = Symbol('ServerResponse');
const kConnectionsCheckingInterval = Symbol('kConnectionsCheckingInterval');

function onServerResponseClose() {
  const res = this._httpMessage;
  if (res && !res.finished && res.req && !res.req.aborted) {
    const req = res.req;
    req.aborted = true;
    req.emit('aborted');
    if (req.listenerCount('error') > 0) {
      const err = new Error('aborted');
      err.code = 'ECONNRESET';
      req.destroy(err);
    } else {
      req.destroy();
    }
  }
  if (res && !res._closed) {
    res.destroyed = true;
    res._closed = true;
    res.emit('close');
  }
}

class ServerResponse extends OutgoingMessage {
  constructor(req, options) {
    super(options);
    if (req.method === 'HEAD') this._hasBody = false;
    this.req = req;
    this.sendDate = true;
    this._sent100 = false;
    this.statusCode = 200;
    this.statusMessage = undefined;
    if (req.httpVersionMajor < 1 || (req.httpVersionMajor === 1 && req.httpVersionMinor < 1)) {
      const te = req.headers && req.headers.te;
      this.useChunkedEncodingByDefault = typeof te === 'string' &&
        te.toLowerCase().split(',').some((s) => s.trim() === 'chunked');
      this._defaultKeepAlive = false;
    }
  }

  _implicitHeader() {
    this.writeHead(this.statusCode, this.statusMessage);
  }

  writeHead(statusCode, reason, obj) {
    if (this._header) throw new ERR_HTTP_HEADERS_SENT('write');
    const originalStatusCode = statusCode;
    statusCode |= 0;
    if (statusCode < 100 || statusCode > 999) {
      throw new ERR_HTTP_INVALID_STATUS_CODE(originalStatusCode);
    }
    if (typeof reason === 'string') {
      this.statusMessage = reason;
    } else {
      if (reason && typeof reason === 'object' && obj === undefined) {
        obj = reason;
      }
      this.statusMessage = this.statusMessage || STATUS_CODES[statusCode] || 'unknown';
    }
    this.statusCode = statusCode;
    if (checkInvalidHeaderChar(this.statusMessage)) {
      throw new ERR_INVALID_CHAR('statusMessage', this.statusMessage);
    }

    let headers = obj;
    if (headers && typeof headers === 'object') {
      if (Array.isArray(headers)) {
        const seen = new Set();
        if (headers.length && Array.isArray(headers[0])) {
          for (let i = 0; i < headers.length; i++) {
            const pair = headers[i];
            if (!Array.isArray(pair) || pair.length !== 2) {
              throw new ERR_INVALID_ARG_VALUE('headers', headers);
            }
            const k = pair[0];
            const lower = String(k).toLowerCase();
            if (!seen.has(lower)) {
              seen.add(lower);
              this.setHeader(k, pair[1]);
            } else {
              this.appendHeader(k, pair[1]);
            }
          }
        } else {
          if (headers.length % 2 !== 0) {
            throw new ERR_INVALID_ARG_VALUE('headers', headers);
          }
          for (let i = 0; i + 1 < headers.length; i += 2) {
            const k = headers[i];
            const lower = String(k).toLowerCase();
            if (!seen.has(lower)) {
              seen.add(lower);
              this.setHeader(k, headers[i + 1]);
            } else {
              this.appendHeader(k, headers[i + 1]);
            }
          }
        }
      } else {
        for (const k of Object.keys(headers)) {
          this.setHeader(k, headers[k]);
        }
      }
    }
    if (statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200)) {
      this._hasBody = false;
      if (statusCode === 204 || statusCode === 304) {
        this._removedContLen = true;
        this._removedTE = true;
        this.chunkedEncoding = false;
      }
    }
    const statusLine = `HTTP/1.1 ${statusCode} ${this.statusMessage}${CRLF}`;
    this._storeHeader(statusLine, this._renderHeaders());
    return this;
  }

  writeInformation(statusCode, headers, cb) {
    if (typeof headers === 'function') { cb = headers; headers = undefined; }
    if (this._header) {
      throw new ERR_HTTP_HEADERS_SENT('writeInformation');
    }
    validateInteger(statusCode, 'statusCode', 100, 199);
    if (statusCode === 101) {
      throw new ERR_HTTP_INVALID_STATUS_CODE(statusCode);
    }
    const msg = STATUS_CODES[statusCode] || '';
    let str = `HTTP/1.1 ${statusCode} ${msg}${CRLF}`;
    if (headers && typeof headers === 'object') {
      if (Array.isArray(headers)) {
        if (headers.length && Array.isArray(headers[0])) {
          for (let i = 0; i < headers.length; i++) {
            const pair = headers[i];
            if (!Array.isArray(pair) || pair.length !== 2) throw new ERR_INVALID_ARG_VALUE('headers', headers);
            validateHeaderName(pair[0]);
            validateHeaderValue(pair[0], pair[1]);
            str += this._formatHeader(pair[0], pair[1], String(pair[0]).toLowerCase());
          }
        } else {
          if (headers.length % 2 !== 0) throw new ERR_INVALID_ARG_VALUE('headers', headers);
          for (let i = 0; i + 1 < headers.length; i += 2) {
            validateHeaderName(headers[i]);
            validateHeaderValue(headers[i], headers[i + 1]);
            str += this._formatHeader(headers[i], headers[i + 1], String(headers[i]).toLowerCase());
          }
        }
      } else {
        for (const k of Object.keys(headers)) {
          validateHeaderName(k);
          validateHeaderValue(k, headers[k]);
          str += this._formatHeader(k, headers[k], k.toLowerCase());
        }
      }
    }
    str += CRLF;
    return this._writeRaw(str, 'latin1', cb);
  }

  writeContinue(cb) {
    this._writeRaw('HTTP/1.1 100 Continue' + CRLF + CRLF, 'latin1', cb);
    this._sent100 = true;
  }

  writeProcessing(cb) {
    this._writeRaw('HTTP/1.1 102 Processing' + CRLF + CRLF, 'latin1', cb);
  }

  writeEarlyHints(hints, cb) {
    if (!hints || typeof hints !== 'object') throw new ERR_INVALID_ARG_TYPE('hints', 'object', hints);
    if (hints.link !== undefined) {
      const links = Array.isArray(hints.link) ? hints.link : [hints.link];
      for (const l of links) {
        if (typeof l === 'string' && /[\r\n]/.test(l)) {
          throw new ERR_INVALID_ARG_VALUE('hints.link', hints.link);
        }
      }
    }
    let head = 'HTTP/1.1 103 Early Hints' + CRLF;
    const validLinkRe = /^\s*<[^>\r\n]*>\s*(?:;\s*[^;\s\r\n][^;\r\n]*)+$/;
    for (const k of Object.keys(hints)) {
      validateHeaderName(k);
      const v = hints[k];
      validateHeaderValue(k, v);
      const isLink = k.toLowerCase() === 'link';
      if (Array.isArray(v)) {
        for (const item of v) {
          if (isLink && !validLinkRe.test(String(item))) throw new ERR_INVALID_ARG_VALUE('hints.link', item);
          head += `${k}: ${item}${CRLF}`;
        }
      } else {
        if (isLink && !validLinkRe.test(String(v))) throw new ERR_INVALID_ARG_VALUE('hints.link', v);
        head += `${k}: ${v}${CRLF}`;
      }
    }
    if (head === 'HTTP/1.1 103 Early Hints' + CRLF) {
      if (typeof cb === 'function') process.nextTick(cb);
      return;
    }
    this._writeRaw(head + CRLF, 'latin1', cb);
  }

  assignSocket(socket) {
    if (socket._httpMessage) {
      throw new ERR_HTTP_SOCKET_ASSIGNED();
    }
    socket._httpMessage = this;
    this._onSocketDrain = () => { if (typeof this._clearNeedDrain === 'function') this._clearNeedDrain(); this.emit('drain'); };
    socket.on('drain', this._onSocketDrain);
    socket.on('close', onServerResponseClose);
    this.socket = socket;
    this._flushOutput(socket);
    this.emit('socket', socket);
    if (this._queuedFinish) {
      this._queuedFinish = false;
      this._finishEmitted = true;
      this.emit('finish');
    }
  }

  detachSocket(socket) {
    socket.removeListener('close', onServerResponseClose);
    if (this._onSocketDrain) {
      socket.removeListener('drain', this._onSocketDrain);
      this._onSocketDrain = null;
    }
    if (socket._httpMessage === this) socket._httpMessage = null;
    this.socket = null;
  }
}

class Server extends EventEmitter {
  constructor(options = {}, requestListener) {
    super();
    this._initServer(options, requestListener);
  }

  _initServer(options = {}, requestListener) {
    if (typeof options === 'function') { requestListener = options; options = {}; }
    if (options !== null && options !== undefined) validateObject(options, 'options');
    this._options = options || {};
    this[kIncomingMessage] = this._options.IncomingMessage || IncomingMessage;
    this[kServerResponse] = this._options.ServerResponse || ServerResponse;
    if (this._options.insecureHTTPParser !== undefined) {
      validateBoolean(this._options.insecureHTTPParser, 'options.insecureHTTPParser');
    }
    if (this._options.httpValidation !== undefined) {
      if (this._options.httpValidation !== 'strict' && this._options.httpValidation !== 'relaxed' && this._options.httpValidation !== 'insecure') {
        throw new ERR_INVALID_ARG_VALUE('options.httpValidation', this._options.httpValidation);
      }
      if (this._options.insecureHTTPParser !== undefined) {
        throw new ERR_INVALID_ARG_VALUE('options.httpValidation', this._options.httpValidation, 'cannot be used with insecureHTTPParser');
      }
    }
    this.joinDuplicateHeaders = Boolean(this._options.joinDuplicateHeaders);
    this.rejectNonStandardBodyWrites = Boolean(this._options.rejectNonStandardBodyWrites);
    this.requireHostHeader = this._options.requireHostHeader !== undefined ? Boolean(this._options.requireHostHeader) : true;
    this._closing = false;
    this.maxHeadersCount = null;
    if (this._options.noDelay === undefined) this._options = Object.assign({}, this._options, { noDelay: true });
    this.httpAllowHalfOpen = false;
    this.maxRequestsPerSocket = 0;
    this.timeout = 0;
    this.requestTimeout = this._options.requestTimeout !== undefined ? this._options.requestTimeout : 300000;
    if (this._options.headersTimeout !== undefined) {
      this.headersTimeout = this._options.headersTimeout;
    } else {
      this.headersTimeout = this.requestTimeout > 0 ? Math.min(60000, this.requestTimeout) : 60000;
    }
    if (this.requestTimeout > 0 && this.headersTimeout > this.requestTimeout) {
      throw new ERR_OUT_OF_RANGE('headersTimeout', `<= ${this.requestTimeout}`, this.headersTimeout);
    }
    this.keepAliveTimeout = this._options.keepAliveTimeout !== undefined ? this._options.keepAliveTimeout : 5000;
    this.keepAliveTimeoutBuffer = this._options.keepAliveTimeoutBuffer !== undefined ? this._options.keepAliveTimeoutBuffer : 1000;
    this.maxHeaderSize = this._options.maxHeaderSize || require('_http_common').getDefaultMaxHeaderSize();
    if (requestListener) this.on('request', requestListener);

    this.connectionsCheckingInterval = this._options.connectionsCheckingInterval !== undefined ? this._options.connectionsCheckingInterval : 30000;
    this[kConnectionsCheckingInterval] = null;
    this.on('listening', () => {
      if (this[kConnectionsCheckingInterval]) {
        clearInterval(this[kConnectionsCheckingInterval]);
      }
      const interval = setInterval(() => {}, this.connectionsCheckingInterval);
      if (typeof interval.unref === 'function') interval.unref();
      this[kConnectionsCheckingInterval] = interval;
    });
    this._sockets = new Set();
    this._activeSockets = new Set();
    const createTransport = this._options._createTransport || ((onConn) => net.createServer(this._options, onConn));
    if (this._options._isTlsTransport) {
      this._transport = createTransport((tlsSocket) => this._onConnection(tlsSocket));
      this._transport.on('connection', (rawSocket) => this.emit('connection', rawSocket));
    } else {
      this._transport = createTransport((socket) => this.emit('connection', socket));
      this.on('connection', this._onConnection);
    }
    this._transport.on('listening', () => this.emit('listening'));
    this._transport.on('error', (e) => this.emit('error', e));
    this._transportClosed = false;
    this._emitCloseIfDrained = () => {
      if (!this._transportClosed || this._sockets.size > 0) return;
      this._transportClosed = false;
      if (this[kConnectionsCheckingInterval]) {
        clearInterval(this[kConnectionsCheckingInterval]);
      }
      this.emit('close');
    };
    this._transport.on('close', () => {
      this._transportClosed = true;
      this._emitCloseIfDrained();
    });
    this._transport.on('drop', (data) => this.emit('drop', data));
  }

  get listening() { return this._transport.listening; }
  get noDelay() { return this._transport.noDelay; }
  set noDelay(v) { this._transport.noDelay = Boolean(v); }
  async [Symbol.asyncDispose]() {
    await new Promise((resolve) => this.close(resolve));
  }
  get maxConnections() { return this._transport.maxConnections; }
  set maxConnections(v) { this._transport.maxConnections = v; }
  get _handle() { return this._transport._handle; }
  get _connectionKey() { return this._transport._connectionKey; }

  listen(...args) {
    if (typeof args[args.length - 1] === 'function') {
      this.once('listening', args.pop());
    }
    this._transport.listen(...args);
    return this;
  }
  address() { return this._transport.address(); }
  getConnections(cb) { this._transport.getConnections(cb); return this; }
  ref() { this._transport.ref(); return this; }
  unref() { this._transport.unref(); return this; }

  close(cb) {
    if (!this.listening) {
      if (this[kConnectionsCheckingInterval]) {
        clearInterval(this[kConnectionsCheckingInterval]);
      }
      if (typeof cb === 'function') {
        this.once('close', () => cb(new ERR_SERVER_NOT_RUNNING()));
      }
      if (this._activeSockets.size === 0) {
        process.nextTick(() => this.emit('close'));
      }
      return this;
    }
    this._closing = true;
    if (typeof cb === 'function') this.once('close', cb);
    this._transport.close();
    this.closeIdleConnections();
    return this;
  }

  closeAllConnections() {
    for (const s of this._sockets) s.destroy();
    this._sockets.clear();
    this._activeSockets.clear();
  }

  closeIdleConnections() {
    for (const s of this._sockets) {
      if (!this._activeSockets.has(s)) s.destroy();
    }
  }

  setTimeout(msecs, cb) {
    if (msecs !== undefined) validateInteger(msecs, 'msecs');
    this.timeout = msecs || 0;
    if (typeof cb === 'function') this.on('timeout', cb);
    return this;
  }

  _onConnection(socket) {
    this._sockets.add(socket);
    socket.server = this;
    socket._server = this;
    socket.setEncoding = function setEncoding() {
      throw new ERR_HTTP_SOCKET_ENCODING();
    };

    if (this.timeout > 0) socket.setTimeout(this.timeout);
    const onSocketDrainResume = () => {
      if (socket._httpPaused) {
        socket._httpPaused = false;
        if (typeof socket.resume === 'function') socket.resume();
      }
    };
    socket.on('drain', onSocketDrainResume);
    const parser = parsers.alloc();
    const isInsecure = Boolean(this._options.insecureHTTPParser) || this._options.httpValidation === 'insecure' || (this._options.insecureHTTPParser === undefined && process.execArgv.includes('--insecure-http-parser'));
    parser.insecureHTTPParser = isInsecure;
    parser.lenientHeaderValueRelaxed = this._options.httpValidation === 'relaxed';
    parser.initialize(HTTPParser.REQUEST, socket, this.maxHeaderSize, isInsecure ? 1 : 0);
    parser.socket = socket;
    socket.parser = parser;
    parser[HTTPParser.kOnTimeout] = () => {};
    if (typeof this.maxHeadersCount === 'number') parser.maxHeaderPairs = this.maxHeadersCount * 2;
    parser.joinDuplicateHeaders = this.joinDuplicateHeaders;

    let reqCount = 0;
    let state = { upgraded: false, currentRes: null, outgoingQueue: [] };
    let headersTimer = null;
    let requestTimer = null;

    const clearHeadersTimer = () => {
      if (headersTimer) { clearTimeout(headersTimer); headersTimer = null; }
    };
    const clearRequestTimer = () => {
      if (requestTimer) { clearTimeout(requestTimer); requestTimer = null; }
    };
    const armRequestTimers = () => {
      if (this.headersTimeout > 0 && !headersTimer) {
        headersTimer = setTimeout(() => {
          headersTimer = null;
          clearRequestTimer();
          const err = new Error('Headers Timeout');
          err.code = 'ERR_HTTP_HEADERS_TIMEOUT';
          if (!this.emit('clientError', err, socket)) {
            if (socket.writable) socket.end('HTTP/1.1 408 Request Timeout' + CRLF + 'Connection: close' + CRLF + CRLF);
            socket.destroy(err);
          }
        }, this.headersTimeout);
        if (typeof headersTimer.unref === 'function') headersTimer.unref();
      }
      if (this.requestTimeout > 0 && !requestTimer) {
        requestTimer = setTimeout(() => {
          requestTimer = null;
          clearHeadersTimer();
          const err = new Error('Request Timeout');
          err.code = 'ERR_HTTP_REQUEST_TIMEOUT';
          if (!this.emit('clientError', err, socket)) {
            if (socket.writable) socket.end('HTTP/1.1 408 Request Timeout' + CRLF + 'Connection: close' + CRLF + CRLF);
            socket.destroy(err);
          }
        }, this.requestTimeout);
        if (typeof requestTimer.unref === 'function') requestTimer.unref();
      }
    };

    let parserFreed = false;
    const freeServerParser = (req) => {
      if (parserFreed) return;
      parserFreed = true;
      freeParser(parser, req, socket);
    };
    const cleanup = () => {
      clearHeadersTimer();
      clearRequestTimer();
      this._sockets.delete(socket);
      this._activeSockets.delete(socket);
      if (this._transportClosed && this._sockets.size === 0) {
        process.nextTick(() => this._emitCloseIfDrained());
      }
      if (state.currentRes && !state.currentRes.destroyed && !state.currentRes._closed) {
        if (!state.currentRes.finished && state.currentRes.req && !state.currentRes.req.aborted) {
          const req = state.currentRes.req;
          req.aborted = true;
          req.emit('aborted');
          if (req.complete && req.listenerCount('error') > 0) {
            const err = new Error('aborted');
            err.code = 'ECONNRESET';
            req.destroy(err);
          } else {
            req.destroy();
          }
        }
        state.currentRes.destroyed = true;
        state.currentRes._closed = true;
        state.currentRes.emit('close');
      }
      for (const outRes of state.outgoingQueue) {
        if (outRes && outRes !== state.currentRes && !outRes.destroyed && !outRes._closed) {
          outRes.destroyed = true;
          outRes._closed = true;
          outRes.emit('close');
        }
      }
      state.outgoingQueue.length = 0;
      parser._stopped = true;
      const inc = parser.incoming;
      if (inc && !inc._readableState?.endEmitted) {
        inc.once('end', () => process.nextTick(() => freeServerParser(null)));
      } else {
        freeServerParser(null);
      }
    };

    const onTimeout = () => {
      const reqObj = state.outgoingQueue[0] && state.outgoingQueue[0].req;
      const reqTimeout = reqObj && !reqObj.complete ? reqObj.emit('timeout', socket) : false;
      const resTimeout = state.currentRes ? state.currentRes.emit('timeout', socket) : false;
      const serverTimeout = this.emit('timeout', socket);
      if (!reqTimeout && !resTimeout && !serverTimeout) {
        socket.destroy();
      }
    };
    const onError = (err) => {
      if (!this.emit('clientError', err, socket)) {
        socket.destroy(err);
      }
    };
    socket.on('close', cleanup);
    socket.on('timeout', onTimeout);
    socket.on('error', onError);

    parser.onIncoming = (req, shouldKeepAlive) => {
      clearHeadersTimer();
      if (this.keepAliveTimeout > 0 && !state.currentRes && typeof socket.setTimeout === 'function') {
        socket.setTimeout(this.timeout || 0);
      }
      reqCount++;
      if (this.maxRequestsPerSocket > 0 && reqCount > this.maxRequestsPerSocket) {
        this.emit('dropRequest', req, socket);
        if (socket.writable) {
          socket.end('HTTP/1.1 503 Service Unavailable' + CRLF + 'Connection: close' + CRLF + CRLF);
        }
        parser._buf = '';
        socket.removeListener('data', onData);
        return 2;
      }
      this._activeSockets.add(socket);
      const ServerResponseCtor = this[kServerResponse];
      const res = new ServerResponseCtor(req, {
        uniqueHeaders: this._options.uniqueHeaders,
        rejectNonStandardBodyWrites: this.rejectNonStandardBodyWrites,
        highWaterMark: this._options.highWaterMark,
        httpValidation: this._options.httpValidation,
      });
      res.shouldKeepAlive = shouldKeepAlive;
      if (this.keepAliveTimeout > 0) {
        res._keepAliveTimeout = Math.floor(this.keepAliveTimeout / 1000);
      }
      if (this.maxRequestsPerSocket > 0) {
        if (reqCount >= this.maxRequestsPerSocket) {
          res.maxRequestsOnConnectionReached = true;
          res.shouldKeepAlive = false;
          res._last = true;
        } else {
          res._maxRequestsRemaining = this.maxRequestsPerSocket - reqCount + 1;
        }
      }
      state.outgoingQueue.push(res);
      if (!state.currentRes) {
        state.currentRes = res;
        res.assignSocket(socket);
      }
      res.on('finish', () => {
        clearRequestTimer();
        if (!req._dumped && (!req.complete || req.listenerCount('data') > 0 || (req._readableState?.flowing !== false && !req._readableState?.endEmitted)) && typeof req._dump === 'function') {
          req._dump();
        }
        if (state.currentRes !== res) {
          res._queuedFinish = true;
          return;
        }
        if (typeof req._detachAbortSignal === 'function') req._detachAbortSignal();
        res.detachSocket(socket);
        process.nextTick(() => {
          if (!res._closed) {
            res.destroyed = true;
            res._closed = true;
            res.emit('close');
          }
        });
        if (!res.shouldKeepAlive && !res.maxRequestsOnConnectionReached && socket.writable && !socket.writableEnded) socket.end();
        if (state.outgoingQueue[0] === res) state.outgoingQueue.shift();
        const next = state.outgoingQueue[0];
        if (next) {
          state.currentRes = next;
          next.assignSocket(socket);
        } else {
          state.currentRes = null;
          if (!state.upgraded && parser._buf.length > 0 && !this._closing && !socket.destroyed) {
            armRequestTimers();
          } else {
            this._activeSockets.delete(socket);
            if (res.shouldKeepAlive && this.keepAliveTimeout > 0 && !socket.destroyed && typeof socket.setTimeout === 'function') {
              const kaMs = this.keepAliveTimeout + (this.keepAliveTimeoutBuffer || 0);
              socket.setTimeout(kaMs);
            }
          }
          if (!res.shouldKeepAlive && !res.maxRequestsOnConnectionReached) {
            if (!socket.destroyed) socket.end();
            process.nextTick(() => {
              if (!res.destroyed && !res._closed) {
                res.destroyed = true;
                res._closed = true;
                res.emit('close');
              }
            });
          }
        }
      });

      const ev = req.method === 'CONNECT' ? 'connect' : 'upgrade';
      const shouldUpgrade = req.upgrade && (typeof this._options.shouldUpgradeCallback === 'function'
        ? Boolean(this._options.shouldUpgradeCallback(req))
        : this.listenerCount('upgrade') > 0);
      if (req.method === 'CONNECT' || shouldUpgrade) {
        state.upgraded = true;
        clearHeadersTimer();
        clearRequestTimer();
        const bodyHead = Buffer.from(parser.getCurrentBuffer(), 'latin1');
        parser._buf = '';
        socket.removeListener('data', onData);
        socket.removeListener('end', onEnd);
        socket.removeListener('close', cleanup);
        this._sockets.delete(socket);
        this._activeSockets.delete(socket);
        if (this._transportClosed && this._sockets.size === 0) {
          process.nextTick(() => this._emitCloseIfDrained());
        }
        socket.removeListener('timeout', onTimeout);
        socket.removeListener('error', onError);
      socket.removeListener('drain', onSocketDrainResume);
        res.detachSocket(socket);
        freeServerParser(req);
        if (this.listenerCount(ev) > 0) {
          this.emit(ev, req, socket, bodyHead);
        } else {
          socket.destroy();
        }
        return 2;
      }

      if (this.requireHostHeader && req.httpVersionMajor === 1 && req.httpVersionMinor >= 1 && req.headers.host === undefined) {
        if (socket.writable) {
          socket.end('HTTP/1.1 400 Bad Request' + CRLF + 'Connection: close' + CRLF + CRLF);
        }
        return 2;
      }

      const expect = req.headers['expect'];
      if (expect && continueExpression.test(expect)) {
        if (this.listenerCount('checkContinue') > 0) {
          this.emit('checkContinue', req, res);
          return 0;
        }
        res.writeContinue();
      } else if (expect) {
        if (this.listenerCount('checkExpectation') > 0) {
          this.emit('checkExpectation', req, res);
          return 0;
        }
        res.writeHead(417);
        res.end();
        return 0;
      }

      const perfStart = perfNow();
      res.on('finish', () => {
        recordHttpEntry('HttpRequest', perfStart, {
          req: { method: req.method, url: req.url, headers: req.headers },
          res: { statusCode: res.statusCode, statusMessage: res.statusMessage, headers: res.getHeaders ? res.getHeaders() : {} },
        });
      });
      const origReqEmit = req.emit;
      req.emit = function(ev) {
        if (ev === 'end' && !res.finished && !res.destroyed && !res._batchingChunks) {
          res._batchingChunks = true;
          try {
            return origReqEmit.apply(this, arguments);
          } finally {
            if (res._batchingChunks) res._flushChunkBatch();
          }
        }
        return origReqEmit.apply(this, arguments);
      };
      res._batchingChunks = true;
      try {
        this.emit('request', req, res);
      } finally {
        if (res._batchingChunks) res._flushChunkBatch();
      }
      return 0;
    };

    const onData = (chunk) => {
      if (state.upgraded) return;
      this._activeSockets.add(socket);
      if (!state.currentRes) armRequestTimers();
      const ret = parser.execute(chunk);
      if (ret instanceof Error) {
        if (!this.emit('clientError', ret, socket)) {
          if (socket.writable) {
            const resp = ret.code === 'HPE_HEADER_OVERFLOW'
              ? 'HTTP/1.1 431 Request Header Fields Too Large'
              : (ret.code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW'
                ? 'HTTP/1.1 413 Payload Too Large'
                : 'HTTP/1.1 400 Bad Request');
            socket.end(resp + CRLF + 'Connection: close' + CRLF + CRLF);
          }
          socket.destroy(ret);
        }
      } else if (!state.upgraded && parser._buf.length > 0 && !state.currentRes) {
        armRequestTimers();
      }
    };
    const onEnd = () => {
      if (!state.upgraded) {
        const ret = parser.finish();
        if (ret instanceof Error) {
          if (!this.emit('clientError', ret, socket)) {
            socket.destroy(ret);
          }
        }
      }
      if (!this.httpAllowHalfOpen) {
        if (socket.writable && !socket.writableEnded) socket.end();
        if (state.currentRes && !state.currentRes.finished && !state.currentRes._closed) {
          if (state.currentRes.req && !state.currentRes.req.aborted) {
            const req = state.currentRes.req;
            req.aborted = true;
            req.emit('aborted');
            if (req.complete && req.listenerCount('error') > 0) {
              const err = new Error('aborted');
              err.code = 'ECONNRESET';
              req.destroy(err);
            } else {
              req.destroy();
            }
          }
          state.currentRes.destroyed = true;
          state.currentRes._closed = true;
          state.currentRes.emit('close');
        }
      }
      this._activeSockets.delete(socket);
    };
    armRequestTimers();
    socket.on('data', onData);
    socket.on('end', onEnd);
  }
}

Server.prototype[EventEmitter.captureRejectionSymbol] = function(err, event, req, res) {
  if (event === 'request' && res) {
    if (!res.headersSent) {
      for (const name of res.getHeaderNames()) {
        res.removeHeader(name);
      }
      res.statusCode = 500;
      res.end('Internal Server Error');
    } else {
      const sock = res.socket || req?.socket;
      if (sock && !sock.destroyed) sock.destroy(err);
      else if (typeof res.destroy === 'function') res.destroy(err);
    }
  } else {
    this.emit('error', err);
  }
};

Server.prototype._connectionListener = Server.prototype._onConnection;

function makeCallableServer(ClassImpl) {
  function Callable(...args) {
    if (new.target) return Reflect.construct(ClassImpl, args, new.target);
    if (this instanceof ClassImpl) {
      EventEmitter.call(this);
      this._initServer(...args);
      return this;
    }
    return new ClassImpl(...args);
  }
  Callable.prototype = ClassImpl.prototype;
  Object.defineProperty(Callable, 'name', { value: ClassImpl.name, configurable: true });
  Object.defineProperty(Callable, 'length', { value: ClassImpl.length, configurable: true });
  return Callable;
}

function makeCallableClass(ClassImpl) {
  function Callable(...args) {
    if (new.target) return Reflect.construct(ClassImpl, args, new.target);
    const tmp = new ClassImpl(...args);
    if (this && typeof this === 'object' && this instanceof ClassImpl) {
      Object.defineProperties(this, Object.getOwnPropertyDescriptors(tmp));
      return this;
    }
    return tmp;
  }
  Callable.prototype = ClassImpl.prototype;
  Object.setPrototypeOf(Callable, Object.getPrototypeOf(ClassImpl));
  Object.defineProperty(Callable, 'name', { value: ClassImpl.name, configurable: true });
  Object.defineProperty(Callable, 'length', { value: ClassImpl.length, configurable: true });
  return Callable;
}

module.exports = {
  STATUS_CODES,
  Server: makeCallableServer(Server),
  ServerResponse: makeCallableClass(ServerResponse),
  kServerResponse,
  kConnectionsCheckingInterval,
};
