// Cork — internalBinding('udp') and internalBinding('uv').
// See lib/dgram.js for the JS contract.
//
// Architecture mirrors binding_net.cpp:
//   * libuv callbacks (recv / send / close) run WITHOUT the JSC lock. They
//     append UdpEvent records to a per-socket queue.
//   * DrainUdp() is called from the engine loop tick hook with the JSC lock
//     held and invokes socket._onUdpEvent(type, data, code, extra, address).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long` in signatures.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>
// uv.h #undefs UV__ERR at the end of its include guard, and uv/errno.h's
// include guard means a re-include is a no-op — define the macro locally
// (Linux: errno values are positive, so libuv's convention negates them).
#ifndef UV__ERR
#define UV__ERR(x) (-(x))
#endif

#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/VM.h>

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <net/if.h>
#include <netinet/in.h>
#include <string>
#include <sys/socket.h>
#include <type_traits>
#include <unordered_map>
#include <vector>

#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

namespace cork {
namespace bindings {
namespace {

using JSC::EncodedJSValue;
using JSC::JSArray;
using JSC::JSFunction;
using JSC::JSObject;
using JSC::JSGlobalObject;
using JSC::JSValue;
using JSC::jsNull;
using JSC::jsUndefined;
using JSC::VM;

// ---------------------------------------------------------------------------
// UDP state.
// ---------------------------------------------------------------------------
struct UdpEvent {
  int16_t type = 0;   // 0 = message, 1 = send completion, 2 = close
  int32_t code = 0;   // send: uv status; message: remote port
  int32_t extra = 0;  // send: token;    message: remote family (4/6)
  int32_t bytes = 0;  // send: byte count (Node reports bytes sent to cb)
  std::string address;  // message: remote address
  std::vector<uint8_t> data;
  // send (type 1): the JS SendWrap object carrying `oncomplete`. The strong
  // ref is moved in on the loop thread (no JSC work there) and released when
  // the drained event goes away on the main thread, under the JSC lock.
  JSC::Strong<JSC::Unknown> req;
};

struct UdpSocket {
  uv_udp_t* handle = nullptr;
  int family = 4;       // 4 = udp4, 6 = udp6
  bool reading = false;
  bool closing = false;
  bool closed = false;
  bool hasRef = true;
  // Node's getSendQueueSize/Count parity: uv's send-queue accounting
  // (uv_udp_send_queue_size) only works when uv_udp_try_send was used; libuv's
  // uv_udp_send always queues, so we track the pending-queue byte count
  // ourselves, mirroring Node's udp_wrap SendQueue accounting.
  size_t send_queue_size = 0;
  size_t send_queue_count = 0;
#if defined(CORK_ENABLE_RUST)
  CorkRustUdpEventQueue* rust_events = nullptr;
  static void DropStrongReq(void* p) {
    delete static_cast<JSC::Strong<JSC::Unknown>*>(p);
  }
  UdpSocket() : rust_events(cork_rust_udp_queue_new()) {}
  ~UdpSocket() {
    if (rust_events) {
      cork_rust_udp_queue_free(rust_events, DropStrongReq);
      rust_events = nullptr;
    }
  }
#else
  std::vector<UdpEvent> events;
#endif
  JSC::Strong<JSC::Unknown> js;
  int32_t id = 0;
};

thread_local std::unordered_map<int32_t, std::unique_ptr<UdpSocket>> g_udp;
#if !defined(CORK_ENABLE_RUST)
thread_local int32_t g_next_udp_id = 1;
thread_local int32_t g_next_send_token = 1;
#endif

struct UdpSendReq {
  uv_udp_send_t req;
  int32_t socket_id = 0;
  int32_t token = 0;
  std::vector<uint8_t> data;
  // Strong ref to the JS SendWrap object (Node's req.oncomplete contract).
  // Set on the main thread (JSC lock); moved into the completion event in
  // OnSend (loop thread, no JSC access).
  JSC::Strong<JSC::Unknown> wrap;
};

void Enqueue(UdpSocket* s, int16_t type, int32_t code, int32_t extra,
             std::string address = {}, std::vector<uint8_t> data = {},
             int32_t bytes = 0,
             JSC::Strong<JSC::Unknown>&& req = {}) {
#if defined(CORK_ENABLE_RUST)
  void* req_ptr = req ? new JSC::Strong<JSC::Unknown>(std::move(req)) : nullptr;
  cork_rust_udp_queue_push(s->rust_events, type, code, extra, bytes,
                           address.data(), address.size(),
                           data.empty() ? nullptr : data.data(), data.size(),
                           req_ptr);
#else
  s->events.push_back(UdpEvent{type, code, extra, bytes, std::move(address),
                               std::move(data), std::move(req)});
#endif
}

// ---------------------------------------------------------------------------
// libuv callbacks (no JSC access).
// ---------------------------------------------------------------------------
void OnAlloc(uv_handle_t* handle, size_t suggested_size, uv_buf_t* buf) {
  (void)handle;
  size_t size = suggested_size > 65536 ? 65536 : suggested_size;
  char* base = new char[size];
  *buf = uv_buf_init(base, static_cast<unsigned int>(size));
}

void OnRecv(uv_udp_t* handle, ssize_t nread, const uv_buf_t* buf,
            const sockaddr* addr, unsigned flags) {
  auto* s = static_cast<UdpSocket*>(handle->data);
  if (!s) { delete[] buf->base; return; }
  if (nread < 0) {
    // Node's onMessage: nread < 0 -> emit('error', ErrnoException(nread,
    // 'recvmsg')). type 3 = recv error, code carries the negative status.
    Enqueue(s, 3, static_cast<int32_t>(nread), s->family);
    delete[] buf->base;
    return;
  }
  // nread == 0 with a valid addr is a zero-length datagram: Node's
  // onMessage emits 'message' with a zero-length buffer (test-dgram-send-
  // empty-*), so the event must be enqueued with an empty payload.
  if (nread >= 0 && addr) {
    int family = 0;
    int port = 0;
    char ip[INET6_ADDRSTRLEN] = {0};
    if (addr->sa_family == AF_INET) {
      auto* in = reinterpret_cast<const sockaddr_in*>(addr);
      uv_ip4_name(in, ip, sizeof(ip));
      port = ntohs(in->sin_port);
      family = 4;
    } else if (addr->sa_family == AF_INET6) {
      auto* in6 = reinterpret_cast<const sockaddr_in6*>(addr);
      char plain[INET6_ADDRSTRLEN] = {0};
      uv_ip6_name(in6, plain, sizeof(plain));
      port = ntohs(in6->sin6_port);
      family = 6;
      // Node's uv_ip6_name appends "%<interface>" for a scoped (link-local)
      // peer address; keep that so rinfo.address round-trips through send().
      if (in6->sin6_scope_id != 0) {
        char ifname[IF_NAMESIZE] = {0};
        if (if_indextoname(in6->sin6_scope_id, ifname) != nullptr) {
          snprintf(ip, sizeof(ip), "%s%%%s", plain, ifname);
        } else {
          snprintf(ip, sizeof(ip), "%s", plain);
        }
      } else {
        snprintf(ip, sizeof(ip), "%s", plain);
      }
    }
    std::vector<uint8_t> data(buf->base, buf->base + (nread > 0 ? nread : 0));
    Enqueue(s, 0, port, family, ip, std::move(data));
  }
  (void)flags;
  delete[] buf->base;
}

void OnSend(uv_udp_send_t* req, int status) {
  auto* w = static_cast<UdpSendReq*>(req->data);
  auto it = g_udp.find(w->socket_id);
  if (it != g_udp.end()) {
    it->second->send_queue_size -= w->data.size();
    it->second->send_queue_count--;
    // Node's afterSend receives (err, bytes); bytes = the sent buffer length.
    // The strong SendWrap ref rides along so DrainUdpQueue can invoke
    // req.oncomplete(status, bytes) on the main thread.
    Enqueue(it->second.get(), 1, status, w->token, {}, {},
           static_cast<int32_t>(w->data.size()), std::move(w->wrap));
  }
  delete w;
}

void OnClose(uv_handle_t* handle) {
  auto* s = static_cast<UdpSocket*>(handle->data);
  Enqueue(s, 2, 0, 0);
  delete s->handle;
  s->handle = nullptr;
  s->closed = true;
}

// ---------------------------------------------------------------------------
// JS-facing API.
// ---------------------------------------------------------------------------
EncodedJSValue js_create(JSGlobalObject* global, JSC::CallFrame* frame) {
  int family = static_cast<int32_t>(frame->argument(0).toNumber(global));
  auto s = std::make_unique<UdpSocket>();
#if defined(CORK_ENABLE_RUST)
  s->id = cork_rust_udp_next_id();
#else
  s->id = g_next_udp_id++;
#endif
  s->family = (family == 6) ? 6 : 4;
  auto* h = new uv_udp_t;
  // Node's udp_wrap initializes with AF_UNSPEC (no socket fd yet); the fd is
  // created lazily by uv__udp_bind/uv__udp_recv_start. This is what makes an
  // unbound socket's getsockname() return EBADF (Node parity, test-dgram-address).
  uv_udp_init_ex(event_loop(), h, AF_UNSPEC);
  h->data = s.get();
  s->handle = h;
  int32_t id = s->id;
  g_udp.emplace(id, std::move(s));
  return JSValue::encode(JSC::jsNumber(id));
}

UdpSocket* Find(JSC::CallFrame* frame, JSGlobalObject* global, int index = 0) {
  int32_t id = static_cast<int32_t>(frame->argument(index).toNumber(global));
  auto it = g_udp.find(id);
  if (it == g_udp.end()) return nullptr;
  return it->second.get();
}

EncodedJSValue js_setJSObject(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s) return JSValue::encode(JSC::jsBoolean(false));
  s->js = JSC::Strong<JSC::Unknown>(global->vm(), frame->argument(1));
  return JSValue::encode(JSC::jsBoolean(true));
}

EncodedJSValue js_clearJSObject(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (s) s->js.clear();
  return JSValue::encode(jsUndefined());
}

// bind(id, address, port, flags) — address '' => 0.0.0.0 / ::
EncodedJSValue js_bind(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) {
    Throw(global, NewError(global, "udp: invalid socket handle"));
    return JSValue::encode(JSC::jsNumber(-1));
  }
  std::string host = ToUtf8(global, frame->argument(1));
  int32_t port = static_cast<int32_t>(frame->argument(2).toNumber(global));
  uint32_t flags = static_cast<uint32_t>(frame->argument(3).toNumber(global));
  // UV_UDP_REUSEPORT (64) is a post-1.48 upstream flag; libuv 1.48 masks
  // unknown bits and rejects bind with EINVAL. Map it to UV_UDP_REUSEADDR,
  // which is what enables the Node-compatible "two sockets share a port"
  // behavior on Linux (SO_REUSEADDR + SO_REUSEPORT in uv__set_reuse).
  if (flags & 64) {
    flags = (flags & ~static_cast<uint32_t>(64)) | UV_UDP_REUSEADDR;
  }
  int rc;
  if (s->family == 6) {
    struct sockaddr_in6 addr6;
    if (uv_ip6_addr(host.empty() ? "::" : host.c_str(), port, &addr6) != 0) {
      Throw(global, NewError(global, "udp: invalid IPv6 address"));
      return JSValue::encode(JSC::jsNumber(-1));
    }
    rc = uv_udp_bind(s->handle, reinterpret_cast<const sockaddr*>(&addr6),
                     flags | UV_UDP_IPV6ONLY);
  } else {
    struct sockaddr_in addr;
    if (uv_ip4_addr(host.empty() ? "0.0.0.0" : host.c_str(), port, &addr) != 0) {
      Throw(global, NewError(global, "udp: invalid IPv4 address"));
      return JSValue::encode(JSC::jsNumber(-1));
    }
    rc = uv_udp_bind(s->handle, reinterpret_cast<const sockaddr*>(&addr), flags);
  }
  return JSValue::encode(JSC::jsNumber(rc));
}

// if_nametoindex(name) -> interface index (0 if unknown). Node's
// uv.interfaceAddresses / UDPWrap use this.
EncodedJSValue js_if_nametoindex(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string name = ToUtf8(global, frame->argument(0));
  unsigned int idx = if_nametoindex(name.c_str());
  return JSValue::encode(JSC::jsNumber(static_cast<int32_t>(idx)));
}

// SendWrap(): plain-object constructor (Node exposes this class; Cork's JS
// dgram.js keeps its own token-based send bookkeeping, so the ctor only needs
// to produce a plain object).
EncodedJSValue js_send_wrap_ctor(JSC::JSGlobalObject* global,
                                 JSC::CallFrame* frame) {
  (void)frame;
  return JSValue::encode(
      JSC::constructEmptyObject(global, global->objectPrototype()));
}

// send(id, req, list, count, port, ip, family) -> uv status.
// Mirrors Node's udp_wrap.cc Send: the JS SendWrap object (arg 1) carries
// `oncomplete`; we keep a strong reference on the request and DrainUdpQueue
// invokes req.oncomplete(status, bytes) when uv completes. Return contract
// matches Node: 0 = queued asynchronously, >=1 = completed synchronously
// (libuv's uv_udp_send never completes inline, so success is always 0),
// negative = uv error code (never thrown; JS routes it to the send callback
// as ExceptionWithHostPort).
EncodedJSValue js_send(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle || s->closing || s->closed) {
    return JSValue::encode(JSC::jsNumber(UV_EDESTADDRREQ));
  }
  // argument(2): list (Array of Buffer/TypedArray/DataView/string). UDP has no
  // message framing, so a multi-buffer list is one datagram: concatenate.
  JSValue list_v = frame->argument(2);
  std::vector<uint8_t> data;
  auto append_item = [&](JSValue item) -> bool {
    uint8_t* buf = nullptr;
    size_t len = 0;
    std::string str;
    if (item.isString()) {
      str = ToUtf8(global, item);
      data.insert(data.end(), str.begin(), str.end());
      return true;
    }
    if (GetBackingStore(item, &buf, &len)) {
      // Respect the view window: GetBackingStore returns the whole backing
      // store, but a Uint8Array/Buffer view may cover only [byteOffset,
      // byteOffset+byteLength) — concatenating the full store would send the
      // wrong bytes (Node's udp_wrap reads the view).
      if (JSObject* obj = dynamicDowncast<JSObject>(item)) {
        JSValue bytes_v = obj->get(global, JSC::Identifier::fromString(
            global->vm(), "byteLength"_s));
        JSValue offset_v = obj->get(global, JSC::Identifier::fromString(
            global->vm(), "byteOffset"_s));
        if (bytes_v.isNumber() && offset_v.isNumber()) {
          size_t bytes = static_cast<size_t>(bytes_v.asNumber());
          size_t offset = static_cast<size_t>(offset_v.asNumber());
          if (offset + bytes <= len) {
            data.insert(data.end(), buf + offset, buf + offset + bytes);
            return true;
          }
        }
      }
      data.insert(data.end(), buf, buf + len);
      return true;
    }
    return false;
  };
  if (JSArray* list = dynamicDowncast<JSArray>(list_v)) {
    uint32_t length = list->length();
    for (uint32_t i = 0; i < length; i++) {
      if (!append_item(list->getIndex(global, i)))
        return JSValue::encode(JSC::jsNumber(UV_EINVAL));
    }
  } else if (!append_item(list_v)) {
    return JSValue::encode(JSC::jsNumber(UV_EINVAL));
  }

