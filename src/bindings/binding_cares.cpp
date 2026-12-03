// Cork — internalBinding('cares_wrap').
//
// Mirrors the Node src/cares-wrap.cc surface that lib/dns.js depends on:
//   * GetAddrInfoReqWrap / GetNameInfoReqWrap / QueryReqWrap constructors
//   * getaddrinfo(req, hostname, family, hints, order) -> uv status
//   * getnameinfo(req, host, port) -> uv status
//   * AI_* flags, DNS_ORDER_* constants
//
// The real DNS resolution for dns.lookup/lookupService goes through
// uv_getaddrinfo / uv_getnameinfo (the c-ares substitute for Cork). The
// Resolver (c-ares-style) is implemented in JS over dgram; QueryReqWrap is
// a JS-visible token object.
//
// Async completions land in a queue drained by DrainCares() from the loop
// tick hook (JSC lock held), invoking req.oncomplete(...) on the JS stack.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/StrongInlines.h>
#include <JavaScriptCore/VM.h>

#include <algorithm>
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
using JSC::JSGlobalObject;
using JSC::JSObject;
using JSC::JSValue;
using JSC::VM;

// ---------------------------------------------------------------------------
// Async request state (uv_getaddrinfo_t / uv_getnameinfo_t user data).
// One per in-flight request; owned by the completion queue from creation
// until DrainCares() deletes it.
// ---------------------------------------------------------------------------
struct CaresReq {
  uv_getaddrinfo_t* addr_req = nullptr;
  uv_getnameinfo_t* name_req = nullptr;
  JSC::Strong<JSC::Unknown> js;   // the JS req object (req.oncomplete, .hostname)
  int family = 0;
  int order = 0;
  bool is_nameinfo = false;
};

struct Completion {
  CaresReq* req = nullptr;
  int status = 0;
  std::vector<std::string> addresses;  // getaddrinfo
  std::string hostname;                // getnameinfo
  std::string service;
};
#if defined(CORK_ENABLE_RUST)
void PushCaresCompletion(Completion&& c) {
  std::vector<const char*> ptrs;
  std::vector<size_t> lens;
  ptrs.reserve(c.addresses.size());
  lens.reserve(c.addresses.size());
  for (const auto& a : c.addresses) {
    ptrs.push_back(a.data());
    lens.push_back(a.size());
  }
  const int32_t order = c.req ? c.req->order : 0;
  cork_rust_cares_push(c.req, c.status, order,
                       ptrs.empty() ? nullptr : ptrs.data(),
                       lens.empty() ? nullptr : lens.data(),
                       ptrs.size(),
                       c.hostname.data(), c.hostname.size(),
                       c.service.data(), c.service.size());
}
#else
std::vector<Completion> g_cares_completions;
#endif

// ---------------------------------------------------------------------------
// Constructors (JS-visible classes; `new X()` returns a plain object).
// ---------------------------------------------------------------------------
EncodedJSValue js_req_wrap_ctor(JSGlobalObject* global, JSC::CallFrame* frame) {
  JSValue this_value = frame->thisValue();
  if (this_value.isObject()) return JSValue::encode(this_value);
  return JSValue::encode(JSC::constructEmptyObject(global, global->objectPrototype()));
}

