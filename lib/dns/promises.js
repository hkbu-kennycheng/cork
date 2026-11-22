'use strict';

// Cork — dns/promises. Ported from Node's lib/internal/dns/promises.js:
// lookup/lookupService over internalBinding('cares_wrap') (uv_getaddrinfo /
// uv_getnameinfo) and a promise-based Resolver. Node's promise Resolver is a
// *distinct* class from dns.Resolver (dns.Resolver ===
// require('dns/promises').Resolver is false in Node), so we create our own
// via createResolverClass.

const {
  DNSException,
  createResolverClass,
  bindDefaultResolver,
  setDefaultResolver,
  validateHints,
  validatePort,
  validateStringNoNullBytes,
  reverseName,
  emitInvalidHostnameWarning,
  getDefaultResultOrder,
  setDefaultResultOrder,
  errorCodes: dnsErrorCodes,
  validFamilies,
  validDnsOrders,
} = require('dns/utils');
const { isIP } = require('net');
const {
  validateBoolean,
  validateNumber,
  validateOneOf,
  validateString,
} = require('internal/validators');
const {
  ERR_INVALID_ARG_TYPE,
  ERR_INVALID_ARG_VALUE,
  ERR_MISSING_ARGS,
} = require('internal/errors').codes;

const {
  getaddrinfo,
  getnameinfo,
  getnameinfoEx,
  GetAddrInfoReqWrap,
  GetNameInfoReqWrap,
  QueryReqWrap,
  DNS_ORDER_VERBATIM,
  DNS_ORDER_IPV4_FIRST,
  DNS_ORDER_IPV6_FIRST,
} = internalBinding('cares_wrap');

// 'dns' performance entries (see lib/dns.js). Lazy to avoid pulling perf_hooks
// into the dns bootstrap path.
let _perf;
function _loadPerf() { if (_perf === undefined) { try { _perf = require('internal/performance'); } catch { _perf = null; } } }
function now() { _loadPerf(); return _perf ? _perf.now() : Date.now(); }
function recordDnsEntry(name, startTime, detail) { _loadPerf(); if (_perf) _perf.recordDnsEntry(name, startTime, detail); }

// ---------------------------------------------------------------------------
// lookup / lookupService
// ---------------------------------------------------------------------------

function onlookup(err, addresses) {
  if (err) {
    recordDnsEntry('lookup', this._startTime, {
      hostname: this.hostname, family: this.family, hints: this.hints,
      verbatim: this.verbatim, order: this.order, addresses: [],
    });
    this.reject(new DNSException(err, 'getaddrinfo', this.hostname));
    return;
  }
  const family = this.family || isIP(addresses[0]);
  recordDnsEntry('lookup', this._startTime, {
    hostname: this.hostname, family: this.family, hints: this.hints,
    verbatim: this.verbatim, order: this.order,
    addresses: [{ address: addresses[0], family }],
  });
  this.resolve({ address: addresses[0], family });
}

function onlookupall(err, addresses) {
  if (err) {
    recordDnsEntry('lookup', this._startTime, {
      hostname: this.hostname, family: this.family, hints: this.hints,
      verbatim: this.verbatim, order: this.order, addresses: [],
    });
    this.reject(new DNSException(err, 'getaddrinfo', this.hostname));
    return;
  }
  const family = this.family;
  for (let i = 0; i < addresses.length; i++) {
    addresses[i] = {
      address: addresses[i],
      family: family || isIP(addresses[i]),
    };
  }
  recordDnsEntry('lookup', this._startTime, {
    hostname: this.hostname, family: this.family, hints: this.hints,
    verbatim: this.verbatim, order: this.order, addresses,
  });
  this.resolve(addresses);
}

