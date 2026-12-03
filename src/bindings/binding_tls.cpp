// Cork — internalBinding("tls") backed by OpenSSL memory BIOs, via the pure-C
// OpenSSL API surface in binding_tls_capi.c (GCC 14.3 ICEs on OpenSSL headers
// in C++ under -mx32).
// x32 ABI: int32_t/int64_t/size_t/uint64_t only; no raw `long`.
#include "bindings/binding_common.hpp"
#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

#include "binding_tls_capi.h"

#if defined(CORK_HAS_JSC)

#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/ArrayBuffer.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSFunction.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/StrongInlines.h>
#include <JavaScriptCore/VM.h>
#include <JavaScriptCore/JSCast.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/ObjectConstructor.h>

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <unordered_map>

namespace cork {
namespace bindings {

namespace {

using JSC::JSGlobalObject;
using JSC::JSObject;
using JSC::JSValue;
using JSC::EncodedJSValue;
using JSC::jsBoolean;
using JSC::jsNull;
using JSC::jsNumber;
using JSC::jsUndefined;

// ---------------------------------------------------------------------------
// JS callback registry: C function pointers registered per-SSL_CTX, each
// holding a Strong reference to a JS function invoked synchronously from
// OpenSSL callbacks during handshake I/O (same JS thread).
// ---------------------------------------------------------------------------

struct JsCallback {
  JSC::Strong<JSC::JSObject> fn;
  JSC::Strong<JSC::JSGlobalObject> global;
};

#if defined(CORK_ENABLE_RUST)
extern "C" void DropTlsJsCallback(void* p) {
  delete static_cast<JsCallback*>(p);
}
#else
thread_local std::unordered_map<int32_t, std::unique_ptr<JsCallback>> g_js_cb;
thread_local int32_t g_next_cb_id = 1;
#endif

JsCallback* RegisterCallback(JSGlobalObject* global, JSValue value) {
  if (!value.isObject()) return nullptr;
  auto cb = std::make_unique<JsCallback>();
  JSObject* fn_obj = dynamicDowncast<JSObject>(value);
  if (!fn_obj) return nullptr;
  cb->fn = JSC::Strong<JSC::JSObject>(global->vm(), fn_obj);
  cb->global = JSC::Strong<JSC::JSGlobalObject>(global->vm(), global);
#if defined(CORK_ENABLE_RUST)
  JsCallback* raw = cb.release();
  (void)cork_rust_handle_reg_insert(CORK_RUST_HANDLE_TLS_CALLBACK, raw, DropTlsJsCallback);
  return raw;
#else
  int32_t id = g_next_cb_id++;
  g_js_cb.emplace(id, std::move(cb));
  return g_js_cb[id].get();
#endif
}

void UnregisterCallback(int32_t id) {
#if defined(CORK_ENABLE_RUST)
  cork_rust_handle_reg_destroy(CORK_RUST_HANDLE_TLS_CALLBACK, id);
#else
  g_js_cb.erase(id);
#endif
}

JSValue CallJs(JSGlobalObject* global, JsCallback* cb,
               const std::vector<JSValue>& args) {
  if (!cb || !cb->fn) return jsUndefined();
  JSC::CallData call_data = JSC::getCallData(cb->fn.get());
  if (call_data.type == JSC::CallData::Type::None) return jsUndefined();
  JSC::MarkedArgumentBuffer argv;
  for (JSValue v : args) argv.append(v);
  return JSC::call(global, cb->fn.get(), call_data, jsUndefined(),
                   JSC::ArgList(argv));
}

// --- C trampolines invoked from OpenSSL (same thread as JS) ----------------

int SniTrampoline(int32_t ssl_id, const char* servername, void* user) {
  auto* cb = static_cast<JsCallback*>(user);
  JSGlobalObject* global = cb->global.get();
  if (!global) return 0;
  JSValue result = CallJs(global, static_cast<JsCallback*>(user),
                          {jsNumber(ssl_id), NewString(global->vm(), servername)});
  // JS glue returns the ctx id (number) to switch this session to, or 0.
  if (result.isNumber()) {
    int32_t ctx_id = static_cast<int32_t>(result.toNumber(global));
    if (ctx_id > 0) cork_tls_session_set_ctx(ssl_id, ctx_id);
    return ctx_id;
  }
  return 0;
}

int AlpnSelectTrampoline(int32_t ctx_id, const uint8_t* wire, size_t wire_len,
                         char* out, size_t out_cap, void* user) {
  auto* cb = static_cast<JsCallback*>(user);
  JSGlobalObject* global = cb->global.get();
  if (!global) return 0;
  JSValue wire_arr = NewUint8ArrayFrom(global, wire, wire_len);
  JSValue result = CallJs(global, static_cast<JsCallback*>(user),
                          {jsNumber(ctx_id), wire_arr});
  // JS returns the selected protocol name (string) or undefined/null.
  if (!result.isString()) return 0;
  std::string name = ToUtf8(global, result);
  // Locate the length-prefixed entry in the wire and copy it out.
#if defined(CORK_ENABLE_RUST)
  if (name.size() <= 255 && 1 + name.size() <= out_cap &&
      cork_rust_tls_alpn_wire_match(
          wire, wire_len,
          reinterpret_cast<const uint8_t*>(name.data()), name.size()) != 0) {
    out[0] = static_cast<char>(name.size());
    memcpy(out + 1, name.data(), name.size());
    return 1 + static_cast<int>(name.size());
  }
  return 0;
#else
  size_t offset = 0;
  while (offset < wire_len) {
    uint8_t len = wire[offset];
    if (offset + 1 + len > wire_len) break;
    if (len == name.size() &&
        memcmp(name.data(), wire + offset + 1, len) == 0) {
      if (1 + len > out_cap) return 0;
      out[0] = static_cast<char>(len);
      memcpy(out + 1, name.data(), len);
      return 1 + static_cast<int>(len);
    }
    offset += 1 + len;
  }
  return 0;
#endif
}

void SessionTrampoline(int32_t ctx_id, const uint8_t* session_id, size_t id_len,
                       const uint8_t* session_pem, size_t pem_len, void* user) {
  auto* cb = static_cast<JsCallback*>(user);
  JSGlobalObject* global = cb->global.get();
  if (!global) return;
  CallJs(global, static_cast<JsCallback*>(user),
         {jsNumber(ctx_id), NewUint8ArrayFrom(global, session_id, id_len),
          NewUint8ArrayFrom(global, session_pem, pem_len)});
}

void KeylogTrampoline(int32_t ssl_id, const char* line, void* user) {
  auto* cb = static_cast<JsCallback*>(user);
  JSGlobalObject* global = cb->global.get();
  if (!global) return;
  CallJs(global, static_cast<JsCallback*>(user),
         {jsNumber(ssl_id), NewString(global->vm(), line)});
}

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

// Reads a string/Buffer/Uint8Array into a std::string. Returns false for
// unsupported types (matching Node's validateKeyOrCertOption).
bool ReadPemArg(JSGlobalObject* global, JSValue value, std::string* out) {
  if (value.isString()) {
    *out = ToUtf8(global, value);
    return true;
  }
  uint8_t* ptr = nullptr;
  size_t len = 0;
  if (GetBackingStore(value, &ptr, &len)) {
    out->assign(reinterpret_cast<const char*>(ptr), len);
    return true;
  }
  return false;
}

int32_t ArgInt(JSGlobalObject* global, JSC::CallFrame* frame, int index) {
  return static_cast<int32_t>(frame->argument(index).toNumber(global));
}

// Parses a JSON document produced by the C layer (cert/cipher JSON) by
// invoking the JS global JSON.parse. Returns undefined on syntax errors.
JSValue ParseJSON(JSGlobalObject* global, const char* json) {
  JSC::VM& vm = global->vm();
  JSValue json_obj = global->get(
      global, JSC::Identifier::fromString(vm, "JSON"_s));
  JSObject* json_ns = dynamicDowncast<JSObject>(json_obj);
  if (!json_ns) return jsUndefined();
  JSValue parse_fn = json_ns->get(
      global, JSC::Identifier::fromString(vm, "parse"_s));
  JSC::CallData call_data = JSC::getCallData(parse_fn);
  if (call_data.type == JSC::CallData::Type::None) return jsUndefined();
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::MarkedArgumentBuffer argv;
  argv.append(NewString(vm, json));
  JSValue result =
      JSC::call(global, parse_fn, call_data, jsUndefined(), JSC::ArgList(argv));
  if (scope.exception()) {
    scope.tryClearException();
    return jsUndefined();
  }
  return result;
}

// ---------------------------------------------------------------------------
// SecureContext (SSL_CTX) functions
// ---------------------------------------------------------------------------

EncodedJSValue js_createContext(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t is_server = ArgInt(global, frame, 0);
  int32_t id = cork_tls_ctx_new(is_server);
  if (id <= 0) {
    Throw(global, NewError(global, "tls: SSL_CTX_new failed"));
    return JSValue::encode(jsNumber(-1));
  }
  return JSValue::encode(jsNumber(id));
}

EncodedJSValue js_destroyContext(JSGlobalObject* global, JSC::CallFrame* frame) {
  cork_tls_ctx_free(ArgInt(global, frame, 0));
  return JSValue::encode(jsUndefined());
}

#define PEM_SETTER(name, call)                                                 \
  EncodedJSValue name(JSGlobalObject* global, JSC::CallFrame* frame) {          \
    int32_t id = ArgInt(global, frame, 0);                                      \
    std::string data;                                                           \
    if (!ReadPemArg(global, frame->argument(1), &data)) {                       \
      Throw(global, NewError(global, "expecting a string, Buffer, or typed "    \
                                     "array"));                                 \
      return JSValue::encode(jsNumber(0));                                      \
    }                                                                           \
    int32_t ok = call;                                                          \
    return JSValue::encode(jsNumber(ok));                                       \
  }

PEM_SETTER(js_addCACert, cork_tls_ctx_add_ca(id, (const uint8_t*)data.data(),
                                              data.size()))
PEM_SETTER(js_setCert, cork_tls_ctx_set_cert(id, (const uint8_t*)data.data(),
                                             data.size()))
PEM_SETTER(js_setDHParam,
           cork_tls_ctx_set_dhparam(id, (const uint8_t*)data.data(), data.size()))

#define STR_SETTER(name, call)                                                 \
  EncodedJSValue name(JSGlobalObject* global, JSC::CallFrame* frame) {          \
    int32_t id = ArgInt(global, frame, 0);                                      \
    std::string s = ToUtf8(global, frame->argument(1));                        \
    int32_t ok = call;                                                          \
    return JSValue::encode(jsNumber(ok));                                       \
  }

STR_SETTER(js_setCipherList, cork_tls_ctx_set_cipher_list(id, s.c_str()))
STR_SETTER(js_setCipherSuites, cork_tls_ctx_set_ciphersuites(id, s.c_str()))
STR_SETTER(js_setSigalgs, cork_tls_ctx_set_sigalgs(id, s.c_str()))
STR_SETTER(js_setEcdhCurve, cork_tls_ctx_set_ecdh_curve(id, s.c_str()))
STR_SETTER(js_setSessionIdContext,
           cork_tls_ctx_set_session_id_context(id, s.c_str()))

EncodedJSValue js_setKey(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  std::string data;
  if (!ReadPemArg(global, frame->argument(1), &data)) {
    Throw(global, NewError(global, "tls: key must be a string, Buffer, or "
                                   "typed array"));
    return JSValue::encode(jsNumber(0));
  }
  std::string pass;
  JSValue pass_arg = frame->argument(2);
  if (pass_arg.isString()) pass = ToUtf8(global, pass_arg);
  int32_t ok = cork_tls_ctx_set_key(id, (const uint8_t*)data.data(),
                                    data.size(), pass.empty() ? nullptr : pass.c_str());
  return JSValue::encode(jsNumber(ok));
}

EncodedJSValue js_addRootCerts(JSGlobalObject* global, JSC::CallFrame* frame) {
  cork_tls_ctx_add_root_certs(ArgInt(global, frame, 0));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_setMinProto(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  int32_t ok = cork_tls_ctx_set_min_proto(id, ArgInt(global, frame, 1));
  return JSValue::encode(jsNumber(ok));
}

EncodedJSValue js_setMaxProto(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  int32_t ok = cork_tls_ctx_set_max_proto(id, ArgInt(global, frame, 1));
  return JSValue::encode(jsNumber(ok));
}

EncodedJSValue js_getMinProto(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(jsNumber(cork_tls_ctx_get_min_proto(
      ArgInt(global, frame, 0))));
}

EncodedJSValue js_getMaxProto(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(jsNumber(cork_tls_ctx_get_max_proto(
      ArgInt(global, frame, 0))));
}

EncodedJSValue js_setTicketKeys(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t* ptr = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(1), &ptr, &len)) {
    Throw(global, NewError(global, "tls: ticketKeys must be a Buffer"));
    return JSValue::encode(jsNumber(0));
  }
  return JSValue::encode(jsNumber(cork_tls_ctx_set_ticket_keys(id, ptr, len)));
}

EncodedJSValue js_getTicketKeys(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t buf[48];
  int32_t n = cork_tls_ctx_get_ticket_keys(id, buf, sizeof(buf));
  if (n <= 0) return JSValue::encode(jsNull());
  return JSValue::encode(NewUint8ArrayFrom(global, buf, n));
}

EncodedJSValue js_setSessionTimeout(JSGlobalObject* global,
                                    JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  return JSValue::encode(jsNumber(
      cork_tls_ctx_set_session_timeout(id, ArgInt(global, frame, 1))));
}

EncodedJSValue js_setOptions(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  double v = frame->argument(1).toNumber(global);
  cork_tls_ctx_set_options(id, static_cast<uint64_t>(v));
  return JSValue::encode(jsNumber(1));
}

EncodedJSValue js_ctxSetVerify(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  cork_tls_ctx_set_verify(id, frame->argument(1).toBoolean(global),
                          frame->argument(2).toBoolean(global));
  return JSValue::encode(jsNumber(1));
}

#define CTX_CB_SETTER(name, api, trampoline)                                   \
  EncodedJSValue name(JSGlobalObject* global, JSC::CallFrame* frame) {          \
    int32_t id = ArgInt(global, frame, 0);                                      \
    auto* cb = RegisterCallback(global, frame->argument(1));                   \
    if (!cb) {                                                                 \
      Throw(global, NewError(global, "callback must be a function"));          \
      return JSValue::encode(jsNumber(0));                                      \
    }                                                                          \
    api(id, trampoline, cb);                                                   \
    return JSValue::encode(jsNumber(1));                                        \
  }

CTX_CB_SETTER(js_setSniCallback, cork_tls_ctx_set_sni_cb, SniTrampoline)
CTX_CB_SETTER(js_setAlpnSelect, cork_tls_ctx_set_alpn_select_cb,
              AlpnSelectTrampoline)
CTX_CB_SETTER(js_setNewSessionCallback, cork_tls_ctx_set_new_session_cb,
              SessionTrampoline)
CTX_CB_SETTER(js_setRemoveSessionCallback, cork_tls_ctx_set_remove_session_cb,
              SessionTrampoline)
CTX_CB_SETTER(js_setKeylogCallback, cork_tls_ctx_set_keylog_cb,
              KeylogTrampoline)

EncodedJSValue js_enableSessionCallbacks(JSGlobalObject* global,
                                         JSC::CallFrame* frame) {
  cork_tls_ctx_enable_session_callbacks(ArgInt(global, frame, 0));
  return JSValue::encode(jsNumber(1));
}

// ---------------------------------------------------------------------------
// Session (SSL) functions
// ---------------------------------------------------------------------------

EncodedJSValue js_createSession(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t ctx_id = ArgInt(global, frame, 0);
  int32_t is_server = ArgInt(global, frame, 1);
  int32_t id = cork_tls_session_new(ctx_id, is_server);
  if (id <= 0) {
    Throw(global, NewError(global, "tls: SSL_new failed"));
    return JSValue::encode(jsNumber(-1));
  }
  return JSValue::encode(jsNumber(id));
}

EncodedJSValue js_destroySession(JSGlobalObject* global, JSC::CallFrame* frame) {
  cork_tls_session_free(ArgInt(global, frame, 0));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_setContext(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t ok = cork_tls_session_set_ctx(ArgInt(global, frame, 0),
                                        ArgInt(global, frame, 1));
  return JSValue::encode(jsNumber(ok));
}

EncodedJSValue js_setServername(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string name = ToUtf8(global, frame->argument(1));
  int32_t ok = cork_tls_session_set_servername(ArgInt(global, frame, 0),
                                               name.c_str());
  return JSValue::encode(jsNumber(ok));
}

EncodedJSValue js_getServername(JSGlobalObject* global, JSC::CallFrame* frame) {
  const char* name = cork_tls_session_get_servername(ArgInt(global, frame, 0));
  return JSValue::encode(NewString(global->vm(), name));
}

EncodedJSValue js_feedEncrypted(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t* ptr = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(1), &ptr, &len)) {
    Throw(global, NewError(global, "tls: feedEncrypted expects Buffer"));
    return JSValue::encode(jsNumber(-1));
  }
  return JSValue::encode(jsNumber(cork_tls_session_feed(id, ptr, len)));
}

EncodedJSValue js_drainOutgoing(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  int pending = cork_tls_session_pending(id);
  if (pending <= 0) return JSValue::encode(jsNull());
  std::vector<uint8_t> out(static_cast<size_t>(pending));
  int32_t n = cork_tls_session_drain(id, out.data(), out.size());
  if (n <= 0) return JSValue::encode(jsNull());
  return JSValue::encode(NewUint8ArrayFrom(global, out.data(),
                                           static_cast<size_t>(n)));
}

EncodedJSValue js_handshake(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  char err[256] = {0};
  int rc = cork_tls_session_handshake(id, err, sizeof(err));
  JSObject* res = JSC::constructEmptyObject(global, global->objectPrototype());
  SetProperty(global, res, "done", jsBoolean(rc == 0));
  SetProperty(global, res, "wantRead", jsBoolean(rc == 1));
  SetProperty(global, res, "wantWrite", jsBoolean(rc == 2));
  SetProperty(global, res, "error",
              rc == 3 ? NewString(global->vm(), err) : jsNull());
  return JSValue::encode(res);
}

EncodedJSValue js_readDecrypted(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  std::vector<uint8_t> out(32768);
  int32_t eof = 0, want_read = 0;
  char err[256] = {0};
  int32_t n = cork_tls_session_read(id, out.data(), out.size(), &eof,
                                    &want_read, err, sizeof(err));
  if (n < 0) {
    // Buffer too small (shouldn't happen with 32k): treat as data available.
    n = 0;
  }
  JSObject* res = JSC::constructEmptyObject(global, global->objectPrototype());
  SetProperty(global, res, "data",
              n > 0 ? NewUint8ArrayFrom(global, out.data(),
                                        static_cast<size_t>(n))
                    : jsNull());
  SetProperty(global, res, "eof", jsBoolean(eof != 0));
  SetProperty(global, res, "wantRead", jsBoolean(want_read != 0));
  SetProperty(global, res, "error",
              err[0] ? NewString(global->vm(), err) : jsNull());
  return JSValue::encode(res);
}

EncodedJSValue js_writePlaintext(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  std::string str;
  const uint8_t* ptr = nullptr;
  size_t len = 0;
  JSValue arg = frame->argument(1);
  if (arg.isString()) {
    str = ToUtf8(global, arg);
    ptr = reinterpret_cast<const uint8_t*>(str.data());
    len = str.size();
  } else if (!GetBackingStore(arg, const_cast<uint8_t**>(&ptr), &len)) {
    Throw(global, NewError(global, "tls: writePlaintext expects string, "
                                   "Buffer, or Uint8Array"));
    return JSValue::encode(jsUndefined());
  }
  int32_t written = cork_tls_session_write(id, ptr, len);
  JSObject* res = JSC::constructEmptyObject(global, global->objectPrototype());
  SetProperty(global, res, "written", jsNumber(written));
  return JSValue::encode(res);
}

EncodedJSValue js_shutdown(JSGlobalObject* global, JSC::CallFrame* frame) {
  cork_tls_session_shutdown(ArgInt(global, frame, 0));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_setVerifyMode(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  cork_tls_session_set_verify(id, frame->argument(1).toBoolean(global),
                              frame->argument(2).toBoolean(global));
  return JSValue::encode(jsNumber(1));
}

EncodedJSValue js_renegotiate(JSGlobalObject* global, JSC::CallFrame* frame) {
  return JSValue::encode(
      jsBoolean(cork_tls_session_renegotiate(ArgInt(global, frame, 0)) == 1));
}

EncodedJSValue js_getProtocol(JSGlobalObject* global, JSC::CallFrame* frame) {
  const char* p = cork_tls_session_get_protocol(ArgInt(global, frame, 0));
  if (!p || !*p) return JSValue::encode(jsNull());
  return JSValue::encode(NewString(global->vm(), p));
}

EncodedJSValue js_getCipher(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  char buf[512];
  if (!cork_tls_session_get_cipher_json(id, buf, sizeof(buf)))
    return JSValue::encode(jsNull());
  return JSValue::encode(ParseJSON(global, buf));
}

EncodedJSValue js_getPeerCertificate(JSGlobalObject* global,
                                     JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  bool detailed = frame->argument(1).toBoolean(global);
  // Cert JSON grows with chain depth + extensions; 1 MiB is generous.
  static const size_t kBufCap = 1024 * 1024;
  char* buf = (char*)malloc(kBufCap);
  if (!buf) return JSValue::encode(jsNull());
  char* chain_json = nullptr;
  if (!cork_tls_session_peer_cert_json(id, buf, kBufCap, &chain_json)) {
    free(buf);
    return JSValue::encode(jsNull());
  }
  JSValue cert = ParseJSON(global, buf);
  free(buf);
  if (detailed && chain_json) {
    JSValue chain = ParseJSON(global, chain_json);
    if (auto* obj = dynamicDowncast<JSObject>(cert)) {
      // Build the issuerCertificate chain from the peer chain (leaf-first:
      // each cert's issuerCertificate is the next element).
      if (auto* arr = dynamicDowncast<JSC::JSArray>(chain)) {
        unsigned len = arr->length();
        for (unsigned i = 0; i + 1 < len; i++) {
          if (auto* eo = dynamicDowncast<JSObject>(arr->getIndex(global, i)))
            SetProperty(global, eo, "issuerCertificate",
                        arr->getIndex(global, i + 1));
        }
        if (len > 0)
          SetProperty(global, obj, "issuerCertificate",
                      arr->getIndex(global, 0));
      }
    }
    free(chain_json);
  } else {
    if (auto* obj = dynamicDowncast<JSObject>(cert)) {
      obj->deleteProperty(global,
                          JSC::Identifier::fromString(global->vm(),
                                                      "issuerCertificate"));
    }
  }
  return JSValue::encode(cert);
}

EncodedJSValue js_getCertificate(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  static const size_t kBufCap = 1024 * 1024;
  char* buf = (char*)malloc(kBufCap);
  if (!buf) return JSValue::encode(jsNull());
  int ok = cork_tls_session_local_cert_json(id, buf, kBufCap);
  JSValue v = ok ? ParseJSON(global, buf) : jsNull();
  free(buf);
  return JSValue::encode(v);
}

EncodedJSValue js_verifyError(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  char code[64] = {0};
  if (!cork_tls_session_verify_error(id, code, sizeof(code)))
    return JSValue::encode(jsNull());
  return JSValue::encode(NewString(global->vm(), code));
}

EncodedJSValue js_hasPeerCertificate(JSGlobalObject* global,
                                     JSC::CallFrame* frame) {
  return JSValue::encode(jsBoolean(
      cork_tls_session_has_peer_certificate(ArgInt(global, frame, 0)) == 1));
}

EncodedJSValue js_isSessionReused(JSGlobalObject* global,
                                  JSC::CallFrame* frame) {
  return JSValue::encode(jsBoolean(
      cork_tls_session_is_reused(ArgInt(global, frame, 0)) == 1));
}

EncodedJSValue js_getALPNNegotiatedProtocol(JSGlobalObject* global,
                                            JSC::CallFrame* frame) {
  const char* a = cork_tls_session_get_alpn(ArgInt(global, frame, 0));
  if (!a || !*a) return JSValue::encode(jsNull());
  return JSValue::encode(NewString(global->vm(), a));
}

EncodedJSValue js_setSession(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t* ptr = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(1), &ptr, &len))
    return JSValue::encode(jsNumber(0));
  return JSValue::encode(
      jsNumber(cork_tls_session_set_session(id, ptr, len) == 1));
}

