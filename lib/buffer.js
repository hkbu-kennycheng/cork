'use strict';

// Cork buffer module — Node-compatible Buffer (subclass of Uint8Array).
// Allocation and codecs (utf8/base64/hex/latin1) delegate to
// internalBinding('buffer'); this file layers Node's API surface on top.
//
// x32 safety: MAX_LENGTH is capped well below the 4 GiB address space.

const {
  codes: {
    ERR_OUT_OF_RANGE, ERR_INVALID_ARG_TYPE, ERR_INVALID_ARG_VALUE,
    ERR_BUFFER_OUT_OF_BOUNDS, ERR_BUFFER_SIZE_LIMIT_EXCEEDED,
    ERR_UNKNOWN_ENCODING, ERR_STRING_TOO_LONG,
  },
} = require('internal/errors');
const {
  validateNumber, validateInteger, validateString,
} = require('internal/validators');

const binding = internalBinding('buffer');

// ---------------------------------------------------------------------------
// Constants (x32-aware)
// ---------------------------------------------------------------------------

// On x32 the usable address space is ~4 GiB; cap MAX_LENGTH at 1 GiB.
const MAX_LENGTH = 0x3FFFFFFF; // 1 GiB - 1 (x32 safe)
const MAX_STRING_LENGTH = binding.maxStringLength ?? 0x1FFFFF00;
const kMaxLength = MAX_LENGTH;
const kNoAsserts = true;

// ---------------------------------------------------------------------------
// Buffer class
// ---------------------------------------------------------------------------

const abByteLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
function isRealArrayBuffer(v) {
  if (v === null || typeof v !== 'object') return false;
  try { abByteLengthGetter.call(v); return true; } catch { return false; }
}

function fromArrayBuffer(obj, byteOffset, length) {
  if (byteOffset === undefined) {
    byteOffset = 0;
  } else {
    byteOffset = +byteOffset;
    if (Number.isNaN(byteOffset)) byteOffset = 0;
  }
  const maxLength = obj.byteLength;
  if (byteOffset < 0 || byteOffset > maxLength) {
    throw new ERR_BUFFER_OUT_OF_BOUNDS('offset');
  }
  if (length === undefined) {
    length = maxLength - byteOffset;
  } else {
    length = +length;
    if (Number.isNaN(length)) length = 0;
  }
  if (length < 0 || byteOffset + length > maxLength) {
    throw new ERR_BUFFER_OUT_OF_BOUNDS('length');
  }
  return new BufferImpl(obj, byteOffset, length);
}

class BufferImpl extends Uint8Array {
  constructor(array, byteOffset, length) {
    // Internal construction path: always backed by a native ArrayBuffer
    // allocated via the binding so the pool is managed in C++.
    if (typeof array === 'number') {
      const len = array >>> 0;
      super(binding.allocateFast(len));
      return;
    }
    super(array, byteOffset, length);
  }

  // ------------------------------------------------------------------
  // Static factories
  // ------------------------------------------------------------------

  static alloc(size, fill, encoding) {
    validateNumber(size, 'size');
    if (!(size >= 0)) {
      throw new ERR_OUT_OF_RANGE('size', '>= 0', size);
    }
    const buf = createBuffer(size >>> 0);
    if (fill !== undefined && fill !== 0) {
      buf.fill(fill, 0, buf.length, encoding);
    }
    return buf;
  }

  static allocUnsafe(size) {
    validateNumber(size, 'size');
    if (!(size >= 0)) {
      throw new ERR_OUT_OF_RANGE('size', '>= 0', size);
    }
    return createBuffer(size >>> 0);
  }

  static allocUnsafeSlow(size) {
    return Buffer.allocUnsafe(size);
  }

