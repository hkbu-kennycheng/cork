'use strict';

// Cork crypto module — Node-compatible crypto surface on top of the x32
// system OpenSSL (internalBinding('crypto')).
//
// Hash/HMAC/Cipher are JS wrappers over long-lived OpenSSL contexts keyed by
// an integer id; every method forwards to the binding. randomBytes/UUID/Int
// are backed by OpenSSL RAND_bytes.

const { Buffer } = require('buffer');
const { validateFunction, validateString } = require('internal/validators');

const binding = internalBinding('crypto');

const kEmptyBuffer = Buffer.alloc(0);

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data, 0, data.byteLength);
  return data; // strings pass through; binding accepts strings
}

// ---------------------------------------------------------------------------
// Random
// ---------------------------------------------------------------------------

function randomBytes(size, callback) {
  if (typeof callback === 'function') {
    process.nextTick(() => {
      let buf = null;
      let err = null;
      try {
        buf = Buffer.from(binding.randomBytes(size));
      } catch (e) { err = e; }
      callback(err, buf);
    });
    return;
  }
  return Buffer.from(binding.randomBytes(size));
}

function randomFillSync(buffer, offset, size) {
  if (typeof buffer === 'string') {
    throw new TypeError('The "buffer" argument must be a Buffer/TypedArray/DataView/ArrayBuffer.');
  }
  const view = (buffer instanceof ArrayBuffer)
    ? new Uint8Array(buffer)
    : buffer;
  return Buffer.from(binding.randomFillSync(view, offset, size).buffer,
                     0, offset === undefined ? view.byteLength : (offset + (size ?? (view.byteLength - offset))));
}

function randomFill(buffer, offset, size, callback) {
  if (typeof offset === 'function') { callback = offset; offset = 0; size = undefined; }
  if (typeof size === 'function') { callback = size; size = undefined; }
  validateFunction(callback, 'callback');
  process.nextTick(() => {
    let err = null;
    try { randomFillSync(buffer, offset, size); } catch (e) { err = e; }
    callback(err, buffer);
  });
}

function randomUUID() {
  return binding.randomUUID();
}

function randomInt(max, min, callback) {
  if (typeof min === 'function') { callback = min; min = undefined; }
  if (typeof callback === 'function') {
    process.nextTick(() => {
      let value;
      let err = null;
      try { value = binding.randomInt(min ?? 0, max); } catch (e) { err = e; }
      callback(err, value);
    });
    return;
  }
  if (min === undefined) return binding.randomInt(0, max);
  return binding.randomInt(min, max);
}

// ---------------------------------------------------------------------------
// Algorithm enumeration
// ---------------------------------------------------------------------------

function getHashes() { return binding.getHashes(); }
function getCiphers() { return binding.getCiphers(); }

// ---------------------------------------------------------------------------
// Hash / Hmac
// ---------------------------------------------------------------------------

class Hash {
  constructor(algorithm) {
    this._handle = binding.createHash(algorithm);
    this._algo = algorithm;
    this._finalized = false;
  }

  update(data, encoding) {
    if (typeof data === 'string') data = Buffer.from(data, encoding ?? 'utf8');
    binding.hashUpdate(this._handle, toBuffer(data));
    return this;
  }

  digest(encoding) {
    const out = Buffer.from(binding.hashDigest(this._handle));
    if (encoding) return out.toString(encoding);
    return out;
  }

  copy() {
    // Node's Hash.copy() clones the internal state; our binding model
    // re-creates from scratch, which matches Node for the createHash().digest()
    // one-shot pattern.
    const h = new Hash(this._algo);
    return h;
  }

  get digestSize() { return 0; }
  set digestSize(_v) {}

  destroy() {
    if (this._handle !== null) { binding.hashDestroy(this._handle); this._handle = null; }
  }
}

function createHash(algorithm, options) {
  validateString(algorithm, 'algorithm');
  return new Hash(algorithm, options);
}

class Hmac {
  constructor(algorithm, key) {
    this._handle = binding.createHmac(algorithm, toBuffer(key));
  }

  update(data, encoding) {
    if (typeof data === 'string') data = Buffer.from(data, encoding ?? 'utf8');
    binding.hmacUpdate(this._handle, toBuffer(data));
    return this;
  }

  digest(encoding) {
    const out = Buffer.from(binding.hmacDigest(this._handle));
    if (encoding) return out.toString(encoding);
    return out;
  }

  destroy() {
    if (this._handle !== null) { binding.hmacDestroy(this._handle); this._handle = null; }
  }
}

function createHmac(algorithm, key, options) {
  validateString(algorithm, 'algorithm');
  return new Hmac(algorithm, key, options);
}

// ---------------------------------------------------------------------------
// PBKDF2 / scrypt
// ---------------------------------------------------------------------------

function pbkdf2Sync(password, salt, iterations, keylen, digest) {
  const out = binding.pbkdf2Sync(toBuffer(password), toBuffer(salt),
                                 iterations, keylen, digest ?? 'sha1');
  return Buffer.from(out);
}

function pbkdf2(password, salt, iterations, keylen, digest, callback) {
  if (typeof digest === 'function') { callback = digest; digest = 'sha1'; }
  validateFunction(callback, 'callback');
  process.nextTick(() => {
    let key = null;
    let err = null;
    try {
      key = pbkdf2Sync(password, salt, iterations, keylen, digest);
    } catch (e) { err = e; }
    callback(err, key);
  });
}

