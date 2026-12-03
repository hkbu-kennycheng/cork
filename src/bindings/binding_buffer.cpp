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

#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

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

#if defined(CORK_ENABLE_RUST)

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

#else

std::string HexEncode(const uint8_t* data, size_t len) {
  static const char* kDigits = "0123456789abcdef";
  std::string out;
  out.reserve(len * 2);
  for (size_t i = 0; i < len; ++i) {
    out += kDigits[data[i] >> 4];
    out += kDigits[data[i] & 0xF];
  }
  return out;
}

int HexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

// Encodes a buffer as base64 (url-safe when `url_safe`) using WebKit's simdutf.
std::string Base64Encode(const uint8_t* data, size_t len, bool url_safe) {
  if (len == 0) return {};
  const simdutf::base64_options opts =
      url_safe ? simdutf::base64_url : simdutf::base64_default;
  const size_t out_len = simdutf::base64_length_from_binary(len, opts);
  std::string out(out_len, '\0');
  simdutf::binary_to_base64(reinterpret_cast<const char*>(data), len,
                            out.data(), opts);
  return out;
}

// Decodes base64/base64url directly into `dst` (up to `dst_len` bytes) using
// simdutf with Node.js forgiving semantics: accepts hybrid std/url alphabets,
// skips whitespace and non-base64 characters, stops at the first '=', and
// ignores a dangling single-character final chunk.
size_t Base64DecodeInto(const std::string& s, uint8_t* dst, size_t dst_len) {
  if (s.empty() || dst_len == 0) return 0;
  size_t out_len = dst_len;
  const simdutf::result res = simdutf::base64_to_binary_safe(
      s.data(), s.size(), reinterpret_cast<char*>(dst), out_len,
      simdutf::base64_default_or_url_accept_garbage,
      simdutf::last_chunk_handling_options::loose);
  if (res.error == simdutf::SUCCESS ||
      res.error == simdutf::BASE64_INPUT_REMAINDER) {
    return out_len;
  }
  if (res.error == simdutf::OUTPUT_BUFFER_TOO_SMALL) {
    // simdutf stops before a partial 3-byte output triplet when dst_len % 3 != 0.
    // Decode at most one more 4-char chunk into a 3-byte stack buffer so
    // Buffer.prototype.write(str, off, len, 'base64') matches Node.js truncation.
    const size_t rem = dst_len - out_len;
    if (rem > 0 && res.count < s.size()) {
      char tail_out[3];
      size_t tail_len = sizeof(tail_out);
      const simdutf::result tail_res = simdutf::base64_to_binary_safe(
          s.data() + res.count, s.size() - res.count, tail_out, tail_len,
          simdutf::base64_default_or_url_accept_garbage,
          simdutf::last_chunk_handling_options::loose);
      if (tail_res.error == simdutf::SUCCESS ||
          tail_res.error == simdutf::OUTPUT_BUFFER_TOO_SMALL ||
          tail_res.error == simdutf::BASE64_INPUT_REMAINDER) {
        const size_t copy_n = std::min(rem, tail_len);
        memcpy(dst + out_len, tail_out, copy_n);
        out_len += copy_n;
      }
    }
    return out_len;
  }
  return 0;
}

// Encodes a UTF-8 string as UTF-16LE (ucs2 / utf16le).
std::vector<uint8_t> Utf8ToUtf16Le(const std::string& utf8) {
  std::vector<uint8_t> out;
  out.reserve(utf8.size() * 2);
  size_t i = 0;
  while (i < utf8.size()) {
    uint8_t c = utf8[i++];
    uint32_t cp = 0;
    bool valid = true;
    if (c < 0x80) {
      cp = c;
    } else if ((c & 0xE0) == 0xC0) {
      if (i < utf8.size()) cp = ((c & 0x1F) << 6) | (utf8[i++] & 0x3F);
      else valid = false;
    } else if ((c & 0xF0) == 0xE0) {
      if (i + 1 < utf8.size()) {
        cp = ((c & 0x0F) << 12) | ((utf8[i] & 0x3F) << 6) | (utf8[i + 1] & 0x3F);
        i += 2;
      } else { valid = false; }
    } else if ((c & 0xF8) == 0xF0) {
      // 4-byte: surrogate pair.
      if (i + 2 < utf8.size()) {
        cp = ((c & 0x07) << 18) | ((utf8[i] & 0x3F) << 12) |
             ((utf8[i + 1] & 0x3F) << 6) | (utf8[i + 2] & 0x3F);
        i += 3;
      } else { valid = false; }
    } else {
      valid = false;  // stray continuation / invalid lead byte
    }
    if (!valid) cp = 0xFFFD;  // U+FFFD replacement character
    if (cp <= 0xFFFF) {
      out.push_back(static_cast<uint8_t>(cp & 0xFF));
      out.push_back(static_cast<uint8_t>((cp >> 8) & 0xFF));
    } else {
      cp -= 0x10000;
      uint16_t hi = static_cast<uint16_t>(0xD800 + (cp >> 10));
      uint16_t lo = static_cast<uint16_t>(0xDC00 + (cp & 0x3FF));
      out.push_back(static_cast<uint8_t>(hi & 0xFF));
      out.push_back(static_cast<uint8_t>((hi >> 8) & 0xFF));
      out.push_back(static_cast<uint8_t>(lo & 0xFF));
      out.push_back(static_cast<uint8_t>((lo >> 8) & 0xFF));
    }
  }
  return out;
}