  int32_t port = static_cast<int32_t>(frame->argument(4).toNumber(global));
  std::string host = ToUtf8(global, frame->argument(5));
  int32_t family = static_cast<int32_t>(frame->argument(6).toNumber(global));

  // Node's Send: a destination (port > 0) overrides the connected peer;
  // port == 0 sends to the connected peer (uv dest = nullptr).
  sockaddr_storage addr = {};
  const sockaddr* dest = nullptr;
  int rc = 0;
  if (port > 0) {
    if (family == 6) {
      rc = uv_ip6_addr(host.c_str(), port,
                       reinterpret_cast<sockaddr_in6*>(&addr));
    } else {
      rc = uv_ip4_addr(host.c_str(), port,
                       reinterpret_cast<sockaddr_in*>(&addr));
    }
    if (rc != 0) return JSValue::encode(JSC::jsNumber(rc));
    dest = reinterpret_cast<const sockaddr*>(&addr);
  }

  auto* w = new UdpSendReq;
  w->socket_id = s->id;
#if defined(CORK_ENABLE_RUST)
  w->token = cork_rust_udp_next_send_token();
#else
  w->token = g_next_send_token++;
#endif
  w->data = std::move(data);
  w->req.data = w;
  // Keep the JS SendWrap (carrying oncomplete) alive until completion.
  JSValue req_v = frame->argument(1);
  if (req_v.isObject())
    w->wrap = JSC::Strong<JSC::Unknown>(global->vm(), req_v);

