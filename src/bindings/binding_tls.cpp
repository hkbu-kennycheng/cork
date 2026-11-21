// Cork — internalBinding("tls") backed by OpenSSL memory BIOs (BIO_s_mem).
// x32 ABI: int32_t/int64_t/size_t only; no raw `long`.
#include <openssl/bio.h>
#include <openssl/err.h>
#include <openssl/pem.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>

#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/ObjectConstructor.h>

#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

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

struct TlsContext {
  SSL_CTX* ctx = nullptr;
  ~TlsContext() {
    if (ctx) SSL_CTX_free(ctx);
  }
};

struct TlsSession {
  SSL* ssl = nullptr;
  BIO* rbio = nullptr;
  BIO* wbio = nullptr;
  bool is_server = false;
  ~TlsSession() {
    if (ssl) SSL_free(ssl);  // frees rbio and wbio too
  }
};

thread_local std::unordered_map<int32_t, std::unique_ptr<TlsContext>> g_contexts;
thread_local std::unordered_map<int32_t, std::unique_ptr<TlsSession>> g_sessions;
thread_local int32_t g_next_ctx_id = 1;
thread_local int32_t g_next_ssl_id = 1;

std::string LastSslError() {
  auto code = ERR_get_error();
  if (code == 0) return "SSL error";
  char buf[256];
  ERR_error_string_n(code, buf, sizeof(buf));
  return std::string(buf);
}

bool LoadCertsFromPem(SSL_CTX* ctx, const std::string& pem, bool as_ca) {
  if (pem.empty()) return true;
  BIO* bio = BIO_new_mem_buf(pem.data(), static_cast<int>(pem.size()));
  if (!bio) return false;
  bool first = true;
  X509_STORE* store = as_ca ? SSL_CTX_get_cert_store(ctx) : nullptr;
  while (X509* cert = PEM_read_bio_X509(bio, nullptr, nullptr, nullptr)) {
    if (as_ca) {
      if (store) X509_STORE_add_cert(store, cert);
      X509_free(cert);
    } else if (first) {
      SSL_CTX_use_certificate(ctx, cert);
      X509_free(cert);
      first = false;
    } else {
      // SSL_CTX_add_extra_chain_cert takes ownership of cert.
      SSL_CTX_add_extra_chain_cert(ctx, cert);
    }
  }
  ERR_clear_error();
  BIO_free(bio);
  return true;
}

bool LoadKeyFromPem(SSL_CTX* ctx, const std::string& pem) {
  if (pem.empty()) return true;
  BIO* bio = BIO_new_mem_buf(pem.data(), static_cast<int>(pem.size()));
  if (!bio) return false;
  EVP_PKEY* pkey = PEM_read_bio_PrivateKey(bio, nullptr, nullptr, nullptr);
  BIO_free(bio);
  if (!pkey) return false;
  int ok = SSL_CTX_use_PrivateKey(ctx, pkey);
  EVP_PKEY_free(pkey);
  return ok == 1;
}

EncodedJSValue js_createContext(JSGlobalObject* global, JSC::CallFrame* frame) {
  bool is_server = frame->argument(0).toBoolean(global);
  std::string cert_pem = frame->argument(1).isString() ? ToUtf8(global, frame->argument(1)) : "";
  std::string key_pem = frame->argument(2).isString() ? ToUtf8(global, frame->argument(2)) : "";
  std::string ca_pem = frame->argument(3).isString() ? ToUtf8(global, frame->argument(3)) : "";
  bool reject_unauth = frame->argument(4).isUndefined() ? true : frame->argument(4).toBoolean(global);

  const SSL_METHOD* method = is_server ? TLS_server_method() : TLS_client_method();
  SSL_CTX* ctx = SSL_CTX_new(method);
  if (!ctx) {
    Throw(global, NewError(global, LastSslError()));
    return JSValue::encode(jsUndefined());
  }

  SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION);

  if (!cert_pem.empty()) {
    LoadCertsFromPem(ctx, cert_pem, false);
  }
  if (!key_pem.empty()) {
    if (!LoadKeyFromPem(ctx, key_pem)) {
      SSL_CTX_free(ctx);
      Throw(global, NewError(global, "tls: failed to load private key: " + LastSslError()));
      return JSValue::encode(jsUndefined());
    }
  }
  if (!ca_pem.empty()) {
    LoadCertsFromPem(ctx, ca_pem, true);
  } else {
    SSL_CTX_set_default_verify_paths(ctx);
  }

  if (is_server) {
    SSL_CTX_set_verify(ctx, SSL_VERIFY_NONE, nullptr);
  } else {
    SSL_CTX_set_verify(ctx, reject_unauth ? SSL_VERIFY_PEER : SSL_VERIFY_NONE, nullptr);
  }

  auto entry = std::make_unique<TlsContext>();
  entry->ctx = ctx;
  int32_t id = g_next_ctx_id++;
  g_contexts.emplace(id, std::move(entry));
  return JSValue::encode(jsNumber(id));
}

