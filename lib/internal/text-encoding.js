'use strict';

// Cork — WHATWG TextEncoder / TextDecoder (UTF-8 core + Node extensions).
//
// TextEncoder: encode() -> Uint8Array, encodeInto() -> {read, written},
// encoding is always 'utf-8', sharedMemoryArrayBuffer (Node 23+) unsupported
// (returns false; Node falls back to a plain Uint8Array).
//
// TextDecoder: labels utf-8 (default), windows-1252, latin1/ascii (Node
// legacy), utf-16le. Options: fatal, ignoreBOM, nonByteEncoding (accepted,
// ignored). Streaming decode supports splitting multi-byte sequences across
// decode() calls (Node's default streaming semantics).

const { Buffer } = require('buffer');
const {
  codes: { ERR_INVALID_ARG_TYPE, ERR_ENCODING_NOT_SUPPORTED },
} = require('internal/errors');

// ---------------------------------------------------------------------------
// UTF-8 encode
// ---------------------------------------------------------------------------

function utf8Length(str) {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xD800 && c <= 0xDBFF) {
      // Surrogate pair: 4 bytes, consumes the low surrogate.
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) { i++; n += 4; }
      else n += 3; // lone surrogate -> replacement char
    } else if (c >= 0xDC00 && c <= 0xDFFF) n += 3;
    else n += 3;
  }
  return n;
}

function utf8EncodeInto(str, view, offset) {
  // Writes UTF-8 bytes of `str` into `view` starting at `offset`. Lone
  // surrogates are emitted as U+FFFD (replacement). Returns
  // {read: units of str consumed, written: bytes written}.
  let written = 0;
  let i = 0;
  const out = view;
  const cap = out.length - offset;
  const bytes = [];
  for (; i < str.length; i++) {
    const c = str.charCodeAt(i);
    let cp = c;
    if (c >= 0xD800 && c <= 0xDBFF) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) {
        cp = 0x10000 + ((c - 0xD800) << 10) + (next - 0xDC00);
        i++;
      } else {
        cp = 0xFFFD;
      }
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      cp = 0xFFFD;
    }
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xC0 | (cp >> 6), 0x80 | (cp & 0x3F));
    else if (cp < 0x10000) {
      bytes.push(0xE0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
    } else {
      bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F),
                 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
    }
  }
  const n = Math.min(bytes.length, cap);
  for (let j = 0; j < n; j++) out[offset + j] = bytes[j];
  return { read: str.length, written: n, bytes };
}

class TextEncoder {
  constructor() {}

  get encoding() { return 'utf-8'; }

  encode(input = '') {
    if (input === undefined) input = '';
    const str = typeof input === 'string' ? input : String(input);
    const len = utf8Length(str);
    const out = new Uint8Array(len);
    let o = 0;
    for (let i = 0; i < str.length; i++) {
      let cp = str.charCodeAt(i);
      if (cp >= 0xD800 && cp <= 0xDBFF) {
        const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
        if (next >= 0xDC00 && next <= 0xDFFF) {
          cp = 0x10000 + ((cp - 0xD800) << 10) + (next - 0xDC00);
          i++;
        } else cp = 0xFFFD;
      } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
        cp = 0xFFFD;
      }
      if (cp < 0x80) out[o++] = cp;
      else if (cp < 0x800) { out[o++] = 0xC0 | (cp >> 6); out[o++] = 0x80 | (cp & 0x3F); }
      else if (cp < 0x10000) {
        out[o++] = 0xE0 | (cp >> 12);
        out[o++] = 0x80 | ((cp >> 6) & 0x3F);
        out[o++] = 0x80 | (cp & 0x3F);
      } else {
        out[o++] = 0xF0 | (cp >> 18);
        out[o++] = 0x80 | ((cp >> 12) & 0x3F);
        out[o++] = 0x80 | ((cp >> 6) & 0x3F);
        out[o++] = 0x80 | (cp & 0x3F);
      }
    }
    return out;
  }

  encodeInto(src, dest) {
    if (typeof src !== 'string') {
      throw new ERR_INVALID_ARG_TYPE('source', 'string', src);
    }
    if (!(dest instanceof Uint8Array)) {
      throw new ERR_INVALID_ARG_TYPE('destination', 'Uint8Array', dest);
    }
    const { read, written } = utf8EncodeInto(src, dest, 0);
    // Spec: read counts code units written, i.e. the prefix of src that fully
    // fit. Recompute the consumable prefix length from `written` bytes.
    return { read: readConsumed(src, written), written };
  }

  // Node 23+ property; Cork always uses a plain (non-shared) buffer.
  get sharedMemoryArrayBuffer() { return undefined; }
  createRange() { return new Range(0, 0); }
}

