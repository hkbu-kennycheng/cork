// Cork — internalBinding('buffer'). See lib/buffer.js for the JS contract.
// Native codecs (utf8/ascii/latin1/ucs2/base64/base64url/hex) and bulk
// operations over a Buffer's JSC backing store.
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
// Buffer memory rule: every entry point pins nothing (all ops are
// synchronous within a single JS call); async fs I/O pins in binding_fs.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/JSString.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/VM.h>
#include <wtf/SIMDUTF.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#include "cork_rust.h"

namespace cork {
namespace bindings {
namespace {

using JSC::EncodedJSValue;
using JSC::JSFunction;
using JSC::JSObject;
using JSC::JSGlobalObject;
using JSC::JSValue;
using JSC::jsNull;
using JSC::JSString;
using JSC::JSUint8Array;
using JSC::jsUndefined;
using JSC::VM;
using JSC::throwException;

constexpr int32_t kMaxUint8 = 0xFF;

// Decodes `encoding` (already normalized to a canonical name by lib/buffer.js).
// Returns the byte length for `string` in that encoding.
size_t EncodedLength(const std::string& s, const std::string& encoding);

// ---------------------------------------------------------------------------
// Codec helpers (pure C++; the encoding name is canonical: utf8, ascii,
// latin1, ucs2/utf16le, base64, base64url, hex).
// ---------------------------------------------------------------------------


size_t EncodedLength(const std::string& utf8, const std::string& encoding) {
  return cork_rust_buf_encoded_length(
      reinterpret_cast<const uint8_t*>(utf8.data()), utf8.size(),
      encoding.data(), encoding.size());
}

size_t EncodedWrite(const std::string& s, uint8_t* dst, size_t dst_len,
                    const std::string& encoding) {
  return cork_rust_buf_encoded_write(
      reinterpret_cast<const uint8_t*>(s.data()), s.size(),
      dst, dst_len, encoding.data(), encoding.size());
}

std::string EncodedToString(const uint8_t* data, size_t len,
                            const std::string& encoding) {
  uint8_t* ptr = nullptr;
  size_t out_len = 0;
  cork_rust_buf_to_string(data, len, encoding.data(), encoding.size(),
                          &ptr, &out_len);
  std::string res;
  if (ptr && out_len > 0) {
    res.assign(reinterpret_cast<const char*>(ptr), out_len);
    cork_rust_bytes_free(ptr, out_len);
  }
  return res;
}


// Encodes a JS string into a freshly allocated Uint8Array (the
// createFromString fast paths in lib/buffer.js).
JSValue NewEncodedArray(JSGlobalObject* global, const std::string& s,
                        const std::string& encoding) {
  size_t len = EncodedLength(s, encoding);
  // ArrayBuffer::create returns a raw new'd pointer in older API; the modern
  // API hands out RefPtr (tryCreate). Use tryCreate and keep it alive via
  // the view; slice to the written length.
  RefPtr<JSC::ArrayBuffer> buffer =
      JSC::ArrayBuffer::tryCreate(len, 1);
  if (!buffer) return jsNull();
  uint8_t* dst = static_cast<uint8_t*>(buffer->data());
  size_t written = EncodedWrite(s, dst, len, encoding);
  if (written < len) {
    // Truncate the logical length (ArrayBuffer byteLength is fixed; create a
    // view of the written prefix instead).
    return JSC::JSUint8Array::create(
        global, global->typedArrayStructure(JSC::TypeUint8, false), std::move(buffer), 0, written);
  }
  return JSC::JSUint8Array::create(
      global, global->typedArrayStructure(JSC::TypeUint8, false), std::move(buffer), 0, len);
}

JSValue NewZeroArray(JSGlobalObject* global, size_t len) {
  RefPtr<JSC::ArrayBuffer> buffer =
      JSC::ArrayBuffer::tryCreate(len, 1);
  if (!buffer) return jsNull();
  memset(buffer->data(), 0, len);
  return JSC::JSUint8Array::create(
      global, global->typedArrayStructure(JSC::TypeUint8, false), std::move(buffer), 0, len);
}

// --- binding functions -----------------------------------------------------

EncodedJSValue js_allocateFast(JSGlobalObject* global, JSC::CallFrame* frame) {
  // allocateFast(len) -> ArrayBuffer (zero-filled; lib/buffer.js's
  // createBuffer uses it for both alloc and allocUnsafe).
  size_t len = static_cast<size_t>(frame->argument(0).toNumber(global));
  return JSValue::encode(NewZeroArray(global, len));
}

EncodedJSValue js_byteLengthUTF8(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string s = ToUtf8(global, frame->argument(0));
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(s.size())));
}

EncodedJSValue js_byteLengthEncoded(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string s = ToUtf8(global, frame->argument(0));
  std::string enc = ToUtf8(global, frame->argument(1));
  return JSValue::encode(
      NewNumber(global->vm(), static_cast<double>(EncodedLength(s, enc))));
}

EncodedJSValue js_fromEncoded(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string s = ToUtf8(global, frame->argument(0));
  std::string enc = ToUtf8(global, frame->argument(1));
  return JSValue::encode(NewEncodedArray(global, s, enc));
}

EncodedJSValue js_fromUTF8(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string s = ToUtf8(global, frame->argument(0));
  return JSValue::encode(NewEncodedArray(global, s, "utf8"));
}

EncodedJSValue js_write(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.write(buf, string, offset, length, encoding) -> bytes written
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  std::string s = ToUtf8(global, frame->argument(1));
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t length = static_cast<size_t>(frame->argument(3).toNumber(global));
  std::string enc = ToUtf8(global, frame->argument(4));
  if (offset > len) offset = len;
  size_t avail = len - offset;
  size_t target = length > avail ? avail : length;
  size_t written = EncodedWrite(s, data + offset, target, enc);
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(written)));
}

