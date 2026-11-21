'use strict';

// Cork dns/promises — Node's dns.promises surface backed by lib/dns.js.
const dns = require('dns');
module.exports = dns.promises;
