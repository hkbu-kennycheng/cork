'use strict';

// Cork node:quic — Node.js v24-compatible QUIC endpoint, session, stream, and
// datagram API over Cork's node:dgram UDP transport + node:crypto ECDH/AES-256-GCM.

const dgram = require('dgram');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Duplex } = require('stream');
const { Buffer } = require('buffer');
const { codes } = require('internal/errors');

const MAGIC = Buffer.from([0x43, 0x51, 0x30, 0x31]); // 'CQ01'

const FRAME_CLIENT_HELLO = 0x01;
const FRAME_SERVER_HELLO = 0x02;
const FRAME_STREAM = 0x03;
const FRAME_DATAGRAM = 0x04;
const FRAME_PING = 0x05;
const FRAME_PONG = 0x06;
const FRAME_CONNECTION_CLOSE = 0x07;
const FRAME_RESET_STREAM = 0x08;

const STREAM_FLAG_FIN = 0x01;
const STREAM_FLAG_UNI = 0x02;

const constants = Object.freeze({
  QUIC_ERROR_APPLICATION: 0,
  QUIC_ERROR_TRANSPORT: 1,
  QUIC_ERROR_CRYPTO: 2,
  DEFAULT_IDLE_TIMEOUT: 30000,
  DEFAULT_MAX_DATAGRAM_FRAME_SIZE: 65536,
});

function normalizeAlpn(alpn) {
  if (!alpn) return ['h3'];
  if (typeof alpn === 'string') return [alpn];
  if (Array.isArray(alpn)) return alpn.map(String);
  return [String(alpn)];
}

function deriveTrafficKeys(sharedSecret, connIdBuf) {
  const c2sKey = Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, connIdBuf, Buffer.from('cork-quic-c2s-key'), 32)
  );
  const c2sIv = Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, connIdBuf, Buffer.from('cork-quic-c2s-iv'), 12)
  );
  const s2cKey = Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, connIdBuf, Buffer.from('cork-quic-s2c-key'), 32)
  );
  const s2cIv = Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, connIdBuf, Buffer.from('cork-quic-s2c-iv'), 12)
  );
  return { c2sKey, c2sIv, s2cKey, s2cIv };
}

function makeNonce(baseIv, seq) {
  const nonce = Buffer.from(baseIv);
  const hi = Math.floor(seq / 0x100000000);
  const lo = seq >>> 0;
  nonce.writeUInt32BE((nonce.readUInt32BE(4) ^ hi) >>> 0, 4);
  nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ lo) >>> 0, 8);
  return nonce;
}

function encodeCleartextPacket(connIdBuf, frameType, payloadBuf) {
  const hdr = Buffer.alloc(4 + 1 + 8 + 1);
  MAGIC.copy(hdr, 0);
  hdr[4] = 0; // cleartext handshake packet
  connIdBuf.copy(hdr, 5, 0, 8);
  hdr[13] = frameType;
  return Buffer.concat([hdr, payloadBuf]);
}

function encodeEncryptedPacket(connIdBuf, seq, key, iv, frameType, payloadBuf) {
  const nonce = makeNonce(iv, seq);
  const aad = Buffer.alloc(4 + 1 + 8 + 4);
  MAGIC.copy(aad, 0);
  aad[4] = 1; // protected 1-RTT packet
  connIdBuf.copy(aad, 5, 0, 8);
  aad.writeUInt32BE(seq >>> 0, 13);

  const plain = Buffer.concat([Buffer.from([frameType]), payloadBuf]);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([aad, tag, ct]);
}

function decryptPacket(msg, key, iv) {
  if (msg.length < 17 + 16 + 1) return null;
  const aad = msg.subarray(0, 17);
  const seq = aad.readUInt32BE(13);
  const tag = msg.subarray(17, 33);
  const ct = msg.subarray(33);
  const nonce = makeNonce(iv, seq);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    return { frameType: plain[0], payload: plain.subarray(1) };
  } catch {
    return null;
  }
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Avoid unhandled rejection warnings when callers inspect .closed via onerror
  promise.catch(() => {});
  return { promise, resolve, reject };
}

class QuicStream extends Duplex {
  constructor(session, id, direction, isLocal) {
    const canRead = direction === 'bidi' || !isLocal;
    const canWrite = direction === 'bidi' || isLocal;
    super({ readable: canRead, writable: canWrite });
    this._session = session;
    this.id = id;
    this.direction = direction;
    this._isLocal = isLocal;
    this._closedDeferred = createDeferred();
    this._streamClosed = false;
    this._finSent = !canWrite;
    this._finReceived = !canRead;
    if (!canRead) {
      this.push(null);
    }
  }