EncodedJSValue js_toString(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.toString(buf, encoding, start, end) -> UTF-8 JS string
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(NewString(global->vm(), ""));
  }
  std::string enc = ToUtf8(global, frame->argument(1));
  size_t start = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t end = static_cast<size_t>(frame->argument(3).toNumber(global));
  if (start > len) start = len;
  if (end > len) end = len;
  if (end < start) end = start;
  if (enc == "ucs2" || enc == "utf16le") {
    // Build the JS string directly from UTF-16 code units: V8's decoder
    // preserves lone surrogates (e.g. Buffer.from([0x3D,0xD8]).toString(
    // 'utf16le') === '\ud83d'), which a UTF-8 intermediate cannot represent.
    // A trailing odd byte is dropped, like Node.
    size_t n = (end - start) / 2;
    std::u16string units;
    units.reserve(n);
    for (size_t i = 0; i < n; ++i) {
      units.push_back(static_cast<char16_t>(
          data[start + i * 2] | (data[start + i * 2 + 1] << 8)));
    }
    return JSValue::encode(JSC::jsString(
        global->vm(),
        WTF::String(std::span<const char16_t>(units.data(), units.size()))));
  }
  std::string decoded = EncodedToString(data + start, end - start, enc);
  return JSValue::encode(NewString(global->vm(), decoded));
}

EncodedJSValue js_fillString(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.fillString(buf, value, offset, end, encoding) -> this
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsUndefined());
  }
  std::string value = ToUtf8(global, frame->argument(1));
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t end = static_cast<size_t>(frame->argument(3).toNumber(global));
  std::string enc = ToUtf8(global, frame->argument(4));
  if (offset > len) offset = len;
  if (end > len) end = len;
  // Node's fill(string) repeats the pattern until the region is full.
  if (value.empty()) return JSValue::encode(frame->argument(0));
  std::vector<uint8_t> encoded;
  encoded.reserve(value.size() * 2);
  EncodedWrite(value, nullptr, 0, enc);  // validate encoding
  {
    // Decode into a temp buffer sized generously.
    std::vector<uint8_t> tmp(EncodedLength(value, enc) + 1);
    size_t n = EncodedWrite(value, tmp.data(), tmp.size(), enc);
    encoded.assign(tmp.begin(), tmp.begin() + static_cast<ptrdiff_t>(n));
  }
  if (encoded.empty()) return JSValue::encode(frame->argument(0));
  cork_rust_buf_fill_pattern(data, len, encoded.data(), encoded.size(), offset, end);
  return JSValue::encode(frame->argument(0));
}

