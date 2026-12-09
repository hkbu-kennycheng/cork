// Cork — internalBinding('net') and internalBinding('dns').
// See lib/net.js and lib/dns.js for the JS contract.
//
// Architecture (mirrors lib/timers.cpp's split):
//   * libuv callbacks (connect / read / write / close / getaddrinfo) run on
//     the uv thread / loop thread WITHOUT the JSC lock. They never touch JS.
//     They append NetEvent/DnsEvent records to per-socket/per-request queues.
//   * DrainNet() / DrainDns() are called from the engine's loop tick hook with
//     the JSC lock held and invoke the JS side:
//       socket._onNetEvent(type, data, code, extra)
//       dns callback(err, ...)
//
// x32 async I/O memory rule: write() copies the JS buffer into a heap
// std::vector owned by the uv_write_t; the raw uint8_t* never crosses a tick.
// Read paths allocate a fresh 64 KiB buffer per alloc and copy the received
// bytes into the event queue, so a UV allocation is never handed to JS.
//
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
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
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/VM.h>

#include <arpa/inet.h>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <memory>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <string>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <unordered_map>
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
using JSC::jsUndefined;
using JSC::VM;

// ---------------------------------------------------------------------------
// Net state.
// ---------------------------------------------------------------------------
struct NetEvent {
  int16_t type = 0;   // see JS contract in lib/net.js
  int32_t code = 0;
  int32_t extra = 0;
  std::vector<uint8_t> data;
};

struct NetSocket {
  uv_stream_t* handle = nullptr;  // uv_tcp_t* / uv_pipe_t* (cast as needed)
  bool is_pipe = false;
  bool reuse_port = false;
  bool reading = false;
  bool closing = false;
  bool closed = false;
  CorkRustNetEventQueue* rust_events = nullptr;
  NetSocket() : rust_events(cork_rust_net_queue_new()) {}
  ~NetSocket() {
    if (rust_events) {
      cork_rust_net_queue_free(rust_events);
      rust_events = nullptr;
    }
  }
  JSC::Strong<JSC::Unknown> js;   // JS socket object (Strong, GC-safe)
  uv_getaddrinfo_t* addr_req = nullptr;
  uv_connect_t connect_req{};
  sockaddr_storage connect_addr{};
  int addr_len = 0;
  int32_t id = 0;
  // process._getActiveHandles() registry id (0 = unregistered). net.js
  // registers the socket object via binding_net.registerHandle after
  // setJSObject; the registry entry is unregistered when the uv handle
  // finishes closing (DrainAll erase pass, JSC lock held).
  int64_t active_id = 0;
  // Budget for consecutive synchronous uv_try_write calls before yielding to
  // the event loop via async uv_write. Prevents tight JS write loops (e.g.
  // Readable/iterable HTTP bodies) from starving the event loop on loopback.
  size_t sync_try_write_bytes = 0;
  uint32_t sync_try_write_count = 0;
};

thread_local std::unordered_map<int32_t, std::unique_ptr<NetSocket>> g_sockets;

struct WriteReq {
  uv_write_t req;
  int32_t socket_id = 0;
  int32_t token = 0;
  std::vector<uint8_t> data;
};

void EnqueueEvent(NetSocket* s, int16_t type, int32_t code, int32_t extra,
                  std::vector<uint8_t> data = {}) {
  cork_rust_net_queue_push(s->rust_events, type, code, extra,
                           data.empty() ? nullptr : data.data(), data.size());
}

void PushErrorEvent(NetSocket* s, int32_t uv_err) {
  EnqueueEvent(s, 4, uv_err, 0);
}

int32_t NewSocketId() {
  return cork_rust_net_next_socket_id();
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

void OnRead(uv_stream_t* stream, ssize_t nread, const uv_buf_t* buf) {
  auto* s = static_cast<NetSocket*>(stream->data);
  if (!s) { delete[] buf->base; return; }
  if (nread > 0) {
    s->sync_try_write_bytes = 0;
    s->sync_try_write_count = 0;
    std::vector<uint8_t> data(buf->base, buf->base + nread);
    EnqueueEvent(s, 0, 0, 0, std::move(data));
  } else if (nread < 0) {
    if (nread == UV_EOF) {
      EnqueueEvent(s, 3, 0, 0);  // remote EOF
    } else {
      EnqueueEvent(s, 4, static_cast<int32_t>(nread), 0);  // read error
    }
  }
  delete[] buf->base;
}

void OnWrite(uv_write_t* req, int status) {
  auto* w = static_cast<WriteReq*>(req->data);
  auto it = g_sockets.find(w->socket_id);
  if (it != g_sockets.end()) {
    it->second->sync_try_write_bytes = 0;
    it->second->sync_try_write_count = 0;
    EnqueueEvent(it->second.get(), 6, status, w->token);
  }
  // Note: uv_write may invoke this callback synchronously (e.g. on a closed
  // stream), so callers must not touch `w` after uv_write() returns.
  delete w;
}

void OnShutdown(uv_shutdown_t* req, int status) {
  auto* s = static_cast<NetSocket*>(req->data);
  EnqueueEvent(s, 7, status, 0);
  delete req;
}

void OnClose(uv_handle_t* handle) {
  auto* s = static_cast<NetSocket*>(handle->data);
  EnqueueEvent(s, 2, 0, s->id);
  // The uv handle is fully closed: free the heap stream (type-aware delete —
  // uv_tcp_t/uv_pipe_t are not polymorphic), then drop the NetSocket. The
  // queued close event survives until the next DrainNet.
  if (s->is_pipe) delete reinterpret_cast<uv_pipe_t*>(s->handle);
  else delete reinterpret_cast<uv_tcp_t*>(s->handle);
  s->handle = nullptr;
  s->closed = true;
}

void OnConnect(uv_connect_t* req, int status) {
  auto* s = static_cast<NetSocket*>(req->data);
  // `extra` = the socket id so the JS side can ignore completions for a
  // handle it already retired (happy-eyeballs attempts).
  EnqueueEvent(s, 1, status, s->id);
}

void OnConnection(uv_stream_t* server, int status) {
  auto* s = static_cast<NetSocket*>(server->data);
  if (!s) return;
  if (status < 0) { EnqueueEvent(s, 4, status, 0); return; }

  // Accept the incoming connection into a fresh stream.
  uv_stream_t* client = s->is_pipe
      ? reinterpret_cast<uv_stream_t*>(new uv_pipe_t)
      : reinterpret_cast<uv_stream_t*>(new uv_tcp_t);
  client->data = nullptr;
  int rc = s->is_pipe
      ? uv_pipe_init(server->loop, reinterpret_cast<uv_pipe_t*>(client), 0)
      : uv_tcp_init(server->loop, reinterpret_cast<uv_tcp_t*>(client));
  if (rc != 0) {
    delete client;
    EnqueueEvent(s, 4, rc, 0);
    return;
  }
  rc = uv_accept(server, client);
  if (rc != 0) {
    uv_close(reinterpret_cast<uv_handle_t*>(client), [](uv_handle_t* h) {
      auto* ns = static_cast<NetSocket*>(h->data);
      bool pipe = ns && ns->is_pipe;
      if (pipe) delete reinterpret_cast<uv_pipe_t*>(h);
      else delete reinterpret_cast<uv_tcp_t*>(h);
    });
    EnqueueEvent(s, 4, rc, 0);
    return;
  }

  auto as = std::make_unique<NetSocket>();
  as->id = NewSocketId();
  as->handle = client;
  as->is_pipe = s->is_pipe;
  client->data = as.get();
  int32_t accepted_id = as->id;
  g_sockets.emplace(as->id, std::move(as));
  EnqueueEvent(s, 5, 0, accepted_id);
}

// ---------------------------------------------------------------------------
// JS-facing API.
// ---------------------------------------------------------------------------
EncodedJSValue js_createTcp(JSGlobalObject* global, JSC::CallFrame* frame) {
  (void)global;
  int type = static_cast<int32_t>(frame->argument(0).toNumber(global));
  auto s = std::make_unique<NetSocket>();
  s->id = NewSocketId();
  s->is_pipe = (type == 1);
  uv_stream_t* h = nullptr;
  if (s->is_pipe) {
    auto* p = new uv_pipe_t;
    uv_pipe_init(event_loop(), p, 0);
    h = reinterpret_cast<uv_stream_t*>(p);
  } else {
    auto* t = new uv_tcp_t;
    uv_tcp_init(event_loop(), t);
    h = reinterpret_cast<uv_stream_t*>(t);
  }
  s->handle = h;
  h->data = s.get();
  int32_t id = s->id;
  g_sockets.emplace(id, std::move(s));
  return JSValue::encode(JSC::jsNumber(id));
}

NetSocket* Find(JSC::CallFrame* frame, JSGlobalObject* global, int index = 0) {
  int32_t id = static_cast<int32_t>(frame->argument(index).toNumber(global));
  auto it = g_sockets.find(id);
  if (it == g_sockets.end()) return nullptr;
  return it->second.get();
}

EncodedJSValue js_setJSObject(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s) return JSValue::encode(JSC::jsBoolean(false));
  s->js = JSC::Strong<JSC::Unknown>(global->vm(), frame->argument(1));
  return JSValue::encode(JSC::jsBoolean(true));
}