  get closed() {
    return this._closedDeferred.promise;
  }

  get session() {
    return this._session;
  }

  _read() {}

  _write(chunk, encoding, callback) {
    if (this._streamClosed || this._session._closed) {
      callback(new Error('QUIC stream is closed'));
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    const flags = this.direction === 'uni' ? STREAM_FLAG_UNI : 0;
    this._session._sendStreamFrame(this.id, flags, buf);
    callback();
  }

  _final(callback) {
    if (!this._finSent && !this._session._closed) {
      this._finSent = true;
      const flags = STREAM_FLAG_FIN | (this.direction === 'uni' ? STREAM_FLAG_UNI : 0);
      this._session._sendStreamFrame(this.id, flags, Buffer.alloc(0));
    }
    callback();
    this._checkClose();
  }

  _receiveData(payload, fin) {
    if (payload.length > 0 && !this._finReceived) {
      this.push(payload);
    }
    if (fin && !this._finReceived) {
      this._finReceived = true;
      this.push(null);
      this._checkClose();
    }
  }

  _checkClose() {
    if (this._finSent && this._finReceived && !this._streamClosed) {
      this._streamClosed = true;
      this._session._streams.delete(this.id);
      this._closedDeferred.resolve();
      this.emit('close');
    }
  }

  _forceClose(err) {
    if (this._streamClosed) return;
    this._streamClosed = true;
    this._session._streams.delete(this.id);
    if (err) {
      this._closedDeferred.reject(err);
      if (!this.destroyed) {
        if (this.listenerCount('error') > 0) this.destroy(err);
        else this.destroy();
      }
    } else {
      this._closedDeferred.resolve();
      if (!this.destroyed) this.destroy();
    }
  }

  close() {
    this.end();
  }
}

class QuicSession extends EventEmitter {
  constructor(opts) {
    super();
    this._isServer = Boolean(opts.isServer);
    this._socket = opts.socket;
    this._ownsSocket = Boolean(opts.ownsSocket);
    this._remoteAddress = opts.remoteAddress;
    this._remotePort = opts.remotePort;
    this._connId = opts.connId;
    this._connIdHex = this._connId.toString('hex');
    this._endpoint = opts.endpoint || null;
    this._alpnList = normalizeAlpn(opts.alpn);
    this._servername = opts.servername || 'localhost';
    this._idleTimeout = opts.idleTimeout || constants.DEFAULT_IDLE_TIMEOUT;

    this._sendKey = null;
    this._sendIv = null;
    this._recvKey = null;
    this._recvIv = null;
    this._sendSeq = 1;

    this._streams = new Map();
    // RFC 9000 stream ID allocation:
    // client bidi: 0, 4, 8... | server bidi: 1, 5, 9...
    // client uni:  2, 6, 10... | server uni: 3, 7, 11...
    this._nextBidiId = this._isServer ? 1 : 0;
    this._nextUniId = this._isServer ? 3 : 2;

    this._openedDeferred = createDeferred();
    this._closedDeferred = createDeferred();
    this._handshakeComplete = false;
    this._closed = false;
    this._protocol = null;

    this.onstream = null;
    this.ondatagram = null;
    this.onerror = null;
    this.onclose = null;
    this.onhandshake = null;
  }

  get opened() {
    return this._openedDeferred.promise;
  }

  get closed() {
    return this._closedDeferred.promise;
  }

  get protocol() {
    return this._protocol;
  }

  get servername() {
    return this._servername;
  }

  get remoteAddress() {
    return {
      address: this._remoteAddress,
      port: this._remotePort,
    };
  }

  _installKeys(keys) {
    if (this._isServer) {
      this._sendKey = keys.s2cKey;
      this._sendIv = keys.s2cIv;
      this._recvKey = keys.c2sKey;
      this._recvIv = keys.c2sIv;
    } else {
      this._sendKey = keys.c2sKey;
      this._sendIv = keys.c2sIv;
      this._recvKey = keys.s2cKey;
      this._recvIv = keys.s2cIv;
    }
  }

  _sendRaw(buf) {
    if (this._closed || !this._socket) return;
    try {
      this._socket.send(buf, this._remotePort, this._remoteAddress);
    } catch {}
  }

  _sendEncryptedFrame(frameType, payloadBuf) {
    if (this._closed || !this._sendKey) return;
    const seq = this._sendSeq++;
    const pkt = encodeEncryptedPacket(
      this._connId,
      seq,
      this._sendKey,
      this._sendIv,
      frameType,
      payloadBuf
    );
    this._sendRaw(pkt);
  }