// Bytes -> UTF-8 string
function decodeUtf8(bytes) {
  const len = bytes.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if (b0 >= 0xC2 && b0 <= 0xDF) {
      if (i + 1 >= len) { out += '\uFFFD'; i = len; break; }
      const b1 = bytes[i + 1];
      if ((b1 & 0xC0) !== 0x80) { out += '\uFFFD'; i += 1; continue; }
      const cp = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
      out += String.fromCharCode(cp);
      i += 2;
    } else if (b0 >= 0xE0 && b0 <= 0xEF) {
      // Truncated sequence: the lead is invalid at this position (no room
      // for its continuations) → one U+FFFD, advance one byte.
      if (i + 2 >= len) { out += '\uFFFD'; i += 1; continue; }
      const b1 = bytes[i + 1], b2 = bytes[i + 2];
      const valid =
        (b0 === 0xE0 && (b1 & 0xE0) === 0xA0) ||
        (b0 === 0xED && (b1 & 0xE0) === 0x80) ||
        (b0 !== 0xE0 && b0 !== 0xED && (b1 & 0xC0) === 0x80);
      if (valid && (b1 & 0xC0) === 0x80 && (b2 & 0xC0) === 0x80) {
        out += String.fromCharCode(((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F));
        i += 3;
      } else {
        // WHATWG UTF-8 decoder: an invalid continuation byte yields one
        // U+FFFD and the index advances a single byte (re-decoding b1 as a
        // lead), so orphan continuations each get their own U+FFFD (CESU-8
        // ED A0 80 → three U+FFFD, matching Node).
        out += '\uFFFD';
        i += 1;
      }
    } else if (b0 >= 0xF0 && b0 <= 0xF4) {
      if (i + 3 >= len) { out += '\uFFFD'; i += 1; continue; }
      const b1 = bytes[i + 1], b2 = bytes[i + 2], b3 = bytes[i + 3];
      const valid =
        (b0 === 0xF0 && (b1 & 0xF0) === 0x90) ||
        (b0 === 0xF4 && (b1 & 0xF0) === 0x80) ||
        (b0 !== 0xF0 && b0 !== 0xF4 && (b1 & 0xC0) === 0x80);
      if (valid && (b1 & 0xC0) === 0x80 && (b2 & 0xC0) === 0x80 && (b3 & 0xC0) === 0x80) {
        const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) |
                   ((b2 & 0x3F) << 6) | (b3 & 0x3F);
        // Encode as surrogate pair.
        const c = cp - 0x10000;
        out += String.fromCharCode(0xD800 + (c >> 10), 0xDC00 + (c & 0x3FF));
      } else {
        out += '\uFFFD';
      }
      i += 4;
    } else {
      // Invalid lead byte (continuation, C0/C1, F5-FF).
      out += '\uFFFD';
      i += 1;
    }
  }
  return out;
}

// Length of the longest prefix of `str` whose UTF-8 form fits in `written`
// bytes (mirrors TextEncoder.encodeInto's "read" semantics).
function readConsumed(str, written) {
  let count = 0;
  let n = 0;
  for (let i = 0; i < str.length && n < written; i++) {
    let c = str.charCodeAt(i);
    let size = 1;
    if (c >= 0xD800 && c <= 0xDBFF) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) { size = 4; i++; }
      else size = 3;
    } else if (c >= 0xDC00 && c <= 0xDFFF) size = 3;
    else if (c < 0x80) size = 1;
    else if (c < 0x800) size = 2;
    else size = 3;
    if (n + size > written) break;
    n += size;
    count = i + 1;
  }
  return count;
}