EncodedJSValue js_getSession(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t buf[8192];
  int32_t n = cork_tls_session_get_session(id, buf, sizeof(buf));
  if (n <= 0) return JSValue::encode(jsNull());
  return JSValue::encode(NewUint8ArrayFrom(global, buf, static_cast<size_t>(n)));
}

EncodedJSValue js_getTicket(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t buf[8192];
  int32_t n = cork_tls_session_get_ticket(id, buf, sizeof(buf));
  if (n <= 0) return JSValue::encode(jsNull());
  return JSValue::encode(NewUint8ArrayFrom(global, buf, static_cast<size_t>(n)));
}

EncodedJSValue js_getFinished(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t buf[128];
  int32_t n = cork_tls_session_get_finished(id, 0, buf, sizeof(buf));
  if (n <= 0) return JSValue::encode(jsNull());
  return JSValue::encode(NewUint8ArrayFrom(global, buf, static_cast<size_t>(n)));
}

EncodedJSValue js_getPeerFinished(JSGlobalObject* global,
                                  JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t buf[128];
  int32_t n = cork_tls_session_get_finished(id, 1, buf, sizeof(buf));
  if (n <= 0) return JSValue::encode(jsNull());
  return JSValue::encode(NewUint8ArrayFrom(global, buf, static_cast<size_t>(n)));
}

