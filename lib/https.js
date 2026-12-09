'use strict';

const http = require('http');
const tls = require('tls');

class Agent extends http.Agent {
  constructor(options = {}) { super(options); this.protocol = 'https:'; }
}
const globalAgent = new Agent();

class Server extends http.Server {
  constructor(options = {}, requestListener) {
    if (typeof options === 'function') { requestListener = options; options = {}; }
    const tlsOpts = Object.assign({}, options, {
      _createTransport: (onConn) => tls.createServer(options, onConn),
      _isTlsTransport: true,
    });
    super(tlsOpts, requestListener);
    if (this._transport) {
      this._transport.on('secureConnection', (s) => this.emit('secureConnection', s));
      this._transport.on('tlsClientError', (err, s) => this.emit('tlsClientError', err, s));
    }
  }
}

function createServer(options, requestListener) {
  return new Server(options, requestListener);
}

function request(urlOrOptions, optionsOrCb, cb) {
  const norm = typeof urlOrOptions === 'string' || urlOrOptions instanceof URL
    ? (() => {
        const u = typeof urlOrOptions === 'string' ? new URL(urlOrOptions) : urlOrOptions;
        const o = {
          protocol: u.protocol || 'https:',
          hostname: u.hostname,
          port: u.port ? Number(u.port) : 443,
          path: u.pathname + u.search,
        };
        if (typeof optionsOrCb === 'function') return { opts: o, cb: optionsOrCb };
        if (optionsOrCb && typeof optionsOrCb === 'object') Object.assign(o, optionsOrCb);
        return { opts: o, cb };
      })()
    : {
        opts: Object.assign({ protocol: 'https:', port: 443 }, urlOrOptions),
        cb: typeof optionsOrCb === 'function' ? optionsOrCb : cb,
      };
  norm.opts.protocol = 'https:';
  if (!norm.opts.port && !norm.opts.socketPath) norm.opts.port = 443;
  if (!norm.opts.createConnection) {
    const net = require('net');
    norm.opts.createConnection = (connOpts) => {
      if (connOpts && typeof connOpts.servername === 'string' && net.isIP(connOpts.servername)) {
        connOpts = Object.assign({}, connOpts, { servername: '' });
      }
      return tls.connect(connOpts);
    };
  }
  return http.request(norm.opts, norm.cb);
}

function get(urlOrOptions, optionsOrCb, cb) {
  const req = request(urlOrOptions, optionsOrCb, cb);
  req.end();
  return req;
}

// See lib/http.js: Node's http/https.Server and Agent support bare calls.
const makeCallable = (C) => {
  const F = function (...args) { return new C(...args); };
  F.prototype = C.prototype;
  Object.defineProperty(F, 'name', { value: C.name, configurable: true });
  Object.defineProperty(F, 'length', { value: C.length, configurable: true });
  return F;
};

module.exports = {
  Agent: makeCallable(Agent),
  globalAgent,
  Server: makeCallable(Server),
  createServer,
  request,
  get,
};
