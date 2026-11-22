'use strict';

// Cork — internal/blocklist. Node keeps BlockList in internal/blocklist.js and
// re-exports it from net; Cork's implementation lives in lib/net.js, so this
// is a thin re-export matching Node's module id.
const { BlockList } = require('net');

module.exports = { BlockList };
