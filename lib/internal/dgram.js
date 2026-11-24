'use strict';

// Cork — internal/dgram. Ported from Node's lib/internal/dgram.js. The UDP
// handle is a plain object (Cork's internalBinding('udp') is id-based, not
// class-based), carrying `id`, `family`, the lookup helpers Node's dgram
// relies on (lookup4/lookup6 with numeric-IP short-circuit and the
// 127.0.0.1 / ::1 defaults), and method wrappers that mirror Node's
// internalBinding('udp_wrap') UDP handle surface (bind/send/connect/...
// with Node's exact argument shapes) so lib/dgram.js can be a verbatim port.

const {
  codes: {
    ERR_SOCKET_BAD_TYPE,
  },
} = require('internal/errors');
const {
  validateFunction,
} = require('internal/validators');
const kStateSymbol = Symbol('state symbol');
const kNoTrySend = Array.isArray(process.execArgv) &&
  process.execArgv.includes('--test-udp-no-try-send');
let dns;  // Lazy load for startup performance (dns <-> dgram circular require).
let net;  // Lazy: net's isIP (numeric-literal short-circuit for the default).

// Node v24.22's internal/dgram.js: bind() passes address='' and lookup4/6 fill
// in the wildcard default ('0.0.0.0' / '::'), then invoke the lookup. The
// numeric-literal short-circuit lives ONLY in the default lookup (see newHandle
// below), not here — a user-supplied `options.lookup` must be called verbatim
// with the wildcard host (test-dgram-custom-lookup), while the default path
// must skip dns.lookup() for a same-family literal (test-dgram-default-lookup-ip).
function lookup4(lookup, address, callback) {
  return lookup(address || '0.0.0.0', 4, callback);
}

function lookup6(lookup, address, callback) {
  return lookup(address || '::', 6, callback);
}

function newHandle(type, lookup) {
  if (lookup === undefined) {
    if (dns === undefined) {
      dns = require('dns');
    }
    if (net === undefined) {
      net = require('net');
    }
    // Default lookup: a literal IP of the socket's own family resolves to
    // itself without touching dns.lookup(); everything else (including the
    // other family's literals) goes through dns.lookup at call time (so a stub
    // installed by a test is observed).
    lookup = (hostname, family, callback) => {
      if (net.isIP(hostname) === family) {
        process.nextTick(callback, null, hostname, family);
        return;
      }
      // Access .lookup at call time: during a circular require (dns/utils.js
      // requires dgram) the captured module.exports may be the pre-assignment
      // object.
      return dns.lookup(hostname, family, callback);
    };
  } else {
    validateFunction(lookup, 'lookup');
  }

  if (type === 'udp4' || type === 'udp6') {
    const udp = internalBinding('udp');
    const family = type === 'udp6' ? 6 : 4;
    const id = udp.create(family);
    const handle = {
      id,
      family,
      lookup: type === 'udp6' ?
        Function.prototype.bind.call(lookup6, null, lookup) :
        Function.prototype.bind.call(lookup4, null, lookup),

      // Node's UDP handle surface (udp_wrap.cc), id-bound. Signatures match
      // Node's so lib/dgram.js can call them verbatim.
      bind(address, port, flags) {
        return udp.bind(id, address, port, flags);
      },
      // Node's Send(req, list, count, port, ip, hasCallback): the 4-arg
      // form send(req, list, count, hasCallback) is the connected send (no
      // destination); normalize the boolean to port=0 so the native side
      // sends to the connected peer.
      send(req, list, count, port, ip, hasCallback) {
        if (typeof port === 'boolean') {
          return udp.send(id, req, list, count, 0, '', hasCallback ? 1 : 0, kNoTrySend);
        }
        return udp.send(id, req, list, count, port, ip, family, kNoTrySend);
      },
      connect(address, port) {
        return udp.connect(id, address, port);
      },
      disconnect() {
        return udp.disconnect(id);
      },
      recvStart() {
        udp.recvStart(id);
      },
      recvStop() {
        udp.recvStop(id);
      },
      close() {
        udp.close(id);
      },
      ref() {
        udp.ref(id);
      },
      unref() {
        udp.unref(id);
      },
      hasRef() {
        return udp.hasRef(id);
      },
      getsockname(out) {
        return udp.getSockName(id, out);
      },
      getpeername(out) {
        return udp.getPeerName(id, out);
      },
      bufferSize(size, is_recv, ctx) {
        return udp.bufferSize(id, size, is_recv, ctx);
      },
      getSendQueueSize() {
        return udp.getSendQueueSize(id);
      },
      getSendQueueCount() {
        return udp.getSendQueueCount(id);
      },
      setBroadcast(flag) {
        return udp.setBroadcast(id, flag);
      },
      setTTL(ttl) {
        return udp.setTTL(id, ttl);
      },
      setMulticastTTL(ttl) {
        return udp.setMulticastTTL(id, ttl);
      },
      setMulticastLoopback(flag) {
        return udp.setMulticastLoop(id, flag);
      },
      setMulticastInterface(interfaceAddress) {
        return udp.setMulticastInterface(id, interfaceAddress);
      },
      addMembership(multicastAddress, interfaceAddress) {
        return udp.setMembership(id, multicastAddress,
                                 interfaceAddress == null ? '' : interfaceAddress,
                                 true, family, 0, 0);
      },
      dropMembership(multicastAddress, interfaceAddress) {
        return udp.setMembership(id, multicastAddress,
                                 interfaceAddress == null ? '' : interfaceAddress,
                                 false, family, 0, 0);
      },
      addSourceSpecificMembership(sourceAddress, groupAddress, interfaceAddress) {
        return udp.addSourceSpecificMembership(id, sourceAddress, groupAddress,
                                               interfaceAddress == null ? '' : interfaceAddress);
      },
      dropSourceSpecificMembership(sourceAddress, groupAddress, interfaceAddress) {
        return udp.dropSourceSpecificMembership(id, sourceAddress, groupAddress,
                                                interfaceAddress == null ? '' : interfaceAddress);
      },
    };
    return handle;
  }

  throw new ERR_SOCKET_BAD_TYPE();
}

module.exports = {
  kStateSymbol,
  newHandle,
};