EncodedJSValue js_fillBuffer(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.fillBuffer(this, value, offset, end) -> this
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsUndefined());
  }
  uint8_t* src = nullptr;
  size_t src_len = 0;
  if (!GetBackingStore( frame->argument(1), &src, &src_len)) {
    return JSValue::encode(frame->argument(0));
  }
  size_t offset = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t end = static_cast<size_t>(frame->argument(3).toNumber(global));
  if (offset > len) offset = len;
  if (end > len) end = len;
  if (src_len == 0) return JSValue::encode(frame->argument(0));
  cork_rust_buf_fill_pattern(data, len, src, src_len, offset, end);
  return JSValue::encode(frame->argument(0));
}

EncodedJSValue js_copy(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.copy(source, target, targetStart, sourceStart, sourceEnd) ->
  // bytes copied (overlapping-safe, Node's memmove semantics)
  uint8_t* src = nullptr;
  size_t src_len = 0;
  if (!GetBackingStore( frame->argument(0), &src, &src_len)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  uint8_t* dst = nullptr;
  size_t dst_len = 0;
  if (!GetBackingStore( frame->argument(1), &dst, &dst_len)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  size_t t0 = static_cast<size_t>(frame->argument(2).toNumber(global));
  size_t s0 = static_cast<size_t>(frame->argument(3).toNumber(global));
  size_t s1 = static_cast<size_t>(frame->argument(4).toNumber(global));
  size_t n = cork_rust_buf_copy(src, src_len, dst, dst_len, t0, s0, s1);
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(n)));
}

EncodedJSValue js_compare(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.compare(a, b) -> memcmp-style result
  uint8_t* a = nullptr;
  size_t alen = 0;
  if (!GetBackingStore( frame->argument(0), &a, &alen)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  uint8_t* b = nullptr;
  size_t blen = 0;
  if (!GetBackingStore( frame->argument(1), &b, &blen)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  int32_t r = cork_rust_buf_compare(a, alen, b, blen);
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(r)));
}

EncodedJSValue js_compareRanges(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.compareRanges(this, sourceStart, sourceEnd, other) -> result
  uint8_t* a = nullptr;
  size_t alen = 0;
  if (!GetBackingStore( frame->argument(0), &a, &alen)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  size_t s0 = static_cast<size_t>(frame->argument(1).toNumber(global));
  size_t s1 = static_cast<size_t>(frame->argument(2).toNumber(global));
  uint8_t* b = nullptr;
  size_t blen = 0;
  if (!GetBackingStore( frame->argument(3), &b, &blen)) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  int32_t r = cork_rust_buf_compare_ranges(a, alen, s0, s1, b, blen);
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(r)));
}

EncodedJSValue js_indexOfNumber(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.indexOfNumber(buf, value, byteOffset) -> index or -1
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), -1));
  }
  uint8_t value = static_cast<uint8_t>(frame->argument(1).toNumber(global));
  size_t from = static_cast<size_t>(frame->argument(2).toNumber(global));
  return JSValue::encode(NewNumber(
      global->vm(), static_cast<double>(cork_rust_buf_index_of_byte(data, len, value, from))));
}

