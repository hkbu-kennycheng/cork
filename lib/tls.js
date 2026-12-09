'use strict';

// Cork tls module — Node-compatible tls.Server / tls.connect / tls.TLSSocket
// over the OpenSSL memory-BIO binding (internalBinding('tls')). TLSSocket
// extends net.Socket and drives OpenSSL entirely from JS: raw encrypted bytes
// feed into the SSL BIO, handshake records are drained out and written to the
// TCP socket, and decrypted bytes are pushed into the readable side.

const net = require('net');
const netBinding = net._internal.net;
const { Buffer } = require('buffer');
const {
  validateString, validateNumber, validateFunction, validateBoolean,
  validateObject, validateUint32, validateInt32, validatePort,
} = require('internal/validators');
const { codes } = require('internal/errors');
const crypto = require('crypto');

const tlsBinding = internalBinding('tls');

// ---------------------------------------------------------------------------
// Error types (Node-compatible codes/messages).
// ---------------------------------------------------------------------------

function tlsErr(code, message, Base = Error) {
  const e = new Base(message);
  e.code = code;
  return e;
}

class ERR_TLS_CERT_ALTNAME_FORMAT extends Error {
  constructor() {
    super('Invalid subject alt name format');
    this.code = 'ERR_TLS_CERT_ALTNAME_FORMAT';
  }
}
class ERR_TLS_CERT_ALTNAME_INVALID extends Error {
  constructor(reason, host, cert) {
    super(`Hostname/IP does not match certificate's altnames: ${reason}`);
    this.code = 'ERR_TLS_CERT_ALTNAME_INVALID';
    this.reason = reason;
    this.host = host;
    this.cert = cert;
  }
}
function ERR_TLS_INVALID_CONTEXT(name) {
  return tlsErr('ERR_TLS_INVALID_CONTEXT',
    `The ${name} must be an instance of SecureContext`, TypeError);
}
function ERR_TLS_INVALID_PROTOCOL_VERSION(version, which) {
  return tlsErr('ERR_TLS_INVALID_PROTOCOL_VERSION',
    `Option ${which} version (v${version}) is invalid`, TypeError);
}
function ERR_TLS_PROTOCOL_VERSION_CONFLICT(version, secureProtocol) {
  return tlsErr('ERR_TLS_PROTOCOL_VERSION_CONFLICT',
    `The secureProtocol option is incompatible with "minVersion" and "maxVersion"`, TypeError);
}
function ERR_TLS_SNI_FROM_SERVER() {
  return tlsErr('ERR_TLS_SNI_FROM_SERVER',
    'Cannot set servername on the server side TLS socket', Error);
}
function ERR_TLS_INVALID_STATE() {
  return tlsErr('ERR_TLS_INVALID_STATE',
    'TLS socket connection must be established', Error);
}
function ERR_TLS_REQUIRED_SERVER_NAME() {
  return tlsErr('ERR_TLS_REQUIRED_SERVER_NAME',
    '"servername" is required parameter for Server.addContext', TypeError);
}
function ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS() {
  return tlsErr('ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS',
    'The ALPNProtocols and ALPNCallback options cannot be set at the same time',
    TypeError);
}
function ERR_TLS_HANDSHAKE_TIMEOUT() {
  return tlsErr('ERR_TLS_HANDSHAKE_TIMEOUT', 'TLS handshake timeout', Error);
}
function ERR_TLS_DH_PARAM_SIZE(size) {
  return tlsErr('ERR_TLS_DH_PARAM_SIZE',
    `DH parameter size ${size} is less than 1024`, Error);
}
function ERR_TLS_RENEGOTIATION_DISABLED() {
  return tlsErr('ERR_TLS_RENEGOTIATION_DISABLED',
    'TLS renegotiation is disabled', Error);
}
function ERR_TLS_RENEGOTIATION_UNSUPPORTED() {
  return tlsErr('ERR_TLS_RENEGOTIATION_UNSUPPORTED',
    'TLS renegotiation is not supported', Error);
}
function ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED() {
  return tlsErr('ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED',
    'Custom OpenSSL engines are not supported', Error);
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TLS1_VERSION = 0x0301;
const TLS1_1_VERSION = 0x0302;
const TLS1_2_VERSION = 0x0303;
const TLS1_3_VERSION = 0x0304;
const SSL_OP_CIPHER_SERVER_PREFERENCE = 0x00020000;

exports.CLIENT_RENEG_LIMIT = 3;
exports.CLIENT_RENEG_WINDOW = 600;
// Node's default cipher list (node options --tls-cipher-list default).
exports.DEFAULT_CIPHERS = 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:' +
  'TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:' +
  'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:' +
  'ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:' +
  'ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:' +
  'ECDHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:' +
  'HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA';
exports.DEFAULT_ECDH_CURVE = 'auto';
exports.DEFAULT_MIN_VERSION = 'TLSv1.2';
exports.DEFAULT_MAX_VERSION = 'TLSv1.3';
if (Array.isArray(process.execArgv)) {
  for (const a of process.execArgv) {
    if (a === '--tls-min-v1.0') exports.DEFAULT_MIN_VERSION = 'TLSv1';
    else if (a === '--tls-min-v1.1') exports.DEFAULT_MIN_VERSION = 'TLSv1.1';
    else if (a === '--tls-min-v1.2') exports.DEFAULT_MIN_VERSION = 'TLSv1.2';
    else if (a === '--tls-min-v1.3') exports.DEFAULT_MIN_VERSION = 'TLSv1.3';
    else if (a === '--tls-max-v1.2') exports.DEFAULT_MAX_VERSION = 'TLSv1.2';
    else if (a === '--tls-max-v1.3') exports.DEFAULT_MAX_VERSION = 'TLSv1.3';
  }
}

// Internal symbols / maps.
const kConnectOptions = Symbol('tlsConnectOptions');
const kHandshakeTimeout = Symbol('tlsHandshakeTimeout');
const kSNICallback = Symbol('tlsSNICallback');
const kEnableTrace = Symbol('tlsEnableTrace');
const kPskCallback = Symbol('tlsPskCallback');
const kPskIdentityHint = Symbol('tlsPskIdentityHint');
const kAllowRenegotiation = Symbol('tlsAllowRenegotiation');
const kSecureContext = Symbol('tlsSecureContext');
const kIsVerified = Symbol('tlsIsVerified');
const kPendingSession = Symbol('tlsPendingSession');
const kErrorEmitted = Symbol('tlsErrorEmitted');
const kRes = Symbol('tlsRes');

// ssl_id -> socket, ctx_id -> server/socket (for C callbacks).
const sslSockets = new Map();
const sslSniNames = new Map();
const ctxSockets = new Map();
const ctxServers = new Map();

// ---------------------------------------------------------------------------
// Cipher list processing (Node's internal/tls/secure-context.js).
// ---------------------------------------------------------------------------

function processCiphers(ciphers, name) {
  const list = String(ciphers ?? '').split(':');
  const cipherList = list.filter((c) => {
    if (c.length === 0) return false;
    if (c.startsWith('TLS_')) return false;
    if (c.startsWith('!TLS_')) return false;
    return true;
  }).join(':');
  const cipherSuites = list.filter((c) => {
    if (c.length === 0) return false;
    if (c.startsWith('TLS_')) return true;
    if (c.startsWith('!TLS_')) return true;
    return false;
  }).join(':');
  if (cipherSuites === '' && cipherList === '') {
    throw new codes.ERR_INVALID_ARG_VALUE(name, ciphers);
  }
  return { cipherList, cipherSuites };
}

function validateOpenSSLEngineOptions(options) {
  if (options.clientCertEngine != null || options.privateKeyEngine != null ||
      options.privateKeyIdentifier != null) {
    throw ERR_CRYPTO_CUSTOM_ENGINE_NOT_SUPPORTED();
  }
}

function validateKeyOrCertOption(name, value) {
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) {
    throw new codes.ERR_INVALID_ARG_TYPE(name,
      ['string', 'Buffer', 'TypedArray', 'DataView'], value);
  }
}

function validateBuffer(value, name) {
  if (!(value instanceof ArrayBuffer) &&
      !(ArrayBuffer.isView(value))) {
    throw new codes.ERR_INVALID_ARG_TYPE(name,
      ['Buffer', 'TypedArray', 'DataView', 'ArrayBuffer'], value);
  }
}

