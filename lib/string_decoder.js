'use strict';

// Cork string_decoder module — Node-compatible StringDecoder.
// Decodes buffers into strings, preserving partial multi-byte sequences
// (UTF-8, UTF-16LE, latin1) across decode() calls.

const {
  codes: { ERR_INVALID_ARG_TYPE },
} = require('internal/errors');

const kDecode = Symbol('kDecode');

const utf8Decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

class StringDecoder {
  constructor(encoding = 'utf8') {
    this.encoding = String(encoding).toLowerCase();
    switch (this.encoding) {
      case 'utf8':
      case 'utf-8':
      case 'utf16le':
      case 'utf-16le':
      case 'ucs2':
      case 'ucs-2':
      case 'latin1':
      case 'binary':
      case 'ascii':
      case 'base64':
      case 'base64url':
      case 'hex':
        break;
      default:
        throw new ERR_INVALID_ARG_TYPE('encoding', [
          'utf8', 'utf-8', 'utf16le', 'utf-16le', 'ucs2', 'ucs-2',
          'latin1', 'binary', 'ascii', 'base64', 'base64url', 'hex',
        ], encoding);
    }
    this._buffer = Buffer.alloc(0);
    this[kDecode] = createDecoder(this.encoding);
  }

  text(buf) {
    return this.write(buf);
  }

  write(buf) {
    if (buf == null) return '';
    if (typeof buf === 'string') {
      buf = Buffer.from(buf, 'utf8');
    }
    if (buf.length === 0) return '';

    // Merge any leftover bytes from the previous call.
    if (this._buffer.length > 0) {
      buf = Buffer.concat([this._buffer, buf]);
      this._buffer = Buffer.alloc(0);
    }

    const decoder = this[kDecode];
    // Determine how many trailing bytes form an incomplete sequence.
    const cut = decoder.incomplete(buf);
    if (cut > 0) {
      this._buffer = buf.subarray(buf.length - cut);
      buf = buf.subarray(0, buf.length - cut);
    }
    if (buf.length === 0) return '';
    return decoder.decode(buf);
  }

  end(buf) {
    if (buf != null) {
      const nb = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
      const decoded = this.write(nb);
      return decoded + decodeBuffer(this._buffer);
    }
    const remaining = decodeBuffer(this._buffer);
    this._buffer = Buffer.alloc(0);
    return remaining;
  }
}

function decodeBuffer(buf) {
  if (buf.length === 0) return '';
  try {
    return utf8Decoder.decode(buf);
  } catch {
    return '';
  }
}

// Build a decoder per encoding with an `incomplete()` probe (bytes that must
// be held back for the next chunk) and a `decode()` transform.
function createDecoder(encoding) {
  if (encoding === 'utf8' || encoding === 'utf-8') {
    return {
      decode: (buf) => utf8Decoder.decode(buf),
      incomplete: utf8Incomplete,
    };
  }
  if (encoding === 'utf16le' || encoding === 'utf-16le' ||
      encoding === 'ucs2' || encoding === 'ucs-2') {
    const dec = new TextDecoder('utf-16le', { fatal: false, ignoreBOM: true });
    return {
      decode: (buf) => dec.decode(buf),
      // 2-byte code units; an odd trailing byte is incomplete.
      incomplete: (buf) => buf.length & 1 ? 1 : 0,
    };
  }
  if (encoding === 'latin1' || encoding === 'binary') {
    return {
      decode: (buf) => buf.toString('latin1'),
      incomplete: () => 0,
    };
  }
  if (encoding === 'ascii') {
    return { decode: (buf) => buf.toString('ascii'), incomplete: () => 0 };
  }
  if (encoding === 'base64') {
    return { decode: (buf) => buf.toString('base64'), incomplete: () => 0 };
  }
  if (encoding === 'base64url') {
    return { decode: (buf) => buf.toString('base64url'), incomplete: () => 0 };
  }
  if (encoding === 'hex') {
    return { decode: (buf) => buf.toString('hex'), incomplete: () => 0 };
  }
  return { decode: (buf) => utf8Decoder.decode(buf), incomplete: () => 0 };
}

// UTF-8 lead-byte continuation count.
function utf8Incomplete(buf) {
  if (buf.length === 0) return 0;
  const len = buf.length;
  // Check last up-to-3 bytes for an incomplete sequence.
  for (let i = 1; i <= 3 && i <= len; i++) {
    const idx = len - i;
    const b = buf[idx];
    if (b < 0x80) return 0;          // complete ASCII
    if (b >= 0xC0) {
      // Lead byte: need (continuation count) following bytes.
      const need = b >= 0xF0 ? 3 : b >= 0xE0 ? 2 : 1;
      return i - 1 < need ? i : 0;
    }
    // Continuation byte (10xxxxxx) — keep looking back for the lead.
  }
  return 0;
}

module.exports = { StringDecoder };