EncodedJSValue js_indexOfBuffer(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.indexOfBuffer(buf, value, byteOffset) -> index or -1
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), -1));
  }
  uint8_t* needle = nullptr;
  size_t nlen = 0;
  if (!GetBackingStore( frame->argument(1), &needle, &nlen)) {
    return JSValue::encode(NewNumber(global->vm(), -1));
  }
  size_t from = static_cast<size_t>(frame->argument(2).toNumber(global));
  return JSValue::encode(NewNumber(
      global->vm(), static_cast<double>(cork_rust_buf_index_of_slice(data, len, needle, nlen, from))));
}

EncodedJSValue js_lastIndexOfNumber(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.lastIndexOfNumber(buf, value, byteOffset) -> index or -1
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), -1));
  }
  uint8_t value = static_cast<uint8_t>(frame->argument(1).toNumber(global));
  double off = frame->argument(2).toNumber(global);
  return JSValue::encode(NewNumber(
      global->vm(), static_cast<double>(cork_rust_buf_last_index_of_byte(data, len, value, off))));
}

EncodedJSValue js_lastIndexOfBuffer(JSGlobalObject* global, JSC::CallFrame* frame) {
  // binding.lastIndexOfBuffer(buf, value, byteOffset) -> index or -1
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(NewNumber(global->vm(), -1));
  }
  uint8_t* needle = nullptr;
  size_t nlen = 0;
  if (!GetBackingStore( frame->argument(1), &needle, &nlen)) {
    return JSValue::encode(NewNumber(global->vm(), -1));
  }
  double off = frame->argument(2).toNumber(global);
  return JSValue::encode(NewNumber(
      global->vm(), static_cast<double>(cork_rust_buf_last_index_of_slice(data, len, needle, nlen, off))));
}

// swap16/32/64 — in-place byte swaps.
EncodedJSValue js_swap16(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsUndefined());
  }
  cork_rust_buf_swap16(data, len);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_swap32(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsUndefined());
  }
  cork_rust_buf_swap32(data, len);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_swap64(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsUndefined());
  }
  cork_rust_buf_swap64(data, len);
  return JSValue::encode(frame->argument(0));
}

// --- typed readers ---------------------------------------------------------


uint32_t ReadUInt(JSGlobalObject* /*global*/, JSC::CallFrame* frame, size_t offset, size_t width, bool be) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return 0;
  return cork_rust_buf_read_uint(data, len, offset, width, be ? 1 : 0);
}

int64_t ReadBigInt(JSGlobalObject* /*global*/, JSC::CallFrame* frame, size_t offset, size_t width,
                   bool be, bool is_signed) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return 0;
  return cork_rust_buf_read_bigint(data, len, offset, width, be ? 1 : 0, is_signed ? 1 : 0);
}

double ReadFloat(JSGlobalObject* /*global*/, JSC::CallFrame* frame, size_t offset, bool be,
                 bool is_double) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return 0;
  return cork_rust_buf_read_float(data, len, offset, be ? 1 : 0, is_double ? 1 : 0);
}

void WriteUInt(JSGlobalObject* /*global*/, JSC::CallFrame* frame, uint32_t value,
               size_t offset, size_t width, bool be) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return;
  cork_rust_buf_write_uint(data, len, value, offset, width, be ? 1 : 0);
}

void WriteBigInt(JSGlobalObject* /*global*/, JSC::CallFrame* frame, int64_t value,
                 size_t offset, size_t width, bool be) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return;
  cork_rust_buf_write_bigint(data, len, value, offset, width, be ? 1 : 0);
}

void WriteFloat(JSGlobalObject* /*global*/, JSC::CallFrame* frame, double value,
                size_t offset, bool be, bool is_double) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return;
  cork_rust_buf_write_float(data, len, value, offset, be ? 1 : 0, is_double ? 1 : 0);
}


// The numeric readers/writers are small wrappers over ReadUInt/ReadBigInt/
// ReadFloat/Write* above. Widths and endianness are fixed per function.