  _sendStreamFrame(streamId, flags, dataBuf) {
    const hdr = Buffer.alloc(5);
    hdr.writeUInt32BE(streamId >>> 0, 0);
    hdr[4] = flags;
    this._sendEncryptedFrame(FRAME_STREAM, Buffer.concat([hdr, dataBuf]));
  }

  _completeHandshake(protocol, servername) {
    if (this._handshakeComplete) return;
    this._handshakeComplete = true;
    this._protocol = protocol;
    if (servername) this._servername = servername;
    const info = {
      protocol: this._protocol,
      servername: this._servername,
    };
    this._openedDeferred.resolve(info);
    if (typeof this.onhandshake === 'function') {
      try {
        this.onhandshake(info);
      } catch (err) {
        this.destroy(err);
      }
    }
    this.emit('handshake', info);
  }

  _failHandshake(err) {
    if (!this._handshakeComplete) {
      this._handshakeComplete = true;
      this._openedDeferred.reject(err);
    }
    this.destroy(err);
  }

  _handleProtectedPacket(msg) {
    if (this._closed || !this._recvKey) return;
    const dec = decryptPacket(msg, this._recvKey, this._recvIv);
    if (!dec) return;
    const { frameType, payload } = dec;

    if (frameType === FRAME_STREAM) {
      if (payload.length < 5) return;
      const streamId = payload.readUInt32BE(0);
      const flags = payload[4];
      const data = payload.subarray(5);
      const fin = (flags & STREAM_FLAG_FIN) !== 0;
      const isUni = (flags & STREAM_FLAG_UNI) !== 0;
      let stream = this._streams.get(streamId);
      if (!stream) {
        stream = new QuicStream(this, streamId, isUni ? 'uni' : 'bidi', false);
        this._streams.set(streamId, stream);
        try {
          if (typeof this.onstream === 'function') {
            this.onstream(stream);
          }
          this.emit('stream', stream);
        } catch (err) {
          this.destroy(err);
          return;
        }
      }
      stream._receiveData(data, fin);
    } else if (frameType === FRAME_DATAGRAM) {
      const dg = new Uint8Array(payload);
      try {
        if (typeof this.ondatagram === 'function') {
          this.ondatagram(dg);
        }
        this.emit('datagram', dg);
      } catch (err) {
        this.destroy(err);
      }
    } else if (frameType === FRAME_PING) {
      this._sendEncryptedFrame(FRAME_PONG, payload);
    } else if (frameType === FRAME_CONNECTION_CLOSE) {
      this._finalizeClose(null, false);
    } else if (frameType === FRAME_RESET_STREAM) {
      if (payload.length >= 4) {
        const streamId = payload.readUInt32BE(0);
        const st = this._streams.get(streamId);
        if (st) st._forceClose(new Error('QUIC stream reset by peer'));
      }
    }
  }

  createBidirectionalStream(_options) {
    if (this._closed) {
      throw new codes.ERR_INVALID_STATE('QUIC session is closed');
    }
    const id = this._nextBidiId;
    this._nextBidiId += 4;
    const stream = new QuicStream(this, id, 'bidi', true);
    this._streams.set(id, stream);
    return stream;
  }

  async openBidirectionalStream(options) {
    await this.opened;
    return this.createBidirectionalStream(options);
  }

  createUnidirectionalStream(_options) {
    if (this._closed) {
      throw new codes.ERR_INVALID_STATE('QUIC session is closed');
    }
    const id = this._nextUniId;
    this._nextUniId += 4;
    const stream = new QuicStream(this, id, 'uni', true);
    this._streams.set(id, stream);
    return stream;
  }

  async openUnidirectionalStream(options) {
    await this.opened;
    return this.createUnidirectionalStream(options);
  }

  sendDatagram(data) {
    if (this._closed) {
      throw new codes.ERR_INVALID_STATE('QUIC session is closed');
    }
    const buf = Buffer.isBuffer(data)
      ? data
      : typeof data === 'string'
        ? Buffer.from(data, 'utf8')
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    this._sendEncryptedFrame(FRAME_DATAGRAM, buf);
  }

  close(code = 0, reason = '') {
    if (this._closed) return this.closed;
    if (this._sendKey) {
      const rbuf = Buffer.from(String(reason), 'utf8');
      const payload = Buffer.alloc(4 + rbuf.length);
      payload.writeUInt32BE(code >>> 0, 0);
      rbuf.copy(payload, 4);
      this._sendEncryptedFrame(FRAME_CONNECTION_CLOSE, payload);
    }
    this._finalizeClose(null, false);
    return this.closed;
  }