EncodedJSValue js_destroyContext(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  g_contexts.erase(id);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_createSession(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t ctx_id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  auto it = g_contexts.find(ctx_id);
  if (it == g_contexts.end()) {
    Throw(global, NewError(global, "tls: invalid context id"));
    return JSValue::encode(jsUndefined());
  }
  bool is_server = frame->argument(1).toBoolean(global);
  std::string servername = frame->argument(2).isString() ? ToUtf8(global, frame->argument(2)) : "";

  SSL* ssl = SSL_new(it->second->ctx);
  if (!ssl) {
    Throw(global, NewError(global, LastSslError()));
    return JSValue::encode(jsUndefined());
  }
  BIO* rbio = BIO_new(BIO_s_mem());
  BIO* wbio = BIO_new(BIO_s_mem());
  if (!rbio || !wbio) {
    if (rbio) BIO_free(rbio);
    if (wbio) BIO_free(wbio);
    SSL_free(ssl);
    Throw(global, NewError(global, "tls: BIO_new failed"));
    return JSValue::encode(jsUndefined());
  }
  SSL_set_bio(ssl, rbio, wbio);
  if (is_server) {
    SSL_set_accept_state(ssl);
  } else {
    SSL_set_connect_state(ssl);
    if (!servername.empty()) {
      SSL_set_tlsext_host_name(ssl, servername.c_str());
    }
  }

  auto sess = std::make_unique<TlsSession>();
  sess->ssl = ssl;
  sess->rbio = rbio;
  sess->wbio = wbio;
  sess->is_server = is_server;
  int32_t id = g_next_ssl_id++;
  g_sessions.emplace(id, std::move(sess));
  return JSValue::encode(jsNumber(id));
}

EncodedJSValue js_destroySession(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  g_sessions.erase(id);
  return JSValue::encode(jsUndefined());
}

TlsSession* FindSession(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  auto it = g_sessions.find(id);
  return it == g_sessions.end() ? nullptr : it->second.get();
}

EncodedJSValue js_feedEncrypted(JSGlobalObject* global, JSC::CallFrame* frame) {
  TlsSession* s = FindSession(global, frame);
  if (!s) return JSValue::encode(jsNumber(-1));
  uint8_t* ptr = nullptr;
  size_t len = 0;
  if (!GetBackingStore(frame->argument(1), &ptr, &len)) {
    Throw(global, NewError(global, "tls: feedEncrypted expects Buffer or Uint8Array"));
    return JSValue::encode(jsUndefined());
  }
  if (len == 0) return JSValue::encode(jsNumber(0));
  int written = BIO_write(s->rbio, ptr, static_cast<int>(len));
  return JSValue::encode(jsNumber(written));
}

EncodedJSValue js_drainOutgoing(JSGlobalObject* global, JSC::CallFrame* frame) {
  TlsSession* s = FindSession(global, frame);
  if (!s) return JSValue::encode(jsNull());
  size_t pending = BIO_ctrl_pending(s->wbio);
  if (pending == 0) return JSValue::encode(jsNull());
  std::vector<uint8_t> out(pending);
  int n = BIO_read(s->wbio, out.data(), static_cast<int>(pending));
  if (n <= 0) return JSValue::encode(jsNull());
  return JSValue::encode(NewUint8ArrayFrom(global, out.data(), static_cast<size_t>(n)));
}

EncodedJSValue js_handshake(JSGlobalObject* global, JSC::CallFrame* frame) {
  TlsSession* s = FindSession(global, frame);
  if (!s) return JSValue::encode(jsNull());
  ERR_clear_error();
  int rc = SSL_do_handshake(s->ssl);
  JSObject* res = JSC::constructEmptyObject(global, global->objectPrototype());
  if (rc == 1) {
    SetProperty(global, res, "done", jsBoolean(true));
    SetProperty(global, res, "wantRead", jsBoolean(false));
    SetProperty(global, res, "wantWrite", jsBoolean(false));
    SetProperty(global, res, "error", jsNull());
    return JSValue::encode(res);
  }
  int err = SSL_get_error(s->ssl, rc);
  SetProperty(global, res, "done", jsBoolean(false));
  SetProperty(global, res, "wantRead", jsBoolean(err == SSL_ERROR_WANT_READ));
  SetProperty(global, res, "wantWrite", jsBoolean(err == SSL_ERROR_WANT_WRITE));
  if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
    SetProperty(global, res, "error", jsNull());
  } else {
    SetProperty(global, res, "error", NewString(global->vm(), LastSslError()));
  }
  return JSValue::encode(res);
}