EncodedJSValue js_clearJSObject(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (s) s->js.clear();
  return JSValue::encode(jsUndefined());
}

// registerHandle(id, type): net.js calls this right after setJSObject so the
// socket joins process._getActiveHandles(). The registry Strong holds the JS
// socket object (same object net.js passed to setJSObject).
EncodedJSValue js_registerHandle(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || s->active_id != 0) return JSValue::encode(JSC::jsNumber(-1));
  JSValue js = s->js.get();
  if (!js.isObject()) return JSValue::encode(JSC::jsNumber(-1));
  std::string type = ToUtf8(global, frame->argument(1));
  s->active_id = RegisterActiveResource(global, js, type.c_str(), true);
  return JSValue::encode(JSC::jsNumber(0));
}

// connectTCP(id, host, port, family) — resolves via uv_getaddrinfo (thread
// pool), then uv_connect. connectPipe(id, path) connects a unix socket.
// family: 0 = v4, 6 = v6 (AF_INET6), 4 reserved/unused.
void OnAddrInfo(uv_getaddrinfo_t* req, int status, struct addrinfo* res) {
  auto* s = static_cast<NetSocket*>(req->data);
  delete s->addr_req;
  s->addr_req = nullptr;
  if (status == UV_ECANCELED) return;  // socket was destroyed; drop the request
  // A close() during resolution makes the connect moot: free and bail.
  if (s->closing || s->closed) {
    if (res) uv_freeaddrinfo(res);
    return;
  }
  if (status < 0 || !res) {
    EnqueueEvent(s, 1, status < 0 ? status : UV_ENOENT, s->id);
    return;
  }
  memcpy(&s->connect_addr, res->ai_addr, res->ai_addrlen);
  s->addr_len = static_cast<int>(res->ai_addrlen);
  uv_freeaddrinfo(res);
  int rc = uv_tcp_connect(&s->connect_req, reinterpret_cast<uv_tcp_t*>(s->handle),
                          reinterpret_cast<const sockaddr*>(&s->connect_addr),
                          OnConnect);
  if (rc != 0) EnqueueEvent(s, 1, rc, s->id);
}

EncodedJSValue js_connect(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s) { Throw(global, NewError(global, "net: invalid socket handle")); return JSValue::encode(jsUndefined()); }
  std::string host = ToUtf8(global, frame->argument(1));
  int32_t port = static_cast<int32_t>(frame->argument(2).toNumber(global));
  int32_t family = static_cast<int32_t>(frame->argument(3).toNumber(global));

  s->connect_req.data = s;
  // Resolve through the thread pool; the uv callback fills connect_addr and
  // calls uv_connect (uv callbacks run on the loop thread, no JSC).
  auto* req = new uv_getaddrinfo_t;
  req->data = s;
  s->addr_req = req;
  char service[16];
  snprintf(service, sizeof(service), "%d", static_cast<int>(port));
  struct addrinfo hints = {};
  hints.ai_family = (family == 6) ? AF_INET6 : AF_INET;
  hints.ai_socktype = SOCK_STREAM;
  int rc = uv_getaddrinfo(event_loop(), req, OnAddrInfo,
                          host.empty() ? "127.0.0.1" : host.c_str(), service,
                          &hints);
  if (rc != 0) {
    delete req;
    s->addr_req = nullptr;
    EnqueueEvent(s, 1, rc, s->id);
  }
  return JSValue::encode(jsUndefined());
}

std::string NormalizePipePath(const std::string& p) {
  if (p.empty() || p[0] == '\0' || p[0] == '/' || p.size() < sizeof(sockaddr_un::sun_path)) {
    return p;
  }
  std::error_code ec;
  auto abs = std::filesystem::absolute(p, ec);
  if (!ec) {
    std::string norm = abs.lexically_normal().string();
    if (norm.size() < sizeof(sockaddr_un::sun_path)) return norm;
  }
  return p;
}

EncodedJSValue js_connectPipe(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s) { Throw(global, NewError(global, "net: invalid socket handle")); return JSValue::encode(jsUndefined()); }
  std::string path = ToUtf8(global, frame->argument(1));
  uv_os_fd_t old_fd = -1;
  if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &old_fd) == 0 && old_fd >= 0) {
    int dup_fd = dup(static_cast<int>(old_fd));
    if (dup_fd >= 0) {
      uv_stream_t* old_handle = s->handle;
      old_handle->data = nullptr;
      uv_close(reinterpret_cast<uv_handle_t*>(old_handle), [](uv_handle_t* h) {
        delete reinterpret_cast<uv_pipe_t*>(h);
      });
      auto* new_pipe = new uv_pipe_t;
      uv_pipe_init(event_loop(), new_pipe, 0);
      new_pipe->data = s;
      s->handle = reinterpret_cast<uv_stream_t*>(new_pipe);
      uv_pipe_open(new_pipe, dup_fd);
    }
  }
  s->connect_req.data = s;