  static byteLength(string, encoding = 'utf8') {
    if (typeof string === 'string') {
      validateString(string, 'string');
      const normalized = normalizeEncoding(encoding);
      if (normalized === undefined) {
        throw new ERR_UNKNOWN_ENCODING(encoding);
      }
      if (normalized === 'utf8') return binding.byteLengthUTF8(string);
      if (normalized === 'base64' || normalized === 'base64url') {
        let len = string.length;
        if (len === 0) return 0;
        if (string.charCodeAt(len - 1) === 61) {
          len--;
          if (len > 0 && string.charCodeAt(len - 1) === 61) len--;
        }
        return (len * 3) >>> 2;
      }
      return binding.byteLengthEncoded(string, normalized);
    }
    if (string instanceof ArrayBuffer) return string.byteLength;
    if (ArrayBuffer.isView(string)) return string.byteLength;
    if (typeof string !== 'object') {
      throw new ERR_INVALID_ARG_TYPE('string', ['string', 'Buffer', 'TypedArray', 'ArrayBuffer'], string);
    }
    if (string.length !== undefined) return string.length;
    if (string.byteLength !== undefined) return string.byteLength;
    throw new ERR_INVALID_ARG_TYPE('string', ['string', 'Buffer', 'TypedArray', 'ArrayBuffer'], string);
  }

  static isBuffer(obj) {
    return obj !== null && typeof obj === 'object' &&
      typeof obj._isBuffer === 'boolean' && obj._isBuffer;
  }

  static isEncoding(encoding) {
    return typeof encoding === 'string' && encoding.length > 0 &&
      normalizeEncoding(encoding) !== undefined;
  }

  static compare(buf1, buf2) {
    if (!Buffer.isBuffer(buf1)) throw new ERR_INVALID_ARG_TYPE('buf1', 'Buffer', buf1);
    if (!Buffer.isBuffer(buf2)) throw new ERR_INVALID_ARG_TYPE('buf2', 'Buffer', buf2);
    return binding.compare(buf1, buf2);
  }

  static from(value, encodingOrOffset, length) {
    // Buffer.from(string, encoding)
    if (typeof value === 'string') {
      const encoding = typeof encodingOrOffset === 'string' ? encodingOrOffset : 'utf8';
      const normalized = normalizeEncoding(encoding);
      if (normalized === undefined) {
        throw new ERR_UNKNOWN_ENCODING(encoding);
      }
      return createFromString(value, normalized);
    }
    // Buffer.from(array)
    if (Array.isArray(value)) {
      const buf = createBuffer(value.length);
      for (let i = 0; i < value.length; i++) buf[i] = value[i] & 0xff;
      return buf;
    }
    // Buffer.from(buffer) / Buffer.from(arraybuffer, [offset, [length]])
    if (ArrayBuffer.isView(value)) {
      const len = value.byteLength;
      const buf = createBuffer(len);
      if (len > 0) buf.set(new Uint8Array(value.buffer, value.byteOffset, len));
      return buf;
    }
    if (isRealArrayBuffer(value)) {
      return fromArrayBuffer(value, encodingOrOffset, length);
    }
    if (value !== null && typeof value === 'object' && typeof value.length === 'number') {
      const len = Number.isFinite(value.length) && value.length > 0 ? (value.length >>> 0) : 0;
      const buf = createBuffer(len);
      for (let i = 0; i < len; i++) buf[i] = value[i] & 0xff;
      return buf;
    }
    throw new ERR_INVALID_ARG_TYPE('first argument', ['string', 'Buffer', 'ArrayBuffer', 'Array', 'Array-like Object'], value);
  }

  static concat(list, totalLength) {
    if (!Array.isArray(list)) {
      throw new ERR_INVALID_ARG_TYPE('list', 'Array', list);
    }
    let targetLength = totalLength;
    if (targetLength === undefined) {
      targetLength = 0;
      for (const b of list) {
        if (!(b instanceof Uint8Array)) {
          throw new ERR_INVALID_ARG_TYPE('list', ['Buffer[]', 'Uint8Array[]'], b);
        }
        targetLength += b.length;
      }
    }
    const result = createBuffer(targetLength);
    let pos = 0;
    for (const b of list) {
      if (!(b instanceof Uint8Array)) {
        throw new ERR_INVALID_ARG_TYPE('list', ['Buffer[]', 'Uint8Array[]'], b);
      }
      if (b.length + pos > targetLength) {
        const remaining = targetLength - pos;
        if (remaining > 0) {
          result.set(b.subarray(0, remaining), pos);
          pos += remaining;
        }
        break;
      }
      result.set(b, pos);
      pos += b.length;
    }
    return pos === targetLength ? result : result.subarray(0, pos);
  }