  char empty_byte = 0;
  uv_buf_t iov = uv_buf_init(
      w->data.empty() ? &empty_byte : reinterpret_cast<char*>(w->data.data()),
      static_cast<unsigned int>(w->data.size()));
  bool no_try_send = frame->argument(7).isTrue();
  if (!no_try_send && s->send_queue_count == 0) {
    int tried = uv_udp_try_send(s->handle, &iov, 1, dest);
    if (tried >= 0) {
      delete w;
      return JSValue::encode(JSC::jsNumber(tried + 1));
    }
  }
  rc = uv_udp_send(&w->req, s->handle, &iov, 1, dest, OnSend);
  if (rc != 0) {
    delete w;
    return JSValue::encode(JSC::jsNumber(rc));
  }
  s->send_queue_size += w->data.size();
  s->send_queue_count++;
  return JSValue::encode(JSC::jsNumber(0));
}

EncodedJSValue js_recvStart(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s) { Throw(global, NewError(global, "udp: invalid socket handle")); return JSValue::encode(jsUndefined()); }
  if (!s->reading && !s->closing) {
    s->reading = true;
    int rc = uv_udp_recv_start(s->handle, OnAlloc, OnRecv);
    if (rc != 0) {
      s->reading = false;
      Throw(global, NewSystemError(global, rc, "recv_start", ""));
    }
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_recvStop(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (s && s->reading) { s->reading = false; uv_udp_recv_stop(s->handle); }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_close(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (s && !s->closing) {
    s->closing = true;
    if (s->reading) { s->reading = false; uv_udp_recv_stop(s->handle); }
    uv_close(reinterpret_cast<uv_handle_t*>(s->handle), OnClose);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_ref(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (s && s->handle) { uv_ref(reinterpret_cast<uv_handle_t*>(s->handle)); s->hasRef = true; }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_unref(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (s && s->handle) { uv_unref(reinterpret_cast<uv_handle_t*>(s->handle)); s->hasRef = false; }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_hasRef(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  return JSValue::encode(JSC::jsBoolean(s ? s->hasRef : false));
}

// connect(id, address, port) -> 0 ok, negative uv code. Mirrors Node's
// UDP_HANDLE::Connect (records the default peer locally).
EncodedJSValue js_connect(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(UV_ENOTCONN));
  std::string host = ToUtf8(global, frame->argument(1));
  int32_t port = static_cast<int32_t>(frame->argument(2).toNumber(global));
  sockaddr_storage addr = {};
  int rc;
  if (s->family == 6) {
    rc = uv_ip6_addr(host.c_str(), port, reinterpret_cast<sockaddr_in6*>(&addr));
  } else {
    rc = uv_ip4_addr(host.c_str(), port, reinterpret_cast<sockaddr_in*>(&addr));
  }
  if (rc != 0) return JSValue::encode(JSC::jsNumber(rc));
  rc = uv_udp_connect(s->handle, reinterpret_cast<const sockaddr*>(&addr));
  return JSValue::encode(JSC::jsNumber(rc));
}

// disconnect(id) -> 0 ok, negative uv code.
EncodedJSValue js_disconnect(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(UV_ENOTCONN));
  return JSValue::encode(JSC::jsNumber(uv_udp_connect(s->handle, nullptr)));
}

// open(id, fd) -> 0 ok, negative uv code. Node's UDP.open(fd): adopt an
// existing UDP socket fd (cluster / dgram _createSocketHandle path).
EncodedJSValue js_open(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(UV_ENOTSOCK));
  int fd = static_cast<int>(frame->argument(1).toNumber(global));
  return JSValue::encode(JSC::jsNumber(uv_udp_open(s->handle, fd)));
}

// getpeername(id, out) -> uv status. Node's shape: out.address/port/family.
EncodedJSValue js_getPeerName(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(UV_ENOTCONN));
  sockaddr_storage addr;
  int len = sizeof(addr);
  int rc = uv_udp_getpeername(s->handle, reinterpret_cast<sockaddr*>(&addr), &len);
  if (rc != 0) return JSValue::encode(JSC::jsNumber(rc));
  JSValue out_v = frame->argument(1);
  JSObject* out = dynamicDowncast<JSObject>(out_v);
  if (!out) return JSValue::encode(JSC::jsNumber(0));
  VM& vm = global->vm();
  char ip[INET6_ADDRSTRLEN] = {0};
  int port = 0;
  const char* family = "IPv4";
  if (addr.ss_family == AF_INET) {
    auto* in = reinterpret_cast<const sockaddr_in*>(&addr);
    uv_ip4_name(in, ip, sizeof(ip));
    port = ntohs(in->sin_port);
  } else if (addr.ss_family == AF_INET6) {
    auto* in6 = reinterpret_cast<const sockaddr_in6*>(&addr);
    uv_ip6_name(in6, ip, sizeof(ip));
    port = ntohs(in6->sin6_port);
    family = "IPv6";
  }
  SetProperty(global, out, "address", NewString(vm, ip));
  SetProperty(global, out, "port", JSC::jsNumber(port));
  SetProperty(global, out, "family", NewString(vm, family));
  return JSValue::encode(JSC::jsNumber(0));
}

// Convert libuv's platform-dependent uv_os_fd_t (int on POSIX, HANDLE on Win).
template <typename T>
int OsFdToInt(T os_fd) {
  if constexpr (std::is_pointer_v<T>) {
    return static_cast<int>(reinterpret_cast<intptr_t>(os_fd));
  } else {
    return static_cast<int>(os_fd);
  }
}

// bufferSize(id, size, is_recv, out) -> effective buffer size (Node's
// UDP_HANDLE::BufferSize returns the getsockopt value), negative uv status on
// failure. Mirrors Node: setsockopt when size > 0, then getsockopt the
// effective value. `out` is Node's ctx object (diagnostics only).
EncodedJSValue js_bufferSize(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(UV_ENOTSOCK));
  int32_t size = static_cast<int32_t>(frame->argument(1).toNumber(global));
  bool is_recv = frame->argument(2).toNumber(global) != 0;
  int optname = is_recv ? SO_RCVBUF : SO_SNDBUF;
  uv_os_fd_t os_fd;
  if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &os_fd) != 0)
    return JSValue::encode(JSC::jsNumber(UV_ENOTSOCK));
  int fd = OsFdToInt(os_fd);
  if (size != 0) {
    int val = size;
    if (setsockopt(fd, SOL_SOCKET, optname, &val, sizeof(val)) != 0)
      return JSValue::encode(JSC::jsNumber(UV__ERR(errno)));
  }
  int val = 0;
  socklen_t len = sizeof(val);
  if (getsockopt(fd, SOL_SOCKET, optname, &val, &len) != 0)
    return JSValue::encode(JSC::jsNumber(UV__ERR(errno)));
  JSValue out_v = frame->argument(3);
  JSObject* out = dynamicDowncast<JSObject>(out_v);
  if (out) SetProperty(global, out, "size", JSC::jsNumber(val));
  return JSValue::encode(JSC::jsNumber(val));
}