EncodedJSValue js_readDecrypted(JSGlobalObject* global, JSC::CallFrame* frame) {
  TlsSession* s = FindSession(global, frame);
  if (!s) return JSValue::encode(jsNull());
  std::vector<uint8_t> out;
  uint8_t buf[16384];
  bool eof = false;
  bool want_read = false;
  std::string err_msg;

  while (true) {
    ERR_clear_error();
    int n = SSL_read(s->ssl, buf, sizeof(buf));
    if (n > 0) {
      out.insert(out.end(), buf, buf + n);
      continue;
    }
    int err = SSL_get_error(s->ssl, n);
    if (err == SSL_ERROR_ZERO_RETURN) {
      eof = true;
    } else if (err == SSL_ERROR_WANT_READ) {
      want_read = true;
    } else if (err != SSL_ERROR_WANT_WRITE) {
      err_msg = LastSslError();
    }
    break;
  }

  JSObject* res = JSC::constructEmptyObject(global, global->objectPrototype());
  SetProperty(global, res, "data",
              out.empty() ? jsNull() : NewUint8ArrayFrom(global, out.data(), out.size()));
  SetProperty(global, res, "eof", jsBoolean(eof));
  SetProperty(global, res, "wantRead", jsBoolean(want_read));
  SetProperty(global, res, "error",
              err_msg.empty() ? jsNull() : NewString(global->vm(), err_msg));
  return JSValue::encode(res);
}

EncodedJSValue js_writePlaintext(JSGlobalObject* global, JSC::CallFrame* frame) {
  TlsSession* s = FindSession(global, frame);
  if (!s) return JSValue::encode(jsNull());
  uint8_t* ptr = nullptr;
  size_t len = 0;
  std::string str;
  JSValue arg = frame->argument(1);
  if (arg.isString()) {
    str = ToUtf8(global, arg);
    ptr = reinterpret_cast<uint8_t*>(str.data());
    len = str.size();
  } else if (!GetBackingStore(arg, &ptr, &len)) {
    Throw(global, NewError(global, "tls: writePlaintext expects string, Buffer, or Uint8Array"));
    return JSValue::encode(jsUndefined());
  }

  ERR_clear_error();
  int n = len == 0 ? 0 : SSL_write(s->ssl, ptr, static_cast<int>(len));
  JSObject* res = JSC::constructEmptyObject(global, global->objectPrototype());
  if (n > 0 || len == 0) {
    SetProperty(global, res, "written", jsNumber(n));
    SetProperty(global, res, "wantRead", jsBoolean(false));
    SetProperty(global, res, "wantWrite", jsBoolean(false));
    SetProperty(global, res, "error", jsNull());
  } else {
    int err = SSL_get_error(s->ssl, n);
    SetProperty(global, res, "written", jsNumber(0));
    SetProperty(global, res, "wantRead", jsBoolean(err == SSL_ERROR_WANT_READ));
    SetProperty(global, res, "wantWrite", jsBoolean(err == SSL_ERROR_WANT_WRITE));
    SetProperty(global, res, "error",
                (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE)
                    ? jsNull()
                    : NewString(global->vm(), LastSslError()));
  }
  return JSValue::encode(res);
}

EncodedJSValue js_shutdown(JSGlobalObject* global, JSC::CallFrame* frame) {
  TlsSession* s = FindSession(global, frame);
  if (s) SSL_shutdown(s->ssl);
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_getInfo(JSGlobalObject* global, JSC::CallFrame* frame) {
  TlsSession* s = FindSession(global, frame);
  if (!s) return JSValue::encode(jsNull());
  JSC::VM& vm = global->vm();
  JSObject* res = JSC::constructEmptyObject(global, global->objectPrototype());
  const char* proto = SSL_get_version(s->ssl);
  const char* cipher = SSL_get_cipher_name(s->ssl);
  auto verify = SSL_get_verify_result(s->ssl);
  SetProperty(global, res, "protocol", proto ? NewString(vm, proto) : jsNull());
  SetProperty(global, res, "cipher", cipher ? NewString(vm, cipher) : jsNull());
  SetProperty(global, res, "authorized", jsBoolean(verify == X509_V_OK));
  return JSValue::encode(res);
}

EncodedJSValue ProvideTls(JSGlobalObject* global, const std::string& name) {
  (void)name;
  JSC::VM& vm = global->vm();
  JSObject* binding = JSC::constructEmptyObject(global, global->objectPrototype());
  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSC::JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn,
                                        JSC::ImplementationVisibility::Public));
  };
  add("createContext", js_createContext);
  add("destroyContext", js_destroyContext);
  add("createSession", js_createSession);
  add("destroySession", js_destroySession);
  add("feedEncrypted", js_feedEncrypted);
  add("drainOutgoing", js_drainOutgoing);
  add("handshake", js_handshake);
  add("readDecrypted", js_readDecrypted);
  add("writePlaintext", js_writePlaintext);
  add("shutdown", js_shutdown);
  add("getInfo", js_getInfo);
  return JSValue::encode(binding);
}

}  // namespace

const BindingRegistrar kTlsRegistrar("tls", ProvideTls);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