// ---------------------------------------------------------------------------
// getaddrinfo(req, hostname, family, hints, order) -> uv status (0 = ok).
// ---------------------------------------------------------------------------
EncodedJSValue js_getaddrinfo(JSGlobalObject* global, JSC::CallFrame* frame) {
  VM& vm = global->vm();
  JSValue req_v = frame->argument(0);
  std::string hostname = ToUtf8(global, frame->argument(1));
  int family = static_cast<int32_t>(frame->argument(2).toNumber(global));
  int hints = static_cast<int32_t>(frame->argument(3).toNumber(global));
  int order = static_cast<int32_t>(frame->argument(4).toNumber(global));
  if (family != 0 && family != 4 && family != 6) {
    return JSValue::encode(JSC::jsNumber(UV_EBADF));
  }
  if (hostname.empty()) {
    return JSValue::encode(JSC::jsNumber(UV_EINVAL));
  }
  CaresReq* cr = new CaresReq();
  cr->js = JSC::Strong<JSC::Unknown>(vm, req_v);
  cr->family = family;
  cr->order = order;
  cr->addr_req = new uv_getaddrinfo_t;
  cr->addr_req->data = cr;

  struct addrinfo ai_hints = {};
  ai_hints.ai_family = (family == 4) ? AF_INET : (family == 6) ? AF_INET6 : AF_UNSPEC;
  ai_hints.ai_socktype = SOCK_STREAM;
  // Node's cares_wrap passes the AI_* flags straight to getaddrinfo. The JS
  // side (lib/dns.js) maps Node's numeric hints (AI_V4MAPPED/ADDRCONFIG/ALL,
  // 8/32/16) to the same libc values, so a direct pass-through is correct.
  ai_hints.ai_flags = hints;

  int rc = uv_getaddrinfo(event_loop(), cr->addr_req,
      [](uv_getaddrinfo_t* req, int status, struct addrinfo* res) {
        auto* cr = static_cast<CaresReq*>(req->data);
        Completion c;
        c.req = cr;
        c.status = status;
        if (status == 0 && res) {
          for (struct addrinfo* p = res; p; p = p->ai_next) {
            char ip[INET6_ADDRSTRLEN] = {0};
            if (p->ai_family == AF_INET) {
              uv_ip4_name(reinterpret_cast<const sockaddr_in*>(p->ai_addr), ip, sizeof(ip));
              c.addresses.emplace_back(ip);
            } else if (p->ai_family == AF_INET6) {
              uv_ip6_name(reinterpret_cast<const sockaddr_in6*>(p->ai_addr), ip, sizeof(ip));
              c.addresses.emplace_back(ip);
            }
          }
        }
        if (res) uv_freeaddrinfo(res);
#if defined(CORK_ENABLE_RUST)
        PushCaresCompletion(std::move(c));
#else
        g_cares_completions.push_back(std::move(c));
#endif
      },
      hostname.c_str(), nullptr, &ai_hints);

  if (rc != 0) {
    // uv_getaddrinfo only calls the callback when it returns 0; on a
    // synchronous failure nothing owns `cr`, so free it here.
    delete cr->addr_req;
    cr->addr_req = nullptr;
    delete cr;
  }
  return JSValue::encode(JSC::jsNumber(rc));
}

// ---------------------------------------------------------------------------
// getnameinfo(req, host, port) -> uv status (0 = ok).
// ---------------------------------------------------------------------------
EncodedJSValue js_getnameinfo(JSGlobalObject* global, JSC::CallFrame* frame) {
  VM& vm = global->vm();
  JSValue req_v = frame->argument(0);
  std::string host = ToUtf8(global, frame->argument(1));
  int port = static_cast<int32_t>(frame->argument(2).toNumber(global));
  if (host.empty()) return JSValue::encode(JSC::jsNumber(UV_EINVAL));

  sockaddr_storage addr = {};
  int rc;
  if (host.find(':') != std::string::npos) {
    auto* in6 = reinterpret_cast<sockaddr_in6*>(&addr);
    rc = uv_ip6_addr(host.c_str(), port, in6);
  } else {
    auto* in4 = reinterpret_cast<sockaddr_in*>(&addr);
    rc = uv_ip4_addr(host.c_str(), port, in4);
  }
  if (rc != 0) return JSValue::encode(JSC::jsNumber(rc));

  CaresReq* cr = new CaresReq();
  cr->js = JSC::Strong<JSC::Unknown>(vm, req_v);
  cr->is_nameinfo = true;
  cr->name_req = new uv_getnameinfo_t;
  cr->name_req->data = cr;

  rc = uv_getnameinfo(event_loop(), cr->name_req,
      [](uv_getnameinfo_t* req, int status, const char* h, const char* service) {
        auto* cr = static_cast<CaresReq*>(req->data);
        Completion c;
        c.req = cr;
        c.status = status;
        if (status == 0) {
          if (h) c.hostname = h;
          if (service) c.service = service;
        }
#if defined(CORK_ENABLE_RUST)
        PushCaresCompletion(std::move(c));
#else
        g_cares_completions.push_back(std::move(c));
#endif
      },
      reinterpret_cast<const sockaddr*>(&addr), 0);
  if (rc != 0) {
    delete cr->name_req;
    delete cr;
  }
  return JSValue::encode(JSC::jsNumber(rc));
}