  // ------------------------------------------------------------------
  // Instance methods (Node Buffer API)
  // ------------------------------------------------------------------

  write(string, offset = 0, length = this.length - offset, encoding = 'utf8') {
    validateString(string, 'string');
    const normalized = normalizeEncoding(encoding) ?? 'utf8';
    return binding.write(this, string, offset >>> 0, length >>> 0, normalized);
  }

  toString(encoding, start = 0, end = this.length) {
    if (typeof start === 'string') {
      encoding = start;
      start = 0;
      end = this.length;
    }
    const normalized = normalizeEncoding(encoding ?? 'utf8');
    if (normalized === undefined) {
      throw new ERR_UNKNOWN_ENCODING(encoding ?? String(encoding));
    }
    // Node's V8 limit: a decoded string longer than kStringMaxLength throws
    // ERR_STRING_TOO_LONG. Worst-case expansion per encoding bounds the check.
    const len = Math.max(0, Math.min(end >>> 0, this.length) - (start >>> 0));
    const maxChars = binding.maxStringLength ?? 0x1fffffe8;
    const worst = normalized === 'ucs2' || normalized === 'utf16le'
      ? Math.ceil(len / 2)
      : normalized === 'hex'
        ? len / 2
        : normalized === 'base64' || normalized === 'base64url'
          ? Math.ceil(len / 3) * 4
          : len;
    if (worst > maxChars) {
      throw new ERR_STRING_TOO_LONG();
    }
    return binding.toString(this, normalized, start >>> 0, end >>> 0);
  }

  _sliceEncoding(encoding, start = 0, end = this.length) {
    const s = start === undefined ? 0 : Math.trunc(+start);
    const e = end === undefined ? this.length : Math.trunc(+end);
    if (Number.isNaN(s) || s < 0 || s > this.length || Number.isNaN(e) || e < 0 || e > this.length) {
      throw new ERR_OUT_OF_RANGE('start/end', `>= 0 and <= ${this.length}`, `${start}..${end}`);
    }
    if (e <= s) return '';
    return binding.toString(this, encoding, s >>> 0, e >>> 0);
  }

  hexSlice(start, end) { return BufferImpl.prototype._sliceEncoding.call(this, 'hex', start, end); }
  utf8Slice(start, end) { return BufferImpl.prototype._sliceEncoding.call(this, 'utf8', start, end); }
  latin1Slice(start, end) { return BufferImpl.prototype._sliceEncoding.call(this, 'latin1', start, end); }
  asciiSlice(start, end) { return BufferImpl.prototype._sliceEncoding.call(this, 'ascii', start, end); }
  base64Slice(start, end) { return BufferImpl.prototype._sliceEncoding.call(this, 'base64', start, end); }
  base64urlSlice(start, end) { return BufferImpl.prototype._sliceEncoding.call(this, 'base64url', start, end); }
  ucs2Slice(start, end) { return BufferImpl.prototype._sliceEncoding.call(this, 'utf16le', start, end); }

  fill(value, offset = 0, end = this.length, encoding = 'utf8') {
    if (typeof value === 'string') {
      const normalized = normalizeEncoding(encoding) ?? 'utf8';
      return binding.fillString(this, value, offset >>> 0, end >>> 0, normalized);
    }
    if (typeof value === 'number') {
      return super.fill(value, offset >>> 0, end >>> 0);
    }
    if (Buffer.isBuffer(value)) {
      return binding.fillBuffer(this, value, offset >>> 0, end >>> 0);
    }
    throw new ERR_INVALID_ARG_TYPE('value', ['string', 'number', 'Buffer'], value);
  }

  copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
    if (!(target instanceof Uint8Array)) {
      throw new ERR_INVALID_ARG_TYPE('target', ['Buffer', 'Uint8Array'], target);
    }
    return binding.copy(this, target, targetStart >>> 0, sourceStart >>> 0, sourceEnd >>> 0);
  }

  slice(start = 0, end = this.length) {
    return this.subarray(start, end);
  }

  subarray(begin = 0, end = this.length) {
    const out = super.subarray(begin, end);
    Object.setPrototypeOf(out, Buffer.prototype);
    return out;
  }

  equals(other) {
    // Node's Buffer.prototype.equals accepts any Uint8Array (isUint8Array),
    // not only Buffers.
    if (!(other instanceof Uint8Array)) return false;
    const a = Buffer.isBuffer(other) ? other : new Buffer(other.buffer, other.byteOffset, other.byteLength);
    return binding.compare(this, a) === 0;
  }

  compare(target, sourceStart = 0, sourceEnd = this.length,
           targetStart = 0, targetEnd = target.length) {
    if (!Buffer.isBuffer(target)) {
      throw new ERR_INVALID_ARG_TYPE('target', 'Buffer', target);
    }
    return binding.compareRanges(this, sourceStart >>> 0, sourceEnd >>> 0,
                                target, targetStart >>> 0, targetEnd >>> 0);
  }

  indexOf(value, byteOffset = 0, encoding = 'utf8') {
    if (typeof value === 'string') {
      value = Buffer.from(value, encoding);
    }
    if (typeof value === 'number') {
      value = value & 0xff;
      return binding.indexOfNumber(this, value, byteOffset >>> 0);
    }
    if (!Buffer.isBuffer(value)) {
      throw new ERR_INVALID_ARG_TYPE('value', ['string', 'Buffer', 'number', 'Uint8Array'], value);
    }
    return binding.indexOfBuffer(this, value, byteOffset >>> 0);
  }

  lastIndexOf(value, byteOffset = this.length - 1, encoding = 'utf8') {
    if (typeof value === 'string') value = Buffer.from(value, encoding);
    if (typeof value === 'number') return binding.lastIndexOfNumber(this, value & 0xff, byteOffset >>> 0);
    if (!Buffer.isBuffer(value)) {
      throw new ERR_INVALID_ARG_TYPE('value', ['string', 'Buffer', 'number', 'Uint8Array'], value);
    }
    return binding.lastIndexOfBuffer(this, value, byteOffset >>> 0);
  }

  includes(value, byteOffset, encoding) {
    return this.indexOf(value, byteOffset, encoding) !== -1;
  }

  swap16() { return binding.swap16(this); }
  swap32() { return binding.swap32(this); }
  swap64() { return binding.swap64(this); }

  toJSON() {
    return { type: 'Buffer', data: Array.prototype.slice.call(this) };
  }

  inspect(indexOf) {
    const maxBytes = 50;
    const shown = Math.min(this.length, maxBytes);
    const parts = [];
    for (let i = 0; i < shown; i++) {
      parts.push(this[i].toString(16).padStart(2, '0'));
    }
    let body = parts.join(' ');
    if (this.length > maxBytes) body += ` ... ${this.length - maxBytes} more bytes`;
    return `<Buffer ${body}>`;
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return this.inspect();
  }

  // ------------------------------------------------------------------
  // Typed readers (readUInt8/16/32, readFloat/Double, readBigInt64...)
  // ------------------------------------------------------------------

  readUInt8(offset = 0) { checkBounds(offset, 1, this.length); return this[offset]; }
  readInt8(offset = 0) { checkBounds(offset, 1, this.length); const v = this[offset]; return v | (v & 0x80 ? 0xFFFFFF00 : 0); }
  readUInt16LE(offset = 0) { checkBounds(offset, 2, this.length); return this[offset] | (this[offset + 1] << 8); }
  readUInt16BE(offset = 0) { checkBounds(offset, 2, this.length); return (this[offset] << 8) | this[offset + 1]; }
  readUInt32LE(offset = 0) {
    checkBounds(offset, 4, this.length);
    return (this[offset] | (this[offset + 1] << 8) | (this[offset + 2] << 16)) + this[offset + 3] * 0x1000000;
  }
  readUInt32BE(offset = 0) {
    checkBounds(offset, 4, this.length);
    return (this[offset] * 0x1000000) + ((this[offset + 1] << 16) | (this[offset + 2] << 8) | this[offset + 3]);
  }
  readInt16LE(offset = 0) { const v = this.readUInt16LE(offset); return v | (v & 0x8000 ? 0xFFFF0000 : 0); }
  readInt16BE(offset = 0) { const v = this.readUInt16BE(offset); return v | (v & 0x8000 ? 0xFFFF0000 : 0); }
  readInt32LE(offset = 0) { return this.readUInt32LE(offset) | 0; }
  readInt32BE(offset = 0) { return this.readUInt32BE(offset) | 0; }
  readBigUInt64LE(offset = 0) { checkBounds(offset, 8, this.length); return binding.readBigUInt64LE(this, offset >>> 0); }
  readBigUInt64BE(offset = 0) { checkBounds(offset, 8, this.length); return binding.readBigUInt64BE(this, offset >>> 0); }
  readBigInt64LE(offset = 0) { checkBounds(offset, 8, this.length); return binding.readBigInt64LE(this, offset >>> 0); }
  readBigInt64BE(offset = 0) { checkBounds(offset, 8, this.length); return binding.readBigInt64BE(this, offset >>> 0); }
  readFloatLE(offset = 0) { checkBounds(offset, 4, this.length); return binding.readFloatLE(this, offset >>> 0); }
  readFloatBE(offset = 0) { checkBounds(offset, 4, this.length); return binding.readFloatBE(this, offset >>> 0); }
  readDoubleLE(offset = 0) { checkBounds(offset, 8, this.length); return binding.readDoubleLE(this, offset >>> 0); }
  readDoubleBE(offset = 0) { checkBounds(offset, 8, this.length); return binding.readDoubleBE(this, offset >>> 0); }

  writeUInt8(value, offset = 0) { checkBounds(offset, 1, this.length); this[offset] = value & 0xff; return offset + 1; }
  writeInt8(value, offset = 0) { checkBounds(offset, 1, this.length); this[offset] = value | 0; return offset + 1; }
  writeUInt16LE(value, offset = 0) { checkBounds(offset, 2, this.length); this[offset] = value & 0xff; this[offset + 1] = (value >>> 8) & 0xff; return offset + 2; }
  writeUInt16BE(value, offset = 0) { checkBounds(offset, 2, this.length); this[offset] = (value >>> 8) & 0xff; this[offset + 1] = value & 0xff; return offset + 2; }
  writeUInt32LE(value, offset = 0) {
    checkBounds(offset, 4, this.length);
    this[offset] = value & 0xff; this[offset + 1] = (value >>> 8) & 0xff;
    this[offset + 2] = (value >>> 16) & 0xff; this[offset + 3] = (value >>> 24) & 0xff;
    return offset + 4;
  }
  writeUInt32BE(value, offset = 0) {
    checkBounds(offset, 4, this.length);
    this[offset] = (value >>> 24) & 0xff; this[offset + 1] = (value >>> 16) & 0xff;
    this[offset + 2] = (value >>> 8) & 0xff; this[offset + 3] = value & 0xff;
    return offset + 4;
  }
  writeInt16LE(value, offset = 0) { return this.writeUInt16LE(value, offset); }
  writeInt16BE(value, offset = 0) { return this.writeUInt16BE(value, offset); }
  writeInt32LE(value, offset = 0) { return this.writeUInt32LE(value, offset); }
  writeInt32BE(value, offset = 0) { return this.writeUInt32BE(value, offset); }
  writeBigUInt64LE(value, offset = 0) { checkBounds(offset, 8, this.length); return binding.writeBigUInt64LE(this, value, offset >>> 0); }
  writeBigUInt64BE(value, offset = 0) { checkBounds(offset, 8, this.length); return binding.writeBigUInt64BE(this, value, offset >>> 0); }
  writeBigInt64LE(value, offset = 0) { checkBounds(offset, 8, this.length); return binding.writeBigInt64LE(this, value, offset >>> 0); }
  writeBigInt64BE(value, offset = 0) { checkBounds(offset, 8, this.length); return binding.writeBigInt64BE(this, value, offset >>> 0); }
  writeFloatLE(value, offset = 0) { checkBounds(offset, 4, this.length); return binding.writeFloatLE(this, value, offset >>> 0); }
  writeFloatBE(value, offset = 0) { checkBounds(offset, 4, this.length); return binding.writeFloatBE(this, value, offset >>> 0); }
  writeDoubleLE(value, offset = 0) { checkBounds(offset, 8, this.length); return binding.writeDoubleLE(this, value, offset >>> 0); }
  writeDoubleBE(value, offset = 0) { checkBounds(offset, 8, this.length); return binding.writeDoubleBE(this, value, offset >>> 0); }

  readUIntBE(offset, byteLength) {
    offset = offset >>> 0;
    byteLength = byteLength >>> 0;
    if (byteLength < 1 || byteLength > 6) throw new ERR_OUT_OF_RANGE('byteLength', '>= 1 and <= 6', byteLength);
    checkBounds(offset, byteLength, this.length);
    let val = this[offset + --byteLength];
    let mul = 1;
    while (byteLength > 0 && (mul *= 0x100)) {
      val += this[offset + --byteLength] * mul;
    }
    return val;
  }
  readUIntLE(offset, byteLength) {
    offset = offset >>> 0;
    byteLength = byteLength >>> 0;
    if (byteLength < 1 || byteLength > 6) throw new ERR_OUT_OF_RANGE('byteLength', '>= 1 and <= 6', byteLength);
    checkBounds(offset, byteLength, this.length);
    let val = this[offset];
    let mul = 1;
    let i = 0;
    while (++i < byteLength && (mul *= 0x100)) {
      val += this[offset + i] * mul;
    }
    return val;
  }
  readIntBE(offset, byteLength) {
    offset = offset >>> 0;
    byteLength = byteLength >>> 0;
    if (byteLength < 1 || byteLength > 6) throw new ERR_OUT_OF_RANGE('byteLength', '>= 1 and <= 6', byteLength);
    checkBounds(offset, byteLength, this.length);
    let i = byteLength;
    let mul = 1;
    let val = this[offset + --i];
    while (i > 0 && (mul *= 0x100)) {
      val += this[offset + --i] * mul;
    }
    mul *= 0x80;
    if (val >= mul) val -= Math.pow(2, 8 * byteLength);
    return val;
  }
  readIntLE(offset, byteLength) {
    offset = offset >>> 0;
    byteLength = byteLength >>> 0;
    if (byteLength < 1 || byteLength > 6) throw new ERR_OUT_OF_RANGE('byteLength', '>= 1 and <= 6', byteLength);
    checkBounds(offset, byteLength, this.length);
    let val = this[offset];
    let mul = 1;
    let i = 0;
    while (++i < byteLength && (mul *= 0x100)) {
      val += this[offset + i] * mul;
    }
    mul *= 0x80;
    if (val >= mul) val -= Math.pow(2, 8 * byteLength);
    return val;
  }
  writeUIntBE(value, offset, byteLength) {
    offset = offset >>> 0;
    byteLength = byteLength >>> 0;
    if (byteLength < 1 || byteLength > 6) throw new ERR_OUT_OF_RANGE('byteLength', '>= 1 and <= 6', byteLength);
    checkBounds(offset, byteLength, this.length);
    let i = byteLength - 1;
    let mul = 1;
    this[offset + i] = value & 0xff;
    while (--i >= 0 && (mul *= 0x100)) {
      this[offset + i] = (value / mul) & 0xff;
    }
    return offset + byteLength;
  }
  writeUIntLE(value, offset, byteLength) {
    offset = offset >>> 0;
    byteLength = byteLength >>> 0;
    if (byteLength < 1 || byteLength > 6) throw new ERR_OUT_OF_RANGE('byteLength', '>= 1 and <= 6', byteLength);
    checkBounds(offset, byteLength, this.length);
    let mul = 1;
    let i = 0;
    this[offset] = value & 0xff;
    while (++i < byteLength && (mul *= 0x100)) {
      this[offset + i] = (value / mul) & 0xff;
    }
    return offset + byteLength;
  }
  writeIntBE(value, offset, byteLength) {
    offset = offset >>> 0;
    byteLength = byteLength >>> 0;
    if (byteLength < 1 || byteLength > 6) throw new ERR_OUT_OF_RANGE('byteLength', '>= 1 and <= 6', byteLength);
    checkBounds(offset, byteLength, this.length);
    let i = byteLength - 1;
    let mul = 1;
    let sub = 0;
    this[offset + i] = value & 0xff;
    while (--i >= 0 && (mul *= 0x100)) {
      if (value < 0 && sub === 0 && this[offset + i + 1] !== 0) sub = 1;
      this[offset + i] = (((value / mul) >> 0) - sub) & 0xff;
    }
    return offset + byteLength;
  }
  writeIntLE(value, offset, byteLength) {
    offset = offset >>> 0;
    byteLength = byteLength >>> 0;
    if (byteLength < 1 || byteLength > 6) throw new ERR_OUT_OF_RANGE('byteLength', '>= 1 and <= 6', byteLength);
    checkBounds(offset, byteLength, this.length);
    let mul = 1;
    let i = 0;
    let sub = 0;
    this[offset] = value & 0xff;
    while (++i < byteLength && (mul *= 0x100)) {
      if (value < 0 && sub === 0 && this[offset + i - 1] !== 0) sub = 1;
      this[offset + i] = (((value / mul) >> 0) - sub) & 0xff;
    }
    return offset + byteLength;
  }
  readUint8(offset) { return this.readUInt8(offset); }
  readUint16LE(offset) { return this.readUInt16LE(offset); }
  readUint16BE(offset) { return this.readUInt16BE(offset); }
  readUint32LE(offset) { return this.readUInt32LE(offset); }
  readUint32BE(offset) { return this.readUInt32BE(offset); }
  readUintBE(offset, byteLength) { return this.readUIntBE(offset, byteLength); }
  readUintLE(offset, byteLength) { return this.readUIntLE(offset, byteLength); }
  writeUint8(value, offset) { return this.writeUInt8(value, offset); }
  writeUint16LE(value, offset) { return this.writeUInt16LE(value, offset); }
  writeUint16BE(value, offset) { return this.writeUInt16BE(value, offset); }
  writeUint32LE(value, offset) { return this.writeUInt32LE(value, offset); }
  writeUint32BE(value, offset) { return this.writeUInt32BE(value, offset); }
  writeUintBE(value, offset, byteLength) { return this.writeUIntBE(value, offset, byteLength); }
  writeUintLE(value, offset, byteLength) { return this.writeUIntLE(value, offset, byteLength); }

  get parent() { return this.buffer; }

  // Node Buffer instances are not Uint8Array: preserve .buffer/.byteOffset.
}

