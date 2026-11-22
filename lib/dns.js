'use strict';

// Cork — dns module. Ported from Node's lib/dns.js:
//   * lookup / lookupService go through internalBinding('cares_wrap')
//     (uv_getaddrinfo / uv_getnameinfo, see src/bindings/binding_cares.cpp).
//   * Resolver (c-ares substitute) comes from lib/dns/utils.js: a JS
//     ChannelWrap over lib/dgram.js with a DNS wire codec.
//
// `cares.getaddrinfo` etc. are read as properties at call time, not
// destructured at load — Node's own tests stub the binding before
// require('dns'), and Node's lib/dns.js accesses them lazily the same way.

const {
  DNSException,
  createResolverClass,
  bindDefaultResolver,
  setDefaultResolver,
  validateHints,
  validatePort,
  emitInvalidHostnameWarning,
  getDefaultResultOrder,
  setDefaultResultOrder,
  errorCodes: dnsErrorCodes,
  validFamilies,
  validDnsOrders,
  reverseName,
  validateStringNoNullBytes,
} = require('dns/utils');
const { isIP } = require('net');
const {
  validateString,
  validateFunction,
  validateNumber,
  validateBoolean,
  validateOneOf,
} = require('internal/validators');
const {
  ERR_INVALID_ARG_TYPE,
  ERR_INVALID_ARG_VALUE,
  ERR_MISSING_ARGS,
} = require('internal/errors').codes;

const cares = internalBinding('cares_wrap');

// ---------------------------------------------------------------------------
// lookup / lookupService (getaddrinfo / getnameinfo).
// ---------------------------------------------------------------------------

// DNS_ORDER_* constants (cares_wrap). Node maps the public string orders to
// these in createLookupPromise.
function orderToConst(order) {
  if (order === 'ipv4first') return cares.DNS_ORDER_IPV4_FIRST;
  if (order === 'ipv6first') return cares.DNS_ORDER_IPV6_FIRST;
  return cares.DNS_ORDER_VERBATIM;
}

function onlookupall(err, addresses) {
  const { callback, hostname, family } = this;
  if (err) {
    callback(new DNSException(err, 'getaddrinfo', hostname));
    return;
  }
  for (let i = 0; i < addresses.length; i++) {
    addresses[i] = { address: addresses[i], family: family || isIP(addresses[i]) };
  }
  callback(null, addresses);
}

function onlookup(err, addresses) {
  const { callback, hostname, family } = this;
  if (err) {
    callback(new DNSException(err, 'getaddrinfo', hostname));
    return;
  }
  callback(null, addresses[0], family || isIP(addresses[0]));
}

function lookup(hostname, options, callback) {
  let hints = 0;
  let family = 0;
  let all = false;
  let order = getDefaultResultOrder();

  if (typeof options === 'function') {
    callback = options;
    options = undefined;
  }
  if (hostname) validateString(hostname, 'hostname');
  validateFunction(callback, 'callback');

  // Parse arguments (Node's lib/dns.js).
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
      order = options.verbatim ? 'verbatim' : 'ipv4first';
    }
    if (options.order != null) {
      validateOneOf(options.order, 'options.order', validDnsOrders);
      order = options.order;
    }
  }

  if (!hostname) {
    // Node's lib/dns.js: falsy hostname -> (null, null, 4|6) with DEP0118.
    emitInvalidHostnameWarning(hostname);
    process.nextTick(callback, null, null, family === 6 ? 6 : 4);
    return {};
  }

  const matchedFamily = isIP(hostname);
  if (matchedFamily !== 0) {
    if (all) {
      process.nextTick(callback, null, [{ address: hostname, family: matchedFamily }]);
    } else {
      process.nextTick(callback, null, hostname, matchedFamily);
    }
    return {};
  }

  const req = {};
  req.callback = callback;
  req.family = family;
  req.hostname = hostname;
  req.oncomplete = all ? onlookupall : onlookup;

  const err = cares.getaddrinfo(req, hostname, family, hints, orderToConst(order));
  if (err) {
    callback(new DNSException(err, 'getaddrinfo', hostname));
  }
  return req;
}

function onlookupservice(err, hostname, service) {
  const { callback, hostname: host } = this;
  if (err) {
    callback(new DNSException(err, 'getnameinfo', host));
    return;
  }
  callback(null, hostname, service);
}