function createLookupPromise(family, hostname, all, hints, dnsOrder) {
  return new Promise((resolve, reject) => {
    const startTime = now();
    if (!hostname) {
      emitInvalidHostnameWarning(hostname);
      recordDnsEntry('lookup', startTime, {
        hostname: '', family, hints, verbatim: dnsOrder === 'verbatim',
        order: dnsOrder, addresses: [],
      });
      resolve(all ? [] : { address: null, family: family === 6 ? 6 : 4 });
      return;
    }

    const matchedFamily = isIP(hostname);
    if (matchedFamily !== 0) {
      const result = { address: hostname, family: matchedFamily };
      recordDnsEntry('lookup', startTime, {
        hostname, family, hints, verbatim: dnsOrder === 'verbatim',
        order: dnsOrder,
        addresses: [{ address: hostname, family: matchedFamily }],
      });
      resolve(all ? [result] : result);
      return;
    }

    const req = {};
    req.family = family;
    req.hostname = hostname;
    req.hints = hints;
    req.verbatim = dnsOrder === 'verbatim';
    req.order = dnsOrder;
    req._startTime = startTime;
    req.oncomplete = all ? onlookupall : onlookup;
    req.resolve = resolve;
    req.reject = reject;

    let order = DNS_ORDER_VERBATIM;
    if (dnsOrder === 'ipv4first') {
      order = DNS_ORDER_IPV4_FIRST;
    } else if (dnsOrder === 'ipv6first') {
      order = DNS_ORDER_IPV6_FIRST;
    }

    const err = getaddrinfo(req, hostname, family, hints, order);
    if (err) {
      recordDnsEntry('lookup', startTime, {
        hostname, family, hints, verbatim: dnsOrder === 'verbatim',
        order: dnsOrder, addresses: [],
      });
      reject(new DNSException(err, 'getaddrinfo', hostname));
    }
  });
}

function lookup(hostname, options) {
  let hints = 0;
  let family = 0;
  let all = false;
  let dnsOrder = getDefaultResultOrder();

  if (hostname) {
    validateString(hostname, 'hostname');
    validateStringNoNullBytes(hostname, 'hostname');
  }

  if (typeof options === 'number') {
    validateOneOf(options, 'family', validFamilies);
    family = options;
  } else if (options !== undefined && typeof options !== 'object') {
    throw new ERR_INVALID_ARG_TYPE('options', ['integer', 'object'], options);
  } else if (options) {
    if (options.hints != null) {
      validateNumber(options.hints, 'options.hints');
      hints = options.hints >>> 0;
      validateHints(hints);
    }
    if (options.family != null) {
      validateOneOf(options.family, 'options.family', validFamilies);
      family = options.family;
    }
    if (options.all != null) {
      validateBoolean(options.all, 'options.all');
      all = options.all;
    }
    if (options.verbatim != null) {
      validateBoolean(options.verbatim, 'options.verbatim');
      dnsOrder = options.verbatim ? 'verbatim' : 'ipv4first';
    }
    if (options.order != null) {
      validateOneOf(options.order, 'options.order', validDnsOrders);
      dnsOrder = options.order;
    }
  }

  return createLookupPromise(family, hostname, all, hints, dnsOrder);
}

function onlookupservice(err, hostname, service) {
  recordDnsEntry('lookupService', this._startTime, {
    host: this.hostname, port: this.port,
    hostname: err ? '' : hostname, service: err ? '' : service,
  });
  if (err) {
    this.reject(new DNSException(err, 'getnameinfo', this.hostname));
    return;
  }
  this.resolve({ hostname, service });
}

function createLookupServicePromise(hostname, port) {
  return new Promise((resolve, reject) => {
    const req = {};
    req.hostname = hostname;
    req.port = port;
    req._startTime = now();
    req.oncomplete = onlookupservice;
    req.resolve = resolve;
    req.reject = reject;

    const err = getnameinfoEx(req, hostname, port, 8 /* NI_NAMEREQD */);
    if (err) {
      recordDnsEntry('lookupService', req._startTime, {
        host: hostname, port, hostname: '', service: '',
      });
      reject(new DNSException(err, 'getnameinfo', hostname));
    }
  });
}

function lookupService(address, port) {
  if (arguments.length !== 2) {
    throw new ERR_MISSING_ARGS('address', 'port');
  }
  if (isIP(address) === 0) {
    throw new ERR_INVALID_ARG_VALUE('address', address);
  }
  validatePort(port);
  // Validate synchronously, but hand back a promise that RESOLVES/REJECTS
  // asynchronously (async function semantics) — a caller may invoke this as
  // `() => dnsPromises.lookupService(...)` inside assert.rejects(), so it must
  // return a promise rather than throwing before the call is observable.
  return new Promise((resolve) => resolve(createLookupServicePromise(address, +port)));
}

// ---------------------------------------------------------------------------
// Promise-based resolver.
// ---------------------------------------------------------------------------