// getSendQueueSize(id) / getSendQueueCount(id) -> number (Node's udp_wrap).
EncodedJSValue js_getSendQueueSize(JSGlobalObject* global,
                                   JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  return JSValue::encode(
      JSC::jsNumber(s ? static_cast<double>(s->send_queue_size) : 0));
}
EncodedJSValue js_getSendQueueCount(JSGlobalObject* global,
                                    JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  return JSValue::encode(
      JSC::jsNumber(s ? static_cast<double>(s->send_queue_count) : 0));
}

// setMulticastInterface(id, address) -> uv status. libuv 1.48's
// uv_udp_set_multicast_interface takes the interface address as a string
// (family sniffed internally; there is no ...6 variant).
EncodedJSValue js_setMulticastInterface(JSGlobalObject* global,
                                        JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(UV_ENOTCONN));
  std::string host = ToUtf8(global, frame->argument(1));
  // Node's UDPWrap::SetMulticastInterface validates that the address parses
  // as an IP of the socket's family (a v4 socket rejects a v6 literal and
  // vice versa) before handing it to libuv.
  if (!host.empty()) {
    bool looks_v6 = host.find(':') != std::string::npos;
    if ((s->family == 6 && !looks_v6) || (s->family == 4 && looks_v6)) {
      return JSValue::encode(JSC::jsNumber(UV_EINVAL));
    }
  }
  return JSValue::encode(
      JSC::jsNumber(uv_udp_set_multicast_interface(s->handle, host.c_str())));
}