// Encodes a single Unicode code point as UTF-8 into `out`.
static void AppendUtf8(std::string& out, uint32_t cp) {
  if (cp < 0x80) {
    out += static_cast<char>(cp);
  } else if (cp < 0x800) {
    out += static_cast<char>(0xC0 | (cp >> 6));
    out += static_cast<char>(0x80 | (cp & 0x3F));
  } else if (cp < 0x10000) {
    out += static_cast<char>(0xE0 | (cp >> 12));
    out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
    out += static_cast<char>(0x80 | (cp & 0x3F));
  } else {
    out += static_cast<char>(0xF0 | (cp >> 18));
    out += static_cast<char>(0x80 | ((cp >> 12) & 0x3F));
    out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
    out += static_cast<char>(0x80 | (cp & 0x3F));
  }
}

// Decodes UTF-8 bytes directly to a UTF-8 JS string, substituting U+FFFD for
// malformed sequences (V8's default replacement policy). Using this directly
// (instead of fromUTF8) keeps multibyte payloads intact.
// Node's ascii decode: each byte masked with 0x7f (high bit stripped).
std::string AsciiToString(const uint8_t* data, size_t len) {
  std::string out;
  out.reserve(len);
  for (size_t i = 0; i < len; ++i) {
    out += static_cast<char>(data[i] & 0x7F);
  }
  return out;
}

// WHATWG "utf-8 decode" (lossy) — the algorithm V8's Buffer.toString('utf8')
// implements: byte-wise state machine, U+FFFD per error, invalid lead bytes
// re-processed as new leads, overlong/surrogate/out-of-range rejection via
// second-byte ranges (E0→A0-BF, ED→80-9F, F0→90-BF, F4→80-8F).
std::string Utf8ToUtf8Lossy(const uint8_t* data, size_t len) {
  std::string out;
  out.reserve(len);
  uint32_t cp = 0;
  int need = 0;
  uint8_t lower = 0x80;
  uint8_t upper = 0xBF;
  bool first = false;
  for (size_t i = 0; i < len;) {
    uint8_t b = data[i];
    if (need == 0) {
      if (b < 0x80) {
        AppendUtf8(out, b);
        i++;
      } else if (b < 0xC0) {
        // Stray continuation byte.
        AppendUtf8(out, 0xFFFD);
        i++;
      } else if (b < 0xE0) {
        cp = b & 0x1F;
        need = 1;
        lower = 0x80;
        upper = 0xBF;
        first = true;
        i++;
      } else if (b < 0xF0) {
        cp = b & 0x0F;
        need = 2;
        if (b == 0xE0) {
          lower = 0xA0;  // reject overlong
          upper = 0xBF;
        } else if (b == 0xED) {
          lower = 0x80;
          upper = 0x9F;  // reject surrogates
        } else {
          lower = 0x80;
          upper = 0xBF;
        }
        first = true;
        i++;
      } else if (b < 0xF5) {
        cp = b & 0x07;
        need = 3;
        if (b == 0xF0) {
          lower = 0x90;  // reject overlong
          upper = 0xBF;
        } else if (b == 0xF4) {
          lower = 0x80;
          upper = 0x8F;  // reject > U+10FFFF
        } else {
          lower = 0x80;
          upper = 0xBF;
        }
        first = true;
        i++;
      } else {
        // 0xF5-0xFF: invalid lead.
        AppendUtf8(out, 0xFFFD);
        i++;
      }
    } else {
      const bool cont = (b & 0xC0) == 0x80 &&
                        (!first || (b >= lower && b <= upper));
      if (cont) {
        cp = (cp << 6) | (b & 0x3F);
        first = false;
        i++;
        if (--need == 0) AppendUtf8(out, cp);
      } else {
        // Continuation expected: emit one replacement, reset, re-process b
        // as a fresh lead (don't consume it).
        AppendUtf8(out, 0xFFFD);
        need = 0;
      }
    }
  }
  if (need > 0) AppendUtf8(out, 0xFFFD);
  return out;
}