function Buffer(arg, encodingOrOffset, length) {
  if (!new.target) {
    if (typeof arg === 'number') return BufferImpl.alloc(arg);
    return BufferImpl.from(arg, encodingOrOffset, length);
  }
  return Reflect.construct(BufferImpl, arguments, new.target);
}
Object.setPrototypeOf(Buffer, BufferImpl);
Buffer.prototype = BufferImpl.prototype;
Object.defineProperty(Buffer.prototype, '_isBuffer', {
  value: true, enumerable: false, writable: false,
});
Object.defineProperty(Buffer.prototype, 'constructor', {
  value: Buffer, enumerable: false, writable: true, configurable: true,
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const encodings = {
  utf8: 'utf8', utf8: 'utf8',
  'utf-8': 'utf8',
  ascii: 'ascii',
  latin1: 'latin1', binary: 'latin1',
  ucs2: 'ucs2', 'ucs-2': 'ucs2',
  utf16le: 'utf16le', 'utf-16le': 'utf16le',
  base64: 'base64', base64url: 'base64url',
  hex: 'hex',
};

function normalizeEncoding(encoding) {
  const lc = String(encoding).toLowerCase();
  return encodings[lc];
}

function checkBounds(offset, size, bufLength) {
  if (typeof offset !== 'number' || !Number.isInteger(offset)) {
    throw new ERR_INVALID_ARG_TYPE('offset', 'number', offset);
  }
  if (offset < 0) {
    throw new ERR_OUT_OF_RANGE('offset', '>= 0', offset);
  }
  if (offset + size > bufLength) {
    throw new ERR_BUFFER_OUT_OF_BOUNDS('offset');
  }
}

// Allocate an external-backed Buffer from the native pool.
function createBuffer(size) {
  if (size > MAX_LENGTH) {
    throw new ERR_BUFFER_SIZE_LIMIT_EXCEEDED();
  }
  const arrayBuffer = binding.allocateFast(size >>> 0);
  const buf = new Buffer(arrayBuffer);
  return buf;
}

function createFromString(string, encoding) {
  if (encoding === 'base64' || encoding === 'base64url' || encoding === 'hex') {
    const arrayBuffer = binding.fromEncoded(string, encoding);
    return new Buffer(arrayBuffer);
  }
  if (encoding === 'utf8') {
    const arrayBuffer = binding.fromUTF8(string);
    return new Buffer(arrayBuffer);
  }
  // Generic path: write into a buffer sized for the target encoding
  // (ucs2/utf16le needs 2 bytes per UTF-16 code unit, so a UTF-8 byte
  // length would truncate).
  const maxLen = binding.byteLengthEncoded(string, encoding);
  const arrayBuffer = binding.allocateFast(maxLen);
  const tmp = new Buffer(arrayBuffer);
  const written = tmp.write(string, 0, maxLen, encoding);
  return written === maxLen ? tmp : new Buffer(tmp.buffer, 0, written);
}

// ---------------------------------------------------------------------------
// Module exports
// ---------------------------------------------------------------------------

const kEmpty = Buffer.alloc(0);

// atob/btoa (Node's legacy base64 helpers, exported from `buffer`).
// Node throws InvalidCharacterError DOMException on invalid input.
const { DOMException } = require('internal/event-target');

function btoa(input) {
  const str = String(input);
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 255) {
      throw new DOMException('Invalid character', 'InvalidCharacterError');
    }
  }
  return Buffer.from(str, 'latin1').toString('base64');
}