// addSourceSpecificMembership(id, group, iface, source) / drop... -> uv status.
// Mirrors Node's udp_wrap add/dropSourceSpecificMembership(sourceAddress,
// groupAddress, interfaceAddress) order: JS passes (source, group, iface);
// libuv's uv_udp_set_source_membership is (group, iface, source).
static int SetSourceSpecific(JSC::JSGlobalObject* global, JSC::CallFrame* frame,
                             uv_membership membership) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return UV_ENOTCONN;
  std::string source = ToUtf8(global, frame->argument(1));
  std::string group = ToUtf8(global, frame->argument(2));
  std::string iface = ToUtf8(global, frame->argument(3));
  return uv_udp_set_source_membership(
      s->handle, group.c_str(), iface.empty() ? nullptr : iface.c_str(),
      source.c_str(), membership);
}

EncodedJSValue js_addSourceSpecificMembership(JSGlobalObject* global,
                                              JSC::CallFrame* frame) {
  return JSValue::encode(JSC::jsNumber(
      SetSourceSpecific(global, frame, UV_JOIN_GROUP)));
}
EncodedJSValue js_dropSourceSpecificMembership(JSGlobalObject* global,
                                               JSC::CallFrame* frame) {
  return JSValue::encode(JSC::jsNumber(
      SetSourceSpecific(global, frame, UV_LEAVE_GROUP)));
}

// setMembership(id, multicast_address, interface_address, is_join, family, ttl,
// loop) — UV_UDP_REUSEADDR not required for the dns tests.
EncodedJSValue js_setMembership(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(-1));
  std::string group = ToUtf8(global, frame->argument(1));
  std::string iface = ToUtf8(global, frame->argument(2));
  int is_join = frame->argument(3).isTrue() || !frame->argument(3).isFalse() ? 1 : 0;
  // uv_udp_set_membership handles IPv4 and IPv6 multicast groups — libuv
  // sniffs the family from the group string (this libuv has no
  // uv_udp_set_membership6).
  int rc = uv_udp_set_membership(s->handle, group.c_str(),
                                 iface.empty() ? nullptr : iface.c_str(),
                                 is_join ? UV_JOIN_GROUP : UV_LEAVE_GROUP);
  return JSValue::encode(JSC::jsNumber(rc));
}

EncodedJSValue js_setBroadcast(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(-1));
  int on = frame->argument(1).isTrue() || !frame->argument(1).isFalse() ? 1 : 0;
  return JSValue::encode(JSC::jsNumber(uv_udp_set_broadcast(s->handle, on)));
}

EncodedJSValue js_setTTL(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(-1));
  int ttl = static_cast<int32_t>(frame->argument(1).toNumber(global));
  return JSValue::encode(JSC::jsNumber(uv_udp_set_ttl(s->handle, ttl)));
}

EncodedJSValue js_setMulticastTTL(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(-1));
  int ttl = static_cast<int32_t>(frame->argument(1).toNumber(global));
  return JSValue::encode(JSC::jsNumber(uv_udp_set_multicast_ttl(s->handle, ttl)));
}

