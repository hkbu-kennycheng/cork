'use strict';

// Cork fs/promises — Node-compatible fs.promises.
// Node's implementation is a thin re-export of fs.promises; we do the same.

module.exports = require('fs').promises;