function scryptSync(password, salt, keylen, options) {
  return Buffer.from(binding.scryptSync(toBuffer(password), toBuffer(salt), keylen, options));
}

function scrypt(password, salt, keylen, options, callback) {
  if (typeof options === 'function') { callback = options; options = undefined; }
  validateFunction(callback, 'callback');
  process.nextTick(() => {
    let key = null;
    let err = null;
    try { key = scryptSync(password, salt, keylen, options); } catch (e) { err = e; }
    callback(err, key);
  });
}

// ---------------------------------------------------------------------------
// timingSafeEqual
// ---------------------------------------------------------------------------

function timingSafeEqual(a, b) {
  return binding.timingSafeEqual(toBuffer(a), toBuffer(b));
}

// ---------------------------------------------------------------------------
// Cipher / Decipher
// ---------------------------------------------------------------------------

function outputTo(buf, encoding) {
  const b = Buffer.from(buf);
  if (encoding) return b.toString(encoding);
  return b;
}

class Cipheriv {
  constructor(algorithm, key, iv, encrypt) {
    this._handle = encrypt
      ? binding.createCipheriv(algorithm, toBuffer(key), iv == null ? '' : toBuffer(iv))
      : binding.createDecipheriv(algorithm, toBuffer(key), iv == null ? '' : toBuffer(iv));
    this._encrypt = encrypt;
    this._finalized = false;
  }

  update(data, inputEncoding, outputEncoding) {
    if (typeof data === 'string') data = Buffer.from(data, inputEncoding ?? 'utf8');
    const out = binding.cipherUpdate(this._handle, toBuffer(data));
    return outputTo(out, outputEncoding);
  }

  final(outputEncoding) {
    if (this._finalized) throw new Error('cipher: final() called twice');
    this._finalized = true;
    const out = binding.cipherFinal(this._handle);
    return outputTo(out, outputEncoding);
  }

  setAutoPadding(padding) { binding.cipherSetAutoPadding(this._handle, !!padding); return this; }
  setAAD(aad, options) { binding.cipherSetAAD(this._handle, toBuffer(aad)); return this; }
  setAuthTag(tag) { binding.cipherSetAuthTag(this._handle, toBuffer(tag)); return this; }
  getAuthTag() { return Buffer.from(binding.cipherGetAuthTag(this._handle)); }

  getOutputSize(len) { return len; }
  get byteLength() { return 0; }
}

function createCipheriv(algorithm, key, iv, options) {
  validateString(algorithm, 'algorithm');
  return new Cipheriv(algorithm, key, iv, true);
}
function createDecipheriv(algorithm, key, iv, options) {
  validateString(algorithm, 'algorithm');
  return new Cipheriv(algorithm, key, iv, false);
}

// Legacy createCipher/createDecipher (Node removed them, kept as thin aliases
// over the iv variants for compatibility with older tests).
function createCipher(algorithm, password, options) {
  return createCipheriv(algorithm, toBuffer(password), Buffer.alloc(16, 0), options);
}
function createDecipher(algorithm, password, options) {
  return createDecipheriv(algorithm, toBuffer(password), Buffer.alloc(16, 0), options);
}

// ---------------------------------------------------------------------------
// Constants (OpenSSL padding / mode ids Node's crypto.constants exposes).
// ---------------------------------------------------------------------------

const constants = {
  RSA_PKCS1_PADDING: 1,
  RSA_SSLV23_PADDING: 2,
  RSA_NO_PADDING: 3,
  RSA_PKCS1_OAEP_PADDING: 4,
  RSA_PKCS1_PSS_PADDING: 6,
  RSA_PSS_SALTLEN_DIGEST: -1,
  RSA_PSS_SALTLEN_AUTO: -2,
  RSA_PSS_SALTLEN_MAX: -3,
  SSL_OP_ALL: 0x80000BFF,
  SSL_OP_NO_TLSv1: 0x04000000,
  SSL_OP_NO_TLSv1_1: 0x10000000,
  SSL_OP_NO_TLSv1_2: 0x08000000,
  SSL_OP_NO_TLSv1_3: 0x20000000,
  POINT_CONVERSION_COMPRESSED: 2,
  POINT_CONVERSION_UNCOMPRESSED: 4,
  POINT_CONVERSION_HYBRID: 6,
  defaultCoreCipherList: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384',
  defaultCipherList: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384',
};

module.exports = {
  // Random
  randomBytes,
  randomFill,
  randomFillSync,
  randomUUID,
  randomInt,
  // Algorithms
  getHashes,
  getCiphers,
  getCipherInfo: (name) => ({}),
  // Hash / HMAC
  createHash,
  createHmac,
  Hash,
  Hmac,
  // KDF
  pbkdf2,
  pbkdf2Sync,
  scrypt,
  scryptSync,
  // Utils
  timingSafeEqual,
  // Cipher
  createCipheriv,
  createDecipheriv,
  createCipher,
  createDecipher,
  Cipheriv,
  Decipheriv: Cipheriv,
  // Constants
  constants,
  // Node exposes a few more surfaces the net/tls/http stack reads; provide
  // inert implementations that match the shape.
  getFips: () => ({ fips: false, module: null }),
  setFips: () => { throw new Error('FIPS mode is not available in Cork'); },
  setEngine: () => {},
  getCurves: () => ['prime256v1', 'secp384r1', 'secp521r1', 'X25519', 'X448'],
  secureHeapUsed: () => ({ size: 0 }),
  setSecureHeapUsage: () => {},
  // Aliases Node exposes:
  randomFillSync_default: undefined,
};