function decodeLatin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function decodeUtf16LE(bytes) {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
  }
  return out;
}

const kStreaming = Symbol('streaming');

class TextDecoder {
  constructor(encoding = 'utf-8', options = {}) {
    const label = normalizeEncodingLabel(encoding);
    if (!isSupportedLabel(label)) {
      throw new ERR_ENCODING_NOT_SUPPORTED(String(encoding));
    }
    this._encoding = label;
    this.fatal = !!(options && options.fatal);
    this.ignoreBOM = !!(options && options.ignoreBOM);
    this.nonByteEncoding = !!(options && options.nonByteEncoding);
    this[kStreaming] = null; // pending byte array for streaming mode
  }

  get encoding() { return this._encoding; }

  decode(input, options = {}) {
    const stream = !!(options && options.stream);
    const bytes = toUint8Array(input);

    if (bytes === null) {
      // decode() with no argument flushes streaming state (spec).
      if (this[kStreaming]) {
        const pending = this[kStreaming];
        this[kStreaming] = null;
        return this._decodeBytes(pending, true);
      }
      return '';
    }

    if (stream && this._encoding === 'utf-8') {
      // Accumulate; emit only complete code points, keep a trailing partial.
      const pending = this[kStreaming] ? concat(this[kStreaming], bytes) : bytes;
      const split = utf8Split(pending);
      this[kStreaming] = split.tail.length > 0 ? split.tail : null;
      return this._decodeBytes(split.head, false);
    }

    this[kStreaming] = null;
    return this._decodeBytes(bytes, false);
  }

  _decodeBytes(bytes, isFinal) {
    if (this.fatal) {
      const err = validateUtf8(bytes);
      if (err !== null) throw makeFatalError();
    }
    let str;
    if (this._encoding === 'utf-8') {
      str = decodeUtf8(bytes);
      if (this.fatal) {
        const err = validateUtf8(bytes);
        if (err !== null) throw makeFatalError();
      }
    } else if (this._encoding === 'latin1') {
      str = decodeLatin1(bytes);
    } else if (this._encoding === 'utf-16le') {
      str = decodeUtf16LE(bytes);
    } else {
      str = decodeUtf8(bytes);
    }
    // BOM handling: U+FEFF stripped unless ignoreBOM.
    if (!this.ignoreBOM && str.length > 0 && str.charCodeAt(0) === 0xFEFF) {
      str = str.slice(1);
    }
    return str;
  }
}

function makeFatalError() {
  const err = new TypeError(
    'The encoded data was not valid for encoding utf-8');
  err.name = 'TypeError';
  return err;
}

// Strict UTF-8 validation: returns true when the byte sequence is valid.
function utf8Valid(bytes) {
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) { i += 1; continue; }
    if (b0 >= 0xC2 && b0 <= 0xDF) {
      if (i + 1 >= len || (bytes[i + 1] & 0xC0) !== 0x80) return false;
      i += 2;
    } else if (b0 >= 0xE0 && b0 <= 0xEF) {
      if (i + 2 >= len) return false;
      const b1 = bytes[i + 1];
      const ok =
        (b0 === 0xE0 && b1 >= 0xA0 && b1 <= 0xBF) ||
        (b0 === 0xED && b1 >= 0x80 && b1 <= 0x9F) ||
        (b0 !== 0xE0 && b0 !== 0xED && b1 >= 0x80 && b1 <= 0xBF);
      if (!ok || (bytes[i + 2] & 0xC0) !== 0x80) return false;
      i += 3;
    } else if (b0 >= 0xF0 && b0 <= 0xF4) {
      if (i + 3 >= len) return false;
      const b1 = bytes[i + 1];
      const ok =
        (b0 === 0xF0 && b1 >= 0x90 && b1 <= 0xBF) ||
        (b0 === 0xF4 && b1 >= 0x80 && b1 <= 0x8F) ||
        (b0 !== 0xF0 && b0 !== 0xF4 && b1 >= 0x80 && b1 <= 0xBF);
      if (!ok || (bytes[i + 2] & 0xC0) !== 0x80 || (bytes[i + 3] & 0xC0) !== 0x80) {
        return false;
      }
      i += 4;
    } else {
      return false;
    }
  }
  return true;
}