// Decodes UTF-16LE bytes to UTF-8 (for toString).
std::string Utf16LeToUtf8(const uint8_t* data, size_t len) {
  std::string out;
  out.reserve(len);
  size_t i = 0;
  while (i + 1 < len) {
    uint32_t cp = static_cast<uint32_t>(data[i]) |
                  (static_cast<uint32_t>(data[i + 1]) << 8);
    i += 2;
    if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < len) {
      uint32_t lo = static_cast<uint32_t>(data[i]) |
                    (static_cast<uint32_t>(data[i + 1]) << 8);
      if (lo >= 0xDC00 && lo <= 0xDFFF) {
        cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
        i += 2;
      }
    }
    if (cp < 0x80) {
      out += static_cast<char>(cp);
    } else if (cp < 0x800) {
      out += static_cast<char>(0xC0 | (cp >> 6));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
      out += static_cast<char>(0xE0 | (cp >> 12));
      out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    } else {
      out += static_cast<char>(0xF0 | (cp >> 18));
      out += static_cast<char>(0x80 | ((cp >> 12) & 0x3F));
      out += static_cast<char>(0x80 | ((cp >> 6) & 0x3F));
      out += static_cast<char>(0x80 | (cp & 0x3F));
    }
  }
  // A trailing odd byte is an incomplete UTF-16 code unit: Node's decoder
  // drops it (Buffer.from([0x78]).toString('utf16le') === '').
  return out;
}

// Decodes UTF-8 bytes to UTF-16LE (the Buffer's toString result space).
std::vector<uint8_t> Utf8ToUtf16LeBytes(const uint8_t* data, size_t len) {
  std::string utf8(reinterpret_cast<const char*>(data), len);
  return Utf8ToUtf16Le(utf8);
}

// Computes the UTF-8 byte length of a JS string.
size_t EncodedLength(const std::string& utf8, const std::string& encoding) {
  if (encoding == "utf8" || encoding == "ascii") return utf8.size();
  if (encoding == "latin1") {
    // Count UTF-8 code points (each maps to one latin1 byte).
    size_t n = 0;
    for (size_t i = 0; i < utf8.size(); ++i) {
      if ((static_cast<uint8_t>(utf8[i]) & 0xC0) != 0x80) n++;
    }
    return n;
  }
  if (encoding == "ucs2" || encoding == "utf16le")
    return Utf8ToUtf16Le(utf8).size();
  if (encoding == "base64" || encoding == "base64url") {
    return simdutf::maximal_binary_length_from_base64(utf8.data(), utf8.size());
  }
  if (encoding == "hex") return utf8.size() / 2;
  return utf8.size();
}

// Writes `string` into `dst` (size dst_len) in `encoding`; returns bytes
// written (Node clamps to dst_len).
size_t EncodedWrite(const std::string& s, uint8_t* dst, size_t dst_len,
                    const std::string& encoding) {
  if (encoding == "utf8" || encoding == "ascii") {
    size_t n = std::min(s.size(), dst_len);
    memcpy(dst, s.data(), n);
    return n;
  }
  if (encoding == "latin1") {
    // Each JS code unit (U+0000..U+00FF) maps to one byte; take the low 8 bits
    // of the UTF-8-decoded code point.
    std::string out;
    out.reserve(s.size());
    size_t i = 0;
    while (i < s.size()) {
      uint8_t c = static_cast<uint8_t>(s[i]);
      uint32_t cp;
      size_t adv;
      if ((c & 0x80) == 0) { cp = c; adv = 1; }
      else if ((c & 0xE0) == 0xC0 && i + 1 < s.size()) { cp = ((c & 0x1F) << 6) | (static_cast<uint8_t>(s[i+1]) & 0x3F); adv = 2; }
      else if ((c & 0xF0) == 0xE0 && i + 2 < s.size()) { cp = ((c & 0x0F) << 12) | ((static_cast<uint8_t>(s[i+1]) & 0x3F) << 6) | (static_cast<uint8_t>(s[i+2]) & 0x3F); adv = 3; }
      else { cp = c; adv = 1; }
      out += static_cast<char>(cp & 0xFF);
      i += adv;
    }
    size_t n = std::min(out.size(), dst_len);
    memcpy(dst, out.data(), n);
    return n;
  }
  if (encoding == "ucs2" || encoding == "utf16le") {
    std::vector<uint8_t> bytes = Utf8ToUtf16Le(s);
    size_t n = std::min(bytes.size(), dst_len);
    memcpy(dst, bytes.data(), n);
    return n;
  }
  if (encoding == "hex") {
    size_t n = std::min(s.size() / 2, dst_len);
    for (size_t i = 0; i < n; ++i) {
      int hi = HexValue(s[i * 2]);
      int lo = HexValue(s[i * 2 + 1]);
      dst[i] = static_cast<uint8_t>((hi < 0 ? 0 : hi) << 4 | (lo < 0 ? 0 : lo));
    }
    return n;
  }
  // base64 / base64url: SIMD-accelerated direct decode into dst.
  return Base64DecodeInto(s, dst, dst_len);
}

// Decodes a buffer in `encoding` to UTF-8 (for binding.toString).
std::string EncodedToString(const uint8_t* data, size_t len,
                            const std::string& encoding) {
  if (encoding == "ascii") {
    return AsciiToString(data, len);
  }
  if (encoding == "utf8") {
    // utf8: lossy decode with U+FFFD substitution for malformed sequences.
    return Utf8ToUtf8Lossy(data, len);
  }
  if (encoding == "latin1") {
    // Each byte maps to the code point of the same value (U+0000..U+00FF).
    // Encode as UTF-8 (bytes >= 0x80 become 2-byte sequences) so the JS string
    // carries the right code units — raw high bytes would be dropped by
    // String::fromUTF8's lossy decode.
    std::string out;
    out.reserve(len * 2);
    for (size_t i = 0; i < len; ++i) {
      uint8_t b = data[i];
      if (b < 0x80) {
        out += static_cast<char>(b);
      } else {
        out += static_cast<char>(0xC0 | (b >> 6));
        out += static_cast<char>(0x80 | (b & 0x3F));
      }
    }
    return out;
  }
  if (encoding == "ucs2" || encoding == "utf16le") {
    return Utf16LeToUtf8(data, len);
  }
  if (encoding == "hex") return HexEncode(data, len);
  // base64 / base64url
  return Base64Encode(data, len, encoding == "base64url");
}

#endif  // CORK_ENABLE_RUST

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
#if defined(CORK_ENABLE_RUST)
  cork_rust_buf_fill_pattern(data, len, encoded.data(), encoded.size(), offset, end);
#else
  for (size_t i = offset; i < end; ++i) {
    data[i] = encoded[(i - offset) % encoded.size()];
  }
#endif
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
#if defined(CORK_ENABLE_RUST)
  cork_rust_buf_fill_pattern(data, len, src, src_len, offset, end);
#else
  for (size_t i = offset; i < end; ++i) {
    data[i] = src[(i - offset) % src_len];
  }
#endif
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
#if defined(CORK_ENABLE_RUST)
  size_t n = cork_rust_buf_copy(src, src_len, dst, dst_len, t0, s0, s1);
#else
  if (t0 > dst_len || s0 > src_len || s1 > src_len) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  if (s1 < s0) s1 = s0;
  size_t n = s1 - s0;
  if (t0 + n > dst_len) n = dst_len - t0;
  memmove(dst + t0, src + s0, n);  // overlapping-safe (Node semantics)
#endif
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
#if defined(CORK_ENABLE_RUST)
  int32_t r = cork_rust_buf_compare(a, alen, b, blen);
#else
  size_t n = std::min(alen, blen);
  int r = n > 0 ? memcmp(a, b, n) : 0;
  if (r == 0) {
    if (alen < blen) r = -1;
    else if (alen > blen) r = 1;
  }
#endif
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
#if defined(CORK_ENABLE_RUST)
  int32_t r = cork_rust_buf_compare_ranges(a, alen, s0, s1, b, blen);
#else
  if (s0 > alen || s1 > alen || s1 < s0) {
    return JSValue::encode(NewNumber(global->vm(), 0));
  }
  size_t n = std::min(s1 - s0, blen);
  int r = n > 0 ? memcmp(a + s0, b, n) : 0;
  if (r == 0) {
    size_t m = s1 - s0;
    if (m < blen) r = -1;
    else if (m > blen) r = 1;
  }
#endif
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
#if defined(CORK_ENABLE_RUST)
  return JSValue::encode(NewNumber(
      global->vm(), static_cast<double>(cork_rust_buf_index_of_byte(data, len, value, from))));
#else
  for (size_t i = from; i < len; ++i) {
    if (data[i] == value) return JSValue::encode(NewNumber(global->vm(), static_cast<double>(i)));
  }
  return JSValue::encode(NewNumber(global->vm(), -1));
#endif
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
#if defined(CORK_ENABLE_RUST)
  return JSValue::encode(NewNumber(
      global->vm(), static_cast<double>(cork_rust_buf_index_of_slice(data, len, needle, nlen, from))));
#else
  if (nlen == 0) return JSValue::encode(NewNumber(global->vm(), from > len ? -1 : static_cast<double>(from)));
  if (nlen > len || from > len - nlen) return JSValue::encode(NewNumber(global->vm(), -1));
  for (size_t i = from; i + nlen <= len; ++i) {
    if (memcmp(data + i, needle, nlen) == 0) {
      return JSValue::encode(NewNumber(global->vm(), static_cast<double>(i)));
    }
  }
  return JSValue::encode(NewNumber(global->vm(), -1));
#endif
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
#if defined(CORK_ENABLE_RUST)
  return JSValue::encode(NewNumber(
      global->vm(), static_cast<double>(cork_rust_buf_last_index_of_byte(data, len, value, off))));
#else
  if (std::isnan(off) || off < 0 || off >= len) off = len - 1;
  for (size_t i = static_cast<size_t>(off) + 1; i-- > 0;) {
    if (data[i] == value) return JSValue::encode(NewNumber(global->vm(), static_cast<double>(i)));
  }
  return JSValue::encode(NewNumber(global->vm(), -1));
#endif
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
#if defined(CORK_ENABLE_RUST)
  return JSValue::encode(NewNumber(
      global->vm(), static_cast<double>(cork_rust_buf_last_index_of_slice(data, len, needle, nlen, off))));
#else
  if (std::isnan(off) || off < 0 || off >= len) off = len - 1;
  if (nlen > len) return JSValue::encode(NewNumber(global->vm(), -1));
  if (nlen == 0) {
    size_t pos = static_cast<size_t>(off);
    return JSValue::encode(NewNumber(global->vm(), static_cast<double>(pos)));
  }
  size_t start = static_cast<size_t>(off);
  if (start > len - nlen) start = len - nlen;
  for (size_t i = start + 1; i-- > 0;) {
    if (i + nlen <= len && memcmp(data + i, needle, nlen) == 0) {
      return JSValue::encode(NewNumber(global->vm(), static_cast<double>(i)));
    }
  }
  return JSValue::encode(NewNumber(global->vm(), -1));
#endif
}

// swap16/32/64 — in-place byte swaps.
EncodedJSValue js_swap16(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsUndefined());
  }
#if defined(CORK_ENABLE_RUST)
  cork_rust_buf_swap16(data, len);
#else
  for (size_t i = 0; i + 1 < len; i += 2) std::swap(data[i], data[i + 1]);
#endif
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_swap32(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsUndefined());
  }
#if defined(CORK_ENABLE_RUST)
  cork_rust_buf_swap32(data, len);
#else
  for (size_t i = 0; i + 3 < len; i += 4) {
    std::swap(data[i], data[i + 3]);
    std::swap(data[i + 1], data[i + 2]);
  }
#endif
  return JSValue::encode(frame->argument(0));
}
EncodedJSValue js_swap64(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) {
    return JSValue::encode(jsUndefined());
  }
#if defined(CORK_ENABLE_RUST)
  cork_rust_buf_swap64(data, len);
#else
  for (size_t i = 0; i + 7 < len; i += 8) {
    for (int j = 0; j < 4; ++j) std::swap(data[i + j], data[i + 7 - j]);
  }
#endif
  return JSValue::encode(frame->argument(0));
}

// --- typed readers ---------------------------------------------------------

#if defined(CORK_ENABLE_RUST)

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

#else

uint32_t ReadUInt(JSGlobalObject* global, JSC::CallFrame* frame, size_t offset, size_t width, bool be) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return 0;
  if (offset + width > len) return 0;
  uint32_t v = 0;
  if (be) {
    for (size_t i = 0; i < width; ++i) v = (v << 8) | data[offset + i];
  } else {
    for (size_t i = 0; i < width; ++i) v |= static_cast<uint32_t>(data[offset + i]) << (8 * i);
  }
  return v;
}

