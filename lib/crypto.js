'use strict';

// Cork crypto module — Node-compatible crypto surface on top of the x32
// system OpenSSL 3 (internalBinding('crypto')).
//
// Hash/HMAC/Cipher are JS wrappers over long-lived OpenSSL contexts keyed by
// an integer id; every method forwards to the binding. randomBytes/UUID/Int
// are backed by OpenSSL RAND_bytes. KeyObject/sign/verify/keygen/DH/ECDH
// forward to the native key helpers in binding_crypto_key.cpp.

const { Buffer } = require('buffer');
const { Transform } = require('stream');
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
function getMacs() {
  // Minimal MAC enumeration. OpenSSL 3 always provides HMAC (and for some
  // builds CMAC/KMAC); report HMAC plus common variants.
  return ['cmac', 'hmac', 'kmac128', 'kmac256'];
}

// ---------------------------------------------------------------------------
// Hash
// ---------------------------------------------------------------------------

// ES5-callable constructor over the ES6 `Transform` class: `new H(...)` and
// bare `H(...)` both yield a Transform instance with H.prototype in the chain
// (Node's crypto.Hash/Hmac/Cipheriv are plain functions; tests call them
// without `new`). Reflect.construct runs Transform's class constructor with
// the right prototype; returning it overrides `new`'s implicit `this`.
function makeSubclass(name, init) {
  const C = function (...args) {
    const self = Reflect.construct(Transform, [args[args.length - 1] ?? {}], C);
    init(self, ...args);
    return self;
  };
  Object.defineProperty(C, 'name', { value: name, configurable: true });
  C.prototype = Object.create(Transform.prototype);
  C.prototype.constructor = C;
  return C;
}

const Hash = makeSubclass('Hash', function (self, algorithm, options) {
  self._handle = binding.createHash(algorithm);
  self._algo = algorithm;
  self._finalized = false;
});

Hash.prototype._transform = function (chunk, encoding, callback) {
  // Accumulate only; digests never emit readable data before digest().
  this.update(chunk);
  callback();
};

Hash.prototype._flush = function (callback) { callback(); };

Hash.prototype.update = function (data, encoding) {
  if (typeof data === 'string') data = Buffer.from(data, encoding ?? 'utf8');
  binding.hashUpdate(this._handle, toBuffer(data));
  return this;
};

Hash.prototype.digest = function (encoding) {
  const out = Buffer.from(binding.hashDigest(this._handle));
  // Node: digest('buffer') returns a Buffer; any other encoding decodes.
  if (encoding && encoding !== 'buffer') return out.toString(encoding);
  return out;
};

Hash.prototype.copy = function () {
  return new Hash(this._algo);
};

Object.defineProperty(Hash.prototype, 'digestSize', {
  get() { return 0; },
  set(_v) {},
});

Hash.prototype.destroy = function () {
  if (this._handle !== null) { binding.hashDestroy(this._handle); this._handle = null; }
};

function createHash(algorithm, options) {
  validateString(algorithm, 'algorithm');
  return new Hash(algorithm, options);
}

// ---------------------------------------------------------------------------
// Hmac
// ---------------------------------------------------------------------------

