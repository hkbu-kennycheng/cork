'use strict';

// Cork string_decoder module — Node-compatible StringDecoder.
//
// Faithful port of Node's StringDecoder (lib/string_decoder.js +
// src/string_decoder.cc). Decodes buffers into strings without splitting
// multi-byte characters (UTF-8, UTF-16LE) and buffers incomplete base64
// quartets across write() calls; end() flushes the remainder.
//
// Implemented as an ES5 function constructor so `StringDecoder('utf8')`
// works without `new`, like Node.

const { Buffer } = require('buffer');
const {
  codes: {
    ERR_INVALID_ARG_TYPE,
    ERR_INVALID_THIS,
    ERR_UNKNOWN_ENCODING,
  },
} = require('internal/errors');

const kNativeDecoder = Symbol('kNativeDecoder');

// State layout mirrors Node's StringDecoder C++ struct:
// [0]=missingBytes, [1]=bufferedBytes, [2..5]=incomplete character bytes.
const kIncompleteCharactersStart = 2;
const kMissingBytes = 0;
const kBufferedBytes = 1;

// Mirror of Node's internal/util normalizeEncoding() (lib/internal/util.js).
function normalizeEncoding(enc) {
  if (enc == null || enc === 'utf8' || enc === 'utf-8') return 'utf8';
  if (typeof enc !== 'string') {
    // Non-string values: Node's slowCases indexes `enc.length` (undefined for
    // numbers/objects → default case → '' check). '1' etc. via String().
    enc = String(enc);
  }
  switch (enc.length) {
    case 4:
      if (enc === 'UTF8') return 'utf8';
      if (enc === 'ucs2' || enc === 'UCS2') return 'utf16le';
      enc = enc.toLowerCase();
      if (enc === 'utf8') return 'utf8';
      if (enc === 'ucs2') return 'utf16le';
      break;
    case 3:
      if (enc === 'hex' || enc === 'HEX' || enc.toLowerCase() === 'hex') {
        return 'hex';
      }
      break;
    case 5:
      if (enc === 'ascii') return 'ascii';
      if (enc === 'ucs-2') return 'utf16le';
      if (enc === 'UTF-8') return 'utf8';
      if (enc === 'ASCII') return 'ascii';
      if (enc === 'UCS-2') return 'utf16le';
      enc = enc.toLowerCase();
      if (enc === 'utf-8') return 'utf8';
      if (enc === 'ascii') return 'ascii';
      if (enc === 'ucs-2') return 'utf16le';
      break;
    case 6:
      if (enc === 'base64') return 'base64';
      if (enc === 'latin1' || enc === 'binary') return 'latin1';
      if (enc === 'BASE64') return 'base64';
      if (enc === 'LATIN1' || enc === 'BINARY') return 'latin1';
      enc = enc.toLowerCase();
      if (enc === 'base64') return 'base64';
      if (enc === 'latin1' || enc === 'binary') return 'latin1';
      break;
    case 7:
      if (enc === 'utf16le' || enc === 'UTF16LE' ||
          enc.toLowerCase() === 'utf16le') {
        return 'utf16le';
      }
      break;
    case 8:
      if (enc === 'utf-16le' || enc === 'UTF-16LE' ||
          enc.toLowerCase() === 'utf-16le') {
        return 'utf16le';
      }
      break;
    case 9:
      if (enc === 'base64url' || enc === 'BASE64URL' ||
          enc.toLowerCase() === 'base64url') {
        return 'base64url';
      }
      break;
    default:
      if (enc === '') return 'utf8';
  }
  return undefined;
}

function StringDecoder(encoding) {
  const normalized = normalizeEncoding(encoding);
  if (normalized === undefined) {
    throw new ERR_UNKNOWN_ENCODING(encoding);
  }
  this.encoding = normalized;
  // Node allocates the state as a Buffer (kSize = sizeof C++ struct = 6);
  // Node's lastChar returns a subarray of it, so tests can call .equals().
  this[kNativeDecoder] = Buffer.alloc(6);
}

