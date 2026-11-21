'use strict';

const { EventEmitter } = require('events');
const { Duplex } = require('stream');
const { Buffer } = require('buffer');
const net = require('net');
const tlsBinding = internalBinding('tls');

class TLSSocket extends Duplex {
  constructor(socket, options = {}) {
    super(options);
    this._socket = socket || null;
    this._isServer = !!options.isServer;
    this._servername = options.servername || options.host || '';
    this._rejectUnauthorized = options.rejectUnauthorized !== false;
    this._handshaked = false;
    this._pendingWrites = [];
    this.authorized = false;
    this.encrypted = true;
    this._sslId = null;
    this._ctxId = options._ctxId || null;
    this._ownsCtx = false;

    if (!this._ctxId) {
      this._ctxId = tlsBinding.createContext(
        this._isServer,
        options.cert ? String(options.cert) : '',
        options.key ? String(options.key) : '',
        options.ca ? String(options.ca) : '',
        this._rejectUnauthorized
      );
      this._ownsCtx = true;
    }

    this._sslId = tlsBinding.createSession(this._ctxId, this._isServer, this._servername);

    if (this._socket) {
      this._attachSocket(this._socket);
    }
  }

  _attachSocket(sock) {
    this._socket = sock;
    sock.on('data', (chunk) => {
      if (this._sslId === null) return;
      tlsBinding.feedEncrypted(this._sslId, chunk);
      this._cycle();
    });
    sock.on('end', () => {
      if (this._sslId !== null && this._handshaked) {
        this._cycle();
      }
      if (!this.readableEnded) this.push(null);
    });
    sock.on('error', (err) => this.destroy(err));
    sock.on('close', () => {
      this._cleanup();
      if (!this.destroyed) this.destroy();
    });
    if (!this._isServer) {
      if (sock.connecting) {
        sock.once('connect', () => this._cycle());
      } else {
        process.nextTick(() => this._cycle());
      }
    }
  }

  _drainOutgoing() {
    if (this._sslId === null || !this._socket || this._socket.destroyed) return;
    const out = tlsBinding.drainOutgoing(this._sslId);
    if (out && out.length > 0) {
      this._socket.write(Buffer.from(out));
    }
  }

  _cycle() {
    if (this._sslId === null) return;
    if (!this._handshaked) {
      const res = tlsBinding.handshake(this._sslId);
      this._drainOutgoing();
      if (!res) return;
      if (res.error) {
        this.destroy(new Error(res.error));
        return;
      }
      if (res.done) {
        this._handshaked = true;
        const info = tlsBinding.getInfo(this._sslId);
        if (info) {
          this.authorized = this._rejectUnauthorized ? !!info.authorized : true;
          this._tlsInfo = info;
        }
        this._flushPendingWrites();
        this.emit('secure');
        this.emit('secureConnect');
        if (this._onHandshakeDone) {
          const cb = this._onHandshakeDone;
          this._onHandshakeDone = null;
          cb();
        }
        // Any application data piggybacked in the same flight:
        this._readFromSsl();
      }
      return;
    }
    this._readFromSsl();
  }

  _readFromSsl() {
    if (this._sslId === null || !this._handshaked) return;
    const res = tlsBinding.readDecrypted(this._sslId);
    this._drainOutgoing();
    if (!res) return;
    if (res.data && res.data.length > 0) {
      this.push(Buffer.from(res.data));
    }
    if (res.eof) {
      this.push(null);
    } else if (res.error) {
      this.destroy(new Error(res.error));
    }
  }

  _flushPendingWrites() {
    while (this._pendingWrites.length > 0 && this._handshaked && this._sslId !== null) {
      const { buf, cb } = this._pendingWrites.shift();
      this._doSslWrite(buf, cb);
    }
  }

  _doSslWrite(buf, cb) {
    const res = tlsBinding.writePlaintext(this._sslId, buf);
    this._drainOutgoing();
    if (!res || res.error) {
      cb(new Error(res ? res.error : 'TLS write failed'));
    } else {
      cb();
    }
  }

  _read() {}

  _write(chunk, encoding, cb) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk);
    if (!this._handshaked) {
      this._pendingWrites.push({ buf, cb });
      return;
    }
    this._doSslWrite(buf, cb);
  }

  _final(cb) {
    if (this._sslId !== null) {
      tlsBinding.shutdown(this._sslId);
      this._drainOutgoing();
    }
    if (this._socket && !this._socket.destroyed) {
      this._socket.end(cb);
    } else {
      cb();
    }
  }

  _destroy(err, cb) {
    this._cleanup();
    if (this._socket && !this._socket.destroyed) {
      this._socket.destroy();
    }
    cb(err);
  }

  _cleanup() {
    if (this._sslId !== null) {
      tlsBinding.destroySession(this._sslId);
      this._sslId = null;
    }
    if (this._ownsCtx && this._ctxId !== null) {
      tlsBinding.destroyContext(this._ctxId);
      this._ctxId = null;
    }
  }

  getCipher() {
    if (!this._tlsInfo) return null;
    return { name: this._tlsInfo.cipher, version: this._tlsInfo.protocol };
  }

  getProtocol() {
    return this._tlsInfo ? this._tlsInfo.protocol : null;
  }

  setTimeout(ms, cb) {
    if (this._socket) this._socket.setTimeout(ms, cb);
    return this;
  }
  ref() { if (this._socket) this._socket.ref(); return this; }
  unref() { if (this._socket) this._socket.unref(); return this; }
}

class Server extends EventEmitter {
  constructor(options = {}, secureConnectionListener) {
    super();
    if (typeof options === 'function') {
      secureConnectionListener = options;
      options = {};
    }
    this._options = options || {};
    if (secureConnectionListener) {
      this.on('secureConnection', secureConnectionListener);
    }
    this._ctxId = tlsBinding.createContext(
      true,
      this._options.cert ? String(this._options.cert) : '',
      this._options.key ? String(this._options.key) : '',
      this._options.ca ? String(this._options.ca) : '',
      false
    );
    this._netServer = net.createServer((rawSocket) => {
      const tlsSock = new TLSSocket(rawSocket, {
        isServer: true,
        _ctxId: this._ctxId,
        rejectUnauthorized: false,
      });
      tlsSock._onHandshakeDone = () => {
        this.emit('secureConnection', tlsSock);
      };
      tlsSock.on('error', (err) => {
        this.emit('tlsClientError', err, tlsSock);
      });
    });
    this._netServer.on('listening', () => this.emit('listening'));
    this._netServer.on('error', (e) => this.emit('error', e));
    this._netServer.on('close', () => {
      if (this._ctxId !== null) {
        tlsBinding.destroyContext(this._ctxId);
        this._ctxId = null;
      }
      this.emit('close');
    });
  }

  listen(...args) { this._netServer.listen(...args); return this; }
  address() { return this._netServer.address(); }
  close(cb) { this._netServer.close(cb); return this; }
  ref() { this._netServer.ref(); return this; }
  unref() { this._netServer.unref(); return this; }
}

function createServer(options, secureConnectionListener) {
  return new Server(options, secureConnectionListener);
}

function connect(...args) {
  let options = {};
  let cb;
  if (typeof args[args.length - 1] === 'function') cb = args.pop();
  if (typeof args[0] === 'number') {
    options.port = args[0];
    if (typeof args[1] === 'string') options.host = args[1];
  } else if (args[0] && typeof args[0] === 'object') {
    options = Object.assign({}, args[0]);
  }
  const host = options.host || '127.0.0.1';
  const port = options.port;
  const rawSocket = options.socket || net.connect(port, host);
  const tlsSock = new TLSSocket(rawSocket, {
    isServer: false,
    servername: options.servername || (net.isIP(host) ? '' : host),
    ca: options.ca,
    cert: options.cert,
    key: options.key,
    rejectUnauthorized: options.rejectUnauthorized,
  });
  if (cb) tlsSock.once('secureConnect', cb);
  return tlsSock;
}

module.exports = {
  TLSSocket,
  Server,
  createServer,
  connect,
  createSecureContext: (opts = {}) => tlsBinding.createContext(
    false,
    opts.cert ? String(opts.cert) : '',
    opts.key ? String(opts.key) : '',
    opts.ca ? String(opts.ca) : '',
    opts.rejectUnauthorized !== false
  ),
};