#if UV_VERSION_HEX >= 0x012e00
  std::string norm_path = NormalizePipePath(path);
  int crc = uv_pipe_connect2(&s->connect_req, reinterpret_cast<uv_pipe_t*>(s->handle),
                             norm_path.data(), norm_path.size(), UV_PIPE_NO_TRUNCATE, OnConnect);
  return JSValue::encode(JSC::jsNumber(crc));
#else
  uv_pipe_connect(&s->connect_req, reinterpret_cast<uv_pipe_t*>(s->handle),
                  path.c_str(), OnConnect);
  return JSValue::encode(JSC::jsNumber(0));
#endif
}

// bind(id, host, port, flags, family) — host '' => 0.0.0.0. Port 0 =>
// ephemeral. family: 6 => bind IPv6 (host '' => '::'); flags: 1 =>
// UV_TCP_IPV6ONLY. Returns 0 on success, negative UV/errno code otherwise
// (JS side maps to an exception; net.BoundSocket surfaces it synchronously).
EncodedJSValue js_bind(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s) { Throw(global, NewError(global, "net: invalid socket handle")); return JSValue::encode(jsUndefined()); }
  std::string host = ToUtf8(global, frame->argument(1));
  int32_t port = static_cast<int32_t>(frame->argument(2).toNumber(global));
  uint32_t flags = static_cast<uint32_t>(frame->argument(3).toNumber(global));
  int32_t family = static_cast<int32_t>(frame->argument(4).toNumber(global));
  int rc = 0;
  if (s->is_pipe) {
#if UV_VERSION_HEX >= 0x012e00
    std::string norm_host = NormalizePipePath(host);
    rc = uv_pipe_bind2(reinterpret_cast<uv_pipe_t*>(s->handle), norm_host.data(),
                       norm_host.size(), UV_PIPE_NO_TRUNCATE);
#else
    if (host.size() >= sizeof(sockaddr_un::sun_path)) {
      rc = UV_EINVAL;
    } else {
      rc = uv_pipe_bind(reinterpret_cast<uv_pipe_t*>(s->handle), host.c_str());
    }
#endif
  } else if (family == 6) {
    struct sockaddr_in6 addr6;
    if (uv_ip6_addr(host.empty() ? "::" : host.c_str(), port, &addr6) != 0) {
      Throw(global, NewError(global, "net: invalid IPv6 address"));
      return JSValue::encode(JSC::jsNumber(-1));
    }
    if (s->reuse_port) {
      int cur_fd = -1;
      if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &cur_fd) != 0 || cur_fd < 0) {
        int fd = socket(AF_INET6, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
        if (fd >= 0) {
          int on = 1;
          setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &on, sizeof(on));
          if (uv_tcp_open(reinterpret_cast<uv_tcp_t*>(s->handle), fd) != 0) close(fd);
        }
      }
    }
    rc = uv_tcp_bind(reinterpret_cast<uv_tcp_t*>(s->handle),
                     reinterpret_cast<const sockaddr*>(&addr6), flags);
  } else {
    struct sockaddr_in addr;
    if (uv_ip4_addr(host.empty() ? "0.0.0.0" : host.c_str(), port, &addr) != 0) {
      Throw(global, NewError(global, "net: invalid IPv4 address"));
      return JSValue::encode(JSC::jsNumber(-1));
    }
    if (s->reuse_port) {
      int cur_fd = -1;
      if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &cur_fd) != 0 || cur_fd < 0) {
        int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
        if (fd >= 0) {
          int on = 1;
          setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &on, sizeof(on));
          if (uv_tcp_open(reinterpret_cast<uv_tcp_t*>(s->handle), fd) != 0) close(fd);
        }
      }
    }
    rc = uv_tcp_bind(reinterpret_cast<uv_tcp_t*>(s->handle),
                     reinterpret_cast<const sockaddr*>(&addr), 0);
  }
  if (rc == 0 && !s->is_pipe) {
    // libuv defers bind errors like EADDRINUSE on uv_tcp_bind until getsockname/listen;
    // force uv_tcp_getsockname so net.BoundSocket surfaces EADDRINUSE synchronously.
    sockaddr_storage check_addr;
    int check_len = sizeof(check_addr);
    int gsrc = uv_tcp_getsockname(reinterpret_cast<uv_tcp_t*>(s->handle),
                                  reinterpret_cast<sockaddr*>(&check_addr), &check_len);
    if (gsrc < 0) rc = gsrc;
  }
  return JSValue::encode(JSC::jsNumber(rc));
}

EncodedJSValue js_listen(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s) { Throw(global, NewError(global, "net: invalid socket handle")); return JSValue::encode(jsUndefined()); }
  int backlog = static_cast<int32_t>(frame->argument(1).toNumber(global));
  if (backlog <= 0) backlog = 511;
  int rc = uv_listen(s->handle, backlog, OnConnection);
  return JSValue::encode(JSC::jsNumber(rc));
}

// listenFd(id, fd): open() the caller's fd (the libuv TCP ctor expects a file
// descriptor it OWNS and will close), then listen on it. A non-socket fd makes
// uv_tcp_open fail with EINVAL/ENOTSOCK — reported asynchronously by the caller
// (test-net-listen-fd0).
EncodedJSValue js_listenFd(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s) { Throw(global, NewError(global, "net: invalid socket handle")); return JSValue::encode(jsUndefined()); }
  int32_t fd = static_cast<int32_t>(frame->argument(1).toNumber(global));
  if (fd < 0) return JSValue::encode(JSC::jsNumber(UV_EINVAL));
  int dup_fd = dup(fd);
  if (dup_fd < 0) return JSValue::encode(JSC::jsNumber(UV_EBADF));
  int rc = uv_tcp_open(reinterpret_cast<uv_tcp_t*>(s->handle), dup_fd);
  if (rc != 0) {
    close(dup_fd);
    return JSValue::encode(JSC::jsNumber(rc));
  }
  rc = uv_listen(s->handle, 511, OnConnection);
  return JSValue::encode(JSC::jsNumber(rc));
}