// ---------------------------------------------------------------------------
// SecureContext
// ---------------------------------------------------------------------------

function toV(which, v, def) {
  if (v == null) v = def;
  if (v === 'TLSv1') return TLS1_VERSION;
  if (v === 'TLSv1.1') return TLS1_1_VERSION;
  if (v === 'TLS1') return TLS1_VERSION;
  if (v === 'TLSv1.2') return TLS1_2_VERSION;
  if (v === 'TLSv1.3') return TLS1_3_VERSION;
  throw ERR_TLS_INVALID_PROTOCOL_VERSION(v, which);
}

let defaultCACerts = null;
let extraCACertsLoaded = false;
let extraCACertsData = null;

function getExtraCACerts() {
  if (!extraCACertsLoaded) {
    extraCACertsLoaded = true;
    const extraCaFile = process.env.NODE_EXTRA_CA_CERTS;
    if (extraCaFile) {
      try {
        extraCACertsData = require('fs').readFileSync(extraCaFile);
      } catch {
        extraCACertsData = null;
      }
    }
  }
  return extraCACertsData;
}

function SecureContext(secureProtocol, secureOptions, minVersion, maxVersion,
                       isServer) {
  if (!(this instanceof SecureContext)) {
    return new SecureContext(secureProtocol, secureOptions, minVersion,
      maxVersion, isServer);
  }
  if (secureProtocol) {
    if (minVersion != null) {
      throw ERR_TLS_PROTOCOL_VERSION_CONFLICT(minVersion, secureProtocol);
    }
    if (maxVersion != null) {
      throw ERR_TLS_PROTOCOL_VERSION_CONFLICT(maxVersion, secureProtocol);
    }
  }
  const minV = toV('minimum', minVersion, exports.DEFAULT_MIN_VERSION);
  const maxV = toV('maximum', maxVersion, exports.DEFAULT_MAX_VERSION);

  this.context = tlsBinding.createContext(isServer ? 1 : 0);
  tlsBinding.setMinProto(this.context, minV);
  tlsBinding.setMaxProto(this.context, maxV);
  if (secureOptions) {
    validateNumber(secureOptions, 'secureOptions');
    tlsBinding.setOptions(this.context, secureOptions);
  }
}
exports.SecureContext = SecureContext;

function configSecureContext(ctxId, options, name = 'options') {
  validateObject(options, name);
  validateOpenSSLEngineOptions(options);

  const {
    ca, cert, crl, dhparam, key, passphrase, pfx, sessionIdContext,
    sessionTimeout, sigalgs, ticketKeys,
  } = options;
  const ecdhCurve = options.ecdhCurve === undefined
    ? (exports.DEFAULT_ECDH_CURVE || 'auto') : options.ecdhCurve;
  const ciphers = options.ciphers === undefined ? exports.DEFAULT_CIPHERS
    : options.ciphers;

  if (ciphers !== undefined && ciphers !== null) {
    validateString(ciphers, `${name}.ciphers`);
  }

  const { cipherList, cipherSuites } = processCiphers(ciphers,
    `${name}.ciphers`);
  if (cipherSuites !== '') tlsBinding.setCipherSuites(ctxId, cipherSuites);
  if (cipherList !== '') tlsBinding.setCipherList(ctxId, cipherList);
  if (cipherList === '' && tlsBinding.getMinProto(ctxId) < TLS1_3_VERSION &&
      tlsBinding.getMaxProto(ctxId) > TLS1_2_VERSION) {
    tlsBinding.setMinProto(ctxId, TLS1_3_VERSION);
  }

  if (ca) {
    const certs = Array.isArray(ca) ? ca : [ca];
    for (const c of certs) {
      validateKeyOrCertOption(`${name}.ca`, c);
      tlsBinding.addCACert(ctxId, c);
    }
  } else if (defaultCACerts !== null && defaultCACerts.length > 0) {
    for (const c of defaultCACerts) tlsBinding.addCACert(ctxId, c);
  } else {
    tlsBinding.addRootCerts(ctxId);
    const extraCA = getExtraCACerts();
    if (extraCA) tlsBinding.addCACert(ctxId, extraCA);
  }

  if (cert) {
    const certs = Array.isArray(cert) ? cert : [cert];
    for (const c of certs) {
      validateKeyOrCertOption(`${name}.cert`, c);
      tlsBinding.setCert(ctxId, c);
    }
  }

  if (key) {
    if (Array.isArray(key)) {
      for (const val of key) {
        const pem = (val && val.pem !== undefined) ? val.pem : val;
        const pass = (val && val.passphrase !== undefined)
          ? val.passphrase : passphrase;
        validateKeyOrCertOption(`${name}.key`, pem);
        if (pass !== undefined && pass !== null) {
          validateString(pass, `${name}.passphrase`);
        }
        tlsBinding.setKey(ctxId, pem, pass == null ? '' : pass);
      }
    } else {
      validateKeyOrCertOption(`${name}.key`, key);
      if (passphrase !== undefined && passphrase !== null) {
        validateString(passphrase, `${name}.passphrase`);
      }
      tlsBinding.setKey(ctxId, key, passphrase == null ? '' : passphrase);
    }
  }

  if (sigalgs !== undefined && sigalgs !== null) {
    validateString(sigalgs, `${name}.sigalgs`);
    if (sigalgs === '') {
      throw new codes.ERR_INVALID_ARG_VALUE(`${name}.sigalgs`, sigalgs);
    }
    tlsBinding.setSigalgs(ctxId, sigalgs);
  }

  validateString(ecdhCurve, `${name}.ecdhCurve`);
  tlsBinding.setEcdhCurve(ctxId, ecdhCurve);

  if (dhparam !== undefined && dhparam !== null) {
    validateKeyOrCertOption(`${name}.dhparam`, dhparam);
    tlsBinding.setDHParam(ctxId, dhparam);
  }

  // Binding has no CRL support; ignore the option.
  void crl;
  // Binding has no PKCS12 support; ignore the option.
  void pfx;

  if (sessionIdContext !== undefined && sessionIdContext !== null) {
    validateString(sessionIdContext, `${name}.sessionIdContext`);
    tlsBinding.setSessionIdContext(ctxId, sessionIdContext);
  }

  if (ticketKeys !== undefined && ticketKeys !== null) {
    validateBuffer(ticketKeys, `${name}.ticketKeys`);
    if (ticketKeys.byteLength !== 48) {
      throw new codes.ERR_INVALID_ARG_VALUE(`${name}.ticketKeys`,
        ticketKeys.byteLength, 'must be exactly 48 bytes');
    }
    tlsBinding.setTicketKeys(ctxId, ticketKeys);
  }

  if (sessionTimeout !== undefined && sessionTimeout !== null) {
    validateInt32(sessionTimeout, `${name}.sessionTimeout`, 0);
    tlsBinding.setSessionTimeout(ctxId, sessionTimeout | 0);
  }
}

function createSecureContext(options, isServer = 0) {
  options = options == null ? {} : options;
  const { honorCipherOrder, minVersion, maxVersion, secureProtocol } = options;
  let { secureOptions } = options;
  if (honorCipherOrder) secureOptions |= SSL_OP_CIPHER_SERVER_PREFERENCE;
  const c = new SecureContext(secureProtocol, secureOptions,
    minVersion, maxVersion, isServer);
  configSecureContext(c.context, options);
  if (options.singleUse) c.singleUse = true;
  return c;
}
exports.createSecureContext = createSecureContext;