EncodedJSValue js_readUInt8(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 1, false)));
}
EncodedJSValue js_readUInt16LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 2, false)));
}
EncodedJSValue js_readUInt16BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 2, true)));
}
EncodedJSValue js_readUInt32LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 4, false)));
}
EncodedJSValue js_readUInt32BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 4, true)));
}
EncodedJSValue js_readInt8(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), static_cast<int8_t>(ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 1, false))));
}
EncodedJSValue js_readInt16LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), static_cast<int16_t>(ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 2, false))));
}
EncodedJSValue js_readInt16BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), static_cast<int16_t>(ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 2, true))));
}
EncodedJSValue js_readInt32LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), static_cast<int32_t>(ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 4, false))));
}
EncodedJSValue js_readInt32BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), static_cast<int32_t>(ReadUInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 4, true))));
}
EncodedJSValue js_readFloatLE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadFloat(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), false, false)));
}
EncodedJSValue js_readFloatBE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadFloat(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), true, false)));
}
EncodedJSValue js_readDoubleLE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadFloat(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), false, true)));
}
EncodedJSValue js_readDoubleBE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewNumber(global->vm(), ReadFloat(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), true, true)));
}

// Big-int readers return JS BigInt (via NewInteger: int64_t -> BigInt).
EncodedJSValue js_readBigInt64LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewInteger(global, ReadBigInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 8, false, true)));
}
EncodedJSValue js_readBigInt64BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewInteger(global, ReadBigInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 8, true, true)));
}
EncodedJSValue js_readBigUInt64LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewInteger(global, ReadBigInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 8, false, false)));
}
EncodedJSValue js_readBigUInt64BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(NewInteger(global, ReadBigInt(global, frame, static_cast<size_t>(frame->argument(1).toNumber(global)), 8, true, false)));
}

EncodedJSValue js_writeUInt8(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 1, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeUInt16LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 2, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeUInt16BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 2, true);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeUInt32LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 4, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeUInt32BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 4, true);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeInt8(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 1, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeInt16LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 2, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeInt16BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 2, true);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeInt32LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 4, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeInt32BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteUInt(global, frame, static_cast<uint32_t>(frame->argument(1).toNumber(global)), static_cast<size_t>(frame->argument(2).toNumber(global)), 4, true);
  return JSValue::encode(frame->argument(0));
}

// BigInt writers: the JS value is a BigInt; convert via toString(10) ->
// stoll-ish parse. lib/buffer.js passes JS BigInts.
int64_t ToInt64(JSGlobalObject* global, JSValue v) {
  JSString* s = v.toString(global);
  if (!s) return 0;
  String str = s->value(global);
  CString utf8 = str.utf8();
  const char* chars = utf8.data();
  size_t length = utf8.length();
  return cork_rust_buf_parse_i64_decimal(
      reinterpret_cast<const uint8_t*>(chars), length);
}