EncodedJSValue js_getSharedSigalgs(JSGlobalObject* global,
                                   JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  char buf[2048];
  if (!cork_tls_session_get_shared_sigalgs(id, buf, sizeof(buf)))
    return JSValue::encode(jsNull());
  return JSValue::encode(ParseJSON(global, buf));
}

EncodedJSValue js_getEphemeralKeyInfo(JSGlobalObject* global,
                                      JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  char buf[256];
  if (!cork_tls_session_get_ephemeral_key_info(id, buf, sizeof(buf)))
    return JSValue::encode(jsNull());
  JSValue info = ParseJSON(global, buf);
  // Node returns undefined when there's no ephemeral key ({}).
  if (auto* obj = dynamicDowncast<JSObject>(info)) {
    JSValue type = obj->get(global,
                            JSC::Identifier::fromString(global->vm(), "type"));
    if (type.isUndefined()) return JSValue::encode(jsNull());
  }
  return JSValue::encode(info);
}

EncodedJSValue js_setMaxSendFragment(JSGlobalObject* global,
                                     JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  int32_t size = ArgInt(global, frame, 1);
  return JSValue::encode(
      jsBoolean(cork_tls_session_set_max_send_fragment(id, size) == 1));
}

EncodedJSValue js_exportKeyingMaterial(JSGlobalObject* global,
                                       JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  int32_t len = ArgInt(global, frame, 1);
  std::string label = ToUtf8(global, frame->argument(2));
  uint8_t* ctx_ptr = nullptr;
  size_t ctx_len = 0;
  std::string ctx_str;
  JSValue ctx_arg = frame->argument(3);
  if (GetBackingStore(ctx_arg, &ctx_ptr, &ctx_len)) {
    // ok
  } else if (ctx_arg.isString()) {
    ctx_str = ToUtf8(global, ctx_arg);
    ctx_ptr = reinterpret_cast<uint8_t*>(ctx_str.data());
    ctx_len = ctx_str.size();
  }
  if (len <= 0 || len > 4096) return JSValue::encode(jsNull());
  std::vector<uint8_t> out(static_cast<size_t>(len));
  int32_t n = cork_tls_session_export_keying_material(
      id, static_cast<uint32_t>(len), label.c_str(), ctx_ptr, ctx_len,
      out.data(), out.size());
  if (n <= 0) return JSValue::encode(jsNull());
  return JSValue::encode(NewUint8ArrayFrom(global, out.data(), out.size()));
}

