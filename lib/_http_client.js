'use strict';
const { recordHttpEntry, now: perfNow } = require('internal/performance');

const net = require('net');
const { URL } = require('url');
const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_ARG_VALUE,
    ERR_INVALID_CHAR,
    ERR_INVALID_HTTP_TOKEN,
    ERR_INVALID_PROTOCOL,
    ERR_UNESCAPED_CHARACTERS,
  },
  AbortError,
} = require('internal/errors');
const { validateBoolean, validateInteger, validateNumber } = require('internal/validators');
function onSocketTick(req, socket) { req._onSocket(socket); }
const {
  _checkIsHttpToken: checkIsHttpToken,
  freeParser,
  HTTPParser,
  kSkipPendingData,
  parsers,
  CRLF,
} = require('_http_common');
const { OutgoingMessage } = require('_http_outgoing');
const agentModule = require('_http_agent');

const INVALID_PATH_RE = /[^\u0021-\u00ff]/;

class ClientRequest extends OutgoingMessage {
  constructor(input, options, cb) {
    if (typeof options === 'function') {
      cb = options;
      options = {};
    }
    if (typeof input === 'string') {
      input = new URL(input);
      options = urlToHttpOptions(input, options);
    } else if (input instanceof URL) {
      options = urlToHttpOptions(input, options);
    } else {
      options = input || {};
    }
    options = Object.assign({ __proto__: null }, options);
    super(options);

    let agent = options.agent;
    const defaultAgent = options._defaultAgent || agentModule.globalAgent;
    if (agent == null) {
      if (typeof options.createConnection !== 'function') agent = defaultAgent;
      else agent = false;
    } else if (agent === false) {
      agent = new defaultAgent.constructor();
    } else if (typeof agent !== 'object' || agent === null || typeof agent.addRequest !== 'function') {
      throw new ERR_INVALID_ARG_TYPE('options.agent', ['Agent-like Object', 'undefined', 'false'], agent);
    }
    this.agent = agent;

    const protocol = options.protocol || (this.agent && this.agent.protocol) || 'http:';
    if (options._defaultAgent === undefined && protocol !== 'http:' && protocol !== 'https:') {
      throw new ERR_INVALID_PROTOCOL(protocol, 'http:');
    }
    this.protocol = protocol;
    this.upgradeOrConnect = false;

    let method = options.method;
    if (method === undefined || method === null || method === '') method = 'GET';
    if (typeof method !== 'string') {
      throw new ERR_INVALID_ARG_TYPE('options.method', 'string', method);
    }
    if (!checkIsHttpToken(method)) {
      throw new ERR_INVALID_HTTP_TOKEN('Method', method);
    }
    this.method = method.toUpperCase();

    this._path = '/';
    this.path = options.path !== undefined && options.path !== '' ? options.path : '/';

    if (options.hostname !== undefined && options.hostname !== null && typeof options.hostname !== 'string') {
      throw new ERR_INVALID_ARG_TYPE('options.hostname', ['string', 'undefined', 'null'], options.hostname);
    }
    if (options.host !== undefined && options.host !== null && typeof options.host !== 'string') {
      throw new ERR_INVALID_ARG_TYPE('options.host', ['string', 'undefined', 'null'], options.host);
    }
    const host = options.hostname !== undefined ? options.hostname : options.host;
    this.host = host || 'localhost';
    const defaultPort = options.defaultPort || (this.agent ? this.agent.defaultPort : undefined);
    this.defaultPort = defaultPort;
    this._port = options.port !== undefined && options.port !== null && options.port !== '' ? Number(options.port) : undefined;
    this.socketPath = options.socketPath;
    this.joinDuplicateHeaders = Boolean(options.joinDuplicateHeaders);
    if (options.insecureHTTPParser !== undefined) {
      validateBoolean(options.insecureHTTPParser, 'options.insecureHTTPParser');
    }
    if (options.httpValidation !== undefined) {
      if (options.httpValidation !== 'strict' && options.httpValidation !== 'relaxed' && options.httpValidation !== 'insecure') {
        throw new ERR_INVALID_ARG_VALUE('options.httpValidation', options.httpValidation);
      }
      if (options.insecureHTTPParser !== undefined) {
        throw new ERR_INVALID_ARG_VALUE('options.httpValidation', options.httpValidation, 'cannot be used with insecureHTTPParser');
      }
    }
    this.maxHeadersCount = null;
    this._maxHeaderSize = options.maxHeaderSize;
    this._insecureHTTPParser = Boolean(options.insecureHTTPParser) || options.httpValidation === 'insecure' || (options.insecureHTTPParser === undefined && process.execArgv.includes('--insecure-http-parser'));
    this._relaxedHTTPParser = options.httpValidation === 'relaxed';
    this._timeout = undefined;
    this._initTimeout = undefined;
    this.timeoutCb = () => { this.emit('timeout'); };
    this.reusedSocket = false;
    this.aborted = false;
    this._ended = false;
    this.res = null;
    this.useChunkedEncodingByDefault = (this.method === 'POST' || this.method === 'PUT' || this.method === 'PATCH');

    const headersIsArray = Array.isArray(options.headers);
    this._arrayHeaders = null;
    if (options.headers) {
      if (headersIsArray) {
        if (options.headers.length && Array.isArray(options.headers[0])) {
          for (let i = 0; i < options.headers.length; i++) {
            const pair = options.headers[i];
            if (!Array.isArray(pair) || pair.length < 2) continue;
            if (String(pair[0]).toLowerCase() === 'host' && Array.isArray(pair[1])) {
              throw new ERR_INVALID_ARG_TYPE('headers.host', 'string', pair[1]);
            }
          }
        } else {
          for (let i = 0; i + 1 < options.headers.length; i += 2) {
            if (String(options.headers[i]).toLowerCase() === 'host' && Array.isArray(options.headers[i + 1])) {
              throw new ERR_INVALID_ARG_TYPE('headers.host', 'string', options.headers[i + 1]);
            }
          }
        }
        this._arrayHeaders = options.headers;
      } else if (typeof options.headers === 'object') {
        for (const k of Object.keys(options.headers)) {
          const val = options.headers[k];
          if (k.toLowerCase() === 'host' && Array.isArray(val)) {
            throw new ERR_INVALID_ARG_TYPE('headers.host', 'string', val);
          }
          this.setHeader(k, val);
        }
      }
    }

    if (options.setDefaultHeaders === false) {
      this._removedConnection = true;
      this._removedContLen = true;
      this._removedTE = true;
      if (!headersIsArray && options.setHost === true && !this.hasHeader('host')) {
        const hostHeader = this.socketPath ? 'localhost' : (net.isIPv6(this.host) && !this.host.startsWith('[') ? `[${this.host}]` : this.host);
        const portVal = this._port !== undefined ? this._port : (this.defaultPort !== undefined ? this.defaultPort : (this.protocol === 'https:' ? 443 : 80));
        this.setHeader('Host', (this.socketPath || (portVal === this.defaultPort && !hostHeader.includes(':'))) ? hostHeader : `${hostHeader}:${portVal}`);
      }
    } else {
      if (!headersIsArray && options.setHost !== false && !this.hasHeader('host')) {
        const hostHeader = this.socketPath ? 'localhost' : (net.isIPv6(this.host) && !this.host.startsWith('[') ? `[${this.host}]` : this.host);
        const portVal = this._port !== undefined ? this._port : (this.defaultPort !== undefined ? this.defaultPort : (this.protocol === 'https:' ? 443 : 80));
        this.setHeader('Host', (this.socketPath || (portVal === this.defaultPort && !hostHeader.includes(':'))) ? hostHeader : `${hostHeader}:${portVal}`);
      }
      if (!headersIsArray && options.auth && !this.hasHeader('authorization')) {
        this.setHeader('Authorization', 'Basic ' + Buffer.from(options.auth).toString('base64'));
      }
    }

    if (this.agent) {
      const ka = Boolean(this.agent.keepAlive || (this.agent.maxSockets !== undefined && this.agent.maxSockets !== Infinity));
      this.shouldKeepAlive = ka;
      this._defaultKeepAlive = ka;
    } else {
      this.shouldKeepAlive = false;
      this._defaultKeepAlive = false;
    }
    if (!this.shouldKeepAlive) this._last = true;

    this._perfStart = perfNow();
    if (typeof cb === 'function') this.once('response', cb);

    if (options.signal !== undefined) {
      if (options.signal === null || typeof options.signal !== 'object' || !('aborted' in options.signal)) {
        throw new ERR_INVALID_ARG_TYPE('options.signal', 'AbortSignal', options.signal);
      }
      if (options.signal.aborted) {
        this.destroyed = true;
        this._hadError = true;
        process.nextTick(() => {
          this.emit('error', new AbortError(undefined, { cause: options.signal.reason }));
          if (!this._closed) {
            this._closed = true;
            this.emit('close');
          }
        });
        return;
      }
      const onAbort = () => {
        if (this.res && this.res.complete && this.writableFinished) return;
        this.destroy(new AbortError(undefined, { cause: options.signal.reason }));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
      this._signalAbortCleanup = () => options.signal.removeEventListener('abort', onAbort);
      this.once('close', this._signalAbortCleanup);
    }

    const opts = Object.assign({ __proto__: null }, options, {
      host: this.host,
      port: this.socketPath ? undefined : (this._port !== undefined ? this._port : this.defaultPort),
      socketPath: this.socketPath,
    });
    delete opts.path;
    delete opts.signal;
    if (this.socketPath) opts.path = this.socketPath;
    if (options.timeout !== undefined) {
      validateNumber(options.timeout, 'timeout');
      this._initTimeout = options.timeout;
    }

    if (this.agent) {
      this.agent.addRequest(this, opts);
    } else {
      const createConn = options.createConnection || net.createConnection;
      let handled = false;
      const onConn = (err, sock) => {
        if (handled) return;
        handled = true;
        if (err) {
          process.nextTick(() => this.destroy(err));
          return;
        }
        if (sock) this.onSocket(sock);
      };
      const ret = createConn(this.socketPath ? { path: this.socketPath } : opts, onConn);
      if (ret !== undefined) onConn(null, ret);
    }
  }

  get path() { return this._path; }
  set path(v) {
    if (typeof v !== 'string') throw new ERR_INVALID_ARG_TYPE('options.path', 'string', v);
    if (INVALID_PATH_RE.test(v)) throw new ERR_UNESCAPED_CHARACTERS('Request path');
    this._path = v;
  }

  _implicitHeader() {
    if (this.method !== 'CONNECT' && !this.useChunkedEncodingByDefault && !this.chunkedEncoding && !this.hasHeader('content-length') && !this.hasHeader('transfer-encoding') && !this.hasHeader('expect')) {
      this._hasBody = false;
    }
    this._storeHeader(`${this.method} ${this.path} HTTP/1.1${CRLF}`, this._arrayHeaders || this._renderHeaders());
  }

  onSocket(socket) {
    if (socket && !this._earlyErrorHandler) {
      const req = this;
      const earlyOnError = (err) => {
        if (!req._hadError && !req.destroyed) {
          req._hadError = true;
          req.emit('error', err);
        }
      };
      this._earlyErrorHandler = earlyOnError;
      socket.on('error', earlyOnError);
    }
    process.nextTick(onSocketTick, this, socket);
  }

  _onSocket(socket) {
    if (this.destroyed) {
      if (socket) {
        if (this._earlyErrorHandler) {
          socket.removeListener('error', this._earlyErrorHandler);
          this._earlyErrorHandler = null;
        }
        if (this.agent && this.agent.keepAlive && !socket.destroyed && !socket._httpMessage) {
          socket.emit('free');
        } else {
          socket.on('error', (err) => {
            if (!this._hadError) {
              this._hadError = true;
              this.emit('error', err);
            }
          });
          if (!socket.destroyed) socket.destroy();
        }
      }
      return;
    }
    this.socket = socket;
    socket._httpMessage = this;
    if (socket._httpAgentFree !== undefined) this.reusedSocket = true;

    if (this._initTimeout !== undefined || this._timeout !== undefined || (this.agent && this.agent.options && this.agent.options.timeout)) {
      if (this.timeoutCb && !socket.listeners('timeout').includes(this.timeoutCb)) {
        socket.on('timeout', this.timeoutCb);
      }
      if (this._initTimeout !== undefined && socket.connecting) {
        socket.setTimeout(this._initTimeout);
        if (this._timeout !== undefined) {
          socket.once('connect', () => {
            if (!this.destroyed && this._timeout !== undefined) socket.setTimeout(this._timeout);
          });
        }
      } else if (this._timeout !== undefined) {
        socket.setTimeout(this._timeout);
      } else if (this._initTimeout !== undefined) {
        socket.setTimeout(this._initTimeout);
      }
    }

    const parser = parsers.alloc();
    parser.insecureHTTPParser = this._insecureHTTPParser;
    parser.lenientHeaderValueRelaxed = this._relaxedHTTPParser;
    parser.initialize(HTTPParser.RESPONSE, socket, this._maxHeaderSize, this._insecureHTTPParser ? 1 : 0);
    parser.socket = socket;
    parser.outgoing = this;
    this.parser = parser;
    socket.parser = parser;
    parser.joinDuplicateHeaders = this.joinDuplicateHeaders;
    if (typeof this.maxHeadersCount === 'number') {
      parser.maxHeaderPairs = this.maxHeadersCount * 2;
    }
    let upgraded = false;
    let responseCompleted = false;

    let responseTimeoutCb = null;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.removeListener('drain', onDrain);
      if (this.timeoutCb) socket.removeListener('timeout', this.timeoutCb);
      if (responseTimeoutCb) {
        socket.removeListener('timeout', responseTimeoutCb);
        responseTimeoutCb = null;
      }
      freeParser(parser, this, socket);
      if (socket._httpMessage === this) socket._httpMessage = null;
    };
    this._stopParser = () => {
      if (cleaned) return;
      cleaned = true;
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('drain', onDrain);
      if (responseTimeoutCb) {
        socket.removeListener('timeout', responseTimeoutCb);
        responseTimeoutCb = null;
      }
      freeParser(parser, this, socket);
    };

    parser.onIncoming = (res, shouldKeepAlive) => {
      if (!responseTimeoutCb) {
        responseTimeoutCb = function responseOnTimeout() {
          if (res && !res.complete) res.emit('timeout');
        };
        socket.on('timeout', responseTimeoutCb);
      }
      if (this.domain && !res.domain) this.domain.add(res);
      if (res.statusCode >= 100 && res.statusCode < 200 && res.statusCode !== 101) {
        res[kSkipPendingData] = true;
        parser.incoming = null;
        if (res.statusCode === 100) this.emit('continue');
        this.emit('information', {
          statusCode: res.statusCode,
          statusMessage: res.statusMessage,
          httpVersion: res.httpVersion,
          httpVersionMajor: res.httpVersionMajor,
          httpVersionMinor: res.httpVersionMinor,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
        });
        return 1;
      }

      if (res.upgrade || this.method === 'CONNECT') {
        upgraded = true;
        const bodyHead = Buffer.from(parser.getCurrentBuffer(), 'latin1');
        parser._buf = '';
        cleanup();
        socket.emit('agentRemove');
        const ev = this.method === 'CONNECT' ? 'connect' : 'upgrade';
        if (this.listenerCount(ev) > 0) {
          this.emit(ev, res, socket, bodyHead);
        } else {
          socket.destroy();
        }
        if (!this._closed) {
          this.destroyed = true;
          this._closed = true;
          process.nextTick(() => this.emit('close'));
        }
        return 2;
      }

      this.res = res;
      res.req = this;

      res.on('end', () => {
        responseCompleted = true;
        if (typeof res._detachAbortSignal === 'function') res._detachAbortSignal();
        if (typeof this._signalAbortCleanup === 'function') this._signalAbortCleanup();
        cleanup();
        if (this.finished) {
          this.destroyed = true;
          if (!this._closed) {
            this._closed = true;
            process.nextTick(() => this.emit('close'));
          }
        }
        if (this.agent) {
          if (!(this.shouldKeepAlive && shouldKeepAlive) && !socket.destroyed) {
            socket.destroy();
          }
          process.nextTick(() => {
            if (this.timeoutCb) socket.removeListener('timeout', this.timeoutCb);
            if (this.socket === socket && !socket.destroyed && this.agent.keepAlive) this.socket = null;
            socket.emit('free');
          });
        } else if (!(this.shouldKeepAlive && shouldKeepAlive) && !socket.destroyed) {
          if (typeof socket.end === 'function' && !socket.writableEnded) socket.end();
        }
      });

      if (!shouldKeepAlive) this.shouldKeepAlive = false;
      if (this._perfStart !== undefined) {
        const proto = this.protocol || 'http:';
        const hostHdr = this.getHeader('host') || this.host || 'localhost';
        const url = `${proto}//${hostHdr}${this.path || '/'}`;
        recordHttpEntry('HttpClient', this._perfStart, {
          req: { method: this.method, url, headers: this.getHeaders() },
          res: { statusCode: res.statusCode, statusMessage: res.statusMessage, headers: res.headers },
        });
      }
      if (!this.emit('response', res)) {
        res.resume();
      }
      return this.method === 'HEAD' ? 1 : 0;
    };

    const onData = (chunk) => {
      if (upgraded) return;
      const ret = parser.execute(chunk);
      if (ret instanceof Error) {
        cleanup();
        socket.destroy();
        this.emit('error', ret);
      }
    };
    const onEnd = () => {
      if (!upgraded) parser.finish();
      const res = this.res;
      if (res && !res.complete && !res.aborted && !this.aborted) {
        const err = new Error('aborted');
        err.code = 'ECONNRESET';
        abortIncoming(res, err);
        if (!this.finished && !this.destroyed && !this._hadError && this.listenerCount('response') === 0) {
          this._hadError = true;
          this.emit('error', err);
        }
      } else if (!res && !upgraded && !this.aborted && !this._hadError) {
        let err = this.errored || (socket && (socket._writableState?.errored || socket._readableState?.errored));
        if (!err) {
          err = new Error('socket hang up');
          err.code = 'ECONNRESET';
        }
        this._hadError = true;
        this.emit('error', err);
      }
    };
    const abortIncoming = (res, err) => {
      res._abortErr = err;
      res.aborted = true;
      res.emit('aborted');
      if (res.listenerCount('error') > 0) {
        res.destroy(err);
      } else {
        if (res._readableState) res._readableState.errored = err;
        res.destroy();
      }
    };
    const onError = (err) => {
      cleanup();
      const res = this.res;
      if (res && !res.complete && !res.aborted && !this.aborted) {
        abortIncoming(res, err);
        return;
      }
      if (res && res.aborted && res._abortErr === err) return;
      if (!this.destroyed) this.emit('error', err);
    };
    const onClose = () => {
      cleanup();
      const res = this.res;
      if (res && !res.complete && !res.aborted) {
        const err = new Error('aborted');
        err.code = 'ECONNRESET';
        abortIncoming(res, err);
        if (!this.finished && !this.destroyed && !this._hadError && this.listenerCount('response') === 0) {
          this._hadError = true;
          this.emit('error', err);
        }
      } else if (!(responseCompleted || (res && (res.complete || res.aborted))) && (!this.aborted || !res) && !this._hadError) {
        const err = new Error('socket hang up');
        err.code = 'ECONNRESET';
        this._hadError = true;
        this.emit('error', err);
      }
      if (!this._closed) {
        this.destroyed = true;
        this._closed = true;
        this.emit('close');
      }
    };
    const onDrain = () => this.emit('drain');

    socket.on('data', onData);
    socket.on('end', onEnd);
    if (this._earlyErrorHandler) {
      socket.removeListener('error', this._earlyErrorHandler);
      this._earlyErrorHandler = null;
    }
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('drain', onDrain);

    this._flushOutput(socket);
    const expectHdr = this.getHeader('expect');
    if (expectHdr && /^100-continue$/i.test(String(expectHdr)) && !this._headerSent) {
      if (!this._header) this._implicitHeader();
      this._send('');
    }
    this.emit('socket', socket);
  }

