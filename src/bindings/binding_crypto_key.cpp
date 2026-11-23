// Cork — key-object crypto primitives (separate translation unit).
//
// GCC's C++ frontend (cc1plus) segfaults with an ICE at
// /usr/include/openssl/sha.h:55 when the OpenSSL pem/bio/sha header family is
// included in a TU that also includes JavaScriptCore headers (the global
// `SHA1()` function collides with WebKit's SHA1 machinery). The OpenSSL
// implementation therefore lives in the pure-C TU binding_crypto_key_capi.c,
// which compiles with cc1 and is not affected. This file is a thin JSC adapter
// that includes ONLY the extern "C" header binding_crypto_key_capi.h — no
// OpenSSL headers cross the boundary into C++.
//
// binding_crypto.cpp's ProvideCrypto calls RegisterCryptoKeyFunctions() to
// attach these to the same 'crypto' binding object.
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include "bindings/binding_crypto_key.hpp"

#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/VM.h>

#include "bindings/binding_crypto_key_capi.h"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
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
// Argument helpers (binding_crypto.cpp's are static to that TU).
// ---------------------------------------------------------------------------

bool KeyBytesArg(JSGlobalObject* global, JSValue value, std::vector<uint8_t>* out,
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

JSValue WrapBytes(JSGlobalObject* global, const uint8_t* data, size_t len) {
  return NewUint8ArrayFrom(global, data, len);
}

int32_t KeyIdArg(JSGlobalObject* global, JSValue value) {
  return static_cast<int32_t>(value.toNumber(global));
}

// ---------------------------------------------------------------------------
// Key creation / introspection.
// ---------------------------------------------------------------------------

EncodedJSValue js_createSecretKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::vector<uint8_t> bytes;
  if (!KeyBytesArg(global, frame->argument(0), &bytes, "key"))
    return JSValue::encode(jsUndefined());
  ck_key_id id = ck_store_secret(bytes.data(), bytes.size());
  if (id == CK_KEY_NONE) {
    Throw(global, NewError(global, "key object creation failed"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsNumber(id));
}

// createPrivateKey / createPublicKey. Accepts a string (PEM), a
// Buffer/TypedArray (PEM or DER), or { key, format?, type?, passphrase? }.
EncodedJSValue CreateKeyFromArg(JSGlobalObject* global, JSC::CallFrame* frame, bool want_private) {
  JSValue a = frame->argument(0);
  std::vector<uint8_t> material;
  int32_t format = 0;   // 0 pem, 1 der
  int32_t pem_type = 0; // 0 auto, 1 pkcs1, 2 sec1, 3 pkcs8
  std::string passphrase;

  if (a.isObject() && !a.isString()) {
    JSObject* o = dynamicDowncast<JSC::JSObject>(a);
    if (!o) { Throw(global, NewError(global, "Invalid key options")); return JSValue::encode(jsUndefined()); }
    JSValue keyv = GetProperty(global, o, "key");
    JSValue fmtv = GetProperty(global, o, "format");
    JSValue typev = GetProperty(global, o, "type");
    JSValue passv = GetProperty(global, o, "passphrase");
    if (fmtv.isString()) {
      std::string f = ToUtf8(global, fmtv);
      if (f == "der") format = 1;
      else if (f != "pem") {
        Throw(global, NewError(global, "Unsupported key format: " + f));
        return JSValue::encode(jsUndefined());
      }
    }
    if (typev.isString()) {
      std::string t = ToUtf8(global, typev);
      if (t == "pkcs1") pem_type = 1;
      else if (t == "sec1") pem_type = 2;
      else if (t == "pkcs8") pem_type = 3;
      else if (t == "spki") pem_type = 4;
    }
    if (passv.isString()) passphrase = ToUtf8(global, passv);
    if (keyv.isUndefined() || keyv.isNull()) {
      Throw(global, NewError(global, "The key argument is required"));
      return JSValue::encode(jsUndefined());
    }
    if (!KeyBytesArg(global, keyv, &material, "key")) return JSValue::encode(jsUndefined());
  } else {
    if (!KeyBytesArg(global, a, &material, "key")) return JSValue::encode(jsUndefined());
  }

  int32_t is_priv = 0;
  ck_key_id id = ck_parse_key(material.data(), material.size(), format, pem_type,
                               passphrase.empty() ? nullptr : passphrase.c_str(),
                               &is_priv);
  if (id == CK_KEY_NONE) {
    Throw(global, NewError(global, "error:1E08010C:DECODER routines::unsupported"));
    return JSValue::encode(jsUndefined());
  }
  if (want_private && !is_priv) {
    ck_free_key(id);
    Throw(global, NewError(global, "error:1E08010C:DECODER routines::unsupported"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsNumber(id));
}

EncodedJSValue js_createPrivateKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  return CreateKeyFromArg(global, frame, true);
}
EncodedJSValue js_createPublicKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  return CreateKeyFromArg(global, frame, false);
}

// createPublicKey(KeyObject private) -> public key id.
EncodedJSValue js_keyDerivePublic(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  ck_key_id pub = ck_derive_public(id);
  if (pub == CK_KEY_NONE) {
    Throw(global, NewError(global, "Invalid key object"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsNumber(pub));
}

// keyInfo(id) -> { type, asymType, bits, namedCurve, secretLength,
//                  publicExponent?, pssDigest?, pssMgf1?, pssSaltlen?,
//                  modulusBits?, divisorBits? }
EncodedJSValue js_keyInfo(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  int32_t type = ck_key_type(id);
  if (type < 0) { Throw(global, NewError(global, "Invalid key object")); return JSValue::encode(jsUndefined()); }
  VM& vm = global->vm();
  JSObject* o = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  const char* t = type == 0 ? "secret" : (type == 1 ? "private" : "public");
  char asym[16] = {0};
  ck_key_asym_type(id, asym, sizeof(asym));
  int32_t bits = ck_key_bits(id);
  char curve[80] = {0};
  ck_key_curve(id, curve, sizeof(curve));
  int32_t secret_len = ck_secret_len(id);
  SetProperty(global, o, "type", NewString(vm, t));
  SetProperty(global, o, "asymType", NewString(vm, asym));
  SetProperty(global, o, "bits", JSC::jsNumber(bits));
  SetProperty(global, o, "namedCurve", NewString(vm, curve));
  SetProperty(global, o, "secretLength", JSC::jsNumber(secret_len > 0 ? secret_len : 0));
  // RSA / RSA-PSS: public exponent (decimal string; JS side converts to BigInt).
  char exp[64] = {0};
  if (ck_key_public_exponent_str(id, exp, sizeof(exp)) == 1) {
    SetProperty(global, o, "publicExponent", NewString(vm, exp));
  }
  // RSA-PSS parameters.
  char pss_d[32] = {0}, pss_m[32] = {0};
  int32_t saltlen = -1;
  if (ck_key_pss_details(id, pss_d, sizeof(pss_d), pss_m, sizeof(pss_m), &saltlen) == 1) {
    SetProperty(global, o, "pssDigest", NewString(vm, pss_d));
    SetProperty(global, o, "pssMgf1", NewString(vm, pss_m));
    SetProperty(global, o, "pssSaltlen", JSC::jsNumber(saltlen));
  }
  // DSA: p-bits (modulusLength) / q-bits (divisorLength).
  int32_t mod_bits = 0, div_bits = 0;
  ck_key_param_bits(id, &mod_bits, &div_bits);
  if (mod_bits > 0) SetProperty(global, o, "modulusBits", JSC::jsNumber(mod_bits));
  if (div_bits > 0) SetProperty(global, o, "divisorBits", JSC::jsNumber(div_bits));
  return JSValue::encode(o);
}

// keyExport(id, format, type, cipher, passphrase) -> Uint8Array.
EncodedJSValue js_keyExport(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  std::string format = frame->argument(1).isString() ? ToUtf8(global, frame->argument(1)) : "pem";
  std::string type = frame->argument(2).isString() ? ToUtf8(global, frame->argument(2)) : "";
  std::string cipher = frame->argument(3).isString() ? ToUtf8(global, frame->argument(3)) : "";
  std::string passphrase = frame->argument(4).isString() ? ToUtf8(global, frame->argument(4)) : "";
  int32_t encoding = format == "der" ? 1 : 0;
  int32_t fmt = 0;
  if (type == "pkcs8") fmt = 1;
  else if (type == "pkcs1") fmt = 2;
  else if (type == "sec1") fmt = 3;
  else if (type == "spki") fmt = 4;
  else if (type.empty()) {
    int32_t kt = ck_key_type(id);
    fmt = (kt == 1) ? 1 : 4;
  }
  if (ck_key_type(id) < 0) { Throw(global, NewError(global, "Invalid key object")); return JSValue::encode(jsUndefined()); }

  std::vector<uint8_t> buf(65536);
  for (int attempt = 0; attempt < 3; ++attempt) {
    int32_t n = ck_export_key(id, encoding, fmt,
                              cipher.empty() ? nullptr : cipher.c_str(),
                              cipher.empty() ? nullptr : passphrase.c_str(),
                              buf.data(), buf.size());
    if (n < 0) {
      const char* err = ck_last_error();
      Throw(global, NewError(global, std::string("key export failed: ") + (err && *err ? err : "unknown")));
      return JSValue::encode(jsUndefined());
    }
    if (n == 0) {
      buf.resize(buf.size() * 4);
      continue;
    }
    return JSValue::encode(WrapBytes(global, buf.data(), static_cast<size_t>(n)));
  }
  Throw(global, NewError(global, "key export: buffer too small"));
  return JSValue::encode(jsUndefined());
}

// keyExportJwk(id, isPublic) -> JSON string (caller JSON.parses).
EncodedJSValue js_keyExportJwk(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  int32_t is_public = frame->argument(1).toBoolean(global) ? 1 : 0;
  std::vector<char> buf(65536);
  for (int attempt = 0; attempt < 3; ++attempt) {
    int32_t n = ck_key_export_jwk(id, is_public, buf.data(), buf.size());
    if (n < 0) {
      const char* err = ck_last_error();
      Throw(global, NewError(global, std::string("JWK export failed: ") + (err && *err ? err : "unknown")));
      return JSValue::encode(jsUndefined());
    }
    if (n == 0) {
      buf.resize(buf.size() * 4);
      continue;
    }
    return JSValue::encode(NewString(global->vm(), std::string(buf.data(), static_cast<size_t>(n))));
  }
  Throw(global, NewError(global, "JWK export: buffer too small"));
  return JSValue::encode(jsUndefined());
}

// keyExportRaw(id, form) -> Uint8Array. form: 0 public, 1 private, 2 seed.
EncodedJSValue js_keyExportRaw(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  int32_t form = static_cast<int32_t>(frame->argument(1).toNumber(global));
  std::vector<uint8_t> buf(65536);
  for (int attempt = 0; attempt < 4; ++attempt) {
    int32_t n = ck_key_export_raw(id, form, buf.data(), buf.size());
    if (n < 0) {
      const char* err = ck_last_error();
      Throw(global, NewError(global, std::string("raw export failed: ") + (err && *err ? err : "unknown")));
      return JSValue::encode(jsUndefined());
    }
    if (n == 0) {
      buf.resize(buf.size() * 4);
      continue;
    }
    return JSValue::encode(WrapBytes(global, buf.data(), static_cast<size_t>(n)));
  }
  Throw(global, NewError(global, "raw export: buffer too small"));
  return JSValue::encode(jsUndefined());
}

// getSecretKey(id) -> raw secret bytes
EncodedJSValue js_getSecretKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  int32_t len = ck_secret_len(id);
  if (len < 0) { Throw(global, NewError(global, "not a secret key")); return JSValue::encode(jsUndefined()); }
  std::vector<uint8_t> buf(static_cast<size_t>(len));
  int32_t n = ck_get_secret(id, buf.data(), buf.size());
  if (n < 0) { Throw(global, NewError(global, "getSecretKey failed")); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(WrapBytes(global, buf.data(), static_cast<size_t>(n)));
}

// ---------------------------------------------------------------------------
// sign / verify (one-shot; binding.sign / binding.verify).
// ---------------------------------------------------------------------------
EncodedJSValue js_sign(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  std::string algo = frame->argument(1).isString() ? ToUtf8(global, frame->argument(1)) : "";
  std::vector<uint8_t> data;
  if (!KeyBytesArg(global, frame->argument(2), &data, "data")) return JSValue::encode(jsUndefined());
  int32_t padding = 0;
  int32_t saltlen = -1;
  JSValue pv = frame->argument(3);
  if (pv.isNumber()) padding = static_cast<int32_t>(pv.toNumber(global));
  JSValue sv = frame->argument(4);
  if (sv.isNumber()) saltlen = static_cast<int32_t>(sv.toNumber(global));

  size_t siglen = 512;
  std::vector<uint8_t> sig(512);
  int32_t n = ck_sign(id, algo.c_str(), padding, saltlen, data.data(), data.size(),
                      sig.data(), &siglen);
  if (n == 0) {
    sig.resize(siglen);
    n = ck_sign(id, algo.c_str(), padding, saltlen, data.data(), data.size(),
                 sig.data(), &siglen);
  }
  if (n < 0) {
    Throw(global, NewError(global, "Invalid digest: " + algo));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(WrapBytes(global, sig.data(), static_cast<size_t>(n)));
}

EncodedJSValue js_verify(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  std::string algo = frame->argument(1).isString() ? ToUtf8(global, frame->argument(1)) : "";
  std::vector<uint8_t> data, sig;
  if (!KeyBytesArg(global, frame->argument(2), &data, "data")) return JSValue::encode(jsUndefined());
  if (!KeyBytesArg(global, frame->argument(3), &sig, "signature")) return JSValue::encode(jsUndefined());
  int32_t padding = 0;
  int32_t saltlen = -1;
  JSValue pv = frame->argument(4);
  if (pv.isNumber()) padding = static_cast<int32_t>(pv.toNumber(global));
  JSValue sv = frame->argument(5);
  if (sv.isNumber()) saltlen = static_cast<int32_t>(sv.toNumber(global));
  int32_t rc = ck_verify(id, algo.c_str(), padding, saltlen,
                          data.data(), data.size(), sig.data(), sig.size());
  if (rc < 0) { Throw(global, NewError(global, "Invalid digest: " + algo)); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(JSC::jsBoolean(rc == 1));
}

// ---------------------------------------------------------------------------
// Asymmetric encrypt / decrypt (RSA).
// ---------------------------------------------------------------------------
EncodedJSValue KeyCipher(JSGlobalObject* global, JSC::CallFrame* frame, int cipher_op) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> data;
  if (!KeyBytesArg(global, frame->argument(1), &data, "buffer")) return JSValue::encode(jsUndefined());
  int32_t padding = 1;  // RSA_PKCS1_PADDING
  std::string oaep_hash;
  JSValue pv = frame->argument(2);
  if (pv.isNumber()) padding = static_cast<int32_t>(pv.toNumber(global));
  JSValue oh = frame->argument(3);
  if (oh.isString()) oaep_hash = ToUtf8(global, oh);

  auto do_op = [&](uint8_t* out, size_t* out_len) -> int32_t {
    switch (cipher_op) {
      case 0: return ck_public_encrypt(id, padding, oaep_hash.empty() ? nullptr : oaep_hash.c_str(),
                                       data.data(), data.size(), out, out_len);
      case 1: return ck_private_decrypt(id, padding, oaep_hash.empty() ? nullptr : oaep_hash.c_str(),
                                        data.data(), data.size(), out, out_len);
      case 2: return ck_private_encrypt(id, padding, oaep_hash.empty() ? nullptr : oaep_hash.c_str(),
                                        data.data(), data.size(), out, out_len);
      default: return ck_public_decrypt(id, padding, oaep_hash.empty() ? nullptr : oaep_hash.c_str(),
                                        data.data(), data.size(), out, out_len);
    }
  };
  const char* opname = cipher_op == 0 ? "publicEncrypt" : (cipher_op == 1 ? "privateDecrypt"
                              : (cipher_op == 2 ? "privateEncrypt" : "publicDecrypt"));

  size_t outlen = 4096;
  std::vector<uint8_t> out(4096);
  int32_t n = do_op(out.data(), &outlen);
  if (n == 0) {
    out.resize(outlen);
    n = do_op(out.data(), &outlen);
  }
  if (n < 0) { Throw(global, NewError(global, opname)); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(WrapBytes(global, out.data(), static_cast<size_t>(n)));
}
EncodedJSValue js_publicEncrypt(JSGlobalObject* g, JSC::CallFrame* f) { return KeyCipher(g, f, 0); }
EncodedJSValue js_privateDecrypt(JSGlobalObject* g, JSC::CallFrame* f) { return KeyCipher(g, f, 1); }
EncodedJSValue js_privateEncrypt(JSGlobalObject* g, JSC::CallFrame* f) { return KeyCipher(g, f, 2); }
EncodedJSValue js_publicDecrypt(JSGlobalObject* g, JSC::CallFrame* f) { return KeyCipher(g, f, 3); }

// ---------------------------------------------------------------------------
// generateKeyPairSync(type, options) -> { privateKey: id, publicKey: id }
// ---------------------------------------------------------------------------
EncodedJSValue js_generateKeyPairSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string type = ToUtf8(global, frame->argument(0));
  JSValue opts = frame->argument(1);
  JSObject* o = opts.isObject() ? dynamicDowncast<JSC::JSObject>(opts) : nullptr;
  int modulus = 2048, divisor = 256;
  uint64_t exp = 65537;
  std::string curve;
  std::string mgf1_digest;
  int saltlen = -1;
  if (o) {
    JSValue ml = GetProperty(global, o, "modulusLength");
    if (ml.isNumber()) modulus = static_cast<int>(ml.toNumber(global));
    JSValue dl = GetProperty(global, o, "divisorLength");
    if (dl.isNumber()) divisor = static_cast<int>(dl.toNumber(global));
    JSValue pe = GetProperty(global, o, "publicExponent");
    if (pe.isNumber()) exp = static_cast<uint64_t>(pe.toNumber(global));
    JSValue nc = GetProperty(global, o, "namedCurve");
    if (nc.isString()) curve = ToUtf8(global, nc);
    JSValue md = GetProperty(global, o, "mgf1Digest");
    if (md.isString()) mgf1_digest = ToUtf8(global, md);
    JSValue sl = GetProperty(global, o, "saltLength");
    if (sl.isNumber()) saltlen = static_cast<int>(sl.toNumber(global));
  }

  const char* alg = nullptr;
  if (type == "rsa") alg = "RSA";
  else if (type == "rsa-pss") alg = "RSA-PSS";
  else if (type == "ec") { alg = "EC"; if (curve.empty()) curve = "prime256v1"; }
  else if (type == "ed25519") alg = "ED25519";
  else if (type == "ed448") alg = "ED448";
  else if (type == "x25519") alg = "X25519";
  else if (type == "x448") alg = "X448";
  else if (type == "dsa") alg = "DSA";
  else { Throw(global, NewError(global, "Invalid key type: " + type)); return JSValue::encode(jsUndefined()); }

  // The C API takes a NULL-terminated array of key/value string pairs.
  char bits_buf[32], exp_buf[32], qbits_buf[32], digest_buf[64], saltlen_buf[16];
  snprintf(bits_buf, sizeof(bits_buf), "%d", modulus);
  snprintf(exp_buf, sizeof(exp_buf), "%llu", static_cast<uint64_t>(exp));
  snprintf(qbits_buf, sizeof(qbits_buf), "%d", divisor);
  snprintf(saltlen_buf, sizeof(saltlen_buf), "%d", saltlen);
  std::string digest = mgf1_digest;
  if (digest.empty() && type == "rsa-pss") digest = "sha256";
  snprintf(digest_buf, sizeof(digest_buf), "%s", digest.c_str());

  std::vector<const char*> params;
  if (type == "rsa" || type == "rsa-pss") {
    params.push_back("bits"); params.push_back(bits_buf);
    params.push_back("exp"); params.push_back(exp_buf);
    if (type == "rsa-pss") {
      params.push_back("digest"); params.push_back(digest_buf);
      params.push_back("mgf1digest"); params.push_back(digest_buf);
      params.push_back("saltlen"); params.push_back(saltlen_buf);
    }
  } else if (type == "dsa") {
    params.push_back("pbits"); params.push_back(bits_buf);
    params.push_back("qbits"); params.push_back(qbits_buf);
  } else if (type == "ec") {
    params.push_back("group"); params.push_back(curve.c_str());
  }
  params.push_back(nullptr);

  ck_key_id priv = CK_KEY_NONE, pub = CK_KEY_NONE;
  if (ck_generate_keypair(alg, params.data(), &priv, &pub) != 0) {
    Throw(global, NewError(global, "generateKeyPairSync: " + type));
    return JSValue::encode(jsUndefined());
  }
  VM& vm = global->vm();
  JSObject* r = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, r, "privateKey", JSC::jsNumber(priv));
  SetProperty(global, r, "publicKey", JSC::jsNumber(pub));
  return JSValue::encode(r);
}

// ---------------------------------------------------------------------------
// DiffieHellman.
// ---------------------------------------------------------------------------
EncodedJSValue js_createDiffieHellman(JSGlobalObject* global, JSC::CallFrame* frame) {
  JSValue a0 = frame->argument(0);
  ck_dh_id id;
  if (a0.isNumber()) {
    int bits = static_cast<int>(a0.toNumber(global));
    char bits_buf[16];
    snprintf(bits_buf, sizeof(bits_buf), "%d", bits);
    id = ck_dh_create(1, reinterpret_cast<const uint8_t*>(bits_buf), 0, nullptr, 0);
  } else if (a0.isString()) {
    std::string group = ToUtf8(global, a0);
    id = ck_dh_create(0, reinterpret_cast<const uint8_t*>(group.c_str()), group.size() + 1, nullptr, 0);
  } else {
    std::vector<uint8_t> prime, gen;
    if (!KeyBytesArg(global, frame->argument(0), &prime, "prime")) return JSValue::encode(jsUndefined());
    if (!KeyBytesArg(global, frame->argument(1), &gen, "generator")) return JSValue::encode(jsUndefined());
    id = ck_dh_create(2, prime.data(), prime.size(), gen.data(), gen.size());
  }
  if (id == CK_DH_NONE) {
    Throw(global, NewError(global, "createDiffieHellman"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsNumber(id));
}

// Generic "get BN/point param as bytes" wrapper.
EncodedJSValue DhGetBytes(JSGlobalObject* global, JSC::CallFrame* frame,
                          int32_t (*get)(ck_dh_id, uint8_t*, size_t*), const char* who) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  size_t len = 4096;
  std::vector<uint8_t> bytes(4096);
  int32_t n = get(id, bytes.data(), &len);
  if (n == 0) { bytes.resize(len); n = get(id, bytes.data(), &len); }
  if (n < 0) { Throw(global, NewError(global, who)); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(WrapBytes(global, bytes.data(), static_cast<size_t>(n)));
}

EncodedJSValue js_dhGetPrime(JSGlobalObject* g, JSC::CallFrame* f) { return DhGetBytes(g, f, ck_dh_get_prime, "DH object destroyed"); }
EncodedJSValue js_dhGetGenerator(JSGlobalObject* g, JSC::CallFrame* f) { return DhGetBytes(g, f, ck_dh_get_generator, "DH object destroyed"); }
EncodedJSValue js_dhGetPublicKey(JSGlobalObject* g, JSC::CallFrame* f) { return DhGetBytes(g, f, ck_dh_get_public, "DH object destroyed"); }
EncodedJSValue js_ecdhGetPublicKey(JSGlobalObject* g, JSC::CallFrame* f) { return DhGetBytes(g, f, ck_ecdh_get_public, "ECDH object destroyed"); }
EncodedJSValue js_ecdhGetPrivateKey(JSGlobalObject* g, JSC::CallFrame* f) { return DhGetBytes(g, f, ck_ecdh_get_private, "ECDH object destroyed"); }

// ECDH getPublicKey(exchangeFormat): 0 uncompressed, 1 compressed, 2 hybrid.
EncodedJSValue js_ecdhGetPublicKeyFormat(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  int32_t format = 0;
  JSValue fa = frame->argument(1);
  if (!fa.isUndefined()) {
    double d = fa.toNumber(global);
    format = (d == 1) ? 1 : (d == 2) ? 2 : 0;
  }
  size_t len = 4096;
  std::vector<uint8_t> bytes(4096);
  int32_t n = ck_ecdh_get_public_format(id, format, bytes.data(), &len);
  if (n == 0) { bytes.resize(len); n = ck_ecdh_get_public_format(id, format, bytes.data(), &len); }
  if (n < 0) {
    Throw(global, NewError(global, "point2oct can't convert public key to requested format"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(WrapBytes(global, bytes.data(), static_cast<size_t>(n)));
}

// DiffieHellman.getPublicKey / getPrivateKey: encoding 'der' (1) | 'pem' (2).
EncodedJSValue js_dhExportPublic(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  int32_t fmt = 2;
  JSValue fa = frame->argument(1);
  if (fa.isString()) {
    std::string enc = ToUtf8(global, fa);
    fmt = (enc == "der") ? 1 : 2;
  }
  size_t len = 4096;
  std::vector<uint8_t> bytes(4096);
  int32_t n = ck_dh_export_public(id, fmt, bytes.data(), &len);
  if (n == 0) { bytes.resize(len); n = ck_dh_export_public(id, fmt, bytes.data(), &len); }
  if (n < 0) { Throw(global, NewError(global, "DiffieHellman getPublicKey")); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(WrapBytes(global, bytes.data(), static_cast<size_t>(n)));
}

EncodedJSValue js_dhGenerateKeys(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  if (ck_dh_generate_keys(id) != 0) {
    Throw(global, NewError(global, "DH object destroyed"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue DhComputeSecret(JSGlobalObject* global, JSC::CallFrame* frame,
                               int32_t (*compute)(ck_dh_id, const uint8_t*, size_t, uint8_t*, size_t*),
                               const char* who) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> other_pub;
  if (!KeyBytesArg(global, frame->argument(1), &other_pub, "otherPublicKey"))
    return JSValue::encode(jsUndefined());
  size_t len = 4096;
  std::vector<uint8_t> secret(4096);
  int32_t n = compute(id, other_pub.data(), other_pub.size(), secret.data(), &len);
  if (n == 0) { secret.resize(len); n = compute(id, other_pub.data(), other_pub.size(), secret.data(), &len); }
  if (n < 0) { Throw(global, NewError(global, who)); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(WrapBytes(global, secret.data(), static_cast<size_t>(n)));
}

EncodedJSValue js_dhComputeSecret(JSGlobalObject* g, JSC::CallFrame* f) { return DhComputeSecret(g, f, ck_dh_compute_secret, "computeSecret"); }
EncodedJSValue js_ecdhComputeSecret(JSGlobalObject* g, JSC::CallFrame* f) { return DhComputeSecret(g, f, ck_ecdh_compute_secret, "ECDH computeSecret"); }

// ---------------------------------------------------------------------------
// ECDH.
// ---------------------------------------------------------------------------
EncodedJSValue js_createECDH(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string curve = ToUtf8(global, frame->argument(0));
  ck_dh_id id = ck_ecdh_create(curve.c_str());
  if (id == CK_DH_NONE) {
    Throw(global, NewError(global, "createECDH"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsNumber(id));
}

// ---------------------------------------------------------------------------
// hkdfSync(digest, ikm, salt, info, keylen) -> Uint8Array
// ---------------------------------------------------------------------------
EncodedJSValue js_hkdfSync(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string digest = frame->argument(0).isString() ? ToUtf8(global, frame->argument(0)) : "";
  std::vector<uint8_t> ikm, salt, info;
  if (!KeyBytesArg(global, frame->argument(1), &ikm, "ikm")) return JSValue::encode(jsUndefined());
  if (!KeyBytesArg(global, frame->argument(2), &salt, "salt", false)) return JSValue::encode(jsUndefined());
  if (!KeyBytesArg(global, frame->argument(3), &info, "info", false)) return JSValue::encode(jsUndefined());
  double kq = frame->argument(4).toNumber(global);
  size_t keylen = kq > 0 ? static_cast<size_t>(kq) : 0;
  std::vector<uint8_t> out(keylen ? keylen : 1);
  int32_t rc = ck_hkdf(digest.c_str(), ikm.data(), ikm.size(),
                       salt.data(), salt.size(), info.data(), info.size(),
                       out.data(), keylen);
  if (rc < 0) { Throw(global, NewError(global, "hkdf")); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(WrapBytes(global, out.data(), keylen));
}

// ---------------------------------------------------------------------------
// getCipherInfo(name) -> { keyLength, ivLength, blockSize, mode, stream,
//                          aead, variableKeyLength } | undefined
// ---------------------------------------------------------------------------
EncodedJSValue js_getCipherInfo(JSGlobalObject* global, JSC::CallFrame* frame) {
  if (!frame->argument(0).isString()) {
    Throw(global, NewError(global, "The \"name\" argument must be of type string"));
    return JSValue::encode(jsUndefined());
  }
  std::string name = ToUtf8(global, frame->argument(0));
  int32_t info[8] = {0};
  if (ck_get_cipher_info(name.c_str(), info) != 0 || !info[0])
    return JSValue::encode(jsUndefined());
  VM& vm = global->vm();
  JSObject* o = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  SetProperty(global, o, "keyLength", JSC::jsNumber(info[1]));
  SetProperty(global, o, "ivLength", JSC::jsNumber(info[2]));
  SetProperty(global, o, "blockSize", JSC::jsNumber(info[3]));
  SetProperty(global, o, "mode", JSC::jsNumber(info[4]));
  SetProperty(global, o, "stream", JSC::jsBoolean(info[5] != 0));
  SetProperty(global, o, "aead", JSC::jsBoolean(info[6] != 0));
  SetProperty(global, o, "variableKeyLength", JSC::jsBoolean(info[7] != 0));
  return JSValue::encode(o);
}

// ---------------------------------------------------------------------------
// parsePKCS12(pfx, options) -> { key, cert }
// ---------------------------------------------------------------------------
EncodedJSValue js_parsePKCS12(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::vector<uint8_t> data;
  if (!KeyBytesArg(global, frame->argument(0), &data, "pfx")) return JSValue::encode(jsUndefined());
  std::string passphrase;
  JSValue a1 = frame->argument(1);
  if (a1.isString()) passphrase = ToUtf8(global, a1);
  else if (a1.isObject() && !a1.isString()) {
    JSObject* o = dynamicDowncast<JSC::JSObject>(a1);
    JSValue pv = o ? GetProperty(global, o, "passphrase") : jsUndefined();
    if (pv.isString()) passphrase = ToUtf8(global, pv);
  }

  char cert_buf[8192] = {0};
  char friendly_buf[256] = {0};
  ck_key_id key_id = CK_KEY_NONE;
  int32_t rc = ck_parse_pkcs12(data.data(), data.size(),
                               passphrase.empty() ? nullptr : passphrase.c_str(),
                               cert_buf, sizeof(cert_buf), friendly_buf, sizeof(friendly_buf),
                               &key_id);
  if (rc < 0) { Throw(global, NewError(global, "PKCS12_parse")); return JSValue::encode(jsUndefined()); }

  VM& vm = global->vm();
  JSObject* o = dynamicDowncast<JSC::JSObject>(NewPlainObject(global));
  if (key_id != CK_KEY_NONE)
    SetProperty(global, o, "key", JSC::jsNumber(key_id));
  if (cert_buf[0])
    SetProperty(global, o, "cert", NewString(vm, cert_buf));
  if (friendly_buf[0])
    SetProperty(global, o, "friendlyName", NewString(vm, friendly_buf));
  return JSValue::encode(o);
}

// ---------------------------------------------------------------------------
// Streaming Sign / Verify (createSign / createVerify on the JS side).
// Context ids live in the C registry; JS holds the integer id.
// ---------------------------------------------------------------------------
EncodedJSValue js_SignCreate(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  std::string algo = frame->argument(1).isString() ? ToUtf8(global, frame->argument(1)) : "";
  int32_t padding = 0;
  int32_t saltlen = -1;
  JSValue pv = frame->argument(2);
  if (pv.isNumber()) padding = static_cast<int32_t>(pv.toNumber(global));
  JSValue sv = frame->argument(3);
  if (sv.isNumber()) saltlen = static_cast<int32_t>(sv.toNumber(global));
  ck_sign_ctx ctx = ck_sign_create(id, algo.c_str(), padding, saltlen);
  if (ctx == CK_SIGN_NONE) {
    Throw(global, NewError(global, "Invalid digest: " + algo));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsNumber(ctx));
}

EncodedJSValue js_SignUpdate(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_sign_ctx ctx = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> data;
  if (!KeyBytesArg(global, frame->argument(1), &data, "data")) return JSValue::encode(jsUndefined());
  if (ck_sign_update(ctx, data.data(), data.size()) != 0) {
    Throw(global, NewError(global, "sign update failed"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsBoolean(true));
}

// SignSignFinal(ctx) -> Uint8Array signature
EncodedJSValue js_SignSignFinal(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_sign_ctx ctx = KeyIdArg(global, frame->argument(0));
  size_t siglen = 4096;
  std::vector<uint8_t> sig(4096);
  int32_t n = ck_sign_final(ctx, sig.data(), &siglen);
  if (n == 0) {
    sig.resize(siglen);
    n = ck_sign_final(ctx, sig.data(), &siglen);
  }
  if (n < 0) { Throw(global, NewError(global, "sign final failed")); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(WrapBytes(global, sig.data(), static_cast<size_t>(n)));
}

EncodedJSValue js_SignFree(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_sign_free(KeyIdArg(global, frame->argument(0)));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_VerifyCreate(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  std::string algo = frame->argument(1).isString() ? ToUtf8(global, frame->argument(1)) : "";
  int32_t padding = 0;
  int32_t saltlen = -1;
  JSValue pv = frame->argument(2);
  if (pv.isNumber()) padding = static_cast<int32_t>(pv.toNumber(global));
  JSValue sv = frame->argument(3);
  if (sv.isNumber()) saltlen = static_cast<int32_t>(sv.toNumber(global));
  ck_verify_ctx ctx = ck_verify_create(id, algo.c_str(), padding, saltlen);
  if (ctx == CK_VERIFY_NONE) {
    Throw(global, NewError(global, "Invalid digest: " + algo));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsNumber(ctx));
}

EncodedJSValue js_VerifyUpdate(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_verify_ctx ctx = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> data;
  if (!KeyBytesArg(global, frame->argument(1), &data, "data")) return JSValue::encode(jsUndefined());
  if (ck_verify_update(ctx, data.data(), data.size()) != 0) {
    Throw(global, NewError(global, "verify update failed"));
    return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(JSC::jsBoolean(true));
}

// VerifyVerifyFinal(ctx, signature) -> boolean
EncodedJSValue js_VerifyVerifyFinal(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_verify_ctx ctx = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> sig;
  if (!KeyBytesArg(global, frame->argument(1), &sig, "signature")) return JSValue::encode(jsUndefined());
  int32_t rc = ck_verify_final(ctx, sig.data(), sig.size());
  if (rc < 0) { Throw(global, NewError(global, "verify final failed")); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(JSC::jsBoolean(rc == 1));
}

EncodedJSValue js_VerifyFree(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_verify_free(KeyIdArg(global, frame->argument(0)));
  return JSValue::encode(jsUndefined());
}

}  // namespace

// ---------------------------------------------------------------------------
// DH / ECDH key import & regeneration.
// ---------------------------------------------------------------------------
EncodedJSValue js_dhSetPublicKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> pub;
  if (!KeyBytesArg(global, frame->argument(1), &pub, "publicKey")) return JSValue::encode(jsUndefined());
  if (ck_dh_set_public(id, pub.data(), pub.size()) != 0) {
    Throw(global, NewError(global, "setPublicKey")); return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_dhSetPrivateKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> priv;
  if (!KeyBytesArg(global, frame->argument(1), &priv, "privateKey")) return JSValue::encode(jsUndefined());
  if (ck_dh_set_private(id, priv.data(), priv.size()) != 0) {
    Throw(global, NewError(global, "setPrivateKey")); return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_dhGetPrivateKey(JSGlobalObject* g, JSC::CallFrame* f) {
  return DhGetBytes(g, f, ck_dh_get_private, "DH object destroyed");
}
EncodedJSValue js_ecdhGenerateKeys(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  if (ck_ecdh_generate_keys(id) != 0) {
    Throw(global, NewError(global, "generateKeys")); return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_ecdhSetPublicKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> pub;
  if (!KeyBytesArg(global, frame->argument(1), &pub, "publicKey")) return JSValue::encode(jsUndefined());
  if (ck_ecdh_set_public(id, pub.data(), pub.size()) != 0) {
    Throw(global, NewError(global, "setPublicKey")); return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
}
EncodedJSValue js_ecdhSetPrivateKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_dh_id id = KeyIdArg(global, frame->argument(0));
  std::vector<uint8_t> priv;
  if (!KeyBytesArg(global, frame->argument(1), &priv, "privateKey")) return JSValue::encode(jsUndefined());
  if (ck_ecdh_set_private(id, priv.data(), priv.size()) != 0) {
    Throw(global, NewError(global, "setPrivateKey")); return JSValue::encode(jsUndefined());
  }
  return JSValue::encode(jsUndefined());
}

// keyPublicExponent(id) -> number (RSA only); undefined for non-RSA.
EncodedJSValue js_keyEqual(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id a = KeyIdArg(global, frame->argument(0));
  ck_key_id b = KeyIdArg(global, frame->argument(1));
  int32_t rc = ck_key_equal(a, b);
  if (rc < 0) { Throw(global, NewError(global, "Invalid key object")); return JSValue::encode(jsUndefined()); }
  return JSValue::encode(JSC::jsBoolean(rc == 1));
}

EncodedJSValue js_keyPublicExponent(JSGlobalObject* global, JSC::CallFrame* frame) {
  ck_key_id id = KeyIdArg(global, frame->argument(0));
  int32_t e = ck_key_public_exponent(id);
  if (e < 0) return JSValue::encode(jsUndefined());
  return JSValue::encode(JSC::jsNumber(e));
}

// generateKeyPairSync for async callback: same shape as sync.
// ---------------------------------------------------------------------------
// Registration (external linkage: declared in binding_crypto_key.hpp).
// ---------------------------------------------------------------------------
void RegisterCryptoKeyFunctions(JSGlobalObject* global, JSObject* binding) {
  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(global->vm(), global, 0, WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };
  add("createSecretKey", js_createSecretKey);
  add("createPrivateKey", js_createPrivateKey);
  add("createPublicKey", js_createPublicKey);
  add("keyDerivePublic", js_keyDerivePublic);
  add("keyInfo", js_keyInfo);
  add("keyExport", js_keyExport);
  add("keyExportJwk", js_keyExportJwk);
  add("keyExportRaw", js_keyExportRaw);
  add("getSecretKey", js_getSecretKey);
  add("sign", js_sign);
  add("verify", js_verify);
  add("publicEncrypt", js_publicEncrypt);
  add("privateDecrypt", js_privateDecrypt);
  add("privateEncrypt", js_privateEncrypt);
  add("publicDecrypt", js_publicDecrypt);
  add("generateKeyPairSync", js_generateKeyPairSync);
  add("createDiffieHellman", js_createDiffieHellman);
  add("dhGetPrime", js_dhGetPrime);
  add("dhGetGenerator", js_dhGetGenerator);
  add("dhGenerateKeys", js_dhGenerateKeys);
  add("dhGetPublicKey", js_dhGetPublicKey);
  add("dhComputeSecret", js_dhComputeSecret);
  add("createECDH", js_createECDH);
  add("ecdhGetPublicKey", js_ecdhGetPublicKey);
  add("ecdhGetPrivateKey", js_ecdhGetPrivateKey);
  add("ecdhGetPublicKeyFormat", js_ecdhGetPublicKeyFormat);
  add("dhExportPublic", js_dhExportPublic);
  add("ecdhComputeSecret", js_ecdhComputeSecret);
  add("hkdfSync", js_hkdfSync);
  add("dhSetPublicKey", js_dhSetPublicKey);
  add("dhSetPrivateKey", js_dhSetPrivateKey);
  add("dhGetPrivateKey", js_dhGetPrivateKey);
  add("ecdhGenerateKeys", js_ecdhGenerateKeys);
  add("ecdhSetPublicKey", js_ecdhSetPublicKey);
  add("ecdhSetPrivateKey", js_ecdhSetPrivateKey);
  add("keyEqual", js_keyEqual);
  add("keyPublicExponent", js_keyPublicExponent);
  add("getCipherInfo", js_getCipherInfo);
  add("parsePKCS12", js_parsePKCS12);
  add("SignCreate", js_SignCreate);
  add("SignUpdate", js_SignUpdate);
  add("SignSignFinal", js_SignSignFinal);
  add("SignFree", js_SignFree);
  add("VerifyCreate", js_VerifyCreate);
  add("VerifyUpdate", js_VerifyUpdate);
  add("VerifyVerifyFinal", js_VerifyVerifyFinal);
  add("VerifyFree", js_VerifyFree);
}

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