EncodedJSValue js_setMulticastLoop(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(-1));
  int on = frame->argument(1).isTrue() || !frame->argument(1).isFalse() ? 1 : 0;
  return JSValue::encode(JSC::jsNumber(uv_udp_set_multicast_loop(s->handle, on)));
}

// getsockname(id, out) -> uv status. Node's shape: out.address (string),
// out.port, out.family ('IPv4'/'IPv6'). Returns 0 on success; JS wraps the
// negative status into ErrnoException(err, 'getsockname') (e.g. EBADF once
// uv_close has run, matching Node's test-dgram-address).
EncodedJSValue js_getSockName(JSGlobalObject* global, JSC::CallFrame* frame) {
  UdpSocket* s = Find(frame, global);
  if (!s || !s->handle)
    return JSValue::encode(JSC::jsNumber(UV_EBADF));
  sockaddr_storage addr;
  int len = sizeof(addr);
  int rc = uv_udp_getsockname(s->handle, reinterpret_cast<sockaddr*>(&addr), &len);
  if (rc != 0) return JSValue::encode(JSC::jsNumber(rc));
  VM& vm = global->vm();
  char ip[INET6_ADDRSTRLEN] = {0};
  int port = 0;
  std::string family;
  if (addr.ss_family == AF_INET) {
    auto* in = reinterpret_cast<const sockaddr_in*>(&addr);
    uv_ip4_name(in, ip, sizeof(ip));
    port = ntohs(in->sin_port);
    family = "IPv4";
  } else if (addr.ss_family == AF_INET6) {
    auto* in6 = reinterpret_cast<const sockaddr_in6*>(&addr);
    uv_ip6_name(in6, ip, sizeof(ip));
    port = ntohs(in6->sin6_port);
    family = "IPv6";
  } else {
    return JSValue::encode(JSC::jsNumber(UV_EAFNOSUPPORT));
  }
  JSValue out_v = frame->argument(1);
  JSObject* out = dynamicDowncast<JSObject>(out_v);
  if (out) {
    SetProperty(global, out, "address", NewString(vm, ip));
    SetProperty(global, out, "port", JSC::jsNumber(port));
    SetProperty(global, out, "family", NewString(vm, family));
  }
  return JSValue::encode(JSC::jsNumber(0));
}

// ---------------------------------------------------------------------------
// DrainUdp — loop tick hook, JSC lock held.
// ---------------------------------------------------------------------------

// After a JS callback: if it threw, route the value to process._fatalException
// (which prints the stack and exits 1). Mirrors binding_net.cpp DrainAll so a
// throw inside a dgram event handler is never swallowed.
static void ThrowOrFatal(JSC::JSGlobalObject* global, JSC::ThrowScope& scope,
                         JSValue fatal) {
  JSValue exception = scope.exception();
  if (!exception) return;
  scope.tryClearException();
  // Unwrap JSC::Exception to the thrown value so _fatalException sees the
  // Error (ex.stack / ex.message populated).
  if (exception.isCell() && !exception.isObject()) {
    if (auto* cell = exception.asCell();
        cell->classInfo() != nullptr &&
        cell->classInfo()->className == WTF::String::fromUTF8("Exception")) {
      exception = static_cast<JSC::Exception*>(cell)->value();
    }
  }
  JSC::CallData fatal_data = JSC::getCallData(fatal);
  if (fatal_data.type == JSC::CallData::Type::None) return;
  JSC::VM& vm = global->vm();
  JSC::ThrowScope fscope = DECLARE_THROW_SCOPE(vm);
  JSC::MarkedArgumentBuffer fargv;
  fargv.append(exception);
  JSC::call(global, fatal, fatal_data, jsUndefined(), JSC::ArgList(fargv));
  if (fscope.exception()) fscope.tryClearException();
}