function getCiphers() {
  const raw = tlsBinding.getCiphers();
  const seen = new Set();
  const out = [];
  for (const name of raw) {
    const lower = String(name).toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out;
}
exports.getCiphers = getCiphers;

let cachedCiphers = null;
function getCiphersCached() {
  if (cachedCiphers === null) cachedCiphers = getCiphers();
  return cachedCiphers;
}
// Public API: memoized.
Object.defineProperty(exports, 'getCiphers', {
  value: function getCiphersPublic() { return getCiphersCached(); },
  writable: true, configurable: true, enumerable: true,
});
exports.getCiphers = getCiphersCached;

function getCACertificates(type = 'default') {
  validateString(type, 'type');
  switch (type) {
    case 'default':
      return defaultCACerts === null ? Object.freeze([])
        : Object.freeze(defaultCACerts.slice());
    case 'bundled':
    case 'system':
    case 'extra':
      return Object.freeze([]);
    default:
      throw new codes.ERR_INVALID_ARG_VALUE('type', type);
  }
}
exports.getCACertificates = getCACertificates;

function setDefaultCACertificates(certs) {
  if (!Array.isArray(certs)) {
    throw new codes.ERR_INVALID_ARG_TYPE('certs', 'Array', certs);
  }
  for (let i = 0; i < certs.length; i++) {
    if (typeof certs[i] !== 'string' && !(certs[i] instanceof Uint8Array)) {
      throw new codes.ERR_INVALID_ARG_TYPE(`certs[${i}]`,
        ['string', 'ArrayBufferView'], certs[i]);
    }
  }
  defaultCACertificatesFromUser = certs.slice();
  defaultCACerts = certs.slice();
}
exports.setDefaultCACertificates = setDefaultCACertificates;
let defaultCACertificatesFromUser = null;
void defaultCACertificatesFromUser;

Object.defineProperty(exports, 'rootCertificates', {
  get() { return Object.freeze([]); },
  enumerable: true,
  configurable: true,
});

Object.defineProperty(exports, 'getCertificateCompressionAlgorithms', {
  value: function () { return Object.freeze({}); },
  enumerable: true,
});

// ---------------------------------------------------------------------------
// ALPN helpers
// ---------------------------------------------------------------------------

function convertProtocols(protocols) {
  const lens = new Array(protocols.length);
  const total = protocols.reduce((p, c, i) => {
    const len = Buffer.byteLength(c);
    if (len === 0) {
      throw new codes.ERR_INVALID_ARG_VALUE(`protocols[${i}]`, c,
        'must be a non-empty string');
    }
    if (len > 255) {
      throw new codes.ERR_OUT_OF_RANGE(
        `The byte length of the protocol at index ${i} exceeds the maximum length.`,
        '<= 255', len);
    }
    lens[i] = len;
    return p + 1 + len;
  }, 0);
  const buff = Buffer.alloc(total);
  let offset = 0;
  for (let i = 0; i < protocols.length; i++) {
    buff[offset++] = lens[i];
    buff.write(protocols[i], offset);
    offset += lens[i];
  }
  return buff;
}

function validateALPNBuffer(buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const len = buffer[offset];
    if (len === 0) {
      throw new codes.ERR_INVALID_ARG_VALUE('ALPNProtocols', buffer,
        'must not contain zero-length protocol');
    }
    if (offset + 1 + len > buffer.length) {
      throw new codes.ERR_INVALID_ARG_VALUE('ALPNProtocols', buffer,
        'contains truncated protocol');
    }
    offset += 1 + len;
  }
}

exports.convertALPNProtocols = function convertALPNProtocols(protocols, out) {
  if (Array.isArray(protocols)) {
    out.ALPNProtocols = convertProtocols(protocols);
  } else if (protocols instanceof Uint8Array) {
    const buf = Buffer.from(protocols);
    validateALPNBuffer(buf);
    out.ALPNProtocols = buf;
  } else if (ArrayBuffer.isView(protocols)) {
    const buf = Buffer.from(protocols.buffer.slice(
      protocols.byteOffset, protocols.byteOffset + protocols.byteLength));
    validateALPNBuffer(buf);
    out.ALPNProtocols = buf;
  }
};

function parseAlpnWire(wire) {
  const list = [];
  let offset = 0;
  while (offset < wire.length) {
    const len = wire[offset];
    if (offset + 1 + len > wire.length) break;
    list.push(Buffer.from(wire.buffer, wire.byteOffset + offset + 1,
      len).toString('latin1'));
    offset += 1 + len;
  }
  return list;
}

// ---------------------------------------------------------------------------
// checkServerIdentity (faithful port of Node v24 lib/tls.js)
// ---------------------------------------------------------------------------

function unfqdn(host) { return host.replace(/[.]$/, ''); }

function toLowerCaseAscii(c) {
  return String.fromCharCode(32 + c.charCodeAt(0));
}

function splitHost(host) {
  return unfqdn(host).replace(/[A-Z]/g, toLowerCaseAscii).split('.');
}

function checkHostPart(hostParts, pattern, wildcards) {
  if (!pattern) return false;
  const patternParts = splitHost(pattern);
  if (hostParts.length !== patternParts.length) return false;
  if (patternParts.includes('')) return false;
  const isBad = (s) => /[^\u0021-\u007F]/u.test(s);
  if (patternParts.some(isBad)) return false;
  for (let i = hostParts.length - 1; i > 0; i -= 1) {
    if (hostParts[i] !== patternParts[i]) return false;
  }
  const hostSubdomain = hostParts[0];
  const patternSubdomain = patternParts[0];
  const patternSubdomainParts = patternSubdomain.split('*', 3);
  if (patternSubdomainParts.length === 1 ||
      patternSubdomain.includes('xn--')) {
    return hostSubdomain === patternSubdomain;
  }
  if (!wildcards) return false;
  if (patternSubdomainParts.length > 2) return false;
  if (patternParts.length <= 2) return false;
  const prefix = patternSubdomainParts[0];
  const suffix = patternSubdomainParts[1];
  if (prefix.length + suffix.length > hostSubdomain.length) return false;
  if (!hostSubdomain.startsWith(prefix)) return false;
  if (!hostSubdomain.endsWith(suffix)) return false;
  return true;
}

const jsonStringPattern =
  /^"(?:[^"\\\x00-]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/;

function splitEscapedAltNames(altNames) {
  const result = [];
  let currentToken = '';
  let offset = 0;
  while (offset !== altNames.length) {
    const nextSep = altNames.indexOf(',', offset);
    const nextQuote = altNames.indexOf('"', offset);
    if (nextQuote !== -1 && (nextSep === -1 || nextQuote < nextSep)) {
      currentToken += altNames.substring(offset, nextQuote);
      const match = jsonStringPattern.exec(altNames.substring(nextQuote));
      if (!match) throw new ERR_TLS_CERT_ALTNAME_FORMAT();
      currentToken += JSON.parse(match[0]);
      offset = nextQuote + match[0].length;
    } else if (nextSep !== -1) {
      currentToken += altNames.substring(offset, nextSep);
      result.push(currentToken);
      currentToken = '';
      offset = nextSep + 2;
    } else {
      currentToken += altNames.substring(offset);
      offset = altNames.length;
    }
  }
  result.push(currentToken);
  return result;
}

// Minimal host normalization: ASCII hostnames are lowercased; non-ASCII goes
// through the URL parser (punycode). Returns '' for invalid hosts.
function domainToASCII(domain) {
  if (typeof domain !== 'string') return '';
  if (/^[\x20-\x7E]*$/.test(domain)) return domain.toLowerCase();
  try {
    return new URL('http://' + domain).hostname;
  } catch {
    return '';
  }
}

function canonicalizeIPv4(input) {
  const s = `${input}`;
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let out = '';
  for (let i = 0; i < 4; i++) {
    const part = parts[i];
    if (part.length === 0 || part.length > 3) return null;
    if (/^0\d+$/.test(part)) return null; // leading zeros
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out += (i ? '.' : '') + String(n);
  }
  return out;
}

function expandIPv6(ip) {
  ip = ip.replace(/^\[|\]$/g, '').split('%')[0];
  if (ip.length === 0) return null;
  const parts = ip.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] === '' ? [] : parts[0].split(':');
  const tail = parts.length === 2
    ? (parts[1] === '' ? [] : parts[1].split(':')) : [];
  if (parts.length === 1) {
    if (head.length !== 8) return null;
  } else if (head.length + tail.length > 7) {
    return null;
  }
  const groups = [];
  const parseGroup = (g) => {
    if (g.includes('.')) {
      const v4 = canonicalizeIPv4(g);
      if (v4 === null) return null;
      const octets = v4.split('.').map(Number);
      return [((octets[0] << 8) | octets[1]), ((octets[2] << 8) | octets[3])];
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    return [parseInt(g, 16)];
  };
  for (const g of head) {
    const parsed = parseGroup(g);
    if (!parsed) return null;
    for (const v of parsed) groups.push(v);
  }
  for (const g of tail) {
    const parsed = parseGroup(g);
    if (!parsed) return null;
    groups.push(parsed[0]);
    if (parsed[1] !== undefined) groups.push(parsed[1]);
  }
  const fill = 8 - groups.length;
  if (parts.length === 1) {
    if (groups.length !== 8) return null;
  } else if (fill < 1 || groups.length > 8) {
    return null;
  }
  // Insert the zero run at the position of '::'.
  const headCount = head.length === 0 ? 0 : head.length;
  const headGroupCount = groups.length - tail.length;
  void headCount;
  const out = [];
  const headGroupLen = (function countGroups(h) {
    let n = 0;
    for (const g of h) {
      n += g.includes('.') ? 2 : 1;
    }
    return n;
  })(head);
  for (let i = 0; i < headGroupLen; i++) out.push(groups[i]);
  for (let i = 0; i < fill; i++) out.push(0);
  for (let i = headGroupLen; i < groups.length; i++) out.push(groups[i]);
  if (out.length !== 8) return null;
  return out;
}

