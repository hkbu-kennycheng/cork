'use strict';
// Cork shim for Node's internal/url — re-exports the public url module,
// which provides URL, URLSearchParams, pathToFileURL, fileURLToPath, isURL.
module.exports = require('url');