  abort() {
    if (this.aborted) return;
    this.aborted = true;
    this.destroy();
    process.nextTick(() => this.emit('abort'));
  }

  setTimeout(msecs, callback) {
    validateNumber(msecs, 'timeout');
    if (msecs > 2147483647) {
      process.emitWarning(
        `${msecs} does not fit into a 32-bit signed integer.\nTimeout duration was set to 1.`,
        'TimeoutOverflowWarning'
      );
      msecs = 1;
    }
    this._timeout = msecs;
    if (callback) this.once('timeout', callback);
    if (this.socket) {
      if (this.timeoutCb && !this.socket.listeners('timeout').includes(this.timeoutCb)) {
        this.socket.on('timeout', this.timeoutCb);
      }
      this.socket.setTimeout(msecs);
    }
    return this;
  }

  clearTimeout(cb) {
    this._timeout = undefined;
    if (cb) this.removeListener('timeout', cb);
    if (this.socket) {
      if (this.timeoutCb) this.socket.removeListener('timeout', this.timeoutCb);
      this.socket.setTimeout(0);
    }
    return this;
  }

  destroy(error) {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (this.socket && this.socket.parser) this.socket.parser._stopped = true;
    if (this._stopParser) this._stopParser();
    if (error) {
      this._hadError = true;
      process.nextTick(() => this.emit('error', error));
    }
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    } else if (!this._closed) {
      this._closed = true;
      process.nextTick(() => {
        if (!this._hadError && !this.aborted && !this.res && (this.agent || this.listenerCount('error') > 0)) {
          const err = new Error('socket hang up');
          err.code = 'ECONNRESET';
          this._hadError = true;
          this.emit('error', err);
        }
        this.emit('close');
      });
    }
    return this;
  }
}