function onresolve(err, result, ttls) {
  recordDnsEntry(this.bindingName, this._startTime, {
    host: this.hostname, ttl: this.ttl,
    result: Array.isArray(result) ? result : [],
  });
  if (err) {
    this.reject(new DNSException(err, this.bindingName, this.hostname));
    return;
  }
  if (ttls && this.ttl) {
    result = Array.prototype.map.call(
      result, (address, index) => ({ address, ttl: ttls[index] }));
  }
  this.resolve(result);
}

function createResolverPromise(resolverObj, bindingName, hostname, ttl) {
  return new Promise((resolve, reject) => {
    const req = {};
    req.bindingName = bindingName;
    req.hostname = hostname;
    req.oncomplete = onresolve;
    req.resolve = resolve;
    req.reject = reject;
    req.ttl = ttl;
    req._startTime = now();

    // Node's getHostByAddr accepts an IP (c-ares converts it to the
    // reverse DNS name) or a hostname (queried as PTR directly).
    const qname = bindingName === 'getHostByAddr' && isIP(hostname) !== 0
      ? reverseName(hostname)
      : hostname;
    const method = bindingName === 'getHostByAddr' ? 'queryPtr' : bindingName;
    const err = resolverObj._handle[method](req, qname);
    if (err) reject(new DNSException(err, bindingName, hostname));
  });
}

// Node's promise resolver factory (lib/internal/dns/promises.js).
function resolver(bindingName) {
  function query(name, options) {
    validateString(name, 'name');
    validateStringNoNullBytes(name, 'name');
    const ttl = !!(options && options.ttl);
    return createResolverPromise(this, bindingName, name, ttl);
  }
  Object.defineProperty(query, 'name', { value: bindingName });
  return query;
}

function resolve(hostname, rrtype) {
  let resolverFn;
  if (rrtype !== undefined) {
    validateString(rrtype, 'rrtype');
    resolverFn = resolveMap[rrtype];
    if (typeof resolverFn !== 'function') {
      throw new ERR_INVALID_ARG_VALUE('rrtype', rrtype);
    }
  } else {
    resolverFn = resolveMap.A;
  }
  return Function.prototype.call.call(resolverFn, this, hostname);
}

// Promise-based Resolver — a distinct class from dns.Resolver (Node parity).
const { Resolver, resolveMap } = createResolverClass(resolver);
Resolver.prototype.resolve = resolve;

function defaultResolverSetServers(servers) {
  const resolver = new Resolver();
  resolver.setServers(servers);
  setDefaultResolver(resolver);
  bindDefaultResolver(module.exports, Resolver.prototype);
}

module.exports = {
  lookup,
  lookupService,
  Resolver,
  resolve,
  getDefaultResultOrder,
  setDefaultResultOrder,
  setServers: defaultResolverSetServers,

  // ERROR CODES
  NODATA: dnsErrorCodes.NODATA,
  FORMERR: dnsErrorCodes.FORMERR,
  SERVFAIL: dnsErrorCodes.SERVFAIL,
  NOTFOUND: dnsErrorCodes.NOTFOUND,
  NOTIMP: dnsErrorCodes.NOTIMP,
  REFUSED: dnsErrorCodes.REFUSED,
  BADQUERY: dnsErrorCodes.BADQUERY,
  BADNAME: dnsErrorCodes.BADNAME,
  BADFAMILY: dnsErrorCodes.BADFAMILY,
  BADRESP: dnsErrorCodes.BADRESP,
  CONNREFUSED: dnsErrorCodes.CONNREFUSED,
  TIMEOUT: dnsErrorCodes.TIMEOUT,
  EOF: dnsErrorCodes.EOF,
  FILE: dnsErrorCodes.FILE,
  NOMEM: dnsErrorCodes.NOMEM,
  DESTRUCTION: dnsErrorCodes.DESTRUCTION,
  BADSTR: dnsErrorCodes.BADSTR,
  BADFLAGS: dnsErrorCodes.BADFLAGS,
  NONAME: dnsErrorCodes.NONAME,
  BADHINTS: dnsErrorCodes.BADHINTS,
  NOTINITIALIZED: dnsErrorCodes.NOTINITIALIZED,
  LOADIPHLPAPI: dnsErrorCodes.LOADIPHLPAPI,
  ADDRGETNETWORKPARAMS: dnsErrorCodes.ADDRGETNETWORKPARAMS,
  CANCELLED: dnsErrorCodes.CANCELLED,
};
bindDefaultResolver(module.exports, Resolver.prototype);