function lookupService(address, port, callback) {
  if (arguments.length < 3) throw new ERR_MISSING_ARGS('address', 'port', 'callback');
  validateString(address, 'address');
  validatePort(port);
  validateFunction(callback, 'callback');
  if (isIP(address) === 0) throw new ERR_INVALID_ARG_VALUE('address', address);

  const req = {};
  req.callback = callback;
  req.hostname = address;
  req.port = port;
  req.oncomplete = onlookupservice;

  const err = cares.getnameinfo(req, address, +port);
  if (err) callback(new DNSException(err, 'getnameinfo', address));
  return req;
}

// ---------------------------------------------------------------------------
// Resolver (c-ares substitute; see lib/dns/utils.js).
// ---------------------------------------------------------------------------

const { Resolver, resolveMap } = createResolverClass(resolver);
Resolver.prototype.resolve = resolve;

// Mirrors Node's lib/internal/dns/callback_resolver.js `resolver()`.
function resolver(bindingName) {
  function query(name, /* options, */ callback) {
    let options;
    if (arguments.length > 2) {
      options = callback;
      callback = arguments[2];
    }
    validateString(name, 'name');
    validateStringNoNullBytes(name, 'name');
    validateFunction(callback, 'callback');
    return defaultResolve(this, bindingName, name, callback, options);
  }
  Object.defineProperty(query, 'name', { value: bindingName });
  return query;
}

function defaultResolve(resolverObj, bindingName, name, callback, options) {
  const req = {};
  req.bindingName = bindingName;
  req.callback = callback;
  req.hostname = name;
  req.oncomplete = onresolve;
  req.ttl = !!(options && options.ttl);
  // Node's getHostByAddr accepts an IP (c-ares converts it to the reverse
  // DNS name) or a hostname (queried as PTR directly).
  const qname = bindingName === 'getHostByAddr' && isIP(name) !== 0
    ? reverseName(name)
    : name;
  const method = bindingName === 'getHostByAddr' ? 'queryPtr' : bindingName;
  const err = resolverObj._handle[method](req, qname);
  if (err) throw new DNSException(err, bindingName, name);
  return req;
}

function onresolve(err, result, ttls) {
  if (ttls && this.ttl) {
    result = Array.prototype.map.call(
      result, (address, index) => ({ address, ttl: ttls[index] }));
  }
  if (err) this.callback(new DNSException(err, this.bindingName, this.hostname));
  else this.callback(null, result);
}

function resolve(hostname, rrtype, callback) {
  let resolver;
  if (typeof rrtype === 'string') {
    resolver = resolveMap[rrtype];
  } else if (typeof rrtype === 'function') {
    resolver = resolveMap.A;
    callback = rrtype;
  } else {
    throw new ERR_INVALID_ARG_TYPE('rrtype', 'string', rrtype);
  }
  if (typeof resolver === 'function') {
    return Function.prototype.call.call(resolver, this, hostname, callback);
  }
  throw new ERR_INVALID_ARG_VALUE('rrtype', rrtype);
}

function defaultResolverSetServers(servers) {
  const resolver = new Resolver();
  resolver.setServers(servers);
  setDefaultResolver(resolver);
  bindDefaultResolver(dns, Resolver.prototype);
}

// ---------------------------------------------------------------------------
// Module surface (Node's lib/dns.js).
// ---------------------------------------------------------------------------

const dns = module.exports = {
  lookup,
  lookupService,
  Resolver,
  setServers: defaultResolverSetServers,
  resolve,

  // Constants (Node's dns module).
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

  V4MAPPED: cares.AI_V4MAPPED,
  ADDRCONFIG: cares.AI_ADDRCONFIG,
  ALL: cares.AI_ALL,

  getDefaultResultOrder,
  setDefaultResultOrder,
};

// dns.promises — lazily required (Node's pattern; preserves identity:
// dns.promises === require('dns/promises')).
let lazyPromises;
Object.defineProperty(dns, 'promises', {
  enumerable: true,
  configurable: true,
  get() {
    if (lazyPromises === undefined) lazyPromises = require('dns/promises');
    return lazyPromises;
  },
});

bindDefaultResolver(dns, Resolver.prototype);