function urlToHttpOptions(u, extra) {
  const opts = {
    __proto__: null,
    protocol: u.protocol,
    hostname: u.hostname && u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname,
    hash: u.hash,
    search: u.search,
    pathname: u.pathname,
    path: `${u.pathname || ''}${u.search || ''}`,
    href: u.href,
  };
  if (u.port !== '') opts.port = Number(u.port);
  if (u.username || u.password) {
    let user = u.username;
    let pass = u.password;
    try { user = decodeURIComponent(user); } catch {}
    try { pass = decodeURIComponent(pass); } catch {}
    opts.auth = `${user}:${pass}`;
  }
  for (const k of Object.keys(u)) {
    if (!(k in opts)) opts[k] = u[k];
  }
  if (extra && typeof extra === 'object') Object.assign(opts, extra);
  return opts;
}

ClientRequest.prototype.setNoDelay = function setNoDelay(noDelay = true) {
  if (this.socket && typeof this.socket.setNoDelay === 'function') {
    this.socket.setNoDelay(noDelay);
  } else {
    this.once('socket', (s) => {
      if (s && typeof s.setNoDelay === 'function') s.setNoDelay(noDelay);
    });
  }
  return this;
};

ClientRequest.prototype.setSocketKeepAlive = function setSocketKeepAlive(enable = false, initialDelay = 0) {
  if (this.socket && typeof this.socket.setKeepAlive === 'function') {
    this.socket.setKeepAlive(enable, initialDelay);
  } else {
    this.once('socket', (s) => {
      if (s && typeof s.setKeepAlive === 'function') s.setKeepAlive(enable, initialDelay);
    });
  }
  return this;
};

module.exports = { ClientRequest };