function atob(input) {
  const str = String(input).replace(/[\t\n\f\r ]/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(str)) {
    throw new DOMException('Invalid character', 'InvalidCharacterError');
  }
  return Buffer.from(str, 'base64').toString('latin1');
}

Buffer.poolSize = 8192;
Object.assign(Buffer, {
  from: BufferImpl.from.bind(BufferImpl),
  alloc: BufferImpl.alloc.bind(BufferImpl),
  allocUnsafe: BufferImpl.allocUnsafe.bind(BufferImpl),
  allocUnsafeSlow: BufferImpl.allocUnsafeSlow.bind(BufferImpl),
  isBuffer: BufferImpl.isBuffer.bind(BufferImpl),
  isEncoding: BufferImpl.isEncoding.bind(BufferImpl),
  byteLength: BufferImpl.byteLength.bind(BufferImpl),
  concat: BufferImpl.concat.bind(BufferImpl),
  compare: BufferImpl.compare.bind(BufferImpl),
});

module.exports = {
  Buffer,
  get Blob() { return require('internal/fetch').Blob; },
  get File() { return require('internal/fetch').File; },
  atob,
  btoa,
  SlowBuffer: Buffer,
  K_STRING_MAX_LENGTH: MAX_STRING_LENGTH,
  kMaxLength: kMaxLength,
  kNoAsserts,
  constants: {
    MAX_LENGTH: MAX_LENGTH,
    MAX_STRING_LENGTH: MAX_STRING_LENGTH,
    INSPECT_MAX_BYTES: 50,
    kMaxLength: kMaxLength,
  },
  IS_ENC: {
    kNoAsserts,
  },
  kEmpty,
};