void DrainUdpQueue(JSC::JSGlobalObject* global) {
  VM& vm = global->vm();
  std::vector<std::pair<UdpSocket*, std::vector<UdpEvent>>> batch;
  std::vector<int32_t> to_erase;
  for (auto& [id, s] : g_udp) {
    if (s->closed) to_erase.push_back(id);
#if defined(CORK_ENABLE_RUST)
    if (cork_rust_udp_queue_is_empty(s->rust_events)) continue;
    CorkRustUdpEvent* raw = nullptr;
    size_t count = 0;
    cork_rust_udp_queue_drain(s->rust_events, &raw, &count);
    std::vector<UdpEvent> evs;
    evs.reserve(count);
    for (size_t i = 0; i < count; ++i) {
      std::string addr = raw[i].address ? std::string(raw[i].address) : std::string();
      std::vector<uint8_t> bytes;
      if (raw[i].data && raw[i].len > 0) {
        bytes.assign(raw[i].data, raw[i].data + raw[i].len);
      }
      JSC::Strong<JSC::Unknown> req_strong;
      if (raw[i].req_ptr) {
        auto* sp = static_cast<JSC::Strong<JSC::Unknown>*>(raw[i].req_ptr);
        req_strong = std::move(*sp);
        delete sp;
      }
      evs.push_back(UdpEvent{raw[i].type, raw[i].code, raw[i].extra, raw[i].bytes,
                             std::move(addr), std::move(bytes), std::move(req_strong)});
    }
    cork_rust_udp_events_free(raw, count);
    batch.emplace_back(s.get(), std::move(evs));
#else
    if (s->events.empty()) continue;
    batch.emplace_back(s.get(), std::move(s->events));
    s->events.clear();
#endif
  }
  // Exception parity with Node (mirrors binding_net.cpp DrainAll): a throw in
  // a 'message'/'error' handler is an uncaught exception (process._fatalException
  // → print stack + exit 1). Swallowing it leaves the socket half-torn-down and
  // the process hangs — the wave4 dgram timeout class.
  JSValue process_v = GetProperty(global, global, "process");
  JSValue fatal = {};
  if (process_v.isObject()) {
    if (JSObject* process_obj = dynamicDowncast<JSObject>(process_v))
      fatal = GetProperty(global, process_obj, "_fatalException");
  }
  for (auto& [s, events] : batch) {
    JSValue js = s->js.get();
    if (!js.isObject()) { events.clear(); continue; }
    JSObject* js_obj = dynamicDowncast<JSObject>(js);
    JSValue fn = GetProperty(global, js_obj, "_onUdpEvent");
    JSC::CallData call_data = JSC::getCallData(fn);
    if (call_data.type == JSC::CallData::Type::None) { events.clear(); continue; }
    for (UdpEvent& ev : events) {
      if (ev.type == 1 && ev.req) {
        // Node's udp_wrap contract: req.oncomplete(status, bytes) fires on the
        // SendWrap itself (not via the socket handle), with status 0 mapped to
        // err = null.
        JSValue req_v = ev.req.get();
        JSObject* req = req_v.isObject() ? dynamicDowncast<JSObject>(req_v)
                                         : nullptr;
        if (req) {
          JSValue oncomplete = GetProperty(global, req, "oncomplete");
          JSC::CallData oc_data = JSC::getCallData(oncomplete);
          if (oc_data.type != JSC::CallData::Type::None) {
            JSC::MarkedArgumentBuffer argv;
            argv.append(ev.code == 0 ? JSValue(jsNull())
                                     : JSC::jsNumber(ev.code));
            argv.append(JSC::jsNumber(ev.bytes));
            JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
            JSC::call(global, oncomplete, oc_data, req, JSC::ArgList(argv));
            ThrowOrFatal(global, scope, fatal);
          }
        }
        continue;
      }
      JSC::MarkedArgumentBuffer argv;
      argv.append(JSC::jsNumber(ev.type));
      if (ev.type == 0) {
        // Node's OnRecv allocates a (possibly zero-length) FastBuffer for
        // every nread >= 0 — a zero-length datagram is a 'message' with an
        // empty buffer, not a null (test-dgram-send-empty-*).
        argv.append(NewUint8ArrayFrom(global, ev.data.data(), ev.data.size()));
        argv.append(JSC::jsNumber(ev.code));      // remote port
        argv.append(JSC::jsNumber(ev.extra));     // remote family
        argv.append(NewString(vm, ev.address));   // remote address
      } else {
        // type 2 (close) / type 3 (recv error): code carries the uv status.
        argv.append(jsNull());
        argv.append(JSC::jsNumber(ev.code));
        argv.append(JSC::jsNumber(ev.extra));
        argv.append(jsNull());
      }
      JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
      JSC::call(global, fn, call_data, js, JSC::ArgList(argv));
      ThrowOrFatal(global, scope, fatal);
    }
  }
  for (int32_t id : to_erase) g_udp.erase(id);
}

