'use strict';

// Cork dns module — Node-compatible dns / dns.promises over libuv
// (internalBinding('dns'), see binding_net.cpp's DNS half).

const binding = internalBinding('dns');
const { validateFunction, validateString } = require('internal/validators');

// Node's dns flags (net constants).
const V4MAPPED = exports.VERBATIM ? 0 : 32;
const ADDRCONFIG = 8;
const ALL = 16;
const VERBATIM = 64;
const NODATA = 'ENODATA';
const FORMERR = 'EFORMERR';
const SERVFAIL = 'ESERVFAIL';
const NOTFOUND = 'ENOTFOUND';
const NOTIMP = 'ENOTIMP';
const REFUSED = 'EREFUSED';
const BADQUERY = 'EBADQUERY';
const BADNAME = 'EBADNAME';
const BADFAMILY = 'EBADFAMILY';
const BADRESP = 'EBADRESP';
const CONNREFUSED = 'ECONNREFUSED';
const TIMEOUT = 'ETIMEOUT';
const EOF = 'EOF';
const FILE = 'EFILE';
const NOMEM = 'ENOMEM';
const DESTRUCTION = 'EDESTROYED';
const BADSTR = 'EBADSTR';
const BADFLAGS = 'EBADFLAGS';
const NONAME = 'ENONAME';
const BADHINTS = 'EBADHINTS';
const NOTINITIALIZED = 'ENOTINITIALIZED';
const LOADIPHLPAPI = 'ELOADIPHLPAPI';
const ADDRGETNETWORKPARAMS = 'EADDRGETNETWORKPARAMS';
const CANCELLED = 'ECANCELLED';

// ---------------------------------------------------------------------------
// lookup(hostname, [options], [callback])
//   options: { family, hints, all, verbatim, order }
//   callback(err, address, family) — or (err, addresses[]) with all:true
// ---------------------------------------------------------------------------

function lookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateString(hostname, 'hostname');
  validateFunction(callback, 'callback');
  options = options || {};
  let family = options.family ?? 0;
  if (family === 'IPv4') family = 4;
  if (family === 'IPv6') family = 6;
  let hints = options.hints ?? 0;
  if (options.all) hints |= ALL;
  if (options.verbatim) hints |= VERBATIM;
  const all = !!options.all;
  binding.lookup(hostname, family | 0, hints, (err, address, family2) => {
    if (err) { callback(err); return; }
    if (all) callback(null, address);
    else callback(null, address, family2);
  });
}

// lookupService(address, port, [options], callback)
//   callback(err, hostname, service)
function lookupService(address, port, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  binding.lookupService(address, port, (err, hostname, service) => {
    callback(err, hostname, service);
  });
}

// The binding.lookup signature is (host, family, hints, all, cb).
function lookupAll(host, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  validateFunction(callback, 'callback');
  options = options || {};
  let family = options.family ?? 0;
  binding.lookup(host, family | 0, (options.hints ?? 0) | ALL, (err, addresses) => {
    if (err) { callback(err); return; }
    callback(null, addresses);
  });
}

// resolveX are stubs: Cork has no c-ares resolver; dns.lookup covers the
// getaddrinfo path Node's tests exercise.
function notImplemented(name) {
  return function () {
    const cb = arguments[arguments.length - 1];
    if (typeof cb === 'function') {
      const err = new Error(`dns.${name} is not implemented in Cork`);
      err.code = 'ENOTIMPL';
      process.nextTick(() => cb(err));
    }
  };
}

const promisesApi = {
  lookup(hostname, options) {
    return new Promise((resolve, reject) => {
      lookup(hostname, options, (err, address, family) => {
        if (err) reject(err);
        else resolve(options && options.all ? address : { address, family });
      });
    });
  },
  lookupService(address, port, options) {
    return new Promise((resolve, reject) => {
      lookupService(address, port, options, (err, hostname, service) => {
        if (err) reject(err);
        else resolve({ hostname, service });
      });
    });
  },
  resolve: notImplemented('resolve'),
  resolve4: notImplemented('resolve4'),
  resolve6: notImplemented('resolve6'),
  resolveAny: notImplemented('resolveAny'),
  resolveCname: notImplemented('resolveCname'),
  resolveMx: notImplemented('resolveMx'),
  resolveNaptr: notImplemented('resolveNaptr'),
  resolveNs: notImplemented('resolveNs'),
  resolvePtr: notImplemented('resolvePtr'),
  resolveSoa: notImplemented('resolveSoa'),
  resolveSrv: notImplemented('resolveSrv'),
  resolveTxt: notImplemented('resolveTxt'),
  reverse: notImplemented('reverse'),
  getServers: () => [],
  setServers: () => {},
  setDefaultResultOrder: () => {},
  getDefaultResultOrder: () => 'ipv4first',
};

module.exports = {
  lookup,
  lookupService,
  lookup: lookup,
  resolve: notImplemented('resolve'),
  resolve4: notImplemented('resolve4'),
  resolve6: notImplemented('resolve6'),
  resolveAny: notImplemented('resolveAny'),
  resolveCname: notImplemented('resolveCname'),
  resolveMx: notImplemented('resolveMx'),
  resolveNaptr: notImplemented('resolveNaptr'),
  resolveNs: notImplemented('resolveNs'),
  resolvePtr: notImplemented('resolvePtr'),
  resolveSoa: notImplemented('resolveSoa'),
  resolveSrv: notImplemented('resolveSrv'),
  resolveTxt: notImplemented('resolveTxt'),
  reverse: notImplemented('reverse'),
  getServers: () => [],
  setServers: () => {},
  setDefaultResultOrder: () => {},
  getDefaultResultOrder: () => 'ipv4first',
  promises: promisesApi,
  // Constants (Node's dns module).
  V4MAPPED,
  ADDRCONFIG,
  ALL,
  VERBATIM,
  NODATA, FORMERR, SERVFAIL, NOTFOUND, NOTIMP, REFUSED, BADQUERY, BADNAME,
  BADFAMILY, BADRESP, CONNREFUSED, TIMEOUT, EOF, FILE, NOMEM, DESTRUCTION,
  BADSTR, BADFLAGS, NONAME, BADHINTS, NOTINITIALIZED, LOADIPHLPAPI,
  ADDRGETNETWORKPARAMS, CANCELLED,
};
