'use strict';

const http = require('http');
const tls = require('tls');

class Agent extends http.Agent {
  constructor(options = {}) { super(options); }
}
const globalAgent = new Agent();

class Server extends http.Server {
  constructor(options = {}, requestListener) {
    if (typeof options === 'function') { requestListener = options; options = {}; }
    const tlsOpts = Object.assign({}, options, {
      _createTransport: (onConn) => tls.createServer(options, onConn),
    });
    super(tlsOpts, requestListener);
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
  if (!norm.opts.createConnection) {
    norm.opts.createConnection = (connOpts) => tls.connect(connOpts);
  }
  return http.request(norm.opts, norm.cb);
}

function get(urlOrOptions, optionsOrCb, cb) {
  const req = request(urlOrOptions, optionsOrCb, cb);
  req.end();
  return req;
}

module.exports = {
  Agent,
  globalAgent,
  Server,
  createServer,
  request,
  get,
};