// ---------------------------------------------------------------------------
// internalBinding('uv') — UV_* error-code constants (Node's uv binding).
// ---------------------------------------------------------------------------
EncodedJSValue ProvideUv(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  JSObject* binding = JSC::constructEmptyObject(global, global->objectPrototype());
  auto add = [&](const char* prop, double value) {
    SetProperty(global, binding, prop, JSC::jsNumber(value));
  };
  // libuv error codes (from uv/errno.h; negative).
  add("UV_E2BIG", UV_E2BIG);
  add("UV_EACCES", UV_EACCES);
  add("UV_EADDRINUSE", UV_EADDRINUSE);
  add("UV_EADDRNOTAVAIL", UV_EADDRNOTAVAIL);
  add("UV_EAFNOSUPPORT", UV_EAFNOSUPPORT);
  add("UV_EAGAIN", UV_EAGAIN);
  add("UV_EBADF", UV_EBADF);
  add("UV_EBUSY", UV_EBUSY);
  add("UV_ECANCELED", UV_ECANCELED);
  add("UV_ECONNABORTED", UV_ECONNABORTED);
  add("UV_ECONNREFUSED", UV_ECONNREFUSED);
  add("UV_ECONNRESET", UV_ECONNRESET);
  add("UV_EDESTADDRREQ", UV_EDESTADDRREQ);
  add("UV_EEXIST", UV_EEXIST);
  add("UV_EFAULT", UV_EFAULT);
  add("UV_EHOSTUNREACH", UV_EHOSTUNREACH);
  add("UV_EINTR", UV_EINTR);
  add("UV_EINVAL", UV_EINVAL);
  add("UV_EISCONN", UV_EISCONN);
  add("UV_EISDIR", UV_EISDIR);
  add("UV_ELOOP", UV_ELOOP);
  add("UV_EMFILE", UV_EMFILE);
  add("UV_EMLINK", UV_EMLINK);
  add("UV_EMSGSIZE", UV_EMSGSIZE);
  add("UV_ENAMETOOLONG", UV_ENAMETOOLONG);
  add("UV_ENETDOWN", UV_ENETDOWN);
  add("UV_ENETUNREACH", UV_ENETUNREACH);
  add("UV_ENFILE", UV_ENFILE);
  add("UV_ENOBUFS", UV_ENOBUFS);
  add("UV_ENODEV", UV_ENODEV);
  add("UV_ENOENT", UV_ENOENT);
  add("UV_ENOMEM", UV_ENOMEM);
  add("UV_ENONET", UV_ENONET);
  add("UV_ENOSPC", UV_ENOSPC);
  add("UV_ENOSYS", UV_ENOSYS);
  add("UV_ENOTCONN", UV_ENOTCONN);
  add("UV_ENOTDIR", UV_ENOTDIR);
  add("UV_ENOTEMPTY", UV_ENOTEMPTY);
  add("UV_ENOTSOCK", UV_ENOTSOCK);
  add("UV_ENOTSUP", UV_ENOTSUP);
  add("UV_ENOTTY", UV_ENOTTY);
  add("UV_ENXIO", UV_ENXIO);
  add("UV_EPERM", UV_EPERM);
  add("UV_EPIPE", UV_EPIPE);
  add("UV_EPROTO", UV_EPROTO);
  add("UV_ESPIPE", UV_ESPIPE);
  add("UV_ESRCH", UV_ESRCH);
  add("UV_ETIMEDOUT", UV_ETIMEDOUT);
  add("UV_ETXTBSY", UV_ETXTBSY);
  add("UV_EXDEV", UV_EXDEV);
  // UV_ENOTFOUND is Node's own addition (not in libuv's errno.h): -3007.
  add("UV_ENOTFOUND", -3007);
  add("UV_EAI_ADDRFAMILY", UV_EAI_ADDRFAMILY);
  add("UV_EAI_AGAIN", UV_EAI_AGAIN);
  add("UV_EAI_BADFLAGS", UV_EAI_BADFLAGS);
  add("UV_EAI_BADHINTS", UV_EAI_BADHINTS);
  add("UV_EAI_CANCELED", UV_EAI_CANCELED);
  add("UV_EAI_FAIL", UV_EAI_FAIL);
  add("UV_EAI_FAMILY", UV_EAI_FAMILY);
  add("UV_EAI_MEMORY", UV_EAI_MEMORY);
  add("UV_EAI_NODATA", UV_EAI_NODATA);
  add("UV_EAI_NONAME", UV_EAI_NONAME);
  add("UV_EAI_OVERFLOW", UV_EAI_OVERFLOW);
  add("UV_EAI_PROTOCOL", UV_EAI_PROTOCOL);
  add("UV_EAI_SERVICE", UV_EAI_SERVICE);
  add("UV_EAI_SOCKTYPE", UV_EAI_SOCKTYPE);
  add("UV_EOF", UV_EOF);
  add("UV_UNKNOWN", UV_UNKNOWN);
  // bind() flags (Node exposes these as constants.os / udp_wrap constants).
  add("UV_UDP_REUSEADDR", UV_UDP_REUSEADDR);
  // UV_UDP_REUSEPORT was added upstream after libuv 1.48; libuv's uv__udp_bind
  // honors SO_REUSEPORT when UV_UDP_REUSEPORT (64) is set on Linux 3.9+, and
  // ignores it otherwise. Node 24's dgram passes the flag through as-is.
  add("UV_UDP_REUSEPORT", 64);
  add("UV_UDP_IPV6ONLY", UV_UDP_IPV6ONLY);
  SetProperty(global, binding, "if_nametoindex",
              JSFunction::create(global->vm(), global, 1,
                                 WTF::String::fromUTF8("if_nametoindex"),
                                 js_if_nametoindex,
                                 JSC::ImplementationVisibility::Public));
  return JSValue::encode(binding);
}

// ---------------------------------------------------------------------------
// Providers.
// ---------------------------------------------------------------------------
EncodedJSValue ProvideUdp(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding = JSC::constructEmptyObject(global, global->objectPrototype());
  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };
  add("create", js_create);
  add("setJSObject", js_setJSObject);
  add("clearJSObject", js_clearJSObject);
  add("bind", js_bind);
  add("send", js_send);
  add("recvStart", js_recvStart);
  add("recvStop", js_recvStop);
  add("close", js_close);
  add("ref", js_ref);
  add("unref", js_unref);
  add("setMembership", js_setMembership);
  add("setBroadcast", js_setBroadcast);
  add("setTTL", js_setTTL);
  add("setMulticastTTL", js_setMulticastTTL);
  add("setMulticastLoop", js_setMulticastLoop);
  add("setMulticastInterface", js_setMulticastInterface);
  add("addSourceSpecificMembership", js_addSourceSpecificMembership);
  add("dropSourceSpecificMembership", js_dropSourceSpecificMembership);
  add("getSockName", js_getSockName);
  add("getPeerName", js_getPeerName);
  add("connect", js_connect);
  add("disconnect", js_disconnect);
  add("open", js_open);
  add("hasRef", js_hasRef);
  add("bufferSize", js_bufferSize);
  add("getSendQueueSize", js_getSendQueueSize);
  add("getSendQueueCount", js_getSendQueueCount);
  // SendWrap constructor. Mirrors binding_cares' req-wraps: JSFunction::create
  // with a normal prototype so `new SendWrap()` yields a plain object; JS
  // stores {callback, oncomplete, list, address, port} on it and the native
  // side keys the send by the JS `id` property (assigned via
  // Object.defineProperty, like Node's SendWrap field).
  auto add_fn = [&](const char* prop, JSC::NativeFunction fn, int length) {
    JSValue f = JSFunction::create(vm, global, length,
                                   WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public);
    JSObject* fobj = dynamicDowncast<JSObject>(f);
    if (fobj) {
      JSObject* proto = JSC::constructEmptyObject(global, global->objectPrototype());
      fobj->putDirect(vm, JSC::Identifier::fromString(vm, "prototype"_s),
                      proto, 0);
    }
    SetProperty(global, binding, prop, f);
  };
  add_fn("SendWrap", js_send_wrap_ctor, 0);
  return JSValue::encode(binding);
}

}  // namespace

// Drain hook called from the engine loop tick (JSC lock held).
void DrainUdp(JSC::JSGlobalObject* global) {
  thread_local bool draining = false;
  if (draining) return;
  draining = true;
  DrainUdpQueue(global);
  draining = false;
}

const BindingRegistrar kUdpRegistrar("udp", ProvideUdp);
const BindingRegistrar kUvRegistrar("uv", ProvideUv);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