EncodedJSValue js_readStart(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s) { Throw(global, NewError(global, "net: invalid socket handle")); return JSValue::encode(jsUndefined()); }
  if (!s->reading && !s->closing) {
    s->reading = true;
    int rc = uv_read_start(s->handle, OnAlloc, OnRead);
    if (rc != 0) {
      s->reading = false;
      Throw(global, NewSystemError(global, rc, "read_start", ""));
      return JSValue::encode(jsUndefined());
    }
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_readStop(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (s && s->reading) { s->reading = false; uv_read_stop(s->handle); }
  return JSValue::encode(jsUndefined());
}

// write(id, data) -> int32 token. The JS data is copied into a heap buffer
// owned by the WriteReq (no JS backing store crosses a tick).
EncodedJSValue js_write(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle || s->closing || s->closed) { return JSValue::encode(JSC::jsNumber(-1)); }
  const uint8_t* raw_ptr = nullptr;
  size_t raw_len = 0;
  uint8_t* buf = nullptr;
  JSValue data_v = frame->argument(1);
  std::string str;
  if (data_v.isString()) {
    str = ToUtf8(global, data_v);
    raw_ptr = reinterpret_cast<const uint8_t*>(str.data());
    raw_len = str.size();
  } else if (!GetBackingStore(data_v, &buf, &raw_len)) {
    Throw(global, NewError(global, "net: write data must be a string, Buffer, TypedArray, or ArrayBuffer"));
    return JSValue::encode(jsUndefined());
  } else {
    raw_ptr = buf;
  }

  constexpr size_t kMaxSyncTryWriteBytes = 128 * 1024;
  constexpr uint32_t kMaxSyncTryWriteCount = 4096;
  size_t offset = 0;
  if (s->handle->write_queue_size == 0 && raw_len > 0 &&
      s->sync_try_write_bytes < kMaxSyncTryWriteBytes &&
      s->sync_try_write_count < kMaxSyncTryWriteCount) {
    uv_buf_t try_iov = uv_buf_init(const_cast<char*>(reinterpret_cast<const char*>(raw_ptr)),
                                   static_cast<unsigned int>(raw_len));
    int n = uv_try_write(s->handle, &try_iov, 1);
    if (n == static_cast<int>(raw_len)) {
      s->sync_try_write_bytes += raw_len;
      s->sync_try_write_count += 1;
      return JSValue::encode(JSC::jsNumber(0));
    }
    if (n > 0 && static_cast<size_t>(n) < raw_len) {
      offset = static_cast<size_t>(n);
    }
  }

  std::vector<uint8_t> data(raw_ptr + offset, raw_ptr + raw_len);

  auto* w = new WriteReq;
  w->socket_id = s->id;
  w->token = cork_rust_net_next_write_token();
  w->data = std::move(data);
  w->req.data = w;
  const int32_t token = w->token;
  uv_buf_t iov = uv_buf_init(reinterpret_cast<char*>(w->data.data()),
                              static_cast<unsigned int>(w->data.size()));
  int rc = uv_write(&w->req, s->handle, &iov, 1, OnWrite);
  if (rc != 0) {
    delete w;
    EnqueueEvent(s, 6, rc, token);
    return JSValue::encode(JSC::jsNumber(token));
  }
  return JSValue::encode(JSC::jsNumber(token));
}

EncodedJSValue js_shutdownWrite(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle || s->closing || s->closed) return JSValue::encode(jsUndefined());
  auto* req = new uv_shutdown_t;
  req->data = s;
  int rc = uv_shutdown(req, s->handle, OnShutdown);
  if (rc != 0) {
    delete req;
    EnqueueEvent(s, 7, rc, 0);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_close(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (s && !s->closing) {
    s->closing = true;
    if (s->reading) { s->reading = false; uv_read_stop(s->handle); }
    // Cancel a pending getaddrinfo so the loop isn't held open by a DNS
    // lookup whose socket is already being destroyed. OnAddrInfo sees
    // UV_ECANCELED, frees the req, and bails (keeps the loop exitable).
    if (s->addr_req) uv_cancel(reinterpret_cast<uv_req_t*>(s->addr_req));
    uv_close(reinterpret_cast<uv_handle_t*>(s->handle), OnClose);
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_destroy(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (s) s->js.clear();  // release the Strong (lock held: called from JS)
  return JSValue::encode(jsUndefined());
}

// resetAndDestroy(id): set SO_LINGER {onoff:1, linger:0} so close(2) sends
// RST, then uv_close (the close callback emits the 'close' event like close).
EncodedJSValue js_resetAndDestroy(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle || s->closing || s->closed) {
    return JSValue::encode(JSC::jsNumber(-1));
  }
  int fd = -1;
  if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &fd) == 0 && fd >= 0) {
    struct linger lg = {1, 0};
    setsockopt(fd, SOL_SOCKET, SO_LINGER, &lg, sizeof(lg));
  }
  s->closing = true;
  if (s->reading) { s->reading = false; uv_read_stop(s->handle); }
  if (s->addr_req) uv_cancel(reinterpret_cast<uv_req_t*>(s->addr_req));
  uv_close(reinterpret_cast<uv_handle_t*>(s->handle), OnClose);
  return JSValue::encode(JSC::jsNumber(0));
}

// fileno(id): underlying socket fd, or -1.
EncodedJSValue js_fileno(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle || s->closed) return JSValue::encode(JSC::jsNumber(-1));
  int fd = -1;
  if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &fd) != 0) return JSValue::encode(JSC::jsNumber(-1));
  return JSValue::encode(JSC::jsNumber(fd));
}

EncodedJSValue js_hasPendingRead(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle || s->closed) return JSValue::encode(JSC::jsBoolean(false));
  uv_os_fd_t fd = -1;
  if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &fd) != 0 || fd < 0) {
    return JSValue::encode(JSC::jsBoolean(false));
  }
  char b = 0;
  ssize_t r = ::recv(static_cast<int>(fd), &b, 1, MSG_PEEK | MSG_DONTWAIT);
  return JSValue::encode(JSC::jsBoolean(r > 0));
}

// setReusePort(id, on): SO_REUSEPORT so multiple listeners share a port.
EncodedJSValue js_setReusePort(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(jsUndefined());
  int on = frame->argument(1).isTrue() || !frame->argument(1).isFalse() ? 1 : 0;
  s->reuse_port = (on != 0);
  int fd = -1;
  if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &fd) == 0 && fd >= 0) {
    setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &on, sizeof(on));
  }
  return JSValue::encode(jsUndefined());
}


EncodedJSValue js_setTypeOfService(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  int tos = frame->argument(1).toInt32(global);
  int rc = 0;
  if (s && !s->is_pipe) {
    uv_os_fd_t fd = -1;
    if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &fd) == 0 && fd >= 0) {
      sockaddr_storage ss{};
      int slen = sizeof(ss);
      if (uv_tcp_getsockname(reinterpret_cast<uv_tcp_t*>(s->handle),
                             reinterpret_cast<sockaddr*>(&ss), &slen) == 0 &&
          ss.ss_family == AF_INET6) {
        if (setsockopt(fd, IPPROTO_IPV6, IPV6_TCLASS, &tos, sizeof(tos)) != 0) rc = -errno;
      } else {
        if (setsockopt(fd, IPPROTO_IP, IP_TOS, &tos, sizeof(tos)) != 0) rc = -errno;
      }
    }
  }
  return JSValue::encode(NewNumber(global->vm(), rc));
}