// getnameinfo(req, host, port, flags) -> uv status. flags carries NI_NAMEREQD
// so a missing PTR record fails with ENOTFOUND rather than echoing the numeric
// address (Node's c-ares lookupService path; test-dns-lookupService-promises).
EncodedJSValue js_getnameinfo_ex(JSGlobalObject* global, JSC::CallFrame* frame) {
  VM& vm = global->vm();
  JSValue req_v = frame->argument(0);
  std::string host = ToUtf8(global, frame->argument(1));
  int port = static_cast<int32_t>(frame->argument(2).toNumber(global));
  int flags = static_cast<int32_t>(frame->argument(3).toNumber(global));
  if (host.empty()) return JSValue::encode(JSC::jsNumber(UV_EINVAL));

  sockaddr_storage addr = {};
  int rc;
  if (host.find(':') != std::string::npos) {
    rc = uv_ip6_addr(host.c_str(), port, reinterpret_cast<sockaddr_in6*>(&addr));
  } else {
    rc = uv_ip4_addr(host.c_str(), port, reinterpret_cast<sockaddr_in*>(&addr));
  }
  if (rc != 0) return JSValue::encode(JSC::jsNumber(rc));

  CaresReq* cr = new CaresReq();
  cr->js = JSC::Strong<JSC::Unknown>(vm, req_v);
  cr->is_nameinfo = true;
  cr->name_req = new uv_getnameinfo_t;
  cr->name_req->data = cr;

  rc = uv_getnameinfo(event_loop(), cr->name_req,
      [](uv_getnameinfo_t* req, int status, const char* h, const char* service) {
        auto* cr = static_cast<CaresReq*>(req->data);
        Completion c;
        c.req = cr;
        c.status = status;
        if (status == 0) {
          if (h) c.hostname = h;
          if (service) c.service = service;
        }
#if defined(CORK_ENABLE_RUST)
        PushCaresCompletion(std::move(c));
#else
        g_cares_completions.push_back(std::move(c));
#endif
      },
      reinterpret_cast<const sockaddr*>(&addr), flags);
  if (rc != 0) {
    delete cr->name_req;
    delete cr;
  }
  return JSValue::encode(JSC::jsNumber(rc));
}