function validateUtf8(bytes) {
  return utf8Valid(bytes) ? null : new Error('invalid utf-8');
}

// Split a UTF-8 byte stream into (head = decodable now, tail = trailing
// incomplete sequence).
function utf8Split(bytes) {
  const len = bytes.length;
  if (len === 0) return { head: bytes, tail: new Uint8Array(0) };
  // Scan back from the end at most 3 bytes for an incomplete lead sequence.
  for (let back = 1; back <= Math.min(3, len); back++) {
    const lead = bytes[len - back];
    let size;
    if (lead < 0x80) {
      // ASCII: complete; trailing bytes after the last complete char are
      // only the incomplete tail.
      return { head: bytes, tail: new Uint8Array(0) };
    }
    if ((lead & 0xE0) === 0xC0) size = 2;
    else if ((lead & 0xF0) === 0xE0) size = 3;
    else if ((lead & 0xF8) === 0xF0) size = 4;
    else {
      // Continuation/invalid: part of a sequence that already started
      // earlier; can't split here.
      continue;
    }
    if (back < size) {
      // Incomplete lead sequence at the end.
      return {
        head: bytes.subarray(0, len - back),
        tail: bytes.subarray(len - back),
      };
    }
    return { head: bytes, tail: new Uint8Array(0) };
  }
  return { head: bytes, tail: new Uint8Array(0) };
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function toUint8Array(input) {
  if (input === undefined || input === null) return null;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof input === 'string') {
    // Spec: strings go through UTF-8 first (decode(decode(x)) is a no-op
    // for valid text).
    return new TextEncoder().encode(input);
  }
  throw new ERR_INVALID_ARG_TYPE('input', 'ArrayBufferView or ArrayBuffer', input);
}

function normalizeEncodingLabel(label) {
  const l = String(label).toLowerCase().replace(/[\s_:-]/g, '');
  // WHATWG encoding-name normalisation (subset covering Cork's set).
  switch (l) {
    case 'utf8': case 'utf': case 'unicode11utf8': return 'utf-8';
    case 'latin1': case 'iso88591': case 'windows1252': case 'ansi_x3.41968':
    case 'iso885911987': return 'latin1';
    case 'ascii': case 'usascii': case 'ansi_x3.41986': return 'ascii';
    case 'utf16le': case 'utf16': case 'utf_16le': case 'unicode':
    case 'utf16le-bom': return 'utf-16le';
    case 'utf16be': case 'utf-16be': return 'utf-16be';
    default: return l;
  }
}

const kSupported = new Set(['utf-8', 'latin1', 'ascii', 'utf-16le']);
// 'utf-16be' normalises to an unsupported label on purpose: Node throws
// ERR_ENCODING_NOT_SUPPORTED for labels it cannot decode.
function isSupportedLabel(l) { return kSupported.has(l); }

// 'ascii' decodes bytes >127 as 0xFFFD? Node maps ascii to utf8 decode with
// bytes masked... Node's TextDecoder('ascii') decodes each byte via
// latin1-like (bytes >= 128 become the corresponding latin1 char). We reuse
// the latin1 path.
const _origDecode = TextDecoder.prototype.decode;
TextDecoder.prototype.decode = function (input, options) {
  if (this._encoding === 'ascii' && input != null) {
    const saved = this._encoding;
    this._encoding = 'latin1';
    const out = _origDecode.call(this, input, options);
    this._encoding = saved;
    return out;
  }
  return _origDecode.call(this, input, options);
};

module.exports = { TextEncoder, TextDecoder };