EncodedJSValue js_getTypeOfService(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  int tos = 0;
  if (s && !s->is_pipe) {
    uv_os_fd_t fd = -1;
    if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &fd) == 0 && fd >= 0) {
      sockaddr_storage ss{};
      int slen = sizeof(ss);
      socklen_t tlen = sizeof(tos);
      if (uv_tcp_getsockname(reinterpret_cast<uv_tcp_t*>(s->handle),
                             reinterpret_cast<sockaddr*>(&ss), &slen) == 0 &&
          ss.ss_family == AF_INET6) {
        getsockopt(fd, IPPROTO_IPV6, IPV6_TCLASS, &tos, &tlen);
      } else {
        getsockopt(fd, IPPROTO_IP, IP_TOS, &tos, &tlen);
      }
    }
  }
  return JSValue::encode(NewNumber(global->vm(), tos));
}

EncodedJSValue js_setNoDelay(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (s && !s->is_pipe) {
    uv_tcp_nodelay(reinterpret_cast<uv_tcp_t*>(s->handle),
                   frame->argument(1).isTrue() || !frame->argument(1).isFalse());
  }
  return JSValue::encode(jsUndefined());
}

// setKeepAlive(id, enable, delay_ms, interval_ms, count): Node 24's
// StreamBase.setKeepAlive carries interval/count; libuv 1.48's
// uv_tcp_keepalive only covers enable+delay, so apply the probe interval
// (TCP_KEEPINTVL) and probe count (TCP_KEEPCNT) via setsockopt. Negative
// sentinel values from the JS facade mean "use platform defaults".
EncodedJSValue js_setKeepAlive(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (s && !s->is_pipe) {
    bool enable = !frame->argument(1).isFalse();
    int32_t delay = static_cast<int32_t>(frame->argument(2).toNumber(global));
    uv_tcp_keepalive(reinterpret_cast<uv_tcp_t*>(s->handle), enable ? 1 : 0,
                     delay < 0 ? 0 : static_cast<unsigned int>(delay));
    if (enable && frame->argumentCount() > 3) {
      int32_t interval = static_cast<int32_t>(frame->argument(3).toNumber(global));
      int32_t count = static_cast<int32_t>(frame->argument(4).toNumber(global));
      int fd = -1;
      if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &fd) == 0 && fd >= 0) {
        int secs = interval / 1000;
        if (interval > 0) setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &secs, sizeof(secs));
        if (count > 0) setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &count, sizeof(count));
      }
    }
  }
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_ref(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (s) uv_ref(reinterpret_cast<uv_handle_t*>(s->handle));
  return JSValue::encode(jsUndefined());
}

EncodedJSValue js_unref(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (s) uv_unref(reinterpret_cast<uv_handle_t*>(s->handle));
  return JSValue::encode(jsUndefined());
}

JSValue SockNameToJs(JSGlobalObject* global, const sockaddr* addr) {
  VM& vm = global->vm();
  char ip[INET6_ADDRSTRLEN] = {0};
  int port = 0;
  int family = 0;
  if (addr->sa_family == AF_INET) {
    auto* in = reinterpret_cast<const sockaddr_in*>(addr);
    uv_ip4_name(in, ip, sizeof(ip));
    port = ntohs(in->sin_port);
    family = 4;
  } else if (addr->sa_family == AF_INET6) {
    auto* in6 = reinterpret_cast<const sockaddr_in6*>(addr);
    uv_ip6_name(in6, ip, sizeof(ip));
    port = ntohs(in6->sin6_port);
    family = 6;
  } else {
    return jsUndefined();
  }
  JSObject* obj = dynamicDowncast<JSObject>(NewPlainObject(global));
  SetProperty(global, obj, "address", NewString(vm, ip));
  SetProperty(global, obj, "family", NewNumber(vm, family));
  SetProperty(global, obj, "port", NewNumber(vm, port));
  return obj;
}

// For pipes, uv_pipe_getsockname/peername return the bound path.
JSValue PipeNameToJs(JSGlobalObject* global, uv_pipe_t* pipe, bool peer) {
  VM& vm = global->vm();
  char buf[1024];
  size_t len = sizeof(buf);
  int rc = peer ? uv_pipe_getpeername(pipe, buf, &len)
                : uv_pipe_getsockname(pipe, buf, &len);
  if (rc != 0) return jsNull();
  return NewString(vm, std::string(buf, len));
}

EncodedJSValue js_getSockName(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle || s->closing || s->closed) return JSValue::encode(JSC::jsNull());
  if (s->is_pipe) return JSValue::encode(PipeNameToJs(global, reinterpret_cast<uv_pipe_t*>(s->handle), false));
  sockaddr_storage addr;
  int len = sizeof(addr);
  int rc = uv_tcp_getsockname(reinterpret_cast<uv_tcp_t*>(s->handle), reinterpret_cast<sockaddr*>(&addr), &len);
  if (rc != 0) return JSValue::encode(JSC::jsNull());
  return JSValue::encode(SockNameToJs(global, reinterpret_cast<sockaddr*>(&addr)));
}

EncodedJSValue js_getPeerName(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle || s->closing || s->closed) return JSValue::encode(JSC::jsNull());
  if (s->is_pipe) return JSValue::encode(PipeNameToJs(global, reinterpret_cast<uv_pipe_t*>(s->handle), true));
  sockaddr_storage addr;
  int len = sizeof(addr);
  int rc = uv_tcp_getpeername(reinterpret_cast<uv_tcp_t*>(s->handle), reinterpret_cast<sockaddr*>(&addr), &len);
  if (rc != 0) return JSValue::encode(JSC::jsNull());
  return JSValue::encode(SockNameToJs(global, reinterpret_cast<sockaddr*>(&addr)));
}

// ---------------------------------------------------------------------------
// DrainNet — invoked by the engine loop hook with the JSC lock held.
//
// Iterates the socket map twice: the snapshot pass collects (socket, events)
// pairs by reference; the dispatch pass invokes JS. A JS callback may destroy
// sockets (erase from the map), so we collect the (id, events) pairs first,
// clear the source queues, then dispatch.
// ---------------------------------------------------------------------------
void DrainAll(JSC::JSGlobalObject* global,
              std::unordered_map<int32_t, std::unique_ptr<NetSocket>>& sockets) {
  VM& vm = global->vm();
  std::vector<std::pair<NetSocket*, std::vector<NetEvent>>> batch;
  std::vector<int32_t> to_erase;
  for (auto& [id, s] : sockets) {
    if (s->closed) to_erase.push_back(id);
    if (cork_rust_net_queue_is_empty(s->rust_events)) continue;
    CorkRustNetEvent* raw = nullptr;
    size_t count = 0;
    cork_rust_net_queue_drain(s->rust_events, &raw, &count);
    std::vector<NetEvent> evs;
    evs.reserve(count);
    for (size_t i = 0; i < count; ++i) {
      std::vector<uint8_t> bytes;
      if (raw[i].data && raw[i].len > 0) {
        bytes.assign(raw[i].data, raw[i].data + raw[i].len);
      }
      evs.push_back(NetEvent{raw[i].type, raw[i].code, raw[i].extra, std::move(bytes)});
    }
    cork_rust_net_events_free(raw, count);
    batch.emplace_back(s.get(), std::move(evs));
  }
  // Exception parity with Node: a throw inside a socket event handler is an
  // uncaught exception (process._fatalException → print stack + exit 1).
  // Swallowing it leaves sockets half-torn-down and the test hangs (the
  // wave4 timeout class: assert throws inside 'connection'/'close' handlers
  // vanished silently).
  JSValue process_v = GetProperty(global, global, "process");
  JSValue fatal = JSC::jsUndefined();
  if (process_v.isObject()) {
    JSObject* process_obj = dynamicDowncast<JSObject>(process_v);
    if (process_obj) fatal = GetProperty(global, process_obj, "_fatalException");
  }
  for (auto& [s, events] : batch) {
    JSValue js = s->js.get();
    if (!js || !js.isObject()) { events.clear(); continue; }
    JSObject* js_obj = dynamicDowncast<JSObject>(js);
    JSValue fn = GetProperty(global, js_obj, "_onNetEvent");
    JSC::CallData call_data = JSC::getCallData(fn);
    if (call_data.type == JSC::CallData::Type::None) { events.clear(); continue; }
    for (NetEvent& ev : events) {
      JSC::MarkedArgumentBuffer argv;
      argv.append(JSC::jsNumber(ev.type));
      if (ev.data.empty()) argv.append(JSC::jsNull());
      else argv.append(NewUint8ArrayFrom(global, ev.data.data(), ev.data.size()));
      argv.append(JSC::jsNumber(ev.code));
      argv.append(JSC::jsNumber(ev.extra));
      JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
      JSC::call(global, fn, call_data, js, JSC::ArgList(argv));
      if (JSValue exception = scope.exception()) {
        scope.tryClearException();
        // Unwrap the JSC::Exception wrapper to the thrown value (mirrors
        // CorkGlobalObject::handleFatalException) so _fatalException receives
        // the Error — otherwise ex.stack/ex.message are undefined.
        if (exception.isCell() && !exception.isObject()) {
          if (auto* cell = exception.asCell();
              cell->classInfo() != nullptr &&
              cell->classInfo()->className == WTF::String::fromUTF8("Exception")) {
            exception = static_cast<JSC::Exception*>(cell)->value();
          }
        }
        JSC::CallData fatal_data = JSC::getCallData(fatal);
        if (fatal_data.type != JSC::CallData::Type::None) {
          JSC::ThrowScope fscope = DECLARE_THROW_SCOPE(vm);
          JSC::MarkedArgumentBuffer fargv;
          fargv.append(exception);
          JSC::call(global, fatal, fatal_data, js, JSC::ArgList(fargv));
          if (fscope.exception()) fscope.tryClearException();
        }
      }
    }
  }
  for (int32_t id : to_erase) {
    // Drop the process._getActiveHandles() registry entry alongside the
    // socket (the erase deletes the NetSocket, so read active_id first).
    auto it = sockets.find(id);
    if (it != sockets.end() && it->second->active_id != 0) {
      UnregisterActiveResource(it->second->active_id);
    }
    sockets.erase(id);
  }
}

void DrainAllNet(JSC::JSGlobalObject* global) { DrainAll(global, g_sockets); }

// adoptHandle(destId, srcId): move the uv handle owned by socket srcId into
// socket destId (net.Server.listen(boundSocket) adoption). The source socket
// loses its handle (and its JS reference) synchronously.

// detachFd(id): duplicate the underlying OS fd, close/detach the parent's uv
// handle cleanly, and return the duplicated fd (or -1 on error).
EncodedJSValue js_detachFd(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  auto it = g_sockets.find(id);
  if (it == g_sockets.end()) return JSValue::encode(JSC::jsNumber(-1));
  NetSocket* s = it->second.get();
  if (!s->handle || s->closing || s->closed) return JSValue::encode(JSC::jsNumber(-1));
  if (s->reading) {
    s->reading = false;
    uv_read_stop(s->handle);
  }
  uv_os_fd_t old_fd = -1;
  if (uv_fileno(reinterpret_cast<uv_handle_t*>(s->handle), &old_fd) != 0 || old_fd < 0) {
    return JSValue::encode(JSC::jsNumber(-1));
  }
  int dup_fd = dup(static_cast<int>(old_fd));
  if (dup_fd < 0) return JSValue::encode(JSC::jsNumber(-1));
  uv_handle_t* h = reinterpret_cast<uv_handle_t*>(s->handle);
  h->data = nullptr;
  uv_close(h, [](uv_handle_t* closed_h) {
    if (closed_h->type == UV_NAMED_PIPE) delete reinterpret_cast<uv_pipe_t*>(closed_h);
    else delete reinterpret_cast<uv_tcp_t*>(closed_h);
  });
  s->handle = nullptr;
  s->closed = true;
  s->js.clear();
  if (s->active_id != 0) {
    UnregisterActiveResource(s->active_id);
    s->active_id = 0;
  }
  return JSValue::encode(JSC::jsNumber(dup_fd));
}

// openFd(id, fd, doListen): adopt an already-duplicated OS fd into socket `id`
// (and optionally start listening). Takes ownership of `fd`.
EncodedJSValue js_openFd(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(UV_EINVAL));
  int32_t fd = static_cast<int32_t>(frame->argument(1).toNumber(global));
  bool do_listen = frame->argument(2).toBoolean(global);
  if (fd < 0) return JSValue::encode(JSC::jsNumber(UV_EINVAL));
  int rc = s->is_pipe
      ? uv_pipe_open(reinterpret_cast<uv_pipe_t*>(s->handle), fd)
      : uv_tcp_open(reinterpret_cast<uv_tcp_t*>(s->handle), fd);
  if (rc != 0) {
    close(fd);
    return JSValue::encode(JSC::jsNumber(rc));
  }
  if (do_listen) {
    rc = uv_listen(s->handle, 511, OnConnection);
  }
  return JSValue::encode(JSC::jsNumber(rc));
}

EncodedJSValue js_adoptHandle(JSGlobalObject* global, JSC::CallFrame* frame) {
  int32_t dest_id = static_cast<int32_t>(frame->argument(0).toNumber(global));
  int32_t src_id = static_cast<int32_t>(frame->argument(1).toNumber(global));
  auto dit = g_sockets.find(dest_id);
  auto sit = g_sockets.find(src_id);
  if (dit == g_sockets.end() || sit == g_sockets.end()) {
    return JSValue::encode(JSC::jsNumber(-1));
  }
  NetSocket* dest = dit->second.get();
  NetSocket* src = sit->second.get();
  if (!src->handle || src->closing || src->closed) {
    return JSValue::encode(JSC::jsNumber(-1));
  }
  if (dest->handle) {
    // Dest has a placeholder handle: close and free it. Detach its data so
    // the close callback (which frees the handle) cannot touch `dest` — by
    // the time it runs, dest->handle will point at the adopted handle.
    uv_handle_t* placeholder = reinterpret_cast<uv_handle_t*>(dest->handle);
    placeholder->data = nullptr;
    uv_close(placeholder, [](uv_handle_t* h) {
      if (h->type == UV_NAMED_PIPE) delete reinterpret_cast<uv_pipe_t*>(h);
      else delete reinterpret_cast<uv_tcp_t*>(h);
    });
  }
  dest->handle = src->handle;
  dest->handle->data = dest;
  dest->is_pipe = src->is_pipe;
  dest->closed = false;
  dest->closing = false;
  src->handle = nullptr;
  src->closed = true;
  src->js.clear();
  return JSValue::encode(JSC::jsNumber(0));
}

// bindClient(id, host, port): bind a client socket to a local endpoint.
EncodedJSValue js_bindClient(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle) return JSValue::encode(JSC::jsNumber(-1));
  std::string host = ToUtf8(global, frame->argument(1));
  int32_t port = static_cast<int32_t>(frame->argument(2).toNumber(global));
  int rc = 0;
  if (s->is_pipe) {
#if UV_VERSION_HEX >= 0x012e00
    uv_pipe_bind2(reinterpret_cast<uv_pipe_t*>(s->handle), host.data(), host.size(), UV_PIPE_NO_TRUNCATE);
#else
    uv_pipe_bind(reinterpret_cast<uv_pipe_t*>(s->handle), host.c_str());
#endif
  } else if (host.find(':') != std::string::npos) {
    struct sockaddr_in6 addr6;
    if (uv_ip6_addr(host.c_str(), port, &addr6) == 0) {
      rc = uv_tcp_bind(reinterpret_cast<uv_tcp_t*>(s->handle),
                       reinterpret_cast<const sockaddr*>(&addr6), 0);
    } else {
      rc = UV_EINVAL;
    }
  } else {
    struct sockaddr_in addr;
    if (uv_ip4_addr(host.empty() ? "0.0.0.0" : host.c_str(), port, &addr) == 0) {
      rc = uv_tcp_bind(reinterpret_cast<uv_tcp_t*>(s->handle),
                       reinterpret_cast<const sockaddr*>(&addr), 0);
    } else {
      rc = UV_EINVAL;
    }
  }
  return JSValue::encode(JSC::jsNumber(rc));
}

// isPipe(id): 1 when the socket is a pipe handle.
EncodedJSValue js_pipeChmod(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  if (!s || !s->handle || !s->is_pipe) return JSValue::encode(JSC::jsNumber(UV_EINVAL));
  int readable = static_cast<int>(frame->argument(1).toInt32(global));
  int writable = static_cast<int>(frame->argument(2).toInt32(global));
  int flags = (readable ? UV_READABLE : 0) | (writable ? UV_WRITABLE : 0);
  if (flags == 0) return JSValue::encode(JSC::jsNumber(0));
  int rc = uv_pipe_chmod(reinterpret_cast<uv_pipe_t*>(s->handle), flags);
  return JSValue::encode(JSC::jsNumber(rc));
}

EncodedJSValue js_isPipe(JSGlobalObject* global, JSC::CallFrame* frame) {
  NetSocket* s = Find(frame, global);
  return JSValue::encode(JSC::jsNumber(s && s->is_pipe ? 1 : 0));
}

// ---------------------------------------------------------------------------
// DNS registry.
// ---------------------------------------------------------------------------
struct DnsEvent {
  JSC::Strong<JSC::Unknown> callback;
  bool is_service = false;
  int code = 0;
  std::vector<std::pair<std::string, int32_t>> addrs;  // lookup
  std::string hostname, service;                          // lookupService
  int32_t family = 0;
  bool all = false;
};


void OnGetAddrInfo(uv_getaddrinfo_t* req, int status, struct addrinfo* res) {
  auto* ev = static_cast<DnsEvent*>(req->data);
  delete req;
  if (status < 0) {
    ev->code = status;
    cork_rust_dns_queue_push(ev);
    return;
  }
  for (struct addrinfo* ai = res; ai; ai = ai->ai_next) {
    char ip[INET6_ADDRSTRLEN] = {0};
    if (ai->ai_family == AF_INET) {
      uv_ip4_name(reinterpret_cast<const sockaddr_in*>(ai->ai_addr), ip, sizeof(ip));
      ev->addrs.emplace_back(ip, 4);
    } else if (ai->ai_family == AF_INET6) {
      uv_ip6_name(reinterpret_cast<const sockaddr_in6*>(ai->ai_addr), ip, sizeof(ip));
      ev->addrs.emplace_back(ip, 6);
    }
  }
  uv_freeaddrinfo(res);
  cork_rust_dns_queue_push(ev);
}

void OnGetNameInfo(uv_getnameinfo_t* req, int status, const char* host, const char* service) {
  auto* ev = static_cast<DnsEvent*>(req->data);
  delete req;
  ev->is_service = true;
  ev->code = status;
  if (host) ev->hostname = host;
  if (service) ev->service = service;
  cork_rust_dns_queue_push(ev);
}

void DrainDnsQueue(JSC::JSGlobalObject* global) {
  std::vector<std::unique_ptr<DnsEvent>> queue;
  void** raw = nullptr;
  size_t count = 0;
  cork_rust_dns_queue_drain(&raw, &count);
  if (count == 0) return;
  queue.reserve(count);
  for (size_t i = 0; i < count; ++i) {
    queue.emplace_back(static_cast<DnsEvent*>(raw[i]));
  }
  cork_rust_ptr_list_free(raw, count);
  VM& vm = global->vm();
  for (auto& ev : queue) {
    JSValue cb = ev->callback.get();
    if (!cb) continue;
    if (ev->is_service) {
      if (ev->code < 0) {
        InvokeCallback(global, cb, {NewSystemError(global, ev->code, "getnameinfo", ev->hostname), jsUndefined(), jsUndefined()});
      } else {
        InvokeCallback(global, cb, {jsUndefined(), NewString(vm, ev->hostname), NewString(vm, ev->service)});
      }
      continue;
    }
    if (ev->code < 0) {
      InvokeCallback(global, cb, {NewSystemError(global, ev->code, "getaddrinfo", ""), JSC::jsNull(), JSC::jsNumber(0)});
      continue;
    }
    if (ev->all) {
      JSC::JSObject* arr = JSC::constructEmptyArray(global, nullptr, 0);
      for (size_t i = 0; i < ev->addrs.size(); ++i) {
        JSObject* entry = dynamicDowncast<JSObject>(NewPlainObject(global));
        SetProperty(global, entry, "address", NewString(vm, ev->addrs[i].first));
        SetProperty(global, entry, "family", NewNumber(vm, ev->addrs[i].second));
        arr->putDirectIndex(global, i, entry);
      }
      InvokeCallback(global, cb, {jsUndefined(), arr});
    } else if (ev->addrs.empty()) {
      InvokeCallback(global, cb, {NewSystemError(global, UV_ENOENT, "getaddrinfo", ""), JSC::jsNull(), JSC::jsNumber(0)});
    } else {
      InvokeCallback(global, cb, {jsUndefined(),
                                  NewString(vm, ev->addrs[0].first),
                                  JSC::jsNumber(ev->addrs[0].second)});
    }
  }
}