// ---------------------------------------------------------------------------
// DrainCares — loop tick hook (JSC lock held).
// ---------------------------------------------------------------------------
void DrainCaresQueue(JSC::JSGlobalObject* global) {
  VM& vm = global->vm();
  std::vector<Completion> batch;
#if defined(CORK_ENABLE_RUST)
  CorkRustCaresCompletion* raw = nullptr;
  size_t count = 0;
  cork_rust_cares_drain(&raw, &count);
  batch.reserve(count);
  for (size_t i = 0; i < count; ++i) {
    Completion c;
    c.req = static_cast<CaresReq*>(raw[i].req_ptr);
    c.status = raw[i].status;
    c.addresses.reserve(raw[i].num_addresses);
    for (size_t j = 0; j < raw[i].num_addresses; ++j) {
      if (raw[i].addresses[j]) c.addresses.emplace_back(raw[i].addresses[j]);
    }
    if (raw[i].hostname) c.hostname = raw[i].hostname;
    if (raw[i].service) c.service = raw[i].service;
    batch.push_back(std::move(c));
  }
  cork_rust_cares_list_free(raw, count);
#else
  batch.swap(g_cares_completions);
#endif
  for (Completion& c : batch) {
    JSValue req_v = c.req->js.get();
    JSObject* req_obj = req_v.isObject() ? dynamicDowncast<JSObject>(req_v) : nullptr;
    if (req_obj) {
      JSValue oncomplete = GetProperty(global, req_obj, "oncomplete");
      if (oncomplete.isCallable()) {
        JSC::CallData call_data = JSC::getCallData(oncomplete);
        JSC::MarkedArgumentBuffer argv;
        if (c.req->is_nameinfo) {
          argv.append(JSC::jsNumber(c.status));
          argv.append(NewString(vm, c.hostname));
          argv.append(NewString(vm, c.service));
        } else {
          argv.append(JSC::jsNumber(c.status));
          // Apply DNS_ORDER_* (already sorted in Rust when CORK_ENABLE_RUST=ON).
          std::vector<std::string> addrs = std::move(c.addresses);
#if !defined(CORK_ENABLE_RUST)
          if (c.req->order == 1) {  // ipv4first
            std::stable_sort(addrs.begin(), addrs.end(),
              [](const std::string& a, const std::string& b) {
                return a.find(':') == std::string::npos && b.find(':') != std::string::npos;
              });
          } else if (c.req->order == 2) {  // ipv6first
            std::stable_sort(addrs.begin(), addrs.end(),
              [](const std::string& a, const std::string& b) {
                return a.find(':') != std::string::npos && b.find(':') == std::string::npos;
              });
          }
#endif
          JSObject* arr_obj = JSC::constructEmptyArray(global, nullptr, addrs.size());
          for (size_t i = 0; i < addrs.size(); i++) {
            arr_obj->putDirectIndex(global, i, NewString(vm, addrs[i]));
          }
          argv.append(arr_obj);
        }
        JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
        JSC::call(global, oncomplete, call_data, req_v, JSC::ArgList(argv));
        if (scope.exception()) scope.tryClearException();
      }
    }
    if (c.req->addr_req) delete c.req->addr_req;
    if (c.req->name_req) delete c.req->name_req;
    delete c.req;
  }
}

// ---------------------------------------------------------------------------
// Provider.
// ---------------------------------------------------------------------------
EncodedJSValue ProvideCares(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding = JSC::constructEmptyObject(global, global->objectPrototype());
  auto add_fn = [&](const char* prop, JSC::NativeFunction fn, int length) {
    JSValue f = JSFunction::create(vm, global, length,
                                  WTF::String::fromUTF8(prop), fn,
                                  JSC::ImplementationVisibility::Public);
    JSObject* fobj = dynamicDowncast<JSObject>(f);
    if (fobj) {
      // Give the function a normal prototype so `new fn()` yields a plain
      // object (JSC JSFunction.prototype is null by default).
      JSObject* proto = JSC::constructEmptyObject(global, global->objectPrototype());
      fobj->putDirect(vm, JSC::Identifier::fromString(vm, "prototype"_s),
                      proto, 0);
      // Mirror Node: req-wrap classes expose no prototype methods of interest.
    }
    SetProperty(global, binding, prop, f);
  };
  add_fn("GetAddrInfoReqWrap", js_req_wrap_ctor, 0);
  add_fn("GetNameInfoReqWrap", js_req_wrap_ctor, 0);
  add_fn("QueryReqWrap", js_req_wrap_ctor, 0);
  add_fn("getaddrinfo", js_getaddrinfo, 5);
  add_fn("getnameinfo", js_getnameinfo, 3);
  add_fn("getnameinfoEx", js_getnameinfo_ex, 4);

  auto add_num = [&](const char* prop, double v) {
    SetProperty(global, binding, prop, JSC::jsNumber(v));
  };
  add_num("AI_V4MAPPED", 0x0008);
  add_num("AI_ALL", 0x0010);
  add_num("AI_ADDRCONFIG", 0x0020);
  add_num("DNS_ORDER_VERBATIM", 0);
  add_num("DNS_ORDER_IPV4_FIRST", 1);
  add_num("DNS_ORDER_IPV6_FIRST", 2);
  return JSValue::encode(binding);
}

}  // namespace

void DrainCares(JSC::JSGlobalObject* global) {
  thread_local bool draining = false;
  if (draining) return;
  draining = true;
  DrainCaresQueue(global);
  draining = false;
}

const BindingRegistrar kCaresRegistrar("cares_wrap", ProvideCares);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