EncodedJSValue js_writeBigInt64LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteBigInt(global, frame, ToInt64(global, frame->argument(1)), static_cast<size_t>(frame->argument(2).toNumber(global)), 8, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeBigInt64BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteBigInt(global, frame, ToInt64(global, frame->argument(1)), static_cast<size_t>(frame->argument(2).toNumber(global)), 8, true);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeBigUInt64LE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteBigInt(global, frame, ToInt64(global, frame->argument(1)), static_cast<size_t>(frame->argument(2).toNumber(global)), 8, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeBigUInt64BE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteBigInt(global, frame, ToInt64(global, frame->argument(1)), static_cast<size_t>(frame->argument(2).toNumber(global)), 8, true);
  return JSValue::encode(frame->argument(0));
}

EncodedJSValue js_writeFloatLE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteFloat(global, frame, frame->argument(1).toNumber(global), static_cast<size_t>(frame->argument(2).toNumber(global)), false, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeFloatBE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteFloat(global, frame, frame->argument(1).toNumber(global), static_cast<size_t>(frame->argument(2).toNumber(global)), true, false);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeDoubleLE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteFloat(global, frame, frame->argument(1).toNumber(global), static_cast<size_t>(frame->argument(2).toNumber(global)), false, true);
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_writeDoubleBE(JSGlobalObject* global, JSC::CallFrame* frame) {
  WriteFloat(global, frame, frame->argument(1).toNumber(global), static_cast<size_t>(frame->argument(2).toNumber(global)), true, true);
  return JSValue::encode(frame->argument(0));
}

EncodedJSValue js_maxStringLength(JSGlobalObject* global, JSC::CallFrame* frame) {
  // Deprecated callable form (lib/buffer.js reads the property, not a call).
  return JSValue::encode(NewNumber(global->vm(), 0x1FFFFF00));
}

EncodedJSValue ProvideBuffer(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding =
      JSC::constructEmptyObject(global, global->objectPrototype());

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn, JSC::ImplementationVisibility::Public));
  };

  add("allocateFast", js_allocateFast);
  add("byteLengthUTF8", js_byteLengthUTF8);
  add("byteLengthEncoded", js_byteLengthEncoded);
  add("fromEncoded", js_fromEncoded);
  add("fromUTF8", js_fromUTF8);
  add("write", js_write);
  add("toString", js_toString);
  add("fillString", js_fillString);
  add("fillBuffer", js_fillBuffer);
  add("copy", js_copy);
  add("compare", js_compare);
  add("compareRanges", js_compareRanges);
  add("indexOfNumber", js_indexOfNumber);
  add("indexOfBuffer", js_indexOfBuffer);
  add("lastIndexOfNumber", js_lastIndexOfNumber);
  add("lastIndexOfBuffer", js_lastIndexOfBuffer);
  add("swap16", js_swap16);
  add("swap32", js_swap32);
  add("swap64", js_swap64);
  add("readUInt8", js_readUInt8);
  add("readUInt16LE", js_readUInt16LE);
  add("readUInt16BE", js_readUInt16BE);
  add("readUInt32LE", js_readUInt32LE);
  add("readUInt32BE", js_readUInt32BE);
  add("readInt8", js_readInt8);
  add("readInt16LE", js_readInt16LE);
  add("readInt16BE", js_readInt16BE);
  add("readInt32LE", js_readInt32LE);
  add("readInt32BE", js_readInt32BE);
  add("readFloatLE", js_readFloatLE);
  add("readFloatBE", js_readFloatBE);
  add("readDoubleLE", js_readDoubleLE);
  add("readDoubleBE", js_readDoubleBE);
  add("readBigInt64LE", js_readBigInt64LE);
  add("readBigInt64BE", js_readBigInt64BE);
  add("readBigUInt64LE", js_readBigUInt64LE);
  add("readBigUInt64BE", js_readBigUInt64BE);
  add("writeUInt8", js_writeUInt8);
  add("writeUInt16LE", js_writeUInt16LE);
  add("writeUInt16BE", js_writeUInt16BE);
  add("writeUInt32LE", js_writeUInt32LE);
  add("writeUInt32BE", js_writeUInt32BE);
  add("writeInt8", js_writeInt8);
  add("writeInt16LE", js_writeInt16LE);
  add("writeInt16BE", js_writeInt16BE);
  add("writeInt32LE", js_writeInt32LE);
  add("writeInt32BE", js_writeInt32BE);
  add("writeFloatLE", js_writeFloatLE);
  add("writeFloatBE", js_writeFloatBE);
  add("writeDoubleLE", js_writeDoubleLE);
  add("writeDoubleBE", js_writeDoubleBE);
  add("writeBigInt64LE", js_writeBigInt64LE);
  add("writeBigInt64BE", js_writeBigInt64BE);
  add("writeBigUInt64LE", js_writeBigUInt64LE);
  add("writeBigUInt64BE", js_writeBigUInt64BE);

  // maxStringLength is read as a property (lib/buffer.js line 28).
  SetProperty(global, binding, "maxStringLength", NewNumber(vm, 0x1FFFFF00));

  return JSValue::encode(binding);
}


}  // namespace

const BindingRegistrar kBufferRegistrar("buffer", ProvideBuffer);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC