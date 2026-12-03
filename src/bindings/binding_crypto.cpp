// Cork — internalBinding('crypto'). See lib/crypto.js for the JS contract.
//
// Thin wrapper around the x32 system OpenSSL 3 (link: -lcrypto). Exposes the
// primitives lib/crypto.js composes into Node's crypto API:
//
//   randomBytes(n)                       -> Uint8Array
//   randomFillSync(buffer, offset, size) -> fills buffer in place
//   randomUUID()                         -> string (RFC 4122 v4)
//   randomInt(min, max)                  -> int32 in [min, max)
//   getHashes()/getCiphers()             -> string[]
//   createHash(algo) -> id               (EVP_MD_CTX; update/finalize in JS)
//   createHmac(algo, key) -> id          (EVP_MAC HMAC)
//   pbkdf2Sync / pbkdf2, scryptSync
//   timingSafeEqual(a, b) -> bool
//   createCipheriv/createDecipheriv(algo, key, iv) -> id
//     cipherUpdate / cipherFinal / cipherGetAuthTag / cipherSetAuthTag /
//     cipherSetAAD / cipherSetAutoPadding / cipherDestroy
//
// All operations run on the JS thread (CPU-bound, OpenSSL is fully
// synchronous); no libuv work and no ArrayBuffer pins are needed because every
// binding call consumes its input before returning.
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

#if defined(CORK_HAS_JSC)

#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/obj_mac.h>
#include <openssl/rand.h>
#include <openssl/err.h>
// NOTE: do NOT add <openssl/bio.h>, pem.h, rsa.h, ec.h, x509.h, kdf.h,
// pkcs12.h, params.h, core_names.h, objects.h here — GCC's C++ frontend
// segfaults (ICE at /usr/include/openssl/sha.h) when this TU includes the
// OpenSSL pem/bio/x509 header family under -mx32 -O2. Key parsing / sign /
// verify / keygen / DH / ECDH / HKDF / PKCS#12 live in
// binding_crypto_key.cpp (separate TU).
#include "bindings/binding_crypto_key.hpp"

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/VM.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <memory>
#include <span>
#include <string>
#include <unordered_map>
#include <vector>

namespace cork {
namespace bindings {
namespace {

using JSC::EncodedJSValue;
using JSC::JSFunction;
using JSC::JSObject;
using JSC::JSGlobalObject;
using JSC::JSValue;
using JSC::jsUndefined;
using JSC::VM;

// ---------------------------------------------------------------------------
// Argument helpers.
// ---------------------------------------------------------------------------

// Accepts string (UTF-8) / Buffer / TypedArray / ArrayBuffer.
bool BytesArg(JSGlobalObject* global, JSValue value, std::vector<uint8_t>* out,
              const char* arg_name, bool required = true) {
  if (value.isUndefined() || value.isNull()) {
    if (required) Throw(global, NewError(global, std::string(arg_name) + " is required"));
    return !required;
  }
  uint8_t* buf = nullptr;
  size_t len = 0;
  if (value.isString()) {
    std::string s = ToUtf8(global, value);
    out->assign(s.begin(), s.end());
    return true;
  }
  if (GetBackingStore(value, &buf, &len)) {
    out->assign(buf, buf + len);
    return true;
  }
  Throw(global, NewError(global, std::string(arg_name) + " must be a string, Buffer, TypedArray, ArrayBuffer, or DataView"));
  return false;
}

// OpenSSL error -> JS Error with openssl-style message.
JSValue OpenSSLError(JSGlobalObject* global, const std::string& op) {
  // OpenSSL's ERR_get_error() is specified to return `unsigned long`; on x32
  // this is 32-bit and the value fits uint32_t.
  uint32_t err = static_cast<uint32_t>(ERR_get_error());  // no-long: allow
  char msg[256] = {0};
  if (err) {
    ERR_error_string_n(err, msg, sizeof(msg));
    return NewError(global, op + " failed: " + msg);
  }
  return NewError(global, op + " failed");
}

// Wrap a native byte vector as a JS Uint8Array (binding_common).
JSValue WrapBytes(JSGlobalObject* global, const std::vector<uint8_t>& bytes) {
  return NewUint8ArrayFrom(global, bytes.data(), bytes.size());
}

// ---------------------------------------------------------------------------
// Random.
// ---------------------------------------------------------------------------
EncodedJSValue js_randomBytes(JSGlobalObject* global, JSC::CallFrame* frame) {
  double n_q = frame->argument(0).toNumber(global);
  if (!frame->argument(0).isNumber() || !(n_q >= 0) || n_q > 0x3FFFFFFF) {
    Throw(global, NewError(global, "The argument 'size' is invalid."));
    return JSValue::encode(jsUndefined());
  }
  size_t n = static_cast<size_t>(n_q);
  JSValue result = NewUint8Array(global, n);
  uint8_t* data = nullptr;
  size_t len = 0;
  if (n > 0 && GetBackingStore(result, &data, &len)) {
    if (RAND_bytes(data, static_cast<int>(n)) != 1) {
      Throw(global, OpenSSLError(global, "randomBytes"));
      return JSValue::encode(jsUndefined());
    }
  }
  return JSValue::encode(result);
}

EncodedJSValue js_randomFillSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  JSValue buffer = frame->argument(0);
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(buffer, &data, &len)) {
    Throw(global, NewError(global, "The \"buffer\" argument must be an instance of Buffer, TypedArray, DataView, or ArrayBuffer."));
    return JSValue::encode(jsUndefined());
  }
  size_t offset = 0;
  size_t size = len;
  JSValue off_v = frame->argument(1);
  if (off_v.isNumber()) offset = static_cast<size_t>(off_v.toNumber(global));
  JSValue size_v = frame->argument(2);
  if (size_v.isNumber()) size = static_cast<size_t>(size_v.toNumber(global));
  if (offset > len) offset = len;
  if (size > len - offset) size = len - offset;
  if (size > 0 && RAND_bytes(data + offset, static_cast<int>(size)) != 1) {
    Throw(global, OpenSSLError(global, "randomFill"));
  }
  return JSValue::encode(buffer);
}

EncodedJSValue js_randomUUID(JSGlobalObject* global, JSC::CallFrame* frame) {
  (void)frame;
  uint8_t b[16];
  if (RAND_bytes(b, 16) != 1) {
    Throw(global, OpenSSLError(global, "randomUUID"));
    return JSValue::encode(jsUndefined());
  }
  char out[37];
#if defined(CORK_ENABLE_RUST)
  cork_rust_crypto_format_uuid_v4(b, out);
  return JSValue::encode(NewString(global->vm(), std::string(out, 36)));
#else
  b[6] = static_cast<uint8_t>((b[6] & 0x0F) | 0x40);  // version 4
  b[8] = static_cast<uint8_t>((b[8] & 0x3F) | 0x80);  // variant 10
  static const char* hexd = "0123456789abcdef";
  size_t o = 0;
  for (int i = 0; i < 16; ++i) {
    if (i == 4 || i == 6 || i == 8 || i == 10) out[o++] = '-';
    out[o++] = hexd[b[i] >> 4];
    out[o++] = hexd[b[i] & 0x0F];
  }
  out[o] = '\0';
  return JSValue::encode(NewString(global->vm(), std::string(out, o)));
#endif
}

EncodedJSValue js_randomInt(JSGlobalObject* global, JSC::CallFrame* frame) {
  int64_t min = 0;
  int64_t max = 0;
  JSValue a0 = frame->argument(0);
  JSValue a1 = frame->argument(1);
  if (a1.isNumber()) {
    min = static_cast<int64_t>(a0.toNumber(global));
    max = static_cast<int64_t>(a1.toNumber(global));
  } else if (a0.isNumber()) {
    max = static_cast<int64_t>(a0.toNumber(global));
  } else {
    Throw(global, NewError(global, "The argument 'max' is required."));
    return JSValue::encode(jsUndefined());
  }
  if (min >= max) {
    Throw(global, NewError(global, "The argument 'max' must be greater than 'min'."));
    return JSValue::encode(jsUndefined());
  }
  uint32_t span = static_cast<uint32_t>(max - min);
  // Rejection sampling to keep the distribution uniform.
#if defined(CORK_ENABLE_RUST)
  uint32_t limit = cork_rust_crypto_random_int_limit(span);
#else
  uint32_t limit = UINT32_MAX - (UINT32_MAX % span);
#endif
  uint32_t r = 0;
  do {
    if (RAND_bytes(reinterpret_cast<unsigned char*>(&r), 4) != 1) {
      Throw(global, OpenSSLError(global, "randomInt"));
      return JSValue::encode(jsUndefined());
    }
  } while (r >= limit);
  return JSValue::encode(NewNumber(global->vm(), static_cast<double>(min + (r % span))));
}

// ---------------------------------------------------------------------------
// Algorithm enumeration.
// ---------------------------------------------------------------------------
struct NameList {
  std::vector<std::string> names;
};

void CipherNameCb(const EVP_CIPHER* c, const char* from, const char* to, void* arg) {
  (void)c; (void)to;
  if (!from) return;
  auto* list = static_cast<NameList*>(arg);
  for (const auto& n : list->names) if (n == from) return;
  list->names.emplace_back(from);
}

// OpenSSL passes the digest algorithm name as `const char *from`.
void DigestNameCb(const EVP_MD* m, const char* from, const char* to, void* arg) {
  (void)m; (void)to;
  if (!from) return;
  auto* list = static_cast<NameList*>(arg);
  for (const auto& n : list->names) if (n == from) return;
  list->names.emplace_back(from);
}

JSValue NamesToJs(JSGlobalObject* global, std::vector<std::string>& names) {
  VM& vm = global->vm();
  std::sort(names.begin(), names.end());
  JSObject* arr = JSC::constructEmptyArray(global, nullptr, 0);
  for (size_t i = 0; i < names.size(); ++i)
    arr->putDirectIndex(global, i, NewString(vm, names[i]));
  return arr;
}

EncodedJSValue js_getHashes(JSGlobalObject* global, JSC::CallFrame* frame) {
  (void)frame;
  NameList list;
  EVP_MD_do_all_sorted(DigestNameCb, &list);
  return JSValue::encode(NamesToJs(global, list.names));
}

EncodedJSValue js_getCiphers(JSGlobalObject* global, JSC::CallFrame* frame) {
  (void)frame;
  NameList list;
  EVP_CIPHER_do_all_sorted(CipherNameCb, &list);
  return JSValue::encode(NamesToJs(global, list.names));
}

// ---------------------------------------------------------------------------
// Hash (EVP_MD_CTX) — create/update/final, handle registry.
// ---------------------------------------------------------------------------
struct HashCtx {
  EVP_MD_CTX* md = nullptr;
  const EVP_MD* algo = nullptr;  // kept for Node-style repeat digest()
  bool finalized = false;
};
struct HashCtxDeleter {
  void operator()(HashCtx* ctx) const {
    if (ctx->md) EVP_MD_CTX_free(ctx->md);
    delete ctx;
  }
};
#if defined(CORK_ENABLE_RUST)
extern "C" void DropHashCtx(void* p) {
  HashCtxDeleter{}(static_cast<HashCtx*>(p));
}
HashCtx* FindHashCtx(int32_t id) {
  return static_cast<HashCtx*>(cork_rust_handle_reg_get(CORK_RUST_HANDLE_CRYPTO_HASH, id));
}
#else
thread_local std::unordered_map<int32_t, std::unique_ptr<HashCtx, HashCtxDeleter>> g_hashes;
thread_local int32_t g_hash_next_id = 1;
HashCtx* FindHashCtx(int32_t id) {
  auto it = g_hashes.find(id);
  return it == g_hashes.end() ? nullptr : it->second.get();
}
#endif

EncodedJSValue js_createHash(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string algo = ToUtf8(global, frame->argument(0));
  const EVP_MD* md = EVP_get_digestbyname(algo.c_str());
  if (!md) {
    Throw(global, NewError(global, "Digest method not supported: " + algo));
    return JSValue::encode(jsUndefined());
  }
  auto ctx = std::unique_ptr<HashCtx, HashCtxDeleter>(new HashCtx());
  ctx->algo = md;
  ctx->md = EVP_MD_CTX_new();
  if (!ctx->md || EVP_DigestInit_ex(ctx->md, md, nullptr) != 1) {
    Throw(global, OpenSSLError(global, "createHash"));
    return JSValue::encode(jsUndefined());
  }
#if defined(CORK_ENABLE_RUST)
  int32_t id = cork_rust_handle_reg_insert(CORK_RUST_HANDLE_CRYPTO_HASH, ctx.release(), DropHashCtx);
#else
  int32_t id = g_hash_next_id++;
  g_hashes.emplace(id, std::move(ctx));
#endif
  return JSValue::encode(JSC::jsNumber(id));
}

EncodedJSValue js_hashUpdate(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  HashCtx* ctx = FindHashCtx(id);
  if (!ctx) { Throw(global, NewError(global, "Hash object destroyed")); return JSValue::encode(jsUndefined()); }
  std::vector<uint8_t> data;
  if (!BytesArg(global, frame->argument(1), &data, "data")) return JSValue::encode(jsUndefined());
  if (EVP_DigestUpdate(ctx->md, data.data(), data.size()) != 1) {
    Throw(global, OpenSSLError(global, "hash.update"));
  }
  return JSValue::encode(frame->thisValue());
}

EncodedJSValue js_hashDigest(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  HashCtx* ctx = FindHashCtx(id);
  if (!ctx) { Throw(global, NewError(global, "Hash object destroyed")); return JSValue::encode(jsUndefined()); }
  if (ctx->finalized) {
    // Node: the second digest() throws ERR_STREAM_ALREADY_FINISHED.
    Throw(global, NewError(global, "digest() already called on this hash"));
    return JSValue::encode(jsUndefined());
  }
  size_t out_len = static_cast<size_t>(EVP_MD_size(ctx->algo));
  std::vector<uint8_t> out(out_len ? out_len : 1);
  unsigned int len = 0;
  if (EVP_DigestFinal_ex(ctx->md, out.data(), &len) != 1) {
    Throw(global, OpenSSLError(global, "hash.digest"));
    return JSValue::encode(jsUndefined());
  }
  out.resize(len);
  ctx->finalized = true;
  return JSValue::encode(WrapBytes(global, out));
}

EncodedJSValue js_hashDestroy(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
#if defined(CORK_ENABLE_RUST)
  cork_rust_handle_reg_destroy(CORK_RUST_HANDLE_CRYPTO_HASH, id);
#else
  g_hashes.erase(id);
#endif
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// HMAC (EVP_MAC HMAC, OpenSSL 3).
// ---------------------------------------------------------------------------
struct HmacCtx {
  EVP_MAC* mac = nullptr;
  EVP_MAC_CTX* ctx = nullptr;
  // Copy of `ctx` taken right before the first final: Node allows repeat
  // digest() calls on HMAC (each returns the same tag), which OpenSSL's
  // one-shot EVP_MAC_final does not support directly.
  EVP_MAC_CTX* snapshot = nullptr;
  bool finalized = false;
  std::vector<uint8_t> key;
  const EVP_MD* md = nullptr;
};

void HmacCtxCleanup(HmacCtx& ctx) {
  if (ctx.ctx) EVP_MAC_CTX_free(ctx.ctx);
  if (ctx.snapshot) EVP_MAC_CTX_free(ctx.snapshot);
  if (ctx.mac) EVP_MAC_free(ctx.mac);
}
// unique_ptr destructor hook: EVP_MAC_CTX/evp_ctx free + EVP_MAC_free.
struct HmacCtxDeleter {
  void operator()(HmacCtx* ctx) const { HmacCtxCleanup(*ctx); delete ctx; }
};
#if defined(CORK_ENABLE_RUST)
extern "C" void DropHmacCtx(void* p) {
  HmacCtxDeleter{}(static_cast<HmacCtx*>(p));
}
HmacCtx* FindHmacCtx(int32_t id) {
  return static_cast<HmacCtx*>(cork_rust_handle_reg_get(CORK_RUST_HANDLE_CRYPTO_HMAC, id));
}
#else
thread_local std::unordered_map<int32_t, std::unique_ptr<HmacCtx, HmacCtxDeleter>> g_hmacs;
thread_local int32_t g_hmac_next_id = 1;
HmacCtx* FindHmacCtx(int32_t id) {
  auto it = g_hmacs.find(id);
  return it == g_hmacs.end() ? nullptr : it->second.get();
}
#endif

bool HmacInit(HmacCtx* ctx, JSGlobalObject* global, const std::string& algo,
              std::vector<uint8_t> key) {
  ctx->key = std::move(key);
  ctx->md = EVP_get_digestbyname(algo.c_str());
  if (!ctx->md) {
    Throw(global, NewError(global, "Digest method not supported: " + algo));
    return false;
  }
  ctx->mac = EVP_MAC_fetch(nullptr, "HMAC", nullptr);
  if (!ctx->mac) { Throw(global, OpenSSLError(global, "createHmac fetch")); return false; }
  ctx->ctx = EVP_MAC_CTX_new(ctx->mac);
  if (!ctx->ctx) { Throw(global, OpenSSLError(global, "createHmac ctx")); return false; }
  OSSL_PARAM params[2];
  params[0] = OSSL_PARAM_construct_utf8_string(
      "digest", const_cast<char*>(EVP_MD_get0_name(ctx->md)), 0);
  params[1] = OSSL_PARAM_construct_end();
  if (EVP_MAC_init(ctx->ctx, ctx->key.data(), ctx->key.size(), params) != 1) {
    Throw(global, OpenSSLError(global, "createHmac init"));
    return false;
  }
  return true;
}

EncodedJSValue js_createHmac(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string algo = ToUtf8(global, frame->argument(0));
  std::vector<uint8_t> key;
  if (!BytesArg(global, frame->argument(1), &key, "key")) return JSValue::encode(jsUndefined());
  if (key.empty()) {
    Throw(global, NewError(global, "key must be a non-empty buffer"));
    return JSValue::encode(jsUndefined());
  }
  auto ctx = std::unique_ptr<HmacCtx, HmacCtxDeleter>(new HmacCtx());
  if (!HmacInit(ctx.get(), global, algo, std::move(key))) return JSValue::encode(jsUndefined());
#if defined(CORK_ENABLE_RUST)
  int32_t id = cork_rust_handle_reg_insert(CORK_RUST_HANDLE_CRYPTO_HMAC, ctx.release(), DropHmacCtx);
#else
  int32_t id = g_hmac_next_id++;
  g_hmacs.emplace(id, std::move(ctx));
#endif
  return JSValue::encode(JSC::jsNumber(id));
}

EncodedJSValue js_hmacUpdate(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  HmacCtx* ctx = FindHmacCtx(id);
  if (!ctx) { Throw(global, NewError(global, "HMAC object destroyed")); return JSValue::encode(jsUndefined()); }
  std::vector<uint8_t> data;
  if (!BytesArg(global, frame->argument(1), &data, "data")) return JSValue::encode(jsUndefined());
  if (EVP_MAC_update(ctx->ctx, data.data(), data.size()) != 1) {
    Throw(global, OpenSSLError(global, "hmac.update"));
  }
  return JSValue::encode(frame->thisValue());
}

EncodedJSValue js_hmacDigest(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  HmacCtx* ctx = FindHmacCtx(id);
  if (!ctx) { Throw(global, NewError(global, "HMAC object destroyed")); return JSValue::encode(jsUndefined()); }
  // Node: createHmac().digest() is reusable — every call returns the same
  // tag. EVP_MAC_final is one-shot per ctx, so the first digest() freezes the
  // live context into `snapshot` (never finalized itself); each digest() —
  // first and repeat — finalizes a fresh EVP_MAC_CTX_dup of that state.
  if (!ctx->snapshot) {
    ctx->snapshot = EVP_MAC_CTX_dup(ctx->ctx);
    if (!ctx->snapshot) {
      Throw(global, OpenSSLError(global, "hmac.digest dup"));
      return JSValue::encode(jsUndefined());
    }
  }
  EVP_MAC_CTX* dup = EVP_MAC_CTX_dup(ctx->snapshot);
  if (!dup) {
    Throw(global, OpenSSLError(global, "hmac.digest dup"));
    return JSValue::encode(jsUndefined());
  }
  size_t mac_len = 0;
  int rc = EVP_MAC_final(dup, nullptr, &mac_len, 0);
  std::vector<uint8_t> out;
  if (rc == 1) {
    out.resize(mac_len);
    rc = EVP_MAC_final(dup, out.data(), &mac_len, out.size());
  }
  EVP_MAC_CTX_free(dup);
  if (rc != 1) {
    Throw(global, OpenSSLError(global, "hmac.digest"));
    return JSValue::encode(jsUndefined());
  }
  out.resize(mac_len);
  ctx->finalized = true;
  return JSValue::encode(WrapBytes(global, out));
}

EncodedJSValue js_hmacDestroy(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
#if defined(CORK_ENABLE_RUST)
  cork_rust_handle_reg_destroy(CORK_RUST_HANDLE_CRYPTO_HMAC, id);
#else
  g_hmacs.erase(id);
#endif
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// pbkdf2 / scrypt.
// ---------------------------------------------------------------------------
EncodedJSValue Pbkdf2SyncImpl(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::vector<uint8_t> pass, salt;
  if (!BytesArg(global, frame->argument(0), &pass, "password")) return JSValue::encode(jsUndefined());
  if (!BytesArg(global, frame->argument(1), &salt, "salt")) return JSValue::encode(jsUndefined());
  int64_t iterations = static_cast<int64_t>(frame->argument(2).toNumber(global));
  int64_t keylen = static_cast<int64_t>(frame->argument(3).toNumber(global));
  std::string digest = ToUtf8(global, frame->argument(4));
  if (digest.empty()) digest = "sha1";
  if (keylen < 0 || keylen > 0x3FFFFFFF) {
    Throw(global, NewError(global, "keylen must be a non-negative safe integer"));
    return JSValue::encode(jsUndefined());
  }
  if (iterations <= 0) {
    Throw(global, NewError(global, "iterations must be a positive number"));
    return JSValue::encode(jsUndefined());
  }
  const EVP_MD* md = EVP_get_digestbyname(digest.c_str());
  if (!md) {
    Throw(global, NewError(global, "Digest method not supported: " + digest));
    return JSValue::encode(jsUndefined());
  }
  JSValue out = NewUint8Array(global, static_cast<size_t>(keylen));
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(out, &data, &len)) return JSValue::encode(jsUndefined());
  if (PKCS5_PBKDF2_HMAC(reinterpret_cast<const char*>(pass.data()),
                         static_cast<int>(pass.size()), salt.data(),
                         static_cast<int>(salt.size()),
                         static_cast<int>(iterations), md,
                         static_cast<int>(keylen), data) != 1) {
    Throw(global, OpenSSLError(global, "pbkdf2"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(out);
}

EncodedJSValue js_pbkdf2Sync(JSGlobalObject* global, JSC::CallFrame* frame) {
  return Pbkdf2SyncImpl(global, frame);
}

EncodedJSValue js_scryptSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::vector<uint8_t> pass, salt;
  if (!BytesArg(global, frame->argument(0), &pass, "password")) return JSValue::encode(jsUndefined());
  if (!BytesArg(global, frame->argument(1), &salt, "salt")) return JSValue::encode(jsUndefined());
  int64_t keylen = static_cast<int64_t>(frame->argument(2).toNumber(global));
  if (keylen < 0 || keylen > 0x3FFFFFFF) {
    Throw(global, NewError(global, "keylen must be a non-negative safe integer"));
    return JSValue::encode(jsUndefined());
  }
  // Node defaults: N=2^15, r=8, p=1, maxmem=32MB.
  uint64_t N = 16384, r = 8, p = 1, maxmem = 32u * 1024 * 1024;
  JSValue opts = frame->argument(3);
  if (opts.isObject()) {
    JSObject* o = dynamicDowncast<JSC::JSObject>(opts);
    JSValue v;
    v = GetProperty(global, o, "N");   if (v.isNumber()) N = static_cast<uint64_t>(v.toNumber(global));
    v = GetProperty(global, o, "r");   if (v.isNumber()) r = static_cast<uint64_t>(v.toNumber(global));
    v = GetProperty(global, o, "p");   if (v.isNumber()) p = static_cast<uint64_t>(v.toNumber(global));
    v = GetProperty(global, o, "maxmem"); if (v.isNumber()) maxmem = static_cast<uint64_t>(v.toNumber(global));
  }
  JSValue out = NewUint8Array(global, static_cast<size_t>(keylen));
  uint8_t* data = nullptr;
  size_t len = 0;
  if (!GetBackingStore(out, &data, &len)) return JSValue::encode(jsUndefined());
  int rc = EVP_PBE_scrypt(reinterpret_cast<const char*>(pass.data()), pass.size(),
                          salt.data(), salt.size(), N, r, p, maxmem, data,
                          static_cast<size_t>(keylen));
  if (rc != 1) {
    Throw(global, OpenSSLError(global, "scrypt"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(out);
}

// ---------------------------------------------------------------------------
// timingSafeEqual.
// ---------------------------------------------------------------------------
EncodedJSValue js_timingSafeEqual(JSGlobalObject* global, JSC::CallFrame* frame) {
  uint8_t* a = nullptr; size_t a_len = 0;
  uint8_t* b = nullptr; size_t b_len = 0;
  if (!GetBackingStore(frame->argument(0), &a, &a_len) ||
      !GetBackingStore(frame->argument(1), &b, &b_len)) {
    Throw(global, NewError(global, "Input buffers must have the same byte length"));
    return JSValue::encode(JSC::jsBoolean(false));
  }
  if (a_len != b_len) {
    Throw(global, NewError(global, "Input buffers must have the same byte length"));
    return JSValue::encode(JSC::jsBoolean(false));
  }
#if defined(CORK_ENABLE_RUST)
  return JSValue::encode(JSC::jsBoolean(cork_rust_crypto_timing_safe_equal(a, b, a_len) != 0));
#else
  // CRYPTO_memcmp is the constant-time comparison.
  return JSValue::encode(JSC::jsBoolean(a_len == 0 || CRYPTO_memcmp(a, b, a_len) == 0));
#endif
}

// ---------------------------------------------------------------------------
// Cipher / Decipher (EVP, AES-CTR/GCM/CBC/ECB + common streams).
// ---------------------------------------------------------------------------
struct CipherCtx {
  EVP_CIPHER_CTX* evp = nullptr;
  const EVP_CIPHER* cipher = nullptr;
  std::vector<uint8_t> key;
  std::vector<uint8_t> iv;
  bool encrypt = true;
  bool is_gcm = false;
  bool auto_padding = true;
  std::vector<uint8_t> auth_tag;  // 16 bytes once finalized (enc) / set (dec)
  bool finalized = false;
};
struct CipherCtxDeleter {
  void operator()(CipherCtx* ctx) const {
    if (ctx->evp) EVP_CIPHER_CTX_free(ctx->evp);
    delete ctx;
  }
};
#if defined(CORK_ENABLE_RUST)
extern "C" void DropCipherCtx(void* p) {
  CipherCtxDeleter{}(static_cast<CipherCtx*>(p));
}
CipherCtx* FindCipherCtx(int32_t id) {
  return static_cast<CipherCtx*>(cork_rust_handle_reg_get(CORK_RUST_HANDLE_CRYPTO_CIPHER, id));
}
#else
thread_local std::unordered_map<int32_t, std::unique_ptr<CipherCtx, CipherCtxDeleter>> g_ciphers;
thread_local int32_t g_cipher_next_id = 1;
CipherCtx* FindCipherCtx(int32_t id) {
  auto it = g_ciphers.find(id);
  return it == g_ciphers.end() ? nullptr : it->second.get();
}
#endif

bool IsGcm(const EVP_CIPHER* c) {
  int mode = EVP_CIPHER_get_mode(c);
  return mode == EVP_CIPH_GCM_MODE;
}

// True for any AEAD / auth-tag-bearing cipher (GCM, CCM, OCB, ChaCha20-Poly1305).
bool IsAead(const EVP_CIPHER* c) {
  int mode = EVP_CIPHER_get_mode(c);
  return mode == EVP_CIPH_GCM_MODE || mode == EVP_CIPH_CCM_MODE ||
         mode == EVP_CIPH_OCB_MODE || mode == EVP_CIPH_STREAM_CIPHER + 0x1000;
}

// Tag length (bytes) an AEAD cipher finalizes to.
int AeadTagLen(const EVP_CIPHER* c) {
  int mode = EVP_CIPHER_get_mode(c);
  if (mode == EVP_CIPH_GCM_MODE || mode == EVP_CIPH_CCM_MODE) return 16;
  if (mode == EVP_CIPH_OCB_MODE) return 16;
  return 16;  // ChaCha20-Poly1305
}

EncodedJSValue InitCipher(JSGlobalObject* global, JSC::CallFrame* frame, bool encrypt) {
  std::string algo = ToUtf8(global, frame->argument(0));
  std::vector<uint8_t> key, iv;
  if (!BytesArg(global, frame->argument(1), &key, "key")) return JSValue::encode(jsUndefined());
  // IV is optional at the binding level; the per-algorithm length check below
  // enforces it whenever the cipher expects one.
  if (!BytesArg(global, frame->argument(2), &iv, "iv", /*required=*/false)) {
    return JSValue::encode(jsUndefined());
  }
  const EVP_CIPHER* c = EVP_get_cipherbyname(algo.c_str());
  if (!c) {
    Throw(global, NewError(global, "Invalid cipher algorithm: " + algo));
    return JSValue::encode(jsUndefined());
  }
  if (key.size() != static_cast<size_t>(EVP_CIPHER_key_length(c))) {
    Throw(global, NewError(global, "Invalid key length: expected " +
                                   std::to_string(EVP_CIPHER_key_length(c)) + " bytes"));
    return JSValue::encode(jsUndefined());
  }
  int iv_len = EVP_CIPHER_iv_length(c);
  bool gcm = IsGcm(c);
  // AEAD (GCM/CCM/OCB/ChaCha20-Poly1305): IV length is caller-chosen (8..64 for
  // GCM in OpenSSL 3) and configured via EVP_CTRL_*_SET_IVLEN below; it need not
  // match the cipher's default. Non-AEAD block ciphers require the exact IV
  // length; ECB (iv_len 0) accepts only an empty/null IV.
  if (!gcm && iv_len > 0 && iv.size() != static_cast<size_t>(iv_len)) {
    Throw(global, NewError(global, "Invalid initialization vector"));
    return JSValue::encode(jsUndefined());
  }
  if (!gcm && iv_len == 0 && !iv.empty()) {
    Throw(global, NewError(global, "Invalid initialization vector"));
    return JSValue::encode(jsUndefined());
  }

  auto ctx = std::unique_ptr<CipherCtx, CipherCtxDeleter>(new CipherCtx());
  ctx->cipher = c;
  ctx->key = std::move(key);
  ctx->iv = std::move(iv);
  ctx->encrypt = encrypt;
  ctx->is_gcm = gcm;
  ctx->evp = EVP_CIPHER_CTX_new();
  if (!ctx->evp) {
    Throw(global, OpenSSLError(global, "cipher init"));
    return JSValue::encode(jsUndefined());
  }
  if (encrypt) {
    if (EVP_EncryptInit_ex(ctx->evp, c, nullptr, nullptr, nullptr) != 1) {
      Throw(global, OpenSSLError(global, "cipher init")); return JSValue::encode(jsUndefined());
    }
  } else {
    if (EVP_DecryptInit_ex(ctx->evp, c, nullptr, nullptr, nullptr) != 1) {
      Throw(global, OpenSSLError(global, "decipher init")); return JSValue::encode(jsUndefined());
    }
  }
  if (ctx->is_gcm && !ctx->iv.empty()) {
    // Use the caller-supplied IV length, not the cipher default (12).
    if (EVP_CIPHER_CTX_ctrl(ctx->evp, EVP_CTRL_GCM_SET_IVLEN,
                            static_cast<int>(ctx->iv.size()), nullptr) != 1) {
      Throw(global, OpenSSLError(global, "cipher set iv len")); return JSValue::encode(jsUndefined());
    }
  }
  const unsigned char* key_ptr = ctx->key.empty() ? nullptr : ctx->key.data();
  const unsigned char* iv_ptr = ctx->iv.empty() ? nullptr : ctx->iv.data();
  if (encrypt) {
    if (EVP_EncryptInit_ex(ctx->evp, nullptr, nullptr, key_ptr, iv_ptr) != 1) {
      Throw(global, OpenSSLError(global, "cipher init")); return JSValue::encode(jsUndefined());
    }
  } else {
    if (EVP_DecryptInit_ex(ctx->evp, nullptr, nullptr, key_ptr, iv_ptr) != 1) {
      Throw(global, OpenSSLError(global, "decipher init")); return JSValue::encode(jsUndefined());
    }
  }
#if defined(CORK_ENABLE_RUST)
  int32_t id = cork_rust_handle_reg_insert(CORK_RUST_HANDLE_CRYPTO_CIPHER, ctx.release(), DropCipherCtx);
#else
  int32_t id = g_cipher_next_id++;
  g_ciphers.emplace(id, std::move(ctx));
#endif
  return JSValue::encode(JSC::jsNumber(id));
}

EncodedJSValue js_createCipheriv(JSGlobalObject* g, JSC::CallFrame* f) { return InitCipher(g, f, true); }
EncodedJSValue js_createDecipheriv(JSGlobalObject* g, JSC::CallFrame* f) { return InitCipher(g, f, false); }

int CipherUpdateImpl(JSGlobalObject* global, JSC::CallFrame* frame, std::vector<uint8_t>* out) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  CipherCtx* ctx = FindCipherCtx(id);
  if (!ctx) { Throw(global, NewError(global, "Cipher object destroyed")); return -1; }
  std::vector<uint8_t> data;
  if (!BytesArg(global, frame->argument(1), &data, "data")) return -1;

  // OpenSSL writes at most inlen + 2*block_size bytes per EVP_*Update call
  // (EVP_Cipher buffers up to one extra block). Using only inlen + block_size
  // under-allocates for ciphers whose reported block size exceeds the context's
  // internal block size (e.g. the AES-KW "wrap-pad" ciphers, where
  // EVP_CIPHER_CTX_block_size() returns EVP_MAX_IV_LENGTH=16): EVP_Cipher
  // overruns the JSC-allocated ArrayBuffer and malloc aborts with
  // "invalid size (unsorted)".
  int block = EVP_CIPHER_CTX_block_size(ctx->evp);
  out->resize(data.size() + 2 * static_cast<size_t>(block > 0 ? block : 1));
  int len = 0;
  int rc;
  if (ctx->encrypt)
    rc = EVP_EncryptUpdate(ctx->evp, out->data(), &len, data.data(), static_cast<int>(data.size()));
  else
    rc = EVP_DecryptUpdate(ctx->evp, out->data(), &len, data.data(), static_cast<int>(data.size()));
  if (rc != 1) {
    Throw(global, OpenSSLError(global, ctx->encrypt ? "cipher.update" : "decipher.update"));
    out->clear();
    return -1;
  }
  out->resize(static_cast<size_t>(len));
  return 0;
}

EncodedJSValue js_cipherUpdate(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::vector<uint8_t> out;
  if (CipherUpdateImpl(global, frame, &out) != 0) return JSValue::encode(jsUndefined());
  return JSValue::encode(WrapBytes(global, out));
}

EncodedJSValue js_cipherSetAAD(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  CipherCtx* ctx = FindCipherCtx(id);
  if (!ctx) { Throw(global, NewError(global, "Cipher object destroyed")); return JSValue::encode(jsUndefined()); }
  std::vector<uint8_t> aad;
  if (!BytesArg(global, frame->argument(1), &aad, "aad")) return JSValue::encode(jsUndefined());
  int len = 0;
  int rc;
  if (ctx->encrypt)
    rc = EVP_EncryptUpdate(ctx->evp, nullptr, &len, aad.data(), static_cast<int>(aad.size()));
  else
    rc = EVP_DecryptUpdate(ctx->evp, nullptr, &len, aad.data(), static_cast<int>(aad.size()));
  if (rc != 1) Throw(global, OpenSSLError(global, "setAAD"));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_cipherSetAuthTag(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  CipherCtx* ctx = FindCipherCtx(id);
  if (!ctx) { Throw(global, NewError(global, "Cipher object destroyed")); return JSValue::encode(jsUndefined()); }
  std::vector<uint8_t> tag;
  if (!BytesArg(global, frame->argument(1), &tag, "tag")) return JSValue::encode(jsUndefined());
  ctx->auth_tag = std::move(tag);
  if (EVP_CIPHER_CTX_ctrl(ctx->evp, EVP_CTRL_GCM_SET_TAG,
                          static_cast<int>(ctx->auth_tag.size()), ctx->auth_tag.data()) != 1) {
    Throw(global, OpenSSLError(global, "setAuthTag"));
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_cipherSetAutoPadding(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  CipherCtx* ctx = FindCipherCtx(id);
  if (!ctx) return JSValue::encode(jsUndefined());
  bool pad = !frame->argument(1).isFalse();
  ctx->auto_padding = pad;
  EVP_CIPHER_CTX_set_padding(ctx->evp, pad ? 1 : 0);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_cipherFinal(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  CipherCtx* ctx = FindCipherCtx(id);
  if (!ctx) { Throw(global, NewError(global, "Cipher object destroyed")); return JSValue::encode(jsUndefined()); }
  if (ctx->finalized) {
    Throw(global, NewError(global, "cipher final already called"));
    return JSValue::encode(jsUndefined());
  }
  int block = EVP_CIPHER_CTX_block_size(ctx->evp);
  std::vector<uint8_t> out(static_cast<size_t>(block > 0 ? block : 1));
  int len = 0;
  int rc;
  if (ctx->encrypt)
    rc = EVP_EncryptFinal_ex(ctx->evp, out.data(), &len);
  else
    rc = EVP_DecryptFinal_ex(ctx->evp, out.data(), &len);
  ctx->finalized = true;
  if (rc != 1) {
    Throw(global, OpenSSLError(global, ctx->encrypt ? "cipher final" : "decipher final (bad auth tag?)"));
    return JSValue::encode(jsUndefined());
  }
  out.resize(static_cast<size_t>(len));
  if (ctx->is_gcm && ctx->encrypt) {
    // Capture the auth tag so getAuthTag() can return it after final().
    ctx->auth_tag.resize(16);
    if (EVP_CIPHER_CTX_ctrl(ctx->evp, EVP_CTRL_GCM_GET_TAG, 16, ctx->auth_tag.data()) != 1) {
      Throw(global, OpenSSLError(global, "cipher getAuthTag"));
      return JSValue::encode(jsUndefined());
    }
  }
  return JSValue::encode(WrapBytes(global, out));
}

EncodedJSValue js_cipherGetAuthTag(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  CipherCtx* ctx = FindCipherCtx(id);
  if (!ctx) { Throw(global, NewError(global, "Cipher object destroyed")); return JSValue::encode(jsUndefined()); }
  if (!ctx->is_gcm) { Throw(global, NewError(global, "getAuthTag: not an AEAD cipher")); return JSValue::encode(jsUndefined()); }
  if (!ctx->encrypt) { Throw(global, NewError(global, "getAuthTag: not a cipher (decipher)")); return JSValue::encode(jsUndefined()); }
  if (ctx->auth_tag.empty()) {
    Throw(global, NewError(global, "Unsupported state: call final() before getAuthTag()"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(WrapBytes(global, ctx->auth_tag));
}

EncodedJSValue js_cipherDestroy(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
#if defined(CORK_ENABLE_RUST)
  cork_rust_handle_reg_destroy(CORK_RUST_HANDLE_CRYPTO_CIPHER, id);
#else
  g_ciphers.erase(id);
#endif
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------
EncodedJSValue ProvideCrypto(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding =
      JSC::constructEmptyObject(global, global->objectPrototype());

  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };

  add("randomBytes", js_randomBytes);
  add("randomFillSync", js_randomFillSync);
  add("randomUUID", js_randomUUID);
  add("randomInt", js_randomInt);
  add("getHashes", js_getHashes);
  add("getCiphers", js_getCiphers);
  add("createHash", js_createHash);
  add("hashUpdate", js_hashUpdate);
  add("hashDigest", js_hashDigest);
  add("hashDestroy", js_hashDestroy);
  add("createHmac", js_createHmac);
  add("hmacUpdate", js_hmacUpdate);
  add("hmacDigest", js_hmacDigest);
  add("hmacDestroy", js_hmacDestroy);
  add("pbkdf2Sync", js_pbkdf2Sync);
  add("scryptSync", js_scryptSync);
  add("timingSafeEqual", js_timingSafeEqual);
  add("createCipheriv", js_createCipheriv);
  add("createDecipheriv", js_createDecipheriv);
  add("cipherUpdate", js_cipherUpdate);
  add("cipherSetAAD", js_cipherSetAAD);
  add("cipherSetAuthTag", js_cipherSetAuthTag);
  add("cipherSetAutoPadding", js_cipherSetAutoPadding);
  add("cipherFinal", js_cipherFinal);
  add("cipherGetAuthTag", js_cipherGetAuthTag);
  add("cipherDestroy", js_cipherDestroy);
  RegisterCryptoKeyFunctions(global, binding);

  return JSValue::encode(binding);
}

}  // namespace

const BindingRegistrar kCryptoRegistrar("crypto", ProvideCrypto);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