// Mirror of StringDecoder::DecodeData in src/string_decoder.cc.
function decodeData(state, data) {
  const enc = this.encoding;
  let prepend = '';
  let nread = data.length;
  let src = 0;

  if (enc === 'utf8' || enc === 'utf16le' ||
      enc === 'base64' || enc === 'base64url') {
    // Finish a character split across chunk boundaries.
    if (state[kMissingBytes] > 0) {
      // V8-compatible handling (UTF-8 only, per Node's C++): a
      // non-continuation byte at a position the incomplete character expected
      // ends it early and starts a new one.
      if (enc === 'utf8') {
        for (let i = 0; i < nread && i < state[kMissingBytes]; i++) {
          if ((data[src + i] & 0xC0) !== 0x80) {
            state[kMissingBytes] = 0;
            state.set(data.subarray(src, src + i),
                      kIncompleteCharactersStart + state[kBufferedBytes]);
            state[kBufferedBytes] += i;
            src += i;
            nread -= i;
            break;
          }
        }
      }
      const found = Math.min(nread, state[kMissingBytes]);
      state.set(data.subarray(src, src + found),
                kIncompleteCharactersStart + state[kBufferedBytes]);
      src += found;
      nread -= found;
      state[kMissingBytes] -= found;
      state[kBufferedBytes] += found;

      if (state[kMissingBytes] === 0) {
        prepend = makeString(this,
                             state.subarray(kIncompleteCharactersStart,
                                            kIncompleteCharactersStart + state[kBufferedBytes]));
        // Node's C++ resets bufferedBytes after emitting the leading block
        // (string_decoder.cc DecodeData, `state_[kBufferedBytes] = 0`).
        state[kBufferedBytes] = 0;
      }
    }

    if (nread === 0) {
      return prepend;
    }

    // Detect a character (or base64 quartet) split at the end of this chunk.
    // Accumulates onto state[kBufferedBytes], exactly like Node's scan loop.
    if (enc === 'utf8' && (data[src + nread - 1] & 0x80)) {
      // UTF-8: walk backwards to find the lead byte of the trailing sequence.
      for (let i = nread - 1;; i--) {
        state[kBufferedBytes]++;
        if ((data[src + i] & 0xC0) === 0x80) {
          if (state[kBufferedBytes] >= 4 || i === 0) {
            state[kBufferedBytes] = 0;
            break;
          }
        } else {
          let missing;
          if ((data[src + i] & 0xE0) === 0xC0) {
            missing = 2;
          } else if ((data[src + i] & 0xF0) === 0xE0) {
            missing = 3;
          } else if ((data[src + i] & 0xF8) === 0xF0) {
            missing = 4;
          } else {
            state[kBufferedBytes] = 0;
            break;
          }
          if (state[kBufferedBytes] >= missing) {
            missing = 0;
            state[kBufferedBytes] = 0;
          }
          state[kMissingBytes] = missing - state[kBufferedBytes];
          break;
        }
      }
    } else if (enc === 'utf16le') {
      if (nread % 2 === 1) {
        state[kBufferedBytes] = 1;
        state[kMissingBytes] = 1;
      } else if ((data[src + nread - 1] & 0xFC) === 0xD8) {
        state[kBufferedBytes] = 2;
        state[kMissingBytes] = 2;
      }
    } else if (enc === 'base64' || enc === 'base64url') {
      state[kBufferedBytes] = nread % 3;
      if (state[kBufferedBytes] > 0) {
        state[kMissingBytes] = 3 - state[kBufferedBytes];
      }
    }

    if (state[kBufferedBytes] > 0) {
      nread -= state[kBufferedBytes];
      state.set(data.subarray(src + nread, src + nread + state[kBufferedBytes]),
                kIncompleteCharactersStart);
    }

    const body = nread > 0 ? makeString(this, data.subarray(src, src + nread)) : '';
    return prepend.length > 0 ? prepend + body : body;
  }

  // ascii / latin1 / hex: stateless.
  return makeString(this, data);
}

function makeString(decoder, bytes) {
  if (bytes.length === 0) return '';
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
    .toString(decoder.encoding);
}

function flushData(state, enc) {
  if (enc === 'utf16le' && state[kBufferedBytes] % 2 === 1) {
    // Ignore a single trailing byte, like Node's decoder does.
    state[kMissingBytes]--;
    state[kBufferedBytes]--;
  }
  if (state[kBufferedBytes] === 0) return '';
  const ret = makeStringByEncoding(enc, state.subarray(
    kIncompleteCharactersStart,
    kIncompleteCharactersStart + state[kBufferedBytes]));
  state[kMissingBytes] = 0;
  state[kBufferedBytes] = 0;
  return ret;
}

function makeStringByEncoding(enc, bytes) {
  if (bytes.length === 0) return '';
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
    .toString(enc);
}

StringDecoder.prototype.write = function write(buf) {
  if (typeof buf === 'string') return buf;
  if (!ArrayBuffer.isView(buf)) {
    throw new ERR_INVALID_ARG_TYPE('buf',
                                   ['Buffer', 'TypedArray', 'DataView'],
                                   buf);
  }
  if (!this[kNativeDecoder]) {
    throw new ERR_INVALID_THIS('StringDecoder');
  }
  const data = buf instanceof Buffer
    ? buf
    : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  return decodeData.call(this, this[kNativeDecoder], data);
};

StringDecoder.prototype.end = function end(buf) {
  const ret = buf === undefined ? '' : this.write(buf);
  if (this[kNativeDecoder][kBufferedBytes] > 0) {
    return ret + flushData(this[kNativeDecoder], this.encoding);
  }
  return ret;
};

/* Everything below this line is undocumented legacy stuff. */
StringDecoder.prototype.text = function text(buf, offset) {
  this[kNativeDecoder][kMissingBytes] = 0;
  this[kNativeDecoder][kBufferedBytes] = 0;
  return this.write(buf.slice(offset));
};

Object.defineProperties(StringDecoder.prototype, {
  lastChar: {
    configurable: true,
    enumerable: true,
    get() {
      const state = this[kNativeDecoder];
      if (state === undefined) {
        throw new ERR_INVALID_THIS('StringDecoder');
      }
      return state.subarray(kIncompleteCharactersStart, 6);
    },
  },
  lastNeed: {
    configurable: true,
    enumerable: true,
    get() {
      const state = this[kNativeDecoder];
      if (state === undefined) {
        throw new ERR_INVALID_THIS('StringDecoder');
      }
      return state[kMissingBytes];
    },
  },
  lastTotal: {
    configurable: true,
    enumerable: true,
    get() {
      const state = this[kNativeDecoder];
      if (state === undefined) {
        throw new ERR_INVALID_THIS('StringDecoder');
      }
      return state[kBufferedBytes] + state[kMissingBytes];
    },
  },
});

module.exports = { StringDecoder };
