'use strict';

// Cork internal/buffer — internal helpers for lib/buffer.js and lib/fs.js
// (byte-length helpers, encoding lookup, bounds checks).

const { codes: { ERR_OUT_OF_RANGE } } = require('internal/errors');

// Returns the number of bytes `string` encodes to in `encoding`.
function byteLength(string, encoding = 'utf8') {
  if (typeof string !== 'string') {
    throw new ERR_OUT_OF_RANGE('string', 'a string', string);
  }
  if (encoding === 'utf8' || encoding === 'utf-8' || encoding === undefined) {
    return Buffer.byteLength(string, 'utf8');
  }
  if (encoding === 'base64' || encoding === 'base64url') {
    // Decoded length approximation (good enough for pre-allocation).
    const stripped = string.length - (string.endsWith('=') ? 1 : 0);
    return Math.floor((stripped * 3) / 4);
  }
  if (encoding === 'hex') {
    return string.length >>> 1;
  }
  return Buffer.byteLength(string, encoding);
}

module.exports = {
  byteLength,
  // Marker consumed by lib/buffer.js for fast-path encoding dispatch.
  kMaxLength: 0x3FFFFFFF,
};