int64_t ReadBigInt(JSGlobalObject* global, JSC::CallFrame* frame, size_t offset, size_t width,
                   bool be, bool is_signed) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return 0;
  if (offset + width > len) return 0;
  uint64_t v = 0;
  if (be) {
    for (size_t i = 0; i < width; ++i) v = (v << 8) | data[offset + i];
  } else {
    for (size_t i = 0; i < width; ++i) v |= static_cast<uint64_t>(data[offset + i]) << (8 * i);
  }
  if (is_signed && width < 64 && (v & (1ULL << (width * 8 - 1))))
    v |= ~((1ULL << (width * 8)) - 1);  // sign-extend
  return static_cast<int64_t>(v);
}

double ReadFloat(JSGlobalObject* global, JSC::CallFrame* frame, size_t offset, bool be,
                 bool is_double) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return 0;
  if (is_double ? offset + 8 > len : offset + 4 > len) return 0;
  if (is_double) {
    uint64_t bits = 0;
    if (be) {
      for (int i = 7; i >= 0; --i) bits = (bits << 8) | data[offset + i];
    } else {
      for (int i = 0; i < 8; ++i) bits |= static_cast<uint64_t>(data[offset + i]) << (8 * i);
    }
    double d;
    memcpy(&d, &bits, sizeof(d));
    return d;
  }
  uint32_t bits = 0;
  if (be) {
    for (int i = 3; i >= 0; --i) bits = (bits << 8) | data[offset + i];
  } else {
    for (int i = 0; i < 4; ++i) bits |= static_cast<uint32_t>(data[offset + i]) << (8 * i);
  }
  float f;
  memcpy(&f, &bits, sizeof(f));
  return static_cast<double>(f);
}

void WriteUInt(JSGlobalObject* global, JSC::CallFrame* frame, uint32_t value,
               size_t offset, size_t width, bool be) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return;
  if (offset + width > len) return;
  if (be) {
    for (size_t i = 0; i < width; ++i) data[offset + i] = static_cast<uint8_t>(value >> (8 * (width - 1 - i)));
  } else {
    for (size_t i = 0; i < width; ++i) data[offset + i] = static_cast<uint8_t>(value >> (8 * i));
  }
}

void WriteBigInt(JSGlobalObject* global, JSC::CallFrame* frame, int64_t value,
                 size_t offset, size_t width, bool be) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return;
  if (offset + width > len) return;
  uint64_t v = static_cast<uint64_t>(value);
  if (be) {
    for (size_t i = 0; i < width; ++i) data[offset + i] = static_cast<uint8_t>(v >> (8 * (width - 1 - i)));
  } else {
    for (size_t i = 0; i < width; ++i) data[offset + i] = static_cast<uint8_t>(v >> (8 * i));
  }
}

void WriteFloat(JSGlobalObject* global, JSC::CallFrame* frame, double value,
                size_t offset, bool be, bool is_double) {
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(0), &data, &len)) return;
  if (is_double ? offset + 8 > len : offset + 4 > len) return;
  if (is_double) {
    uint64_t bits;
    memcpy(&bits, &value, sizeof(bits));
    if (be) {
      for (int i = 7; i >= 0; --i) data[offset + i] = static_cast<uint8_t>(bits >> (8 * i));
    } else {
      for (int i = 0; i < 8; ++i) data[offset + i] = static_cast<uint8_t>(bits >> (8 * i));
    }
    return;
  }
  float f = static_cast<float>(value);
  uint32_t bits;
  memcpy(&bits, &f, sizeof(bits));
  if (be) {
    for (int i = 3; i >= 0; --i) data[offset + i] = static_cast<uint8_t>(bits >> (8 * i));
  } else {
    for (int i = 0; i < 4; ++i) data[offset + i] = static_cast<uint8_t>(bits >> (8 * i));
  }
}
#endif  // CORK_ENABLE_RUST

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
#if defined(CORK_ENABLE_RUST)
  return cork_rust_buf_parse_i64_decimal(
      reinterpret_cast<const uint8_t*>(chars), length);
#else
  // Parse optional sign + decimal digits.
  size_t i = 0;
  bool neg = false;
  if (i < length && (chars[i] == '-' || chars[i] == '+')) {
    neg = chars[i++] == '-';
  }
  int64_t acc = 0;
  for (; i < length; ++i) {
    char c = chars[i];
    if (c < '0' || c > '9') break;
    acc = acc * 10 + (c - '0');
  }
  return neg ? -acc : acc;
#endif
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