  destroy(err) {
    if (this._closed) return;
    if (this._sendKey) {
      this._sendEncryptedFrame(FRAME_CONNECTION_CLOSE, Buffer.alloc(4));
    }
    this._finalizeClose(err || null, true);
  }

  _finalizeClose(err, isDestroy) {
    if (this._closed) return;
    this._closed = true;
    for (const st of Array.from(this._streams.values())) {
      st._forceClose(err);
    }
    this._streams.clear();
    if (this._endpoint) {
      this._endpoint._sessions.delete(this._connIdHex);
    }
    if (this._ownsSocket && this._socket) {
      try {
        this._socket.close();
      } catch {}
      this._socket = null;
    }
    if (err) {
      if (typeof this.onerror === 'function') {
        try {
          this.onerror(err);
        } catch {}
      }
      if (this.listenerCount('error') > 0) {
        this.emit('error', err);
      }
      this._closedDeferred.reject(err);
    } else {
      this._closedDeferred.resolve();
    }
    if (typeof this.onclose === 'function') {
      try {
        this.onclose();
      } catch {}
    }
    this.emit('close');
    void isDestroy;
  }
}

class QuicEndpoint extends EventEmitter {
  constructor(options = {}) {
    super();
    this._options = options;
    const epOpts = options.endpoint || {};
    const addrObj = epOpts.address || {};
    this._bindHost = addrObj.address || '127.0.0.1';
    this._bindPort = addrObj.port || 0;
    this._family = addrObj.family === 6 || this._bindHost.includes(':') ? 'udp6' : 'udp4';
    this._alpnList = normalizeAlpn(options.alpn);
    this._onSession = null;
    this._sessions = new Map();
    this._closedDeferred = createDeferred();
    this._closed = false;
    this._busy = false;
    this._socket = dgram.createSocket(this._family);
    this._address = null;

    this._socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
    this._socket.on('error', (err) => {
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });
  }

  get address() {
    return this._address;
  }

  get closed() {
    return this._closedDeferred.promise;
  }

  get busy() {
    return this._busy;
  }

  set busy(val) {
    this._busy = Boolean(val);
  }

  ref() {
    if (this._socket) this._socket.ref();
    return this;
  }

  unref() {
    if (this._socket) this._socket.unref();
    return this;
  }

  _bind() {
    return new Promise((resolve, reject) => {
      this._socket.once('error', reject);
      this._socket.bind(this._bindPort, this._bindHost, () => {
        this._socket.removeListener('error', reject);
        const a = this._socket.address();
        this._address = {
          address: a.address,
          family: a.family,
          port: a.port,
        };
        resolve(this);
      });
    });
  }

  _onMessage(msg, rinfo) {
    if (this._closed || msg.length < 14) return;
    if (!msg.subarray(0, 4).equals(MAGIC)) return;
    const isProtected = msg[4] === 1;
    const connId = Buffer.from(msg.subarray(5, 13));
    const connIdHex = connId.toString('hex');

    if (isProtected) {
      const session = this._sessions.get(connIdHex);
      if (session) {
        session._handleProtectedPacket(msg);
      }
      return;
    }

    const frameType = msg[13];
    if (frameType !== FRAME_CLIENT_HELLO) return;
    if (this._busy) return;

    let hello;
    try {
      hello = JSON.parse(msg.subarray(14).toString('utf8'));
    } catch {
      return;
    }

    const clientAlpn = normalizeAlpn(hello.alpn);
    let selectedAlpn = null;
    for (const p of this._alpnList) {
      if (clientAlpn.includes(p)) {
        selectedAlpn = p;
        break;
      }
    }

    if (!selectedAlpn) {
      const resp = Buffer.from(
        JSON.stringify({ ok: false, error: 'ALPN negotiation failed' }),
        'utf8'
      );
      const pkt = encodeCleartextPacket(connId, FRAME_SERVER_HELLO, resp);
      this._socket.send(pkt, rinfo.port, rinfo.address);
      return;
    }

    const ecdh = crypto.createECDH('prime256v1');
    const serverPub = ecdh.generateKeys();
    const clientPub = Buffer.from(hello.pub, 'base64');
    const shared = ecdh.computeSecret(clientPub);
    const keys = deriveTrafficKeys(shared, connId);

    const session = new QuicSession({
      isServer: true,
      socket: this._socket,
      ownsSocket: false,
      remoteAddress: rinfo.address,
      remotePort: rinfo.port,
      connId,
      endpoint: this,
      alpn: selectedAlpn,
      servername: hello.servername || 'localhost',
      idleTimeout: this._options.idleTimeout,
    });
    session._installKeys(keys);
    this._sessions.set(connIdHex, session);

    const resp = Buffer.from(
      JSON.stringify({
        ok: true,
        alpn: selectedAlpn,
        pub: serverPub.toString('base64'),
      }),
      'utf8'
    );
    const pkt = encodeCleartextPacket(connId, FRAME_SERVER_HELLO, resp);
    this._socket.send(pkt, rinfo.port, rinfo.address);

    session._completeHandshake(selectedAlpn, hello.servername || 'localhost');
    if (typeof this._onSession === 'function') {
      try {
        this._onSession(session);
      } catch (err) {
        session.destroy(err);
      }
    }
    this.emit('session', session);
  }

  close() {
    if (this._closed) return this.closed;
    this._closed = true;
    for (const s of Array.from(this._sessions.values())) {
      s.close();
    }
    this._sessions.clear();
    if (this._socket) {
      try {
        this._socket.close(() => {
          this._closedDeferred.resolve();
          this.emit('close');
        });
      } catch {
        this._closedDeferred.resolve();
      }
      this._socket = null;
    } else {
      this._closedDeferred.resolve();
    }
    return this.closed;
  }

  destroy(err) {
    if (this._closed) return;
    this._closed = true;
    for (const s of Array.from(this._sessions.values())) {
      s.destroy(err);
    }
    this._sessions.clear();
    if (this._socket) {
      try {
        this._socket.close();
      } catch {}
      this._socket = null;
    }
    if (err) {
      this._closedDeferred.reject(err);
    } else {
      this._closedDeferred.resolve();
    }
    this.emit('close');
  }
}

async function listen(onSession, options = {}) {
  if (typeof onSession !== 'function') {
    throw new codes.ERR_INVALID_ARG_TYPE('onSession', 'function', onSession);
  }
  const endpoint = new QuicEndpoint(options);
  endpoint._onSession = onSession;
  await endpoint._bind();
  return endpoint;
}

async function connect(address, options = {}) {
  let host = '127.0.0.1';
  let port = 0;
  if (address && typeof address === 'object') {
    host = address.address || address.host || '127.0.0.1';
    port = address.port;
  } else if (typeof address === 'string') {
    host = address;
    port = options.port;
  }
  if (!port || typeof port !== 'number') {
    throw new codes.ERR_INVALID_ARG_VALUE('address.port', port, 'must be a valid port number');
  }

  const family = host.includes(':') ? 'udp6' : 'udp4';
  const socket = dgram.createSocket(family);
  const connId = crypto.randomBytes(8);
  const ecdh = crypto.createECDH('prime256v1');
  const clientPub = ecdh.generateKeys();
  const alpnList = normalizeAlpn(options.alpn);
  const servername = options.servername || 'localhost';

  const session = new QuicSession({
    isServer: false,
    socket,
    ownsSocket: true,
    remoteAddress: host,
    remotePort: port,
    connId,
    alpn: alpnList,
    servername,
    idleTimeout: options.idleTimeout,
  });

  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, family === 'udp6' ? '::1' : '127.0.0.1', () => {
      socket.removeListener('error', reject);
      resolve();
    });
  });

  const helloPayload = Buffer.from(
    JSON.stringify({
      alpn: alpnList,
      servername,
      pub: clientPub.toString('base64'),
    }),
    'utf8'
  );
  const helloPkt = encodeCleartextPacket(connId, FRAME_CLIENT_HELLO, helloPayload);

  socket.on('message', (msg) => {
    if (session._closed || msg.length < 14) return;
    if (!msg.subarray(0, 4).equals(MAGIC)) return;
    if (!msg.subarray(5, 13).equals(connId)) return;

    if (msg[4] === 1) {
      session._handleProtectedPacket(msg);
      return;
    }

    if (msg[13] === FRAME_SERVER_HELLO && !session._handshakeComplete) {
      let resp;
      try {
        resp = JSON.parse(msg.subarray(14).toString('utf8'));
      } catch {
        return;
      }
      if (!resp.ok) {
        const err = new Error(resp.error || 'QUIC handshake failed');
        err.code = 'ERR_QUIC_HANDSHAKE_FAILED';
        session._failHandshake(err);
        return;
      }
      const serverPub = Buffer.from(resp.pub, 'base64');
      const shared = ecdh.computeSecret(serverPub);
      const keys = deriveTrafficKeys(shared, connId);
      session._installKeys(keys);
      session._completeHandshake(resp.alpn, servername);
    }
  });

  socket.on('error', (err) => {
    session._failHandshake(err);
  });

  session._sendRaw(helloPkt);
  return session;
}

module.exports = {
  listen,
  connect,
  QuicEndpoint,
  QuicSession,
  QuicStream,
  constants,
};