// lookup(hostname, family, flags, callback). Node flags: ALL=16, V4MAPPED=32,
// ADDRCONFIG=8, VERBATIM=64. Mapped to AI_* in the hints.
EncodedJSValue js_lookup(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string host = ToUtf8(global, frame->argument(0));
  int32_t family = static_cast<int32_t>(frame->argument(1).toNumber(global));
  int32_t flags = static_cast<int32_t>(frame->argument(2).toNumber(global));
  JSValue callback = frame->argument(3);

  auto ev = std::make_unique<DnsEvent>();
  ev->callback = JSC::Strong<JSC::Unknown>(global->vm(), callback);
  ev->all = (flags & 16) != 0;  // Node ALL

  auto* req = new uv_getaddrinfo_t;
  req->data = ev.get();
  struct addrinfo hints = {};
  hints.ai_socktype = SOCK_STREAM;
  hints.ai_family = (family == 6) ? AF_INET6 : (family == 4 ? AF_INET : AF_UNSPEC);
  if (flags & 32) hints.ai_flags |= AI_V4MAPPED;        // V4MAPPED
  if (flags & 8) hints.ai_flags |= AI_ADDRCONFIG;       // ADDRCONFIG
  if (flags & 16) hints.ai_flags |= AI_ALL;             // ALL
  int rc = uv_getaddrinfo(event_loop(), req, OnGetAddrInfo, host.c_str(), nullptr, &hints);
  if (rc != 0) {
    delete req;
    Throw(global, NewSystemError(global, rc, "getaddrinfo", host));
    return JSValue::encode(jsUndefined());
  }
  ev.release();
  return JSValue::encode(jsUndefined());
}

// lookupService(host, port, callback) -> (err, hostname, service)
EncodedJSValue js_lookupService(JSGlobalObject* global, JSC::CallFrame* frame) {
  std::string host = ToUtf8(global, frame->argument(0));
  int32_t port = static_cast<int32_t>(frame->argument(1).toNumber(global));
  JSValue callback = frame->argument(2);

  auto ev = std::make_unique<DnsEvent>();
  ev->callback = JSC::Strong<JSC::Unknown>(global->vm(), callback);

  auto* req = new uv_getnameinfo_t;
  req->data = ev.get();
  char service[16];
  snprintf(service, sizeof(service), "%d", static_cast<int>(port));
  struct sockaddr_storage addr = {};
  int rc;
  if (host.find(':') != std::string::npos) {
    auto* in6 = reinterpret_cast<sockaddr_in6*>(&addr);
    rc = uv_ip6_addr(host.c_str(), port, in6);
  } else {
    auto* in4 = reinterpret_cast<sockaddr_in*>(&addr);
    rc = uv_ip4_addr(host.c_str(), port, in4);
  }
  if (rc != 0) {
    delete req;
    Throw(global, NewSystemError(global, rc, "getnameinfo", host));
    return JSValue::encode(jsUndefined());
  }
  rc = uv_getnameinfo(event_loop(), req, OnGetNameInfo,
                      reinterpret_cast<const sockaddr*>(&addr), 0);
  if (rc != 0) {
    delete req;
    Throw(global, NewSystemError(global, rc, "getnameinfo", host));
    return JSValue::encode(jsUndefined());
  }
  ev.release();
  return JSValue::encode(jsUndefined());
}

// ---------------------------------------------------------------------------
// libuv error helpers: map UV error codes to Node-style code strings.
// ---------------------------------------------------------------------------
EncodedJSValue js_errName(JSGlobalObject* global, JSC::CallFrame* frame) {
  int code = static_cast<int>(frame->argument(0).toNumber(global));
  return JSValue::encode(NewString(global->vm(), uv_err_name(code)));
}

EncodedJSValue js_strError(JSGlobalObject* global, JSC::CallFrame* frame) {
  int code = static_cast<int>(frame->argument(0).toNumber(global));
  return JSValue::encode(NewString(global->vm(), uv_strerror(code)));
}

// ---------------------------------------------------------------------------
// Providers.
// ---------------------------------------------------------------------------
EncodedJSValue ProvideNet(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding = JSC::constructEmptyObject(global, global->objectPrototype());
  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };
  add("createTcp", js_createTcp);
  add("setJSObject", js_setJSObject);
  add("clearJSObject", js_clearJSObject);
  add("registerHandle", js_registerHandle);
  add("connect", js_connect);
  add("connectPipe", js_connectPipe);
  add("bind", js_bind);
  add("listen", js_listen);
  add("listenFd", js_listenFd);
  add("readStart", js_readStart);
  add("readStop", js_readStop);
  add("write", js_write);
  add("shutdownWrite", js_shutdownWrite);
  add("close", js_close);
  add("destroy", js_destroy);
  add("resetAndDestroy", js_resetAndDestroy);
  add("fileno", js_fileno);
  add("hasPendingRead", js_hasPendingRead);
  add("setReusePort", js_setReusePort);
  add("adoptHandle", js_adoptHandle);
  add("detachFd", js_detachFd);
  add("openFd", js_openFd);
  add("bindClient", js_bindClient);
  add("pipeChmod", js_pipeChmod);
  add("isPipe", js_isPipe);
  add("setNoDelay", js_setNoDelay);
  add("setTypeOfService", js_setTypeOfService);
  add("getTypeOfService", js_getTypeOfService);
  add("setKeepAlive", js_setKeepAlive);
  add("ref", js_ref);
  add("unref", js_unref);
  add("getSockName", js_getSockName);
  add("getPeerName", js_getPeerName);
  add("errName", js_errName);
  add("strError", js_strError);
  return JSValue::encode(binding);
}

EncodedJSValue ProvideDns(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  VM& vm = global->vm();
  JSObject* binding = JSC::constructEmptyObject(global, global->objectPrototype());
  auto add = [&](const char* prop, JSC::NativeFunction fn) {
    SetProperty(global, binding, prop,
                JSFunction::create(vm, global, 0, WTF::String::fromUTF8(prop), fn,
                                   JSC::ImplementationVisibility::Public));
  };
  add("lookup", js_lookup);
  add("lookupService", js_lookupService);
  return JSValue::encode(binding);
}

}  // namespace

// Drain hooks called from the engine loop tick (JSC lock held).
void DrainNet(JSC::JSGlobalObject* global) {
  thread_local bool draining = false;
  if (draining) return;
  draining = true;
  DrainAllNet(global);
  draining = false;
}

void DrainDns(JSC::JSGlobalObject* global) {
  thread_local bool draining = false;
  if (draining) return;
  draining = true;
  DrainDnsQueue(global);
  draining = false;
}

const BindingRegistrar kNetRegistrar("net", ProvideNet);
const BindingRegistrar kDnsRegistrar("dns", ProvideDns);

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