const Hmac = makeSubclass('Hmac', function (self, algorithm, key, options) {
  if (typeof algorithm !== 'string') {
    const err = new TypeError(`The "hmac" argument must be of type string. Received ${algorithm === null ? 'null' : typeof algorithm}`);
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  if (!Buffer.isBuffer(key) && !ArrayBuffer.isView(key) && typeof key !== 'string') {
    const err = new TypeError('The "key" argument must be of type string or an instance of Buffer, TypedArray, DataView, or KeyObject. Received ' +
                              (key === null ? 'null' : typeof key));
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  self._handle = binding.createHmac(algorithm, toBuffer(key));
});

Hmac.prototype._transform = function (chunk, encoding, callback) { callback(); };
Hmac.prototype._flush = function (callback) { callback(); };

Hmac.prototype.update = function (data, encoding) {
  if (typeof data === 'string') data = Buffer.from(data, encoding ?? 'utf8');
  binding.hmacUpdate(this._handle, toBuffer(data));
  return this;
};

Hmac.prototype.digest = function (encoding) {
  const out = Buffer.from(binding.hmacDigest(this._handle));
  if (encoding && encoding !== 'buffer') return out.toString(encoding);
  return out;
};

Hmac.prototype.destroy = function () {
  if (this._handle !== null) { binding.hmacDestroy(this._handle); this._handle = null; }
};

function createHmac(algorithm, key, options) {
  if (typeof algorithm !== 'string') {
    const err = new TypeError(`The "hmac" argument must be of type string. Received ${algorithm === null ? 'null' : typeof algorithm}`);
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  return new Hmac(algorithm, key, options);
}

// ---------------------------------------------------------------------------
// Random key generation (generateKeySync for symmetric algorithms)
// ---------------------------------------------------------------------------

const symmetricKeyLengths = {
  aes: { min: 128, max: 256, allowed: [128, 192, 256] },
  des: { min: 64, max: 64, allowed: [64] },
  'des-ede3': { min: 192, max: 192, allowed: [192] },
  'des-ede3-cbc': { min: 192, max: 192, allowed: [192] },
  'chacha20-poly1305': { min: 256, max: 256, allowed: [256] },
  hmac: null, // length flexible
};

function generateKeySync(type, options) {
  validateString(type, 'type');
  const length = options && options.length;
  if (type === 'aes' || type === 'des' || type === 'des-ede3' ||
      type === 'des-ede3-cbc' || type === 'chacha20-poly1305' || type === 'hmac') {
    const spec = symmetricKeyLengths[type];
    if (typeof length !== 'number') {
      const err = new TypeError('options.length is required');
      err.code = 'ERR_MISSING_OPTION';
      throw err;
    }
    if (spec && spec.allowed && !spec.allowed.includes(length)) {
      const err = new RangeError(`options.length must be one of: ${spec.allowed.join(', ')}. Received ${length}`);
      err.code = 'ERR_OUT_OF_RANGE';
      throw err;
    }
    const bytes = Buffer.from(binding.randomBytes(length / 8));
    return createSecretKey(bytes);
  }
  if (type === 'ed25519' || type === 'ed448' || type === 'x25519' || type === 'x448') {
    const pair = binding.generateKeyPairSync(type, {});
    return makeKeyObject(pair.privateKey, 'private', type, null);
  }
  const err = new Error(`Unsupported key type: ${type}`);
  err.code = 'ERR_UNKNOWN_ENCODING';
  throw err;
}

// ---------------------------------------------------------------------------
// PBKDF2 / scrypt / HKDF
// ---------------------------------------------------------------------------

function validatePbkdf2Args(password, salt, iterations, keylen, digest) {
  if (typeof keylen !== 'number') {
    const err = new TypeError('The "keylen" argument must be of type number.');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  if (!Number.isInteger(keylen) && Number.isFinite(keylen)) {
    const err = new RangeError(`The value of "keylen" is out of range. It must be an integer. Received ${keylen}`);
    err.code = 'ERR_OUT_OF_RANGE';
    throw err;
  }
  if (keylen < 0 || keylen > 2147483647) {
    const err = new RangeError(`The value of "keylen" is out of range. It must be >= 0 && <= 2147483647. Received ${keylen}`);
    err.code = 'ERR_OUT_OF_RANGE';
    throw err;
  }
  if (typeof iterations !== 'number') {
    const err = new TypeError('The "iterations" argument must be of type number.');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  if (!Number.isInteger(iterations) || iterations < 0 || iterations > 2147483647) {
    const err = new RangeError(`The value of "iterations" is out of range. Received ${iterations}`);
    err.code = 'ERR_OUT_OF_RANGE';
    throw err;
  }
  if (digest !== undefined && digest !== null) validateString(digest, 'digest');
}

// Normalise pbkdf2 argument forms: the digest is optional (defaults to sha1),
// but Node throws ERR_INVALID_ARG_TYPE when the caller passes 5 positional
// args with digest === undefined, or passes digest === null. Both are caught
// here because our callers always supply the slot explicitly.
function checkPbkdf2Digest(present, digest) {
  if (digest === undefined || digest === null) {
    const err = new TypeError(`The "digest" argument must be of type string. Received ${digest === null ? 'null' : 'undefined'}`);
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
}

function checkPbkdf2Buffer(value, name) {
  if (typeof value === 'string' || Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return;
  const err = new TypeError(`The "${name}" argument must be of type string or an instance of Buffer, TypedArray, or DataView.`);
  err.code = 'ERR_INVALID_ARG_TYPE';
  throw err;
}

function pbkdf2Sync(password, salt, iterations, keylen, digest) {
  // Node: digest defaults to 'sha1' only if omitted entirely (4 args); an
  // explicit undefined/null 5th arg is a type error.
  const digestGiven = arguments.length >= 5;
  if (digestGiven) checkPbkdf2Digest(true, digest);
  else digest = 'sha1';
  checkPbkdf2Buffer(password, 'password');
  checkPbkdf2Buffer(salt, 'salt');
  validatePbkdf2Args(password, salt, iterations, keylen, digest);
  const out = binding.pbkdf2Sync(toBuffer(password), toBuffer(salt),
                                 iterations, keylen, digest);
  return Buffer.from(out);
}

function pbkdf2(password, salt, iterations, keylen, digest, callback) {
  if (typeof digest === 'function') { callback = digest; digest = 'sha1'; }
  validateFunction(callback, 'callback');
  // Node validates immediately (synchronously) before scheduling.
  checkPbkdf2Buffer(password, 'password');
  checkPbkdf2Buffer(salt, 'salt');
  validatePbkdf2Args(password, salt, iterations, keylen, digest);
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

function hkdfSync(digest, ikm, salt, info, keylen) {
  return Buffer.from(binding.hkdfSync(String(digest), toBuffer(ikm),
                                       toBuffer(salt ?? kEmptyBuffer),
                                       toBuffer(info ?? kEmptyBuffer), keylen));
}

function hkdf(digest, ikm, salt, info, keylen, callback) {
  validateFunction(callback, 'callback');
  process.nextTick(() => {
    let key = null;
    let err = null;
    try { key = hkdfSync(digest, ikm, salt, info, keylen); } catch (e) { err = e; }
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
// KeyObject
// ---------------------------------------------------------------------------

const kHandle = Symbol('kHandle');
const kKeyType = Symbol('kKeyType');
const kAsymKeyDetails = Symbol('kAsymKeyDetails');

function KeyObject(type) {
  if (type !== 'secret' && type !== 'public' && type !== 'private') {
    const err = new TypeError(`The argument 'type' is invalid. Received '${type}'`);
    err.code = 'ERR_INVALID_ARG_VALUE';
    throw err;
  }
  this[kKeyType] = type;
  this[kHandle] = null;
}

function makeKeyObject(id, type, asymType, details) {
  const k = new KeyObject(type);
  k[kHandle] = id;
  k[kAsymKeyDetails] = details ?? null;
  k._asymType = asymType;
  return k;
}

function keyInfoOf(k) {
  if (!(k instanceof KeyObject) || k[kHandle] == null) return null;
  return binding.keyInfo(k[kHandle]);
}

Object.defineProperty(KeyObject.prototype, 'type', {
  get() {
    const info = keyInfoOf(this);
    return info ? info.type : undefined;
  },
});

Object.defineProperty(KeyObject.prototype, 'asymType', {
  get() {
    const info = keyInfoOf(this);
    return info && info.type !== 'secret' ? info.asymType : null;
  },
});

Object.defineProperty(KeyObject.prototype, 'asymmetricType', {
  get() {
    const info = keyInfoOf(this);
    if (!info) return undefined;
    return info.type === 'secret' ? undefined : 'asymmetric';
  },
});

Object.defineProperty(KeyObject.prototype, 'asymmetricKeyType', {
  get() {
    const info = keyInfoOf(this);
    if (!info || info.type === 'secret') return null;
    return info.asymType;
  },
});

Object.defineProperty(KeyObject.prototype, 'asymmetricKeyDetails', {
  get() {
    if (this[kKeyType] === 'secret') return null;
    if (this[kAsymKeyDetails]) return this[kAsymKeyDetails];
    const info = keyInfoOf(this);
    if (!info || info.type === 'secret') return null;
    const details = {};
    if (info.asymType === 'rsa' || info.asymType === 'rsa-pss') {
      details.modulusLength = info.bits;
    } else if (info.asymType === 'ec' && info.namedCurve) {
      details.namedCurve = info.namedCurve;
    }
    return Object.keys(details).length ? details : null;
  },
});

Object.defineProperty(KeyObject.prototype, 'publicExponent', {
  get() {
    const info = keyInfoOf(this);
    if (!info || info.asymType !== 'rsa') return undefined;
    const e = binding.keyPublicExponent(this[kHandle]);
    if (e === undefined) return undefined;
    return BigInt(e);
  },
});

KeyObject.prototype.export = function (options) {
  if (this[kHandle] == null) {
    const err = new Error('Key object is uninitialized');
    err.code = 'ERR_KEY_OBJECT_INVALID';
    throw err;
  }
  let type, format = 'pem';
  if (typeof options === 'string') {
    type = options;
  } else if (options) {
    type = options.type;
    format = options.format ?? 'pem';
  }
  if (format === 'jwk') {
    const err = new Error('JWK export is not supported');
    err.code = 'ERR_CRYPTO_INVALID_JWK';
    throw err;
  }
  if (this[kKeyType] === 'secret') {
    if (type && type !== 'key') {
      const err = new TypeError(`The key object type ("secret") must be paired with "key". Received "${type}"`);
      err.code = 'ERR_INVALID_ARG_VALUE';
      throw err;
    }
    if (format === 'buffer' || format === undefined || format === 'der') {
      const bytes = binding.keyExport(this[kHandle], 'der', 'key');
      return Buffer.from(bytes);
    }
    const err = new TypeError(`The format must be one of: 'buffer', 'jwk'. Received '${format}'`);
    err.code = 'ERR_INVALID_ARG_VALUE';
    throw err;
  }
  if (!type) type = this[kKeyType] === 'private' ? 'pkcs8' : 'spki';
  const valid = this[kKeyType] === 'private' ? ['pkcs1', 'pkcs8', 'der', 'jwk'] : ['pkcs1', 'spki', 'der', 'jwk'];
  // Node validates type/format pairs; keep permissive for common cases.
  const bytes = binding.keyExport(this[kHandle], format, type);
  if (format === 'pem' || format === 'jwk') return Buffer.from(bytes).toString('utf8');
  return Buffer.from(bytes);
};

KeyObject.from = function (keyObject) {
  if (!(keyObject instanceof KeyObject)) {
    const err = new TypeError('The "keyObject" argument must be an instance of KeyObject');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  const pub = binding.keyDerivePublic(keyObject[kHandle]);
  const info = binding.keyInfo(pub);
  return makeKeyObject(pub, 'public', info.asymType, null);
};

KeyObject.prototype.equals = function (other) {
  if (!(other instanceof KeyObject)) {
    const err = new TypeError('The "otherKey" argument must be an instance of KeyObject');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  if (this[kHandle] == null || other[kHandle] == null) return false;
  return binding.keyEqual(this[kHandle], other[kHandle]);
};

function createSecretKey(key, options) {
  if (options && options.format && options.format !== 'buffer' && options.format !== 'jwk') {
    const err = new TypeError(`The format must be one of: 'buffer', 'jwk'. Received '${options.format}'`);
    err.code = 'ERR_INVALID_ARG_VALUE';
    throw err;
  }
  const bytes = toBuffer(key);
  if (!Buffer.isBuffer(bytes)) {
    const err = new TypeError('The "key" argument must be one of type Buffer, TypedArray, DataView, ArrayBuffer, string, or KeyObject');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  const id = binding.createSecretKey(bytes);
  return makeKeyObject(id, 'secret', null, null);
}

// Resolve a public/private key argument (KeyObject | PEM string | Buffer |
// { key, format, type } object) to a native key id of the given type.
function resolveKeyArg(key, wantPrivate) {
  if (key instanceof KeyObject) {
    if (key[kHandle] == null) {
      const err = new Error('Key object is uninitialized');
      err.code = 'ERR_KEY_OBJECT_INVALID';
      throw err;
    }
    return key[kHandle];
  }
  if (key === null || key === undefined) {
    const err = new TypeError('The key argument must be a string, Buffer, TypedArray, KeyObject, or object');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  // Delegate parsing to the binding (handles strings, buffers, options objects).
  return binding[wantPrivate ? 'createPrivateKey' : 'createPublicKey'](key);
}

function createPrivateKey(key) {
  if (key instanceof KeyObject) {
    // createPrivateKey on a KeyObject: Node throws (not a valid private key source).
    const err = new TypeError('The key argument must be a string, Buffer, TypedArray, DataView, ArrayBuffer, JSON Web Key object, KeyObject object, or object');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  const kid = binding.createPrivateKey(key);
  const info = binding.keyInfo(kid);
  return makeKeyObject(kid, 'private', info.asymType, null);
}

function createPublicKey(key) {
  if (key instanceof KeyObject) {
    // Derive the public half from an existing key object.
    const pub = binding.keyDerivePublic(key[kHandle]);
    const info = binding.keyInfo(pub);
    return makeKeyObject(pub, 'public', info.asymType, null);
  }
  const kid = binding.createPublicKey(key);
  const info = binding.keyInfo(kid);
  return makeKeyObject(kid, 'public', info.asymType, null);
}

// ---------------------------------------------------------------------------
// sign / verify (one-shot) and Sign/Verify (stream)
// ---------------------------------------------------------------------------

function signOneShot(algorithm, data, key, padding, saltLength) {
  const id = resolveKeyArg(key, true);
  return Buffer.from(binding.sign(id, algorithm ?? '', toBuffer(data), padding ?? 0, saltLength ?? -1));
}

function sign(algorithm, data, key) {
  if (algorithm && typeof algorithm === 'object') {
    // sign({ key, padding, saltLength }, data, key?) — Node allows options in 1st arg? No.
  }
  let opts;
  if (key && typeof key === 'object' && !(key instanceof KeyObject) && key.key !== undefined) {
    opts = key;
    key = opts.key;
  }
  return signOneShot(typeof algorithm === 'string' ? algorithm : '', data, key,
                     opts && opts.padding, opts && opts.saltLength);
}

function verify(algorithm, data, key, signature) {
  let opts;
  if (key && typeof key === 'object' && !(key instanceof KeyObject) && key.key !== undefined) {
    opts = key;
    key = opts.key;
  }
  const id = resolveKeyArg(key, false);
  return binding.verify(id, algorithm ?? '', toBuffer(data), toBuffer(signature),
                        opts && typeof opts.padding === 'number' ? opts.padding : 0,
                        opts && typeof opts.saltLength === 'number' ? opts.saltLength : -1);
}

const Sign = makeSubclass('Sign', function (self, algorithm, options) {
  self._algo = algorithm;
  self._chunks = [];
  self._finished = false;
  self._keyObj = null;
  self._padding = options && typeof options.padding === 'number' ? options.padding : 0;
  self._saltLength = options && typeof options.saltLength === 'number' ? options.saltLength : -1;
});
Sign.prototype._transform = function (chunk, encoding, callback) {
  this._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding ?? 'utf8'));
  callback();
};
Sign.prototype._flush = function (callback) {
  const data = Buffer.concat(this._chunks);
  this._chunks = [];
  const sig = signOneShot(this._algo, data, this._keyObj);
  this._finished = true;
  this.push(sig);
  callback();
};
Sign.prototype.update = function (data, encoding) {
  this._chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data), encoding ?? 'utf8'));
  return this;
};
Sign.prototype.sign = function (key) {
  if (this._finished) {
    const err = new Error('Sign object is already finalized');
    err.code = 'ERR_CRYPTO_INVALID_STATE';
    throw err;
  }
  let opts;
  if (key && typeof key === 'object' && !(key instanceof KeyObject) && key.key !== undefined) {
    opts = key;
    key = opts.key;
  }
  this._keyObj = key;
  const data = Buffer.concat(this._chunks);
  this._chunks = [];
  this._finished = true;
  return signOneShot(this._algo, data, key,
                     opts && typeof opts.padding === 'number' ? opts.padding : this._padding,
                     opts && typeof opts.saltLength === 'number' ? opts.saltLength : this._saltLength);
};
Sign.prototype._flushSignature = function () { /* handled in _flush */ };

const Verify = makeSubclass('Verify', function (self, algorithm, options) {
  self._algo = algorithm;
  self._chunks = [];
  self._padding = options && typeof options.padding === 'number' ? options.padding : 0;
  self._saltLength = options && typeof options.saltLength === 'number' ? options.saltLength : -1;
});
Verify.prototype._transform = function (chunk, encoding, callback) {
  this._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding ?? 'utf8'));
  callback();
};
Verify.prototype._flush = function (callback) { callback(); };
Verify.prototype.update = function (data, encoding) {
  this._chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data), encoding ?? 'utf8'));
  return this;
};
Verify.prototype.verify = function (key, signature) {
  if (signature === undefined) {
    // verify(signature) form (stream usage): not supported without streamed data?
    const err = new TypeError('The "signature" argument is required');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  const data = Buffer.concat(this._chunks);
  this._chunks = [];
  let opts;
  if (key && typeof key === 'object' && !(key instanceof KeyObject) && key.key !== undefined) {
    opts = key;
    key = opts.key;
  }
  const id = resolveKeyArg(key, false);
  return binding.verify(id, this._algo, data, toBuffer(signature),
                        opts && typeof opts.padding === 'number' ? opts.padding : this._padding,
                        opts && typeof opts.saltLength === 'number' ? opts.saltLength : this._saltLength);
};

function createSign(algorithm, options) {
  validateString(algorithm, 'algorithm');
  return new Sign(algorithm, options);
}
function createVerify(algorithm, options) {
  validateString(algorithm, 'algorithm');
  return new Verify(algorithm, options);
}

// ---------------------------------------------------------------------------
// Key generation
// ---------------------------------------------------------------------------

// Export a native key id according to Node's {format, type} encoding spec.
// format 'pem' -> string, 'der' -> Buffer. type: pkcs1/pkcs8/sec1/spki/x509.
function exportKeyWithEncoding(id, enc) {
  const format = enc.format;
  const type = enc.type;
  if (format === undefined || (format !== 'pem' && format !== 'der' && format !== 'jwk')) {
    const err = new TypeError(`The format must be one of: 'buffer', 'jwk', 'pem', 'der'. Received '${format}'`);
    err.code = 'ERR_INVALID_ARG_VALUE';
    throw err;
  }
  if (format === 'jwk') {
    const err = new Error('JWK export is not supported');
    err.code = 'ERR_CRYPTO_INVALID_JWK';
    throw err;
  }
  const validTypes = ['pkcs1', 'pkcs8', 'sec1', 'spki', 'x509'];
  if (typeof type !== 'string' || !validTypes.includes(type)) {
    const err = new TypeError(`The type argument must be one of: 'pkcs1', 'pkcs8', 'sec1', 'spki', 'x509'. Received '${type}'`);
    err.code = 'ERR_INVALID_ARG_VALUE';
    throw err;
  }
  const typeForBinding = type === 'x509' ? 'spki' : type;
  const bytes = binding.keyExport(id, format, typeForBinding);
  const buf = Buffer.from(bytes);
  return format === 'pem' ? buf.toString('utf8') : buf;
}

function validateKeyPairEncodings(type, options) {
  const pubEnc = options ? options.publicKeyEncoding : undefined;
  const privEnc = options ? options.privateKeyEncoding : undefined;
  const hasPub = pubEnc !== undefined && pubEnc !== null;
  const hasPriv = privEnc !== undefined && privEnc !== null;
  if (hasPub && typeof pubEnc !== 'object') {
    const err = new TypeError('The "options.publicKeyEncoding" argument must be of type object.');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  if (hasPriv && typeof privEnc !== 'object') {
    const err = new TypeError('The "options.privateKeyEncoding" argument must be of type object.');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  return { pubEnc: hasPub ? pubEnc : null, privEnc: hasPriv ? privEnc : null };
}

function generateKeyPairSync(type, options) {
  validateString(type, 'type');
  const { pubEnc, privEnc } = validateKeyPairEncodings(type, options);
  // Node requires modulusLength for RSA/rsa-pss.
  if ((type === 'rsa' || type === 'rsa-pss') &&
      (!options || typeof options.modulusLength !== 'number')) {
    const err = new TypeError('The "options.modulusLength" argument must be of type number. Received undefined');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  if (type === 'ec' && (!options || typeof options.namedCurve !== 'string')) {
    const err = new TypeError('The "options.namedCurve" argument must be of type string. Received undefined');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  const pair = binding.generateKeyPairSync(type, options ?? {});
  let publicKey;
  if (pubEnc) {
    publicKey = exportKeyWithEncoding(pair.publicKey, pubEnc);
  } else {
    const pubInfo = binding.keyInfo(pair.publicKey);
    publicKey = makeKeyObject(pair.publicKey, 'public', pubInfo.asymType, keyDetailsFor(pubInfo, type, options));
  }
  let privateKey;
  if (privEnc) {
    privateKey = exportKeyWithEncoding(pair.privateKey, privEnc);
  } else {
    const privInfo = binding.keyInfo(pair.privateKey);
    privateKey = makeKeyObject(pair.privateKey, 'private', privInfo.asymType, keyDetailsFor(privInfo, type, options));
  }
  return { publicKey, privateKey };
}

function keyDetailsFor(info, type, options) {
  const details = {};
  if (type === 'rsa' || type === 'rsa-pss') {
    details.modulusLength = info.bits;
    if (options && typeof options.modulusLength === 'number') details.modulusLength = options.modulusLength;
    if (options && typeof options.publicExponent === 'number') details.publicExponent = options.publicExponent;
    if (type === 'rsa-pss') {
      if (options) {
        if (options.hashAlgorithm) details.hashAlgorithm = options.hashAlgorithm;
        if (options.mgf1HashAlgorithm) details.mgf1HashAlgorithm = options.mgf1HashAlgorithm;
        if (typeof options.saltLength === 'number') details.saltLength = options.saltLength;
      }
      if (details.hashAlgorithm === undefined) details.hashAlgorithm = 'sha256';
      if (details.mgf1HashAlgorithm === undefined) details.mgf1HashAlgorithm = 'sha256';
      if (details.saltLength === undefined) details.saltLength = 32;
    }
  } else if (type === 'ec') {
    const curve = (options && options.namedCurve) || info.namedCurve;
    if (curve) details.namedCurve = curve;
  }
  return Object.keys(details).length ? details : null;
}

function generateKeyPair(type, options, callback) {
  if (typeof options === 'function') { callback = options; options = undefined; }
  validateFunction(callback, 'callback');
  process.nextTick(() => {
    let pair = null;
    let err = null;
    try { pair = generateKeyPairSync(type, options); } catch (e) { err = e; }
    callback(err, pair && pair.publicKey, pair && pair.privateKey);
  });
}

// ---------------------------------------------------------------------------
// Cipher / Decipher
// ---------------------------------------------------------------------------

function outputTo(buf, encoding) {
  const b = Buffer.from(buf);
  if (encoding && encoding !== 'buffer') return b.toString(encoding);
  return b;
}

const Cipheriv = makeSubclass('Cipheriv', function (self, algorithm, key, iv, options) {
  self._handle = binding.createCipheriv(algorithm, toBufferKey(key), iv == null ? '' : toBufferIv(iv));
  self._encrypt = true;
  self._finalized = false;
});

// Accept a KeyObject for key material (Node allows SecretKey instances).
function toBufferKey(key) {
  if (key instanceof KeyObject) return binding.keyExport(key[kHandle], 'der', 'key');
  return toBuffer(key);
}
function toBufferIv(iv) {
  if (iv === null) return ''; // ECB accepts null
  return toBuffer(iv);
}

Cipheriv.prototype._transform = function (chunk, encoding, callback) {
  this.push(this.update(chunk));
  callback();
};
Cipheriv.prototype._flush = function (callback) {
  if (!this._finalized) this.push(this.final());
  callback();
};

Cipheriv.prototype.update = function (data, inputEncoding, outputEncoding) {
  if (typeof data === 'string') data = Buffer.from(data, inputEncoding ?? 'utf8');
  const out = binding.cipherUpdate(this._handle, toBuffer(data));
  return outputTo(out, outputEncoding);
};

Cipheriv.prototype.final = function (outputEncoding) {
  if (this._finalized) {
    const err = new Error('Cipher object has been finalized');
    err.code = 'ERR_CRYPTO_INVALID_STATE';
    throw err;
  }
  this._finalized = true;
  const out = binding.cipherFinal(this._handle);
  return outputTo(out, outputEncoding);
};

Cipheriv.prototype.setAutoPadding = function (padding) {
  binding.cipherSetAutoPadding(this._handle, !!padding);
  return this;
};
Cipheriv.prototype.setAAD = function (aad, options) {
  binding.cipherSetAAD(this._handle, toBuffer(aad));
  return this;
};
Cipheriv.prototype.setAuthTag = function (tag) {
  binding.cipherSetAuthTag(this._handle, toBuffer(tag));
  return this;
};
Cipheriv.prototype.getAuthTag = function () {
  return Buffer.from(binding.cipherGetAuthTag(this._handle));
};
Cipheriv.prototype.getOutputSize = function (len) { return len; };
Object.defineProperty(Cipheriv.prototype, 'byteLength', { get() { return 0; } });

const Decipheriv = makeSubclass('Decipheriv', function (self, algorithm, key, iv, options) {
  self._handle = binding.createDecipheriv(algorithm, toBufferKey(key), iv == null ? '' : toBufferIv(iv));
  self._encrypt = false;
  self._finalized = false;
});
Decipheriv.prototype._transform = Cipheriv.prototype._transform;
Decipheriv.prototype._flush = Cipheriv.prototype._flush;
Decipheriv.prototype.update = Cipheriv.prototype.update;
Decipheriv.prototype.final = Cipheriv.prototype.final;
Decipheriv.prototype.setAutoPadding = Cipheriv.prototype.setAutoPadding;
Decipheriv.prototype.setAAD = Cipheriv.prototype.setAAD;
Decipheriv.prototype.setAuthTag = Cipheriv.prototype.setAuthTag;
Decipheriv.prototype.getOutputSize = Cipheriv.prototype.getOutputSize;

function validateCipherArgs(algorithm, key, iv) {
  if (typeof algorithm !== 'string') {
    const err = new TypeError(`The "cipher" argument must be of type string. Received ${algorithm === null ? 'null' : typeof algorithm}`);
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
}

function normCipherKey(key) {
  if (key instanceof KeyObject) return key;
  if (typeof key === 'string') return Buffer.from(key, 'latin1');
  if (Buffer.isBuffer(key) || ArrayBuffer.isView(key)) return key;
  const err = new TypeError('The "key" argument must be of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey. Received ' +
                            (key === null ? 'null' : typeof key));
  err.code = 'ERR_INVALID_ARG_TYPE';
  throw err;
}

function normCipherIv(iv, algorithm) {
  if (iv === undefined) {
    if (isEcb(algorithm)) return null;
    const err = new TypeError('The "iv" argument must be of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView. Received undefined');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  if (iv === null) return null;
  if (typeof iv === 'string') return Buffer.from(iv, 'latin1');
  if (Buffer.isBuffer(iv) || ArrayBuffer.isView(iv)) return iv;
  const err = new TypeError('The "iv" argument must be of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView. Received ' +
                            typeof iv);
  err.code = 'ERR_INVALID_ARG_TYPE';
  throw err;
}

function createCipheriv(algorithm, key, iv, options) {
  validateCipherArgs(algorithm, key, iv);
  key = normCipherKey(key);
  iv = normCipherIv(iv, algorithm);
  return new Cipheriv(algorithm, key, iv, options);
}
function createDecipheriv(algorithm, key, iv, options) {
  validateCipherArgs(algorithm, key, iv);
  key = normCipherKey(key);
  iv = normCipherIv(iv, algorithm);
  return new Decipheriv(algorithm, key, iv, options);
}
function isEcb(algorithm) { return /-ecb$/.test(algorithm); }

// Legacy createCipher/createDecipher (Node removed them, kept as thin aliases
// over the iv variants for compatibility with older tests).
function createCipher(algorithm, password, options) {
  return createCipheriv(algorithm, toBuffer(password), Buffer.alloc(16, 0), options);
}
function createDecipher(algorithm, password, options) {
  return createDecipheriv(algorithm, toBuffer(password), Buffer.alloc(16, 0), options);
}

// ---------------------------------------------------------------------------
// One-shot hash
// ---------------------------------------------------------------------------

function hash(algorithm, data, outputEncoding) {
  const h = binding.createHash(algorithm);
  binding.hashUpdate(h, toBuffer(data));
  const out = Buffer.from(binding.hashDigest(h));
  if (outputEncoding) return out.toString(outputEncoding);
  return out;
}

// ---------------------------------------------------------------------------
// Asymmetric encryption helpers
// ---------------------------------------------------------------------------

function resolveAsymKey(key, wantPrivate) {
  return resolveKeyArg(key, wantPrivate);
}

function asymKeyAndOpts(key) {
  let opts;
  if (key && typeof key === 'object' && !(key instanceof KeyObject) && key.key !== undefined) {
    opts = key;
    key = opts.key;
  }
  return [key, opts];
}
function publicEncrypt(key, buffer) {
  const [k, opts] = asymKeyAndOpts(key);
  const id = resolveAsymKey(k, false);
  return Buffer.from(binding.publicEncrypt(id, toBuffer(buffer),
                        opts && typeof opts.padding === 'number' ? opts.padding : undefined,
                        opts && typeof opts.oaepHash === 'string' ? opts.oaepHash : undefined));
}
function privateDecrypt(key, buffer) {
  const [k, opts] = asymKeyAndOpts(key);
  const id = resolveAsymKey(k, true);
  return Buffer.from(binding.privateDecrypt(id, toBuffer(buffer),
                        opts && typeof opts.padding === 'number' ? opts.padding : undefined,
                        opts && typeof opts.oaepHash === 'string' ? opts.oaepHash : undefined));
}
function privateEncrypt(key, buffer) {
  const [k, opts] = asymKeyAndOpts(key);
  const id = resolveAsymKey(k, true);
  return Buffer.from(binding.privateEncrypt(id, toBuffer(buffer),
                        opts && typeof opts.padding === 'number' ? opts.padding : undefined,
                        opts && typeof opts.oaepHash === 'string' ? opts.oaepHash : undefined));
}
function publicDecrypt(key, buffer) {
  const [k, opts] = asymKeyAndOpts(key);
  const id = resolveAsymKey(k, false);
  return Buffer.from(binding.publicDecrypt(id, toBuffer(buffer),
                        opts && typeof opts.padding === 'number' ? opts.padding : undefined,
                        opts && typeof opts.oaepHash === 'string' ? opts.oaepHash : undefined));
}

// ---------------------------------------------------------------------------
// DiffieHellman / ECDH
// ---------------------------------------------------------------------------

function decodeToBuffer(value, encoding) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'string') return Buffer.from(value, encoding ?? 'hex');
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return value;
}

function DiffieHellman(id) {
  this._handle = id;
}
DiffieHellman.prototype.generateKeys = function (encoding) {
  binding.dhGenerateKeys(this._handle);
  return encodeOut(Buffer.from(binding.dhGetPublicKey(this._handle)), encoding ?? 'buffer');
};
DiffieHellman.prototype.computeSecret = function (otherPublicKey, inputEncoding, outputEncoding) {
  const bytes = decodeToBuffer(otherPublicKey, inputEncoding ?? 'buffer');
  const out = Buffer.from(binding.dhComputeSecret(this._handle, bytes));
  return encodeOut(out, outputEncoding ?? 'buffer');
};
DiffieHellman.prototype.getPrime = function (encoding) {
  return encodeOut(Buffer.from(binding.dhGetPrime(this._handle)), encoding ?? 'buffer');
};
DiffieHellman.prototype.getGenerator = function (encoding) {
  return encodeOut(Buffer.from(binding.dhGetGenerator(this._handle)), encoding ?? 'buffer');
};
DiffieHellman.prototype.getPublicKey = function (encoding) {
  if (encoding === 'der' || encoding === 'pem') {
    return encodeOut(Buffer.from(binding.dhExportPublic(this._handle, encoding)), encoding === 'der' ? 'buffer' : 'latin1');
  }
  return encodeOut(Buffer.from(binding.dhGetPublicKey(this._handle)), encoding ?? 'buffer');
};
DiffieHellman.prototype.getPrivateKey = function (encoding) {
  return encodeOut(Buffer.from(binding.dhGetPrivateKey(this._handle)), encoding ?? 'buffer');
};
DiffieHellman.prototype.setPublicKey = function (key, encoding) {
  binding.dhSetPublicKey(this._handle, decodeToBuffer(key, encoding ?? 'buffer'));
  return this;
};
DiffieHellman.prototype.setPrivateKey = function (key, encoding) {
  binding.dhSetPrivateKey(this._handle, decodeToBuffer(key, encoding ?? 'buffer'));
  return this;
};

function encodeOut(buf, encoding) {
  if (encoding === 'buffer' || encoding === undefined || encoding === null) return buf;
  return buf.toString(encoding);
}

function numberToBigEndianBuffer(n) {
  if (!Number.isInteger(n) || n < 0) {
    const err = new RangeError('The value of "generator" is out of range.');
    err.code = 'ERR_OUT_OF_RANGE';
    throw err;
  }
  if (n === 0) return Buffer.from([0]);
  const bytes = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Buffer.from(bytes);
}

function createDiffieHellman(sizeOrPrime, encoding, generator, generatorEncoding) {
  if (typeof sizeOrPrime === 'number') {
    if (encoding !== undefined) {
      let gen = encoding;
      if (typeof gen === 'number') gen = numberToBigEndianBuffer(gen);
      else if (typeof gen === 'string') gen = decodeToBuffer(gen, generator || 'utf8');
      return new DiffieHellman(binding.createDiffieHellman(sizeOrPrime, gen));
    }
    return new DiffieHellman(binding.createDiffieHellman(sizeOrPrime));
  }
  let primeEncoding;
  let gen = 2;
  let genEnc;
  if (typeof sizeOrPrime === 'string') {
    primeEncoding = typeof encoding === 'string' ? encoding : 'hex';
    if (typeof encoding === 'number' || Buffer.isBuffer(encoding) || ArrayBuffer.isView(encoding)) {
      gen = encoding;
      genEnc = generator;
    } else if (generator !== undefined) {
      gen = generator;
      genEnc = generatorEncoding;
    }
  } else {
    if (encoding !== undefined && encoding !== 'buffer') {
      gen = encoding;
      genEnc = generator;
    } else if (generator !== undefined) {
      gen = generator;
      genEnc = generatorEncoding;
    }
  }
  const prime = decodeToBuffer(sizeOrPrime, primeEncoding);
  let genBuf;
  if (typeof gen === 'number') genBuf = numberToBigEndianBuffer(gen);
  else if (typeof gen === 'string') genBuf = decodeToBuffer(gen, genEnc || 'utf8');
  else genBuf = decodeToBuffer(gen);
  return new DiffieHellman(binding.createDiffieHellman(prime, genBuf));
}

const namedDhGroups = {
  modp1: 'modp', // OpenSSL name for RFC2409 group 1: 'modp' (768-bit) — OpenSSL 3 provider
  modp2: 'modp',
  modp5: 'modp',
  modp14: 'ffdhe2048',
  modp15: 'ffdhe3072',
  modp16: 'ffdhe4096',
  modp17: 'ffdhe6144',
  modp18: 'ffdhe8192',
};

function getDiffieHellman(groupName) {
  validateString(groupName, 'groupName');
  const lower = groupName.toLowerCase();
  let name = lower;
  // Map RFC 2409 / RFC 3526 names to OpenSSL 3 provider group names.
  if (lower === 'modp1' || lower === 'modp2') name = 'modp-768';
  else if (lower === 'modp5') name = 'modp-1536';
  else if (lower === 'modp14') name = 'ffdhe2048';
  else if (lower === 'modp15') name = 'ffdhe3072';
  else if (lower === 'modp16') name = 'ffdhe4096';
  else if (lower === 'modp17') name = 'ffdhe6144';
  else if (lower === 'modp18') name = 'ffdhe8192';
  return new DiffieHellmanGroup(binding.createDiffieHellman(name));
}

function ECDH(curve) {
  validateString(curve, 'curve');
  this._handle = binding.createECDH(curve);
}
function ecdhFormatNum(format) {
  // Node constants: compressed=2, uncompressed=4, hybrid=6.
  if (format === 2 || format === 'compressed') return 1;
  if (format === 6 || format === 'hybrid') return 2;
  return 0;
}
ECDH.prototype.generateKeys = function (encoding, format) {
  binding.ecdhGenerateKeys(this._handle);
  const pub = Buffer.from(binding.ecdhGetPublicKeyFormat(this._handle, ecdhFormatNum(format)));
  return encodeOut(pub, encoding ?? 'buffer');
};
ECDH.prototype.getPublicKey = function (encoding, format) {
  const pub = Buffer.from(binding.ecdhGetPublicKeyFormat(this._handle, ecdhFormatNum(format)));
  return encodeOut(pub, encoding ?? 'buffer');
};
ECDH.prototype.getPrivateKey = function (encoding) {
  return encodeOut(Buffer.from(binding.ecdhGetPrivateKey(this._handle)), encoding ?? 'buffer');
};
ECDH.prototype.computeSecret = function (otherPublicKey, inputEncoding, outputEncoding) {
  const bytes = decodeToBuffer(otherPublicKey, inputEncoding ?? 'buffer');
  const out = Buffer.from(binding.ecdhComputeSecret(this._handle, bytes));
  return encodeOut(out, outputEncoding ?? 'buffer');
};
ECDH.prototype.setPrivateKey = function (key, encoding) {
  binding.ecdhSetPrivateKey(this._handle, decodeToBuffer(key, encoding ?? 'hex'));
  return this;
};
ECDH.prototype.setPublicKey = function (key, encoding) {
  binding.ecdhSetPublicKey(this._handle, decodeToBuffer(key, encoding ?? 'hex'));
  return this;
};
ECDH.convertKey = function (key, curve, inEnc, outEnc, format) {
  // Node's static: re-encode a public key between formats. Minimal: pass through.
  const bytes = decodeToBuffer(key, inEnc ?? 'hex');
  if (outEnc === 'buffer' || outEnc == null) return bytes;
  return bytes.toString(outEnc);
};

function createECDH(curve) {
  return new ECDH(curve);
}

// DiffieHellmanGroup is a DiffieHellman subclass whose instances report the
// group name; getDiffieHellman returns one so `instanceof DiffieHellmanGroup`
// and `instanceof DiffieHellman` both hold.
function DiffieHellmanGroup(id) {
  DiffieHellman.call(this, id);
}
DiffieHellmanGroup.prototype = Object.create(DiffieHellman.prototype);
DiffieHellmanGroup.prototype.constructor = DiffieHellmanGroup;

// ECDH must be a proper constructor reference for `instanceof crypto.ECDH`.
ECDH.prototype.constructor = ECDH;

// ---------------------------------------------------------------------------
// parsePKCS12
// ---------------------------------------------------------------------------

function parsePKCS12(pfx, options) {
  const passphrase = (options && typeof options === 'object') ? options.passphrase : options;
  const res = binding.parsePKCS12(toBuffer(pfx),
                                  passphrase == null ? '' : String(passphrase));
  const out = {};
  if (res.key !== undefined) {
    const info = binding.keyInfo(res.key);
    out.key = makeKeyObject(res.key, 'private', info.asymType, null);
  }
  if (res.cert !== undefined) out.cert = res.cert;
  if (res.friendlyName !== undefined) out.friendlyName = res.friendlyName;
  return out;
}

// ---------------------------------------------------------------------------
// Constants (OpenSSL padding / mode ids Node's crypto.constants exposes).
// ---------------------------------------------------------------------------

const constants = {
  RSA_PKCS1_PADDING: 1,
  RSA_SSLV23_PADDING: 2,
  RSA_NO_PADDING: 3,
  RSA_PKCS1_OAEP_PADDING: 4,
  RSA_X931_PADDING: 5,
  RSA_PKCS1_PSS_PADDING: 6,
  RSA_PSS_SALTLEN_DIGEST: -1,
  RSA_PSS_SALTLEN_AUTO: -2,
  RSA_PSS_SALTLEN_MAX: -3,
  SSL_OP_ALL: 0x80000BFF,
  SSL_OP_NO_TLSv1: 0x04000000,
  SSL_OP_NO_TLSv1_1: 0x10000000,
  SSL_OP_NO_TLSv1_2: 0x08000000,
  SSL_OP_NO_TLSv1_3: 0x20000000,
  SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 0x00010000,
  POINT_CONVERSION_COMPRESSED: 2,
  POINT_CONVERSION_UNCOMPRESSED: 4,
  POINT_CONVERSION_HYBRID: 6,
  defaultCoreCipherList: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384',
  defaultCipherList: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384',
};

// ---------------------------------------------------------------------------
// Web Crypto API (globalThis.crypto surface).
//
// Minimal WHATWG "Crypto" + "SubtleCrypto" over the OpenSSL binding. Node
// exposes `crypto.webcrypto` (a Crypto instance) and `globalThis.crypto`
// points at it; `Crypto` / `SubtleCrypto` are the constructor names.
// ---------------------------------------------------------------------------

const kWebCryptoHashes = new Map([
  ['SHA-1', 'sha1'],
  ['SHA-256', 'sha256'],
  ['SHA-384', 'sha384'],
  ['SHA-512', 'sha512'],
  ['SHA3-256', 'sha3-256'],
  ['SHA3-384', 'sha3-384'],
  ['SHA3-512', 'sha3-512'],
]);

const kWebCryptoBrand = Symbol('cork.webcrypto');
const kCryptoKeySlots = new WeakMap();

function makeDomError(message, name) {
  if (typeof DOMException === 'function') {
    return new DOMException(message, name);
  }
  const err = new Error(message);
  err.name = name;
  return err;
}

function normalizeAlgorithm(alg) {
  if (typeof alg === 'string') return { name: alg };
  if (alg !== null && typeof alg === 'object' && typeof alg.name === 'string') {
    return alg;
  }
  throw makeDomError('Unrecognized algorithm name', 'NotSupportedError');
}

function normalizeHashName(hash) {
  const h = normalizeAlgorithm(hash);
  const upper = h.name.toUpperCase();
  const nodeAlg = kWebCryptoHashes.get(upper);
  if (!nodeAlg) {
    throw makeDomError(`Unrecognized algorithm name: ${h.name}`, 'NotSupportedError');
  }
  return { webName: upper, nodeAlg };
}

function copyBufferSource(data, argName = 'data') {
  if (data instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  const err = new TypeError(
    `The "${argName}" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.`
  );
  err.code = 'ERR_INVALID_ARG_TYPE';
  throw err;
}

function toArrayBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const ab = new ArrayBuffer(b.length);
  new Uint8Array(ab).set(b);
  return ab;
}

function isIntegerTypedArray(v) {
  return (
    v instanceof Int8Array ||
    v instanceof Uint8Array ||
    v instanceof Uint8ClampedArray ||
    v instanceof Int16Array ||
    v instanceof Uint16Array ||
    v instanceof Int32Array ||
    v instanceof Uint32Array ||
    (typeof BigInt64Array === 'function' && v instanceof BigInt64Array) ||
    (typeof BigUint64Array === 'function' && v instanceof BigUint64Array)
  );
}

function getCryptoKeySlot(self) {
  const slot = kCryptoKeySlots.get(self);
  if (!slot) {
    const err = new TypeError('Illegal invocation');
    err.code = 'ERR_INVALID_THIS';
    throw err;
  }
  return slot;
}

class CryptoKey {
  constructor(brand, type, extractable, algorithm, usages, material) {
    if (brand !== kWebCryptoBrand) {
      const err = new TypeError('Illegal constructor'); err.code = 'ERR_ILLEGAL_CONSTRUCTOR'; throw err;
    }
    kCryptoKeySlots.set(this, {
      type,
      extractable: !!extractable,
      algorithm: Object.freeze({ ...algorithm }),
      usages: Object.freeze(Array.from(new Set(usages))),
      material,
    });
  }
  get type() { return getCryptoKeySlot(this).type; }
  get extractable() { return getCryptoKeySlot(this).extractable; }
  get algorithm() { return getCryptoKeySlot(this).algorithm; }
  get usages() { return getCryptoKeySlot(this).usages; }
  get [Symbol.toStringTag]() { return 'CryptoKey'; }
}

function assertCryptoKey(key, usage) {
  const slot = kCryptoKeySlots.get(key);
  if (!slot) {
    const err = new TypeError('The "key" argument must be an instance of CryptoKey.');
    err.code = 'ERR_INVALID_ARG_TYPE';
    throw err;
  }
  if (usage && !slot.usages.includes(usage)) {
    throw makeDomError(`Unable to use this key to ${usage}`, 'InvalidAccessError');
  }
  return slot;
}

class SubtleCrypto {
  constructor(brand) {
    if (brand !== kWebCryptoBrand) {
      const err = new TypeError('Illegal constructor'); err.code = 'ERR_ILLEGAL_CONSTRUCTOR'; throw err;
    }
  }

  get [Symbol.toStringTag]() { return 'SubtleCrypto'; }

  digest(algorithm, data) {
    let copied;
    let nodeAlg;
    try {
      const h = normalizeHashName(algorithm);
      nodeAlg = h.nodeAlg;
      copied = copyBufferSource(data, 'data');
    } catch (err) {
      return Promise.reject(err);
    }
    return Promise.resolve().then(() => {
      const out = createHash(nodeAlg).update(copied).digest();
      return toArrayBuffer(out);
    });
  }

  async generateKey(algorithm, extractable, keyUsages) {
    const alg = normalizeAlgorithm(algorithm);
    const upper = alg.name.toUpperCase();
    if (upper === 'HMAC') {
      const { webName, nodeAlg } = normalizeHashName(alg.hash);
      const defaultLen = nodeAlg === 'sha1' ? 512 : (nodeAlg === 'sha256' ? 512 : 1024);
      const bitLen = alg.length !== undefined ? alg.length : defaultLen;
      if (typeof bitLen !== 'number' || bitLen <= 0) {
        throw makeDomError('Invalid HMAC key length', 'OperationError');
      }
      const raw = randomBytes(Math.ceil(bitLen / 8));
      return new CryptoKey(kWebCryptoBrand, 'secret', extractable,
        { name: 'HMAC', hash: { name: webName }, length: bitLen }, keyUsages, { raw });
    }
    if (upper === 'AES-GCM' || upper === 'AES-CBC' || upper === 'AES-CTR' || upper === 'AES-KW') {
      const bitLen = alg.length;
      if (bitLen !== 128 && bitLen !== 192 && bitLen !== 256) {
        throw makeDomError('AES key length must be 128, 192, or 256 bits', 'OperationError');
      }
      const raw = randomBytes(bitLen / 8);
      return new CryptoKey(kWebCryptoBrand, 'secret', extractable,
        { name: upper, length: bitLen }, keyUsages, { raw });
    }
    if (upper === 'ED25519') {
      const pair = generateKeyPairSync('ed25519');
      return {
        publicKey: new CryptoKey(kWebCryptoBrand, 'public', true, { name: 'Ed25519' },
          keyUsages.filter((u) => u === 'verify'), { keyObject: pair.publicKey }),
        privateKey: new CryptoKey(kWebCryptoBrand, 'private', extractable, { name: 'Ed25519' },
          keyUsages.filter((u) => u === 'sign'), { keyObject: pair.privateKey }),
      };
    }
    if (upper === 'ECDSA' || upper === 'ECDH') {
      const curveMap = { 'P-256': 'prime256v1', 'P-384': 'secp384r1', 'P-521': 'secp521r1' };
      const nc = curveMap[alg.namedCurve];
      if (!nc) throw makeDomError(`Unsupported curve ${alg.namedCurve}`, 'NotSupportedError');
      const pair = generateKeyPairSync('ec', { namedCurve: nc });
      const pubUsages = upper === 'ECDSA' ? keyUsages.filter((u) => u === 'verify') : [];
      const privUsages = upper === 'ECDSA'
        ? keyUsages.filter((u) => u === 'sign')
        : keyUsages.filter((u) => u === 'deriveKey' || u === 'deriveBits');
      return {
        publicKey: new CryptoKey(kWebCryptoBrand, 'public', true,
          { name: upper, namedCurve: alg.namedCurve }, pubUsages, { keyObject: pair.publicKey }),
        privateKey: new CryptoKey(kWebCryptoBrand, 'private', extractable,
          { name: upper, namedCurve: alg.namedCurve }, privUsages, { keyObject: pair.privateKey }),
      };
    }
    if (upper === 'RSASSA-PKCS1-V1_5' || upper === 'RSA-PSS' || upper === 'RSA-OAEP') {
      const { webName } = normalizeHashName(alg.hash);
      const modulusLength = alg.modulusLength;
      const pair = generateKeyPairSync('rsa', { modulusLength });
      const keyAlg = {
        name: upper,
        modulusLength,
        publicExponent: alg.publicExponent ? new Uint8Array(alg.publicExponent) : new Uint8Array([1, 0, 1]),
        hash: { name: webName },
      };
      const pubUsages = upper === 'RSA-OAEP'
        ? keyUsages.filter((u) => u === 'encrypt' || u === 'wrapKey')
        : keyUsages.filter((u) => u === 'verify');
      const privUsages = upper === 'RSA-OAEP'
        ? keyUsages.filter((u) => u === 'decrypt' || u === 'unwrapKey')
        : keyUsages.filter((u) => u === 'sign');
      return {
        publicKey: new CryptoKey(kWebCryptoBrand, 'public', true, keyAlg, pubUsages, { keyObject: pair.publicKey }),
        privateKey: new CryptoKey(kWebCryptoBrand, 'private', extractable, keyAlg, privUsages, { keyObject: pair.privateKey }),
      };
    }
    throw makeDomError(`Unrecognized algorithm name: ${alg.name}`, 'NotSupportedError');
  }

  async importKey(format, keyData, algorithm, extractable, keyUsages) {
    const alg = normalizeAlgorithm(algorithm);
    const upper = alg.name.toUpperCase();
    if (format === 'raw') {
      const raw = copyBufferSource(keyData, 'keyData');
      if (upper === 'HMAC') {
        const { webName } = normalizeHashName(alg.hash);
        const bitLen = alg.length !== undefined ? alg.length : raw.length * 8;
        return new CryptoKey(kWebCryptoBrand, 'secret', extractable,
          { name: 'HMAC', hash: { name: webName }, length: bitLen }, keyUsages, { raw });
      }
      if (upper === 'AES-GCM' || upper === 'AES-CBC' || upper === 'AES-CTR' || upper === 'AES-KW') {
        const bitLen = raw.length * 8;
        if (bitLen !== 128 && bitLen !== 192 && bitLen !== 256) {
          throw makeDomError('AES key data must be 128, 192, or 256 bits', 'DataError');
        }
        return new CryptoKey(kWebCryptoBrand, 'secret', extractable,
          { name: upper, length: bitLen }, keyUsages, { raw });
      }
      if (upper === 'PBKDF2' || upper === 'HKDF') {
        if (extractable) {
          throw makeDomError(`${upper} keys are not extractable`, 'SyntaxError');
        }
        return new CryptoKey(kWebCryptoBrand, 'secret', false, { name: upper }, keyUsages, { raw });
      }
    }
    if (format === 'spki' || format === 'pkcs8') {
      const der = copyBufferSource(keyData, 'keyData');
      const keyObject = format === 'spki'
        ? createPublicKey({ key: der, format: 'der', type: 'spki' })
        : createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
      const keyType = format === 'spki' ? 'public' : 'private';
      return new CryptoKey(kWebCryptoBrand, keyType, extractable, alg, keyUsages, { keyObject });
    }
    if (format === 'jwk' && keyData && typeof keyData === 'object' && keyData.kty === 'oct' && typeof keyData.k === 'string') {
      const raw = Buffer.from(keyData.k, 'base64url');
      if (upper === 'HMAC') {
        const { webName } = normalizeHashName(alg.hash);
        return new CryptoKey(kWebCryptoBrand, 'secret', extractable,
          { name: 'HMAC', hash: { name: webName }, length: raw.length * 8 }, keyUsages, { raw });
      }
      if (upper === 'AES-GCM' || upper === 'AES-CBC' || upper === 'AES-CTR' || upper === 'AES-KW') {
        return new CryptoKey(kWebCryptoBrand, 'secret', extractable,
          { name: upper, length: raw.length * 8 }, keyUsages, { raw });
      }
    }
    throw makeDomError(`Unsupported importKey format/algorithm: ${format}/${alg.name}`, 'NotSupportedError');
  }

  async exportKey(format, key) {
    const slot = assertCryptoKey(key);
    if (!slot.extractable) {
      throw makeDomError('key is not extractable', 'InvalidAccessError');
    }
    const mat = slot.material;
    if (format === 'raw' && mat.raw) {
      return toArrayBuffer(mat.raw);
    }
    if (format === 'jwk' && mat.raw) {
      return { kty: 'oct', k: mat.raw.toString('base64url'), ext: true, key_ops: [...slot.usages] };
    }
    if ((format === 'spki' || format === 'pkcs8') && mat.keyObject) {
      return toArrayBuffer(mat.keyObject.export({ format: 'der', type: format }));
    }
    throw makeDomError(`Unsupported exportKey format: ${format}`, 'NotSupportedError');
  }

  async sign(algorithm, key, data) {
    const slot = assertCryptoKey(key, 'sign');
    const alg = normalizeAlgorithm(algorithm);
    const upper = alg.name.toUpperCase();
    const msg = copyBufferSource(data, 'data');
    const mat = slot.material;
    if (upper === 'HMAC') {
      const { nodeAlg } = normalizeHashName(slot.algorithm.hash);
      return toArrayBuffer(createHmac(nodeAlg, mat.raw).update(msg).digest());
    }
    if (upper === 'ED25519') {
      return toArrayBuffer(sign(null, msg, mat.keyObject));
    }
    if (upper === 'RSASSA-PKCS1-V1_5' || upper === 'ECDSA') {
      const { nodeAlg } = normalizeHashName(alg.hash || slot.algorithm.hash);
      const opts = upper === 'ECDSA' ? { key: mat.keyObject, dsaEncoding: 'ieee-p1363' } : mat.keyObject;
      return toArrayBuffer(sign(nodeAlg, msg, opts));
    }
    if (upper === 'RSA-PSS') {
      const { nodeAlg } = normalizeHashName(alg.hash || slot.algorithm.hash);
      return toArrayBuffer(sign(nodeAlg, msg, {
        key: mat.keyObject,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: alg.saltLength ?? 0,
      }));
    }
    throw makeDomError(`Unsupported sign algorithm: ${alg.name}`, 'NotSupportedError');
  }

  async verify(algorithm, key, signature, data) {
    const slot = assertCryptoKey(key, 'verify');
    const alg = normalizeAlgorithm(algorithm);
    const upper = alg.name.toUpperCase();
    const sig = copyBufferSource(signature, 'signature');
    const msg = copyBufferSource(data, 'data');
    const mat = slot.material;
    if (upper === 'HMAC') {
      const { nodeAlg } = normalizeHashName(slot.algorithm.hash);
      const expected = createHmac(nodeAlg, mat.raw).update(msg).digest();
      return expected.length === sig.length && timingSafeEqual(expected, sig);
    }
    if (upper === 'ED25519') {
      return verify(null, msg, mat.keyObject, sig);
    }
    if (upper === 'RSASSA-PKCS1-V1_5' || upper === 'ECDSA') {
      const { nodeAlg } = normalizeHashName(alg.hash || slot.algorithm.hash);
      const opts = upper === 'ECDSA' ? { key: mat.keyObject, dsaEncoding: 'ieee-p1363' } : mat.keyObject;
      return verify(nodeAlg, msg, opts, sig);
    }
    if (upper === 'RSA-PSS') {
      const { nodeAlg } = normalizeHashName(alg.hash || slot.algorithm.hash);
      return verify(nodeAlg, msg, {
        key: mat.keyObject,
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: alg.saltLength ?? 0,
      }, sig);
    }
    throw makeDomError(`Unsupported verify algorithm: ${alg.name}`, 'NotSupportedError');
  }

  async encrypt(algorithm, key, data) {
    const slot = assertCryptoKey(key, 'encrypt');
    const alg = normalizeAlgorithm(algorithm);
    const upper = alg.name.toUpperCase();
    const pt = copyBufferSource(data, 'data');
    const mat = slot.material;
    if (upper === 'AES-GCM') {
      const iv = copyBufferSource(alg.iv, 'algorithm.iv');
      const tagLen = (alg.tagLength ?? 128) / 8;
      const c = createCipheriv(`aes-${mat.raw.length * 8}-gcm`, mat.raw, iv, { authTagLength: tagLen });
      if (alg.additionalData !== undefined) c.setAAD(copyBufferSource(alg.additionalData, 'algorithm.additionalData'));
      const ct = Buffer.concat([c.update(pt), c.final()]);
      const tag = c.getAuthTag();
      return toArrayBuffer(Buffer.concat([ct, tag]));
    }
    if (upper === 'AES-CBC') {
      const iv = copyBufferSource(alg.iv, 'algorithm.iv');
      const c = createCipheriv(`aes-${mat.raw.length * 8}-cbc`, mat.raw, iv);
      return toArrayBuffer(Buffer.concat([c.update(pt), c.final()]));
    }
    if (upper === 'AES-CTR') {
      const iv = copyBufferSource(alg.counter, 'algorithm.counter');
      const c = createCipheriv(`aes-${mat.raw.length * 8}-ctr`, mat.raw, iv);
      return toArrayBuffer(Buffer.concat([c.update(pt), c.final()]));
    }
    throw makeDomError(`Unsupported encrypt algorithm: ${alg.name}`, 'NotSupportedError');
  }

  async decrypt(algorithm, key, data) {
    const slot = assertCryptoKey(key, 'decrypt');
    const alg = normalizeAlgorithm(algorithm);
    const upper = alg.name.toUpperCase();
    const ct = copyBufferSource(data, 'data');
    const mat = slot.material;
    if (upper === 'AES-GCM') {
      const iv = copyBufferSource(alg.iv, 'algorithm.iv');
      const tagLen = (alg.tagLength ?? 128) / 8;
      if (ct.length < tagLen) throw makeDomError('The provided data is too small', 'OperationError');
      const body = ct.subarray(0, ct.length - tagLen);
      const tag = ct.subarray(ct.length - tagLen);
      const d = createDecipheriv(`aes-${mat.raw.length * 8}-gcm`, mat.raw, iv, { authTagLength: tagLen });
      if (alg.additionalData !== undefined) d.setAAD(copyBufferSource(alg.additionalData, 'algorithm.additionalData'));
      d.setAuthTag(tag);
      try {
        return toArrayBuffer(Buffer.concat([d.update(body), d.final()]));
      } catch {
        throw makeDomError('The operation failed for an operation-specific reason', 'OperationError');
      }
    }
    if (upper === 'AES-CBC') {
      const iv = copyBufferSource(alg.iv, 'algorithm.iv');
      const d = createDecipheriv(`aes-${mat.raw.length * 8}-cbc`, mat.raw, iv);
      try {
        return toArrayBuffer(Buffer.concat([d.update(ct), d.final()]));
      } catch {
        throw makeDomError('The operation failed for an operation-specific reason', 'OperationError');
      }
    }
    if (upper === 'AES-CTR') {
      const iv = copyBufferSource(alg.counter, 'algorithm.counter');
      const d = createDecipheriv(`aes-${mat.raw.length * 8}-ctr`, mat.raw, iv);
      return toArrayBuffer(Buffer.concat([d.update(ct), d.final()]));
    }
    throw makeDomError(`Unsupported decrypt algorithm: ${alg.name}`, 'NotSupportedError');
  }

  async deriveBits(algorithm, baseKey, length) {
    const slot = assertCryptoKey(baseKey, 'deriveBits');
    const alg = normalizeAlgorithm(algorithm);
    const upper = alg.name.toUpperCase();
    const mat = slot.material;
    if (length === null || length === undefined || typeof length !== 'number' || length < 0 || length % 8 !== 0) {
      throw makeDomError('length must be a non-negative multiple of 8', 'OperationError');
    }
    if (upper === 'PBKDF2') {
      const { nodeAlg } = normalizeHashName(alg.hash);
      const salt = copyBufferSource(alg.salt, 'algorithm.salt');
      const out = pbkdf2Sync(mat.raw, salt, alg.iterations, length / 8, nodeAlg);
      return toArrayBuffer(out);
    }
    if (upper === 'HKDF') {
      const { nodeAlg } = normalizeHashName(alg.hash);
      const salt = copyBufferSource(alg.salt, 'algorithm.salt');
      const info = copyBufferSource(alg.info, 'algorithm.info');
      const out = hkdfSync(nodeAlg, mat.raw, salt, info, length / 8);
      return toArrayBuffer(out);
    }
    throw makeDomError(`Unsupported deriveBits algorithm: ${alg.name}`, 'NotSupportedError');
  }

  async deriveKey(algorithm, baseKey, derivedKeyType, extractable, keyUsages) {
    assertCryptoKey(baseKey, 'deriveKey');
    const derivedAlg = normalizeAlgorithm(derivedKeyType);
    const bitsLen = derivedAlg.length || 256;
    const raw = await this.deriveBits(algorithm, baseKey, bitsLen);
    return this.importKey('raw', raw, derivedAlg, extractable, keyUsages);
  }

  async wrapKey(format, key, wrappingKey, wrapAlgo) {
    const exported = await this.exportKey(format, key);
    const bytes = format === 'jwk' ? Buffer.from(JSON.stringify(exported), 'utf8') : exported;
    return this.encrypt(wrapAlgo, wrappingKey, bytes);
  }

  async unwrapKey(format, wrappedKey, unwrappingKey, unwrapAlgo, unwrappedKeyAlgo, extractable, keyUsages) {
    const decrypted = await this.decrypt(unwrapAlgo, unwrappingKey, wrappedKey);
    const data = format === 'jwk' ? JSON.parse(Buffer.from(decrypted).toString('utf8')) : decrypted;
    return this.importKey(format, data, unwrappedKeyAlgo, extractable, keyUsages);
  }
}

class Crypto {
  constructor(brand) {
    if (brand !== kWebCryptoBrand) {
      const err = new TypeError('Illegal constructor'); err.code = 'ERR_ILLEGAL_CONSTRUCTOR'; throw err;
    }
    this.subtle = new SubtleCrypto(kWebCryptoBrand);
  }

  get [Symbol.toStringTag]() { return 'Crypto'; }

  getRandomValues(typedArray) {
    if (!(this instanceof Crypto)) {
      const err = new TypeError('Illegal invocation');
      err.code = 'ERR_INVALID_THIS';
      throw err;
    }
    if (!isIntegerTypedArray(typedArray)) {
      throw makeDomError(
        'The provided value is not of type \'(ArrayBufferView)\'',
        'TypeMismatchError'
      );
    }
    if (typedArray.byteLength > 65536) {
      throw makeDomError(
        'The ArrayBufferView\'s byte length exceeds the number of bytes of entropy available via this API (65536).',
        'QuotaExceededError'
      );
    }
    if (typedArray.byteLength > 0) {
      randomFillSync(typedArray);
    }
    return typedArray;
  }

  randomUUID() {
    if (!(this instanceof Crypto)) {
      const err = new TypeError('Illegal invocation');
      err.code = 'ERR_INVALID_THIS';
      throw err;
    }
    return binding.randomUUID();
  }
}

const webcrypto = new Crypto(kWebCryptoBrand);
webcrypto.CryptoKey = CryptoKey;
if (typeof globalThis.CryptoKey === 'undefined') {
  Object.defineProperty(globalThis, 'CryptoKey', {
    value: CryptoKey,
    enumerable: false,
    writable: true,
    configurable: true,
  });
}


function formatFingerprint(alg, raw) {
  const hex = createHash(alg).update(raw).digest('hex').toUpperCase();
  return hex.match(/.{2}/g).join(':');
}

function derToPem(raw) {
  const b64 = Buffer.from(raw).toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

class X509Certificate {
  constructor(buffer) {
    let raw;
    let pem;
    if (typeof buffer === 'string') {
      const m = buffer.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/);
      if (!m) {
        const err = new Error('Invalid X.509 certificate');
        err.code = 'ERR_CRYPTO_INVALID_CERT';
        throw err;
      }
      raw = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
      pem = derToPem(raw);
    } else if (Buffer.isBuffer(buffer) || ArrayBuffer.isView(buffer)) {
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const str = buf.toString('utf8');
      const m = str.match(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/);
      if (m) {
        raw = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
        pem = derToPem(raw);
      } else {
        if (buf.length < 4 || buf[0] !== 0x30) {
          const err = new Error('Invalid X.509 certificate');
          err.code = 'ERR_CRYPTO_INVALID_CERT';
          throw err;
        }
        raw = Buffer.from(buf);
        pem = derToPem(raw);
      }
    } else {
      const err = new TypeError('The "buffer" argument must be of type string or an instance of Buffer, TypedArray, or DataView.');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
    this._raw = raw;
    this._pem = pem;
  }
  get raw() { return Buffer.from(this._raw); }
  get fingerprint() { return formatFingerprint('sha1', this._raw); }
  get fingerprint256() { return formatFingerprint('sha256', this._raw); }
  get fingerprint512() { return formatFingerprint('sha512', this._raw); }
  get publicKey() { return createPublicKey(this._pem); }
  toString() { return this._pem; }
  toJSON() { return this._pem; }
}

module.exports = {
  // Random
  randomBytes,
  randomFill,
  randomFillSync,
  randomUUID,
  randomUUIDv7: function randomUUIDv7() {
    // RFC 9562 UUIDv7: 48-bit unix ts (ms) | ver 7 | rand | variant | rand
    const ts = BigInt(Date.now());
    const b = Buffer.from(binding.randomBytes(16));
    b[0] = Number((ts >> 40n) & 0xffn);
    b[1] = Number((ts >> 32n) & 0xffn);
    b[2] = Number((ts >> 24n) & 0xffn);
    b[3] = Number((ts >> 16n) & 0xffn);
    b[4] = Number((ts >> 8n) & 0xffn);
    b[5] = Number(ts & 0xffn);
    b[6] = (b[6] & 0x0f) | 0x70;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = b.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  },
  randomInt,
  // Algorithms
  getHashes,
  getCiphers,
  getMacs,
  getCipherInfo: (name, options) => {
    validateString(name, 'name');
    const info = binding.getCipherInfo(String(name));
    if (info === undefined) return undefined;
    if (options && options.nid) info.nid = info.nid;
    return info;
  },
  // Hash / HMAC
  createHash,
  createHmac,
  Hash,
  Hmac,
  hash,
  // KDF
  pbkdf2,
  pbkdf2Sync,
  scrypt,
  scryptSync,
  hkdf,
  hkdfSync,
  // Utils
  timingSafeEqual,
  // Cipher
  createCipheriv,
  createDecipheriv,
  createCipher,
  createDecipher,
  Cipheriv,
  Decipheriv,
  // KeyObject
  KeyObject,
  createSecretKey,
  createPrivateKey,
  createPublicKey,
  X509Certificate,
  generateKeySync,
  generateKeyPair,
  generateKeyPairSync,
  // Sign / Verify
  sign,
  verify,
  createSign,
  createVerify,
  Sign,
  Verify,
  // Asymmetric encryption
  publicEncrypt,
  privateDecrypt,
  privateEncrypt,
  publicDecrypt,
  // DH / ECDH
  DiffieHellman,
  DiffieHellmanGroup,
  createDiffieHellman,
  createDiffieHellmanGroup: (name) => getDiffieHellman(name),
  getDiffieHellman,
  ECDH,
  createECDH,
  parsePKCS12,
  // Constants
  constants,
  // Node exposes a few more surfaces the net/tls/http stack reads; provide
  // inert implementations that match the shape.
  getFips: () => ({ fips: false, module: null }),
  setFips: () => { throw new Error('FIPS mode is not available in Cork'); },
  setEngine: () => {},
  getCurves: () => binding.getCurves ? binding.getCurves() : ['prime256v1', 'secp384r1', 'secp521r1', 'X25519', 'X448'],
  secureHeapUsed: () => ({ size: 0 }),
  setSecureHeapUsage: () => {},
  // Web Crypto API.
  webcrypto,
  subtle: webcrypto.subtle,
  getRandomValues: (arr) => webcrypto.getRandomValues(arr),
  Crypto,
  SubtleCrypto,
};