function canonicalizeIPv6(ip) {
  const groups = expandIPv6(ip);
  if (groups === null) return null;
  const hex = groups.map((g) => g.toString(16));
  // RFC 5952 canonical compression.
  let bestStart = -1; let bestLen = 0;
  let curStart = -1; let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) { curStart = i; curLen = 1; } else curLen++;
      if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
    } else {
      curStart = -1; curLen = 0;
    }
  }
  if (bestLen >= 2) {
    const head = hex.slice(0, bestStart);
    const tail = hex.slice(bestStart + bestLen);
    if (head.length === 0) return '::' + (tail.length ? ':' + tail.join(':') : '');
    if (tail.length === 0) return head.join(':') + '::';
    return head.join(':') + '::' + tail.join(':');
  }
  return hex.join(':');
}

function canonicalizeIP(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) return canonicalizeIPv4(ip);
  if (fam === 6) return canonicalizeIPv6(ip);
  return null;
}

const forbiddenHostCodePoint =
  /[\u0000\u0009\u000A\u000D\u0020#%/:<>?[\\]\\]^|]/;
exports.checkServerIdentity = function checkServerIdentity(hostname, cert) {
  const subject = cert.subject;
  const altNames = cert.subjectaltname;
  const dnsNames = [];
  const ips = [];

  hostname = '' + hostname;
  const hostnameASCII = domainToASCII(hostname);
  hostname = unfqdn(hostname);
  const hostnameASCIIWithoutFQDN = unfqdn(hostnameASCII);
  const hostnameIsIP = net.isIP(hostname);
  const hostnameASCIIIsIP = net.isIP(hostnameASCIIWithoutFQDN);

  if (!hostnameIsIP && forbiddenHostCodePoint.test(hostname)) {
    return new ERR_TLS_CERT_ALTNAME_INVALID(
      'Host contains a forbidden host code point', hostname, cert);
  }

  if (altNames) {
    const splitAltNames = altNames.includes('"')
      ? splitEscapedAltNames(altNames) : altNames.split(', ');
    splitAltNames.forEach((name) => {
      if (name.startsWith('DNS:')) {
        dnsNames.push(name.slice(4));
      } else if (name.startsWith('IP Address:')) {
        ips.push(canonicalizeIP(name.slice(11)));
      }
    });
  }

  if (!hostnameIsIP && hostnameASCIIIsIP) {
    return new ERR_TLS_CERT_ALTNAME_INVALID(
      'Host is a non-canonical IP address', hostname, cert);
  }

  let valid = false;
  let reason = 'Unknown reason';

  if (hostnameIsIP) {
    valid = ips.includes(canonicalizeIP(hostname));
    if (!valid) {
      reason = `IP: ${hostname} is not in the cert's list: ` + ips.join(', ');
    }
  } else if (dnsNames.length > 0 || (subject && subject.CN)) {
    const hostParts = splitHost(hostnameASCIIWithoutFQDN);
    const wildcard = (pattern) => checkHostPart(hostParts, pattern, true);
    if (dnsNames.length > 0) {
      valid = dnsNames.some(wildcard);
      if (!valid) {
        reason = `Host: ${hostname}. is not in the cert's altnames: ${altNames}`;
      }
    } else {
      const cn = subject.CN;
      if (Array.isArray(cn)) valid = cn.some(wildcard);
      else if (cn) valid = wildcard(cn);
      if (!valid) reason = `Host: ${hostname}. is not cert's CN: ${cn}`;
    }
  } else {
    reason = 'Cert does not contain a DNS name';
  }

  if (!valid) {
    return new ERR_TLS_CERT_ALTNAME_INVALID(reason, hostname, cert);
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// Certificate translation (Node's internal/tls/common.js).
// ---------------------------------------------------------------------------

function translatePeerCertificate(c) {
  if (!c) return null;
  if (c.issuerCertificate != null && c.issuerCertificate !== c) {
    c.issuerCertificate = translatePeerCertificate(c.issuerCertificate);
  }
  if (c.infoAccess != null && typeof c.infoAccess === 'string') {
    const info = c.infoAccess;
    c.infoAccess = { __proto__: null };
    info.replace(/([^\n:]*):([^\n]*)(?:\n|$)/g, (all, key, val) => {
      if (val.charCodeAt(0) === 0x22) val = JSON.parse(val);
      if (key in c.infoAccess) c.infoAccess[key].push(val);
      else c.infoAccess[key] = [val];
    });
  }
  return c;
}

// ---------------------------------------------------------------------------
// TLS record pump: shared between TLSSocket instances.
// ---------------------------------------------------------------------------

function drainOutgoing(socket) {
  const out = tlsBinding.drainOutgoing(socket._ssl);
  if (!out) return;
  socket._sendEncrypted(Buffer.from(out.buffer, out.byteOffset, out.length));
}

function createSSLError(msg) {
  const err = new Error(`SSL routines: ${msg}`);
  err.code = 'ERR_SSL_PROTOCOL_ERROR';
  return err;
}

// ---------------------------------------------------------------------------
// TLSSocket
// ---------------------------------------------------------------------------

class TLSSocket extends net.Socket {
  constructor(socket, opts) {
    const tlsOptions = Object.assign({}, opts);

    const wrapStream = Boolean(socket && (socket.encrypted || socket._handleId === null || socket._handleId === undefined));
    let ctorOpts;
    if (socket && !wrapStream) {
      // Server side (or plain net.Socket): adopt the raw socket's TCP handle.
      ctorOpts = {
        handle: socket._handleId,
        allowHalfOpen: socket.allowHalfOpen,
        highWaterMark: tlsOptions.highWaterMark,
        noDelay: tlsOptions.noDelay,
        keepAlive: tlsOptions.keepAlive,
        keepAliveInitialDelay: tlsOptions.keepAliveInitialDelay,
        pauseOnConnect: tlsOptions.pauseOnConnect,
      };
    } else {
      ctorOpts = {
        allowHalfOpen: socket ? false : tlsOptions.allowHalfOpen,
        highWaterMark: tlsOptions.highWaterMark,
        noDelay: tlsOptions.noDelay,
        keepAlive: tlsOptions.keepAlive,
        keepAliveInitialDelay: tlsOptions.keepAliveInitialDelay,
      };
    }

    super(ctorOpts);
    Object.setPrototypeOf(this, TLSSocket.prototype);
    this._wrappedStream = null;

    if (socket && !wrapStream) {
      // Hand ownership of the handle to this socket; the raw socket must not
      // touch it anymore (its destroy() is then handle-safe).
      this._socketAdopted = socket;
      socket._handleId = null;
      socket.once('close', () => {
        if (!this.destroyed) this.destroy();
      });
    } else if (socket && wrapStream) {
      this._wrappedStream = socket;
      this.readable = true;
      this.writable = true;
      socket.on('data', (chunk) => {
        if (this._ssl == null || this.destroyed) return;
        tlsBinding.feedEncrypted(this._ssl, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        this._pump();
        this._pumpRead();
      });
      socket.on('end', () => {
        if (this._ssl != null && !this.destroyed) {
          this._pumpRead();
          this._onEof();
        }
      });
      socket.on('close', () => {
        if (!this.destroyed) this.destroy();
      });
      if (typeof socket.resume === 'function') socket.resume();
    }

    this._tlsOptions = tlsOptions;
    this._secureEstablished = false;
    this._securePending = false;
    this._newSessionPending = false;
    this._controlReleased = false;
    this.secureConnecting = true;
    this._SNICallback = null;
    this.servername = null;
    this.alpnProtocol = null;
    this.authorized = false;
    this.authorizationError = null;
    this[kRes] = null;
    this[kSecureContext] = null;
    this[kIsVerified] = false;
    this[kPendingSession] = null;
    this._pumping = false;
    this._pumpRequested = false;
    this._ssl = null;
    this._ctxId = null;
    this._ctxDestroyed = false;
    this._pendingTlsWrites = [];
    this._hsTimer = null;

    // Documented property to distinguish TLS sockets from plain ones.
    this.encrypted = true;

    // Proxy for API compatibility (Node: socket.ssl === TLSWrap handle).
    this.ssl = this;

    this.socket = socket ?? null;

    this.on('error', this._tlsError);

    this._init(socket);

    if (socket) {
      // Mirror the wrapped socket's connect lifecycle onto this socket.
      this.connecting = socket.connecting;
      if (socket.connecting) {
        socket.once('connect', () => {
          this.connecting = false;
          this.emit('connect');
          if (!this._secureEstablished) this._start();
        });
      } else {
        process.nextTick(() => {
          if (!this.destroyed && !this._secureEstablished && (!wrapStream || this._isServer)) this._start();
        });
      }
      socket.on('error', (err) => this._emitTLSError(err));
    }
  }

  _init(socket) {
    const options = this._tlsOptions;
    this.server = options.server;

    const requestCert = !!options.requestCert || !options.isServer;
    const rejectUnauthorized = !!options.rejectUnauthorized;
    this._requestCert = requestCert;
    this._rejectUnauthorized = rejectUnauthorized;

    // Secure context: use the provided one (client connect / server shared
    // creds) or build one from options.
    const context = options.secureContext ||
      createSecureContext(options, options.isServer ? 1 : 0);
    this[kSecureContext] = context;
    this._ctxId = context.context;

    this._ssl = tlsBinding.createSession(this._ctxId, options.isServer ? 1 : 0);
    sslSockets.set(this._ssl, this);

    tlsBinding.setVerifyMode(this._ssl, requestCert, rejectUnauthorized);

    if (!options.isServer && options.ALPNProtocols) {
      tlsBinding.setClientAlpn(this._ssl, options.ALPNProtocols);
    }

    // Server-side context-level callbacks (SNI / ALPN / keylog / sessions).
    if (options.isServer && this.server) {
      ctxServers.set(this._ctxId, this.server);
      const server = this.server;
      const ctxId = this._ctxId;

      // SNI: pick the per-name context (Node's SNICallback).
      tlsBinding.setSniCallback(ctxId, (sslId, servername) => {
        sslSniNames.set(sslId, servername);
        const cb = options.SNICallback || SNICallback;
        let result = 0;
        cb.call({ server, ssl: { _ssl: sslId } }, servername, (err, ctx) => {
          if (!err && ctx) result = (typeof ctx === 'number') ? ctx
            : (ctx && ctx.context) || 0;
        });
        return result;
      });

      // Server ALPN selection.
      if (typeof options.ALPNCallback === 'function') {
        tlsBinding.setAlpnSelect(ctxId, (cid, wire) => {
          const list = parseAlpnWire(wire);
          const name = sslSniNames.get(cid) || '';
          const selected = options.ALPNCallback.call(this, { servername: name, protocols: list });
          return list.includes(selected) ? selected : '';
        });
      } else if (options.ALPNProtocols && options.ALPNProtocols.length) {
        const serverProtos = (options.ALPNProtocols instanceof Uint8Array)
          ? parseAlpnWire(options.ALPNProtocols)
          : options.ALPNProtocols;
        tlsBinding.setAlpnSelect(ctxId, (cid, wire) => {
          const list = parseAlpnWire(wire);
          for (const pref of serverProtos) {
            if (list.includes(pref)) return pref;
          }
          return '';
        });
      }

      // Session events.
      if (server.listenerCount('newSession') > 0) {
        tlsBinding.enableSessionCallbacks(ctxId);
        tlsBinding.setNewSessionCallback(ctxId, (cid, id, pem) => {
          server.emit('newSession', Buffer.from(id.buffer, id.byteOffset,
            id.length), Buffer.from(pem.buffer, pem.byteOffset, pem.length));
        });
      }

      // Keylog.
      if (server.listenerCount('keylog') > 0) {
        tlsBinding.setKeylogCallback(ctxId, (sslId, line) => {
          const s = sslSockets.get(sslId);
          server.emit('keylog', line, s);
        });
      }
    } else {
      // Client: emit 'session' with the new session data (DER).
      tlsBinding.enableSessionCallbacks(this._ctxId);
      ctxSockets.set(this._ctxId, this);
      tlsBinding.setKeylogCallback(this._ctxId, (sslId, line) => {
        const s = sslSockets.get(sslId);
        if (s && s.listenerCount('keylog') > 0) s.emit('keylog', line);
      });
      tlsBinding.setNewSessionCallback(this._ctxId, (cid, id, pem) => {
        const s = sslSockets.get(sslIdFromCtx(cid, id));
        if (s) s._onClientSession(Buffer.from(pem.buffer, pem.byteOffset,
          pem.length));
      });
    }

    if (options.handshakeTimeout > 0) {
      this._hsTimer = setTimeout(() => {
        this._emitTLSError(ERR_TLS_HANDSHAKE_TIMEOUT());
      }, options.handshakeTimeout);
      if (this._hsTimer && this._hsTimer.unref) this._hsTimer.unref();
    }

    if (options.SNICallback && !options.isServer) {
      this._SNICallback = options.SNICallback;
    }
  }

  // ---------------------------------------------------------------- handshake

  _start() {
    if (this.connecting) {
      this.once('connect', () => this._start());
      return;
    }
    if (this._ssl == null) return;
    if (!this._reading && this._handleId !== null) {
      this._reading = true;
      try { netBinding.readStart(this._handleId); } catch {}
    }
    this._pump();
    this._pumpRead();
  }

  _finishInit() {
    if (this._ssl == null || this._secureEstablished) return;
    const alpn = tlsBinding.getALPNNegotiatedProtocol(this._ssl);
    this.alpnProtocol = alpn || null;
    if (this.servername === null) {
      this.servername = tlsBinding.getServername(this._ssl) || null;
    }
    this._secureEstablished = true;
    this._handshakeCount = tlsBinding.getHandshakeCount(this._ssl);
    if (this._hsTimer) { clearTimeout(this._hsTimer); this._hsTimer = null; }
    this.emit('secure');
    if (this._pendingTlsWrites.length > 0) {
      process.nextTick(() => {
        if (this.destroyed || this._ssl == null) return;
        const pw = this._pendingTlsWrites;
        this._pendingTlsWrites = [];
        for (const w of pw) w();
      });
    }
  }

  _onClientSession(session) {
    if (this[kIsVerified]) this.emit('session', session);
    else this[kPendingSession] = session;
  }

  // ------------------------------------------------------------------- stream

  _sendEncrypted(buf) {
    if (this._wrappedStream) {
      if (!this._wrappedStream.destroyed && this._wrappedStream.writable) {
        this._wrappedStream.write(buf);
      }
      return;
    }
    if (this._handleId === null) return;
    const token = netBinding.write(this._handleId, buf);
    if (token >= 0) this._writes.set(token, () => {});
  }

  _write(chunk, encoding, callback) {
    if (this.connecting || (!this._wrappedStream && this._handleId === null) || !this._secureEstablished) {
      // Queue until the TCP connection is up (net.js parity: bytesWritten is
      // already counted by SocketImpl.write).
      this._pendingTlsWrites.push(() => this._write(chunk, encoding, callback));
      return;
    }
    if (this._ssl == null) {
      callback(new codes.ERR_STREAM_DESTROYED('write'));
      return;
    }
    let data = typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8')
      : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    // SSL_write may consume less than the full buffer (fragmentation).
    let offset = 0;
    while (offset < data.length) {
      const slice = data.subarray(offset);
      const res = tlsBinding.writePlaintext(this._ssl, slice);
      const n = res.written | 0;
      if (n <= 0) {
        const err = new Error('write ECONNRESET');
        err.code = 'ECONNRESET';
        err.syscall = 'write';
        process.nextTick(callback, err);
        return;
      }
      offset += n;
      drainOutgoing(this);
    }
    callback();
  }

  _final(callback) {
    if (this.connecting) {
      this.once('connect', () => this._final(callback));
      return;
    }
    if (this._ssl != null) {
      tlsBinding.shutdown(this._ssl);
      drainOutgoing(this);
    }
    super._final(callback);
  }

  _onDecrypted(buf) {
    this.bytesRead += buf.length;
    this.push(buf);
  }

  _onEof() {
    if (!this.readableEnded) {
      this.push(null);
      this.read(0);
    }
    if (!this.allowHalfOpen && !this.destroyed) this.end();
    process.nextTick(() => this._checkEofTeardown());
  }

  _destroy(err, callback) {
    this._destroySSL();
    if (this._hsTimer) { clearTimeout(this._hsTimer); this._hsTimer = null; }
    if (this._wrappedStream && !this._wrappedStream.destroyed) {
      this._wrappedStream.destroy();
    }
    if (this._socketAdopted && !this._socketAdopted.destroyed) {
      this._socketAdopted.destroy();
    }
    super._destroy(err, callback);
  }

  _destroySSL() {
    if (this._ssl != null) {
      sslSockets.delete(this._ssl);
      tlsBinding.destroySession(this._ssl);
      this._ssl = null;
    }
    if (this._ctxId != null && this._ctxDestroyed === false) {
      const ctx = this[kSecureContext];
      if (ctx && ctx.singleUse) {
        tlsBinding.destroyContext(this._ctxId);
        this._ctxDestroyed = true;
      }
    }
  }

  // ----------------------------------------------------------- binding events

  _onNetEvent(type, data, code, extra) {
    if (type === 0) {
      // Encrypted bytes from the peer: feed OpenSSL, pump, read plaintext.
      // Never call super — raw encrypted bytes must not reach the readable.
      tlsBinding.feedEncrypted(this._ssl, Buffer.isBuffer(data)
        ? data : Buffer.from(data));
      this._pump();
      this._pumpRead();
      return;
    }
    if (type === 1) {
      super._onNetEvent(type, data, code, extra);
      if (!this._secureEstablished) this._start();
      return;
    }
    if (type === 3) {
      // Peer FIN. Flush any decrypted data, then EOF (close_notify).
      this._pumpRead();
      this._onEof();
      return;
    }
    // types 2 (close), 4 (error), 6 (write), 7 (shutdown): net.Socket parity.
    super._onNetEvent(type, data, code, extra);
  }

  // ------------------------------------------------------------- TLS API

  _tlsError(err) {
    this.emit('_tlsError', err);
    if (this._controlReleased) return err;
    return null;
  }

  _emitTLSError(err) {
    this._hadError = true;
    drainOutgoing(this);
    const e = this._tlsError(err);
    if (e) this.emit('error', e);
    if (!this.destroyed) this.destroy();
  }

  _releaseControl() {
    if (this._controlReleased) return false;
    this._controlReleased = true;
    this.removeListener('error', this._tlsError);
    return true;
  }

  _tlsHandle() { return this._ssl; }

  _tlsProxy(name, args) {
    if (this._ssl == null) return null;
    return tlsBinding[name](this._ssl, ...args);
  }

  getPeerCertificate(detailed) {
    const cert = this._tlsProxy('getPeerCertificate', [!!detailed]);
    return cert === null ? null : translatePeerCertificate(cert);
  }

  getCertificate() {
    const cert = this._tlsProxy('getCertificate', []);
    return cert === null ? null : translatePeerCertificate(cert);
  }

  getPeerX509Certificate() { return undefined; }
  getX509Certificate() { return undefined; }

  getCipher() { return this._tlsProxy('getCipher', []); }
  getProtocol() { return this._tlsProxy('getProtocol', []); }
  getSharedSigalgs() { return this._tlsProxy('getSharedSigalgs', []); }
  getEphemeralKeyInfo() { return this._tlsProxy('getEphemeralKeyInfo', []); }
  getFinished() {
    const f = this._tlsProxy('getFinished', []);
    return f === null ? null : Buffer.from(f.buffer, f.byteOffset, f.length);
  }
  getPeerFinished() {
    const f = this._tlsProxy('getPeerFinished', []);
    return f === null ? null : Buffer.from(f.buffer, f.byteOffset, f.length);
  }
  getTLSTicket() {
    const t = this._tlsProxy('getTicket', []);
    return t === null ? null : Buffer.from(t.buffer, t.byteOffset, t.length);
  }
  isSessionReused() { return !!this._tlsProxy('isSessionReused', []); }
  enableTrace() {}
  disableRenegotiation() {}

  setMaxSendFragment(size) {
    validateInt32(size, 'size');
    return this._tlsProxy('setMaxSendFragment', [size]) === true;
  }

  exportKeyingMaterial(length, label, context) {
    validateUint32(length, 'length', true);
    validateString(label, 'label');
    if (context !== undefined) validateBuffer(context, 'context');
    if (!this._secureEstablished) throw ERR_TLS_INVALID_STATE();
    const out = this._tlsProxy('exportKeyingMaterial',
      [length, label, context === undefined ? '' : context]);
    return out === null ? null : Buffer.from(out.buffer, out.byteOffset,
      out.length);
  }

  setServername(name) {
    validateString(name, 'name');
    if (this._tlsOptions.isServer) throw ERR_TLS_SNI_FROM_SERVER();
    if (this._ssl != null) {
      tlsBinding.setServername(this._ssl, name);
    }
  }

  setSession(session) {
    if (session === undefined || session === null) return;
    if (this._ssl != null) {
      tlsBinding.setSession(this._ssl, Buffer.from(session));
    }
  }

  getSession() {
    const s = this._tlsProxy('getSession', []);
    return s === null ? null : Buffer.from(s.buffer, s.byteOffset, s.length);
  }

  setKeyCert(context) {
    if (this._ssl == null) return;
    const ctx = (context && typeof context.context === 'number')
      ? context
      : createSecureContext(context, this._tlsOptions.isServer ? 1 : 0);
    this._renegCtx = ctx;
    tlsBinding.setCtx(this._ssl, ctx.context);
  }

  renegotiate(options, callback) {
    validateObject(options, 'options');
    if (callback !== undefined) validateFunction(callback, 'callback');
    if (this.destroyed) return;
    if (this._tlsOptions.allowRenegotiation === false) {
      if (callback) process.nextTick(callback, ERR_TLS_RENEGOTIATION_DISABLED());
      return false;
    }
    let requestCert = !!this._requestCert;
    let rejectUnauthorized = !!this._rejectUnauthorized;
    if (options.requestCert !== undefined) requestCert = !!options.requestCert;
    if (options.rejectUnauthorized !== undefined) {
      rejectUnauthorized = !!options.rejectUnauthorized;
    }
    if (requestCert !== this._requestCert ||
        rejectUnauthorized !== this._rejectUnauthorized) {
      tlsBinding.setVerifyMode(this._ssl, requestCert, rejectUnauthorized);
      this._requestCert = requestCert;
      this._rejectUnauthorized = rejectUnauthorized;
    }
    this.write('');
    if (this._ssl == null || !tlsBinding.renegotiate(this._ssl)) {
      if (callback) {
        process.nextTick(callback, ERR_TLS_RENEGOTIATION_UNSUPPORTED());
      }
      return false;
    }
    drainOutgoing(this);
    if (callback) this.once('secure', () => callback(null));
    return true;
  }

  address() { return super.address(); }

  _pump() {
    const ssl = this._ssl;
    if (ssl == null) return;
    if (this._pumping) {
      this._pumpRequested = true;
      return;
    }
    this._pumping = true;
    try {
      do {
        this._pumpRequested = false;
        if (this._ssl == null) break;
        drainOutgoing(this);
        const res = tlsBinding.handshake(this._ssl);
        if (res.error) {
          this._emitTLSError(createSSLError(res.error));
          break;
        }
        if (res.done) {
          this._finishInit();
          if (!this.destroyed) drainOutgoing(this);
          break;
        }
        drainOutgoing(this);
        if (res.wantRead) break;
        // wantWrite: keep looping to drain + re-drive handshake.
      } while (this._pumpRequested || res.wantWrite);
    } finally {
      this._pumping = false;
    }
  }

  _pumpRead() {
    const ssl = this._ssl;
    if (ssl == null || this.destroyed || !this._secureEstablished) return;
    for (;;) {
      const res = tlsBinding.readDecrypted(ssl);
      if (!this.destroyed && this._ssl != null) drainOutgoing(this);
      if (res.data) {
        this._onDecrypted(Buffer.from(res.data.buffer, res.data.byteOffset,
          res.data.length));
      }
      if (res.error) {
        const err = new Error('socket hang up');
        err.code = 'ECONNRESET';
        err.errno = -4077;
        err.syscall = 'read';
        this._emitTLSError(err);
        break;
      }
      if (!this.destroyed && this._ssl != null) {
        const hc = tlsBinding.getHandshakeCount(this._ssl);
        if (hc > (this._handshakeCount || 0)) {
          this._handshakeCount = hc;
          this.emit('secure');
          if (this.destroyed || this._ssl == null) return;
        }
      }
      if (!res.data) break;
    }
    if (this.destroyed || this._ssl == null) return;
    const res = tlsBinding.readDecrypted(ssl);
    if (!this.destroyed && this._ssl != null) drainOutgoing(this);
    if (!this.destroyed && this._ssl != null) {
      const hc = tlsBinding.getHandshakeCount(this._ssl);
      if (hc > (this._handshakeCount || 0)) {
        this._handshakeCount = hc;
        this.emit('secure');
        if (this.destroyed || this._ssl == null) return;
      }
    }
    if (res.eof) this._onEof();
  }
}

// Node exposes the prototype chain net.Socket -> TLSSocket.

// Helper: map ctx callback (which passes session id) back to a socket.
// The binding's session callback passes (ctx_id, session_id, pem); the ctx
// map identifies the socket for client contexts.
function sslIdFromCtx(ctxId, sessionId) {
  const s = ctxSockets.get(ctxId);
  if (s) return s._ssl;
  return -1;
}

Object.setPrototypeOf(TLSSocket.prototype, net.Socket.prototype);
Object.setPrototypeOf(TLSSocket, net.Socket);
exports.TLSSocket = TLSSocket;

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function SNICallback(servername, callback) {
  const contexts = this.server._contexts;
  for (let i = contexts.length - 1; i >= 0; --i) {
    const elem = contexts[i];
    if (elem[0].test(servername)) {
      callback(null, elem[1]);
      return;
    }
  }
  callback(null, undefined);
}

function onServerSocketSecure() {
  if (this._requestCert) {
    const verifyCode = tlsBinding.verifyError(this._ssl);
    if (verifyCode) {
      this.authorizationError = verifyCode;
      if (this._rejectUnauthorized) {
        this.destroy();
        return;
      }
    } else if (!tlsBinding.hasPeerCertificate(this._ssl)) {
      this.authorizationError = 'UNABLE_TO_GET_ISSUER_CERT';
      if (this._rejectUnauthorized) {
        this.destroy();
        return;
      }
    } else {
      this.authorized = true;
    }
  }
  if (!this.destroyed && this._releaseControl()) {
    this.secureConnecting = false;
    this._tlsOptions.server.emit('secureConnection', this);
  }
}

function onSocketTLSError(err) {
  if (!this._controlReleased && !this[kErrorEmitted]) {
    this[kErrorEmitted] = true;
    this._tlsOptions.server.emit('tlsClientError', err, this);
  }
}

function onSocketClose(err) {
  if (err) return; // emitted with the error event already
  if (!this._controlReleased && !this[kErrorEmitted]) {
    this[kErrorEmitted] = true;
    const connReset = new Error('socket hang up');
    connReset.code = 'ECONNRESET';
    this._tlsOptions.server.emit('tlsClientError', connReset, this);
  }
}

function tlsConnectionListener(rawSocket) {
  const socket = new TLSSocket(rawSocket, {
    secureContext: this._sharedCreds,
    isServer: true,
    server: this,
    requestCert: this.requestCert,
    rejectUnauthorized: this.rejectUnauthorized,
    handshakeTimeout: this[kHandshakeTimeout],
    ALPNProtocols: this.ALPNProtocols,
    ALPNCallback: this.ALPNCallback,
    SNICallback: this[kSNICallback] || SNICallback,
    enableTrace: this[kEnableTrace],
    allowRenegotiation: this[kAllowRenegotiation],
    pauseOnConnect: this.pauseOnConnect,
  });

  socket.on('secure', onServerSocketSecure);
  if (this.listenerCount('keylog') > 0) {
    socket.on('keylog', (line) => {
      this.emit('keylog', line, socket);
    });
  }
  socket[kErrorEmitted] = false;
  socket.on('close', onSocketClose);
  socket.on('_tlsError', onSocketTLSError);
  socket.on('error', onSocketTLSError);
}

class Server extends net.Server {
  constructor(options, listener) {
    if (typeof options === 'function') {
      listener = options;
      options = {};
    } else if (options == null || typeof options === 'object') {
      options = options ?? {};
    } else {
      throw new codes.ERR_INVALID_ARG_TYPE('options', 'Object', options);
    }
    // Validate TLS options before handing the net options down.
    validateOpenSSLEngineOptions(options);

    super(options, tlsConnectionListener);
    Object.setPrototypeOf(this, new.target.prototype);

    this._contexts = [];
    this.requestCert = options.requestCert === true;
    this.rejectUnauthorized = options.rejectUnauthorized !== false;
    this.ALPNCallback = options.ALPNCallback;
    if (this.ALPNCallback && options.ALPNProtocols) {
      throw ERR_TLS_ALPN_CALLBACK_WITH_PROTOCOLS();
    }
    this.sessionTimeout = options.sessionTimeout;
    this.ticketKeys = options.ticketKeys;
    if (options.ALPNProtocols) {
      this.ALPNProtocols = null;
      exports.convertALPNProtocols(options.ALPNProtocols, this);
    }

    this.setSecureContext(options);

    this[kHandshakeTimeout] = options.handshakeTimeout ?? (120 * 1000);
    validateNumber(this[kHandshakeTimeout], 'options.handshakeTimeout');
    this[kSNICallback] = options.SNICallback;
    if (this[kSNICallback]) {
      validateFunction(this[kSNICallback], 'options.SNICallback');
    }
    this[kPskCallback] = options.pskCallback;
    this[kPskIdentityHint] = options.pskIdentityHint;
    this[kEnableTrace] = options.enableTrace;
    this[kAllowRenegotiation] = options.allowRenegotiation;

    if (listener) this.on('secureConnection', listener);
  }

  setSecureContext(options) {
    validateObject(options, 'options');
    validateOpenSSLEngineOptions(options);

    if (options.pfx) this.pfx = options.pfx; else this.pfx = undefined;
    if (options.key) this.key = options.key; else this.key = undefined;
    if (options.passphrase) this.passphrase = options.passphrase;
    else this.passphrase = undefined;
    if (options.cert) this.cert = options.cert; else this.cert = undefined;
    if (options.ca) this.ca = options.ca; else this.ca = undefined;
    if (options.minVersion) this.minVersion = options.minVersion;
    else this.minVersion = undefined;
    if (options.maxVersion) this.maxVersion = options.maxVersion;
    else this.maxVersion = undefined;
    if (options.secureProtocol) this.secureProtocol = options.secureProtocol;
    else this.secureProtocol = undefined;
    if (options.crl) this.crl = options.crl; else this.crl = undefined;
    this.sigalgs = options.sigalgs;
    if (options.ciphers) this.ciphers = options.ciphers;
    else this.ciphers = undefined;
    this.ecdhCurve = options.ecdhCurve;
    if (options.dhparam) this.dhparam = options.dhparam;
    else this.dhparam = undefined;
    if (options.honorCipherOrder !== undefined) {
      this.honorCipherOrder = !!options.honorCipherOrder;
    } else {
      this.honorCipherOrder = true;
    }
    const secureOptions = options.secureOptions || 0;
    if (secureOptions) this.secureOptions = secureOptions;
    else this.secureOptions = undefined;

    if (options.sessionIdContext) {
      this.sessionIdContext = options.sessionIdContext;
    } else {
      this.sessionIdContext = crypto.createHash('sha1')
        .update(process.argv.join(' '))
        .digest('hex')
        .slice(0, 32);
    }
    if (options.sessionTimeout) this.sessionTimeout = options.sessionTimeout;
    if (options.ticketKeys) this.ticketKeys = options.ticketKeys;

    this._sharedCreds = createSecureContext({
      pfx: this.pfx,
      key: this.key,
      passphrase: this.passphrase,
      cert: this.cert,
      ca: this.ca,
      ciphers: this.ciphers,
      sigalgs: this.sigalgs,
      ecdhCurve: this.ecdhCurve,
      dhparam: this.dhparam,
      minVersion: this.minVersion,
      maxVersion: this.maxVersion,
      secureProtocol: this.secureProtocol,
      secureOptions: this.secureOptions,
      honorCipherOrder: this.honorCipherOrder,
      crl: this.crl,
      sessionIdContext: this.sessionIdContext,
      ticketKeys: this.ticketKeys,
      sessionTimeout: this.sessionTimeout,
    }, 1);
  }

  getTicketKeys() {
    const keys = tlsBinding.getTicketKeys(this._sharedCreds.context);
    return keys === null ? null : Buffer.from(keys.buffer, keys.byteOffset,
      keys.length);
  }

  setTicketKeys(keys) {
    validateBuffer(keys, 'keys');
    if (keys.byteLength !== 48) {
      throw new codes.ERR_INVALID_ARG_VALUE('keys', keys.byteLength,
        'Session ticket keys must be a 48-byte buffer');
    }
    tlsBinding.setTicketKeys(this._sharedCreds.context, keys);
  }

  _getServerData() {
    return { ticketKeys: this.getTicketKeys().toString('hex') };
  }

  _setServerData(data) {
    this.setTicketKeys(Buffer.from(data.ticketKeys, 'hex'));
  }

  addContext(servername, context) {
    if (!servername) throw ERR_TLS_REQUIRED_SERVER_NAME();
    const re = new RegExp(`^${
      String(servername).replace(/([.^$+?\-\\[\]{}])/g, '\\$1')
        .split('*').join('[^.]*')}$`, 'i');
    let secureContext;
    if (context instanceof SecureContext) {
      secureContext = context;
    } else {
      validateObject(context, 'context');
      secureContext = createSecureContext(context, 1);
    }
    this._contexts.push([re, secureContext.context]);
  }
}
Object.setPrototypeOf(Server.prototype, net.Server.prototype);
Object.setPrototypeOf(Server, net.Server);
// Node's tls.Server is legacy-callable (works with and without `new`).
function makeCallable(ClassImpl) {
  function Callable(...args) {
    return new ClassImpl(...args);
  }
  Callable.prototype = ClassImpl.prototype;
  Object.defineProperty(Callable, 'name',
    { value: ClassImpl.name, configurable: true });
  Object.defineProperty(Callable, 'length',
    { value: ClassImpl.length, configurable: true });
  return Callable;
}

exports.Server = makeCallable(Server);

exports.createServer = function createServer(options, listener) {
  return new Server(options, listener);
};

// ---------------------------------------------------------------------------
// connect()
// ---------------------------------------------------------------------------

function normalizeConnectArgs(listArgs) {
  // Mirrors Node's tls.connect([port,] [host,] [options,] [cb]).
  const args = listArgs.slice();
  let cb = null;
  if (typeof args[args.length - 1] === 'function') cb = args.pop();
  let options;
  const first = args[0];
  if (typeof first === 'number') {
    options = {};
    options.port = validatePort(first, 'options.port');
    if (typeof args[1] === 'string') options.host = args[1];
    if (args[1] && typeof args[1] === 'object') Object.assign(options, args[1]);
    if (args[2] && typeof args[2] === 'object') Object.assign(options, args[2]);
  } else if (typeof first === 'string') {
    options = { path: first };
    if (args[1] && typeof args[1] === 'object') Object.assign(options, args[1]);
  } else if (first && typeof first === 'object') {
    options = Object.assign({}, first);
  } else {
    throw new codes.ERR_INVALID_ARG_TYPE('options',
      ['string', 'number', 'object'], first);
  }
  return cb ? [options, cb] : [options];
}

function getAllowUnauthorized() {
  return process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0';
}

function getSessionServerIdentity(options) {
  return options.servername || options.host;
}

function onConnectSecure() {
  const options = this[kConnectOptions];

  // Check the DHE parameter size against the minimum.
  const ekeyinfo = this.getEphemeralKeyInfo();
  if (ekeyinfo && ekeyinfo.type === 'DH' && ekeyinfo.size < options.minDHSize) {
    this.emit('error', ERR_TLS_DH_PARAM_SIZE(ekeyinfo.size));
    this.destroy();
    return;
  }

  let verifyError = tlsBinding.verifyError(this._ssl);
  let verifyObj = null;

  if (verifyError) {
    verifyObj = new Error(verifyError);
    verifyObj.code = verifyError;
  }

  // Verify that the server's identity matches its certificate names.
  if (!verifyError && !this.isSessionReused()) {
    const cert = this.getPeerCertificate(true);
    verifyObj = options.checkServerIdentity(getSessionServerIdentity(options),
      cert);
  }

  if (verifyObj) {
    this.authorized = false;
    this.authorizationError = verifyObj.code || verifyObj.message;
    if (options.rejectUnauthorized !== false) {
      this.destroy(verifyObj);
      return;
    }
  } else {
    this.authorized = true;
  }

  if (this._secureConnectEmitted) return;
  this._secureConnectEmitted = true;
  this.secureConnecting = false;
  this._releaseControl();
  this.emit('secureConnect');

  this[kIsVerified] = true;
  const session = this[kPendingSession];
  this[kPendingSession] = null;
  if (session) this.emit('session', session);

  this.removeListener('end', onConnectEnd);
}

function onConnectEnd() {
  if (!this._hadError) {
    const options = this[kConnectOptions];
    this._hadError = true;
    const error = new Error(
      'Client network socket disconnected before secure TLS connection was ' +
      'established');
    error.code = 'ECONNRESET';
    error.path = options.path;
    error.host = options.host;
    error.port = options.port;
    error.localAddress = options.localAddress;
    this.destroy(error);
  }
}

exports.connect = function connect(...args) {
  const norm = normalizeConnectArgs(args);
  let options = norm[0];
  const cb = norm[1];

  options = Object.assign({
    rejectUnauthorized: !getAllowUnauthorized(),
    ciphers: exports.DEFAULT_CIPHERS,
    checkServerIdentity: exports.checkServerIdentity,
    minDHSize: 1024,
  }, options);
  validateOpenSSLEngineOptions(options);
  validateFunction(options.checkServerIdentity, 'options.checkServerIdentity');
  validateNumber(options.minDHSize, 'options.minDHSize', 1);

  const context = options.secureContext || createSecureContext(options, 0);

  if (options.servername && net.isIP(options.servername)) {
    throw new codes.ERR_INVALID_ARG_VALUE('options.servername',
      options.servername,
      'Setting the TLS ServerName to an IP address is not permitted.');
  }

  if (options.ALPNProtocols) {
    exports.convertALPNProtocols(options.ALPNProtocols, options);
  }

  const tlssock = new TLSSocket(options.socket, {
    allowHalfOpen: options.allowHalfOpen,
    pipe: !!options.path,
    secureContext: context,
    isServer: false,
    requestCert: true,
    rejectUnauthorized: options.rejectUnauthorized !== false,
    session: options.session,
    ALPNProtocols: options.ALPNProtocols,
    requestOCSP: options.requestOCSP,
    enableTrace: options.enableTrace,
    allowRenegotiation: options.allowRenegotiation,
    pskCallback: options.pskCallback,
    highWaterMark: options.highWaterMark,
    onread: options.onread,
    signal: options.signal,
    noDelay: options.noDelay,
    keepAlive: options.keepAlive,
    keepAliveInitialDelay: options.keepAliveInitialDelay,
  });

  options.rejectUnauthorized = options.rejectUnauthorized !== false;
  tlssock[kConnectOptions] = options;

  if (cb) tlssock.once('secureConnect', cb);

  if (options.session) tlssock.setSession(options.session);

  let sni = options.servername;
  if (sni === undefined && options.host && !net.isIP(options.host)) {
    sni = domainToASCII(options.host);
  }
  if (sni === undefined && options.hostname && !net.isIP(options.hostname)) {
    sni = domainToASCII(options.hostname);
  }
  if (sni) tlssock.setServername(sni);

  if (!options.socket) {
    if (options.timeout) tlssock.setTimeout(options.timeout);
    tlssock.connect(options, tlssock._start.bind(tlssock));
  }

  tlssock._releaseControl();

  if (options.socket) tlssock._start();

  tlssock.on('secure', onConnectSecure);
  tlssock.prependListener('end', onConnectEnd);

  return tlssock;
};