EncodedJSValue js_setClientAlpn(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = ArgInt(global, frame, 0);
  uint8_t* ptr = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(1), &ptr, &len))
    return JSValue::encode(jsNumber(0));
  return JSValue::encode(
      jsNumber(cork_tls_session_set_client_alpn(id, ptr, len) == 1));
}

// tls.getCiphers() — list all cipher names OpenSSL supports.
EncodedJSValue js_getCiphers(JSGlobalObject* global, JSC::CallFrame* frame) {
  (void)frame;
  std::string out(65536, '\0');
  int32_t n = cork_tls_list_ciphers(out.data(), out.size());
  JSC::VM& vm = global->vm();
  auto* arr = JSC::constructEmptyArray(global, nullptr, 0);
  if (n <= 0) return JSValue::encode(arr);
  out.resize(static_cast<size_t>(n));
  uint32_t index = 0;
  size_t pos = 0;
  while (pos < out.size()) {
    size_t comma = out.find(',', pos);
    if (comma == std::string::npos) comma = out.size();
    arr->putDirectIndex(global, index++, NewString(vm, out.substr(pos, comma - pos)));
    pos = comma + 1;
  }
  return JSValue::encode(arr);
}

// ---------------------------------------------------------------------------

EncodedJSValue ProvideTls(JSGlobalObject* global, const std::string& name) {
  (void)name;
  JSC::VM& vm = global->vm();
  JSObject* binding = JSC::constructEmptyObject(global, global->objectPrototype());
  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSC::JSFunction::create(vm, global, 0,
                                        WTF::String::fromUTF8(prop), fn,
                                        JSC::ImplementationVisibility::Public));
  };
  add("createContext", js_createContext);
  add("destroyContext", js_destroyContext);
  add("addCACert", js_addCACert);
  add("addRootCerts", js_addRootCerts);
  add("setCert", js_setCert);
  add("setKey", js_setKey);
  add("setDHParam", js_setDHParam);
  add("setCipherList", js_setCipherList);
  add("setCipherSuites", js_setCipherSuites);
  add("setSigalgs", js_setSigalgs);
  add("setEcdhCurve", js_setEcdhCurve);
  add("setSessionIdContext", js_setSessionIdContext);
  add("setTicketKeys", js_setTicketKeys);
  add("getTicketKeys", js_getTicketKeys);
  add("setSessionTimeout", js_setSessionTimeout);
  add("setOptions", js_setOptions);
  add("ctxSetVerify", js_ctxSetVerify);
  add("setMinProto", js_setMinProto);
  add("setMaxProto", js_setMaxProto);
  add("getMinProto", js_getMinProto);
  add("getMaxProto", js_getMaxProto);
  add("setSniCallback", js_setSniCallback);
  add("setAlpnSelect", js_setAlpnSelect);
  add("setNewSessionCallback", js_setNewSessionCallback);
  add("setRemoveSessionCallback", js_setRemoveSessionCallback);
  add("setKeylogCallback", js_setKeylogCallback);
  add("enableSessionCallbacks", js_enableSessionCallbacks);

  add("createSession", js_createSession);
  add("destroySession", js_destroySession);
  add("setContext", js_setContext);
  add("setServername", js_setServername);
  add("getServername", js_getServername);
  add("feedEncrypted", js_feedEncrypted);
  add("drainOutgoing", js_drainOutgoing);
  add("handshake", js_handshake);
  add("readDecrypted", js_readDecrypted);
  add("writePlaintext", js_writePlaintext);
  add("shutdown", js_shutdown);
  add("setVerifyMode", js_setVerifyMode);
  add("renegotiate", js_renegotiate);
  add("getProtocol", js_getProtocol);
  add("getCipher", js_getCipher);
  add("getPeerCertificate", js_getPeerCertificate);
  add("getCertificate", js_getCertificate);
  add("verifyError", js_verifyError);
  add("hasPeerCertificate", js_hasPeerCertificate);
  add("isSessionReused", js_isSessionReused);
  add("getALPNNegotiatedProtocol", js_getALPNNegotiatedProtocol);
  add("setSession", js_setSession);
  add("getSession", js_getSession);
  add("getTicket", js_getTicket);
  add("getFinished", js_getFinished);
  add("getPeerFinished", js_getPeerFinished);
  add("getSharedSigalgs", js_getSharedSigalgs);
  add("getEphemeralKeyInfo", js_getEphemeralKeyInfo);
  add("setMaxSendFragment", js_setMaxSendFragment);
  add("exportKeyingMaterial", js_exportKeyingMaterial);
  add("setClientAlpn", js_setClientAlpn);
  add("getCiphers", js_getCiphers);
  return JSValue::encode(binding);
}

}  // namespace

const BindingRegistrar kTlsRegistrar("tls", ProvideTls);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
