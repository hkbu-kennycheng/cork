// Cork — Worker threads & MessagePort native binding (`internalBinding('worker')`).
//
// Provides:
//   - Thread-safe MessageChannel / MessagePort queues backed by uv_async_t
//     wakeups on each thread's libuv loop.
//   - SharedArrayBuffer cross-VM backing sharing via JSC::ArrayBuffer::shareWith.
//   - ArrayBuffer transfer (copy + detach/recreate) and MessagePort transfer.
//   - Worker OS threads via uv_thread_create_ex with a 2 MiB x32 stack, each
//     hosting an isolated CorkVM + uv_loop_t.

#if CORK_ENABLE_JSC

#include "bindings/binding_common.hpp"
#include "engine/cork_vm.hpp"

#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSGlobalObjectInlines.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/ArrayBuffer.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/CatchScope.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSArrayBuffer.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/StrongInlines.h>
#include <JavaScriptCore/VM.h>
#include <uv.h>

#include <atomic>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#if defined(CORK_ENABLE_RUST)
#include "cork_rust.h"
#endif

namespace cork {
namespace bindings {
namespace {

struct SerializedMsg {
  std::string payload;
  std::vector<std::vector<uint8_t>> transferred_buffers;
  std::vector<JSC::ArrayBufferContents> shared_buffers;
  std::vector<int32_t> transferred_ports;
};

struct PortState {
  int32_t id = 0;
  std::mutex mu;
#if !defined(CORK_ENABLE_RUST)
  std::weak_ptr<PortState> peer;
  std::deque<SerializedMsg> queue;
  bool closed = false;
  bool started = false;
  bool refed = true;
  uv_async_t* wake = nullptr;
#endif
  JSC::JSGlobalObject* owner_global = nullptr;
  JSC::Strong<JSC::Unknown> on_message;
  JSC::Strong<JSC::Unknown> on_close;
};

struct WorkerState {
  int32_t thread_id = 0;
  uv_thread_t thread{};
  std::string filename;
  bool is_eval = false;
  std::string eval_code;
  std::string exec_path;
  std::vector<std::string> argv;
  std::vector<std::string> exec_argv;
  bool capture_stdout = false;
  bool capture_stderr = false;
  SerializedMsg worker_data;
  std::string env_data_payload;
  bool has_custom_env = false;
  std::vector<std::pair<std::string, std::string>> custom_env;
  int32_t worker_port_id = 0;
  int32_t parent_port_id = 0;

  std::atomic<bool> terminate_requested{false};
  std::atomic<uv_loop_s*> worker_loop{nullptr};
  std::atomic<JSC::VM*> worker_jsc_vm{nullptr};
  std::atomic<uv_async_t*> worker_term_async{nullptr};

  struct StdioChunk {
    int fd;
    std::string data;
  };
  std::mutex event_mu;
#if defined(CORK_ENABLE_RUST)
  CorkRustWorkerEvents* rust_events = nullptr;
  WorkerState() : rust_events(cork_rust_worker_events_new()) {}
  ~WorkerState() {
    if (rust_events) {
      cork_rust_worker_events_free(rust_events);
      rust_events = nullptr;
    }
  }
#else
  bool online_pending = false;
  bool exit_pending = false;
  int32_t exit_code = 0;
  std::string error_message;
  std::deque<StdioChunk> stdio_chunks;
  uv_async_t* parent_wake = nullptr;
#endif
  JSC::JSGlobalObject* parent_global = nullptr;
  JSC::Strong<JSC::Unknown> parent_on_event;
  bool joined = false;
};

bool WorkerStdioCallback(void* user, int fd, const char* data, size_t len) {
  auto* st = static_cast<WorkerState*>(user);
  if (!st) return false;
  if ((fd == 1 && !st->capture_stdout) || (fd == 2 && !st->capture_stderr)) {
    return false;
  }
  if (len > 0) {
#if defined(CORK_ENABLE_RUST)
    auto* wake = static_cast<uv_async_t*>(cork_rust_worker_events_push_stdio(
        st->rust_events, static_cast<int32_t>(fd),
        reinterpret_cast<const uint8_t*>(data), len));
    if (wake) uv_async_send(wake);
#else
    std::lock_guard<std::mutex> lk(st->event_mu);
    st->stdio_chunks.push_back(
        WorkerState::StdioChunk{fd, std::string(data, len)});
    if (st->parent_wake) uv_async_send(st->parent_wake);
#endif
  }
  return true;
}

std::mutex g_registry_mu;
#if !defined(CORK_ENABLE_RUST)
int32_t g_next_port_id = 1;
#endif
int32_t g_next_thread_id = 1;
std::unordered_map<int32_t, std::shared_ptr<PortState>> g_ports;
std::unordered_map<int32_t, std::shared_ptr<WorkerState>> g_workers;

thread_local int32_t t_thread_id = 0;
thread_local int32_t t_parent_port_id = 0;
thread_local SerializedMsg t_worker_data;
thread_local bool t_has_worker_data = false;
thread_local std::string t_env_data_payload;

std::shared_ptr<PortState> LookupPort(int32_t id) {
  std::lock_guard<std::mutex> lk(g_registry_mu);
  auto it = g_ports.find(id);
  if (it == g_ports.end()) return nullptr;
  return it->second;
}

std::shared_ptr<WorkerState> LookupWorker(int32_t id) {
  std::lock_guard<std::mutex> lk(g_registry_mu);
  auto it = g_workers.find(id);
  if (it == g_workers.end()) return nullptr;
  return it->second;
}

void CloseAsyncHandle(uv_async_t* handle) {
  if (!handle) return;
  uv_close(reinterpret_cast<uv_handle_t*>(handle), [](uv_handle_t* h) {
    delete reinterpret_cast<uv_async_t*>(h);
  });
}

JSC::JSValue BuildMsgObject(JSC::JSGlobalObject* global, SerializedMsg& msg) {
  JSC::VM& vm = global->vm();
  JSC::JSObject* obj = NewPlainObject(global).getObject();
  obj->putDirect(vm, JSC::Identifier::fromString(vm, "payload"_s),
                 NewString(vm, msg.payload));

  JSC::JSArray* tbufs = JSC::JSArray::tryCreate(
      vm, global->arrayStructureForIndexingTypeDuringAllocation(JSC::ArrayWithContiguous),
      static_cast<unsigned>(msg.transferred_buffers.size()));
  for (size_t i = 0; i < msg.transferred_buffers.size(); ++i) {
    auto& bytes = msg.transferred_buffers[i];
    RefPtr<JSC::ArrayBuffer> ab = JSC::ArrayBuffer::tryCreate(bytes.size(), 1);
    if (ab && !bytes.empty()) {
      std::memcpy(ab->data(), bytes.data(), bytes.size());
    }
    JSC::JSArrayBuffer* js_ab = JSC::JSArrayBuffer::create(
        vm, global->arrayBufferStructure(JSC::ArrayBufferSharingMode::Default),
        WTF::move(ab));
    tbufs->putDirectIndex(global, static_cast<unsigned>(i), js_ab);
  }
  obj->putDirect(vm, JSC::Identifier::fromString(vm, "transferredBuffers"_s), tbufs);

  JSC::JSArray* sbufs = JSC::JSArray::tryCreate(
      vm, global->arrayStructureForIndexingTypeDuringAllocation(JSC::ArrayWithContiguous),
      static_cast<unsigned>(msg.shared_buffers.size()));
  for (size_t i = 0; i < msg.shared_buffers.size(); ++i) {
    Ref<JSC::ArrayBuffer> ab = JSC::ArrayBuffer::create(WTF::move(msg.shared_buffers[i]));
    JSC::JSArrayBuffer* js_sab = JSC::JSArrayBuffer::create(
        vm, global->arrayBufferStructure(JSC::ArrayBufferSharingMode::Shared),
        RefPtr<JSC::ArrayBuffer>(WTF::move(ab)));
    sbufs->putDirectIndex(global, static_cast<unsigned>(i), js_sab);
  }
  obj->putDirect(vm, JSC::Identifier::fromString(vm, "sharedBuffers"_s), sbufs);

  JSC::JSArray* tports = JSC::JSArray::tryCreate(
      vm, global->arrayStructureForIndexingTypeDuringAllocation(JSC::ArrayWithContiguous),
      static_cast<unsigned>(msg.transferred_ports.size()));
  for (size_t i = 0; i < msg.transferred_ports.size(); ++i) {
    tports->putDirectIndex(global, static_cast<unsigned>(i),
                           JSC::jsNumber(msg.transferred_ports[i]));
  }
  obj->putDirect(vm, JSC::Identifier::fromString(vm, "transferredPorts"_s), tports);
  return obj;
}

void ExtractMsgFromArgs(JSC::JSGlobalObject* global,
                        const std::string& payload,
                        JSC::JSValue tbufs_val,
                        JSC::JSValue sbufs_val,
                        JSC::JSValue tports_val,
                        SerializedMsg* out) {
  out->payload = payload;
  if (JSC::JSArray* arr = dynamicDowncast<JSC::JSArray>(tbufs_val)) {
    uint32_t len = arr->length();
    for (uint32_t i = 0; i < len; ++i) {
      JSC::JSValue item = arr->getIndex(global, i);
      if (JSC::JSArrayBuffer* js_ab = dynamicDowncast<JSC::JSArrayBuffer>(item)) {
        if (js_ab->impl()) {
          const uint8_t* ptr = static_cast<const uint8_t*>(js_ab->impl()->data());
          size_t blen = js_ab->impl()->byteLength();
          std::vector<uint8_t> copy;
          if (ptr && blen > 0) copy.assign(ptr, ptr + blen);
          out->transferred_buffers.push_back(std::move(copy));
        }
      }
    }
  }
  if (JSC::JSArray* arr = dynamicDowncast<JSC::JSArray>(sbufs_val)) {
    uint32_t len = arr->length();
    for (uint32_t i = 0; i < len; ++i) {
      JSC::JSValue item = arr->getIndex(global, i);
      if (JSC::JSArrayBuffer* js_ab = dynamicDowncast<JSC::JSArrayBuffer>(item)) {
        if (js_ab->impl() && js_ab->impl()->isShared()) {
          JSC::ArrayBufferContents contents;
          js_ab->impl()->shareWith(contents);
          out->shared_buffers.push_back(WTF::move(contents));
        }
      }
    }
  }
  if (JSC::JSArray* arr = dynamicDowncast<JSC::JSArray>(tports_val)) {
    uint32_t len = arr->length();
    for (uint32_t i = 0; i < len; ++i) {
      JSC::JSValue item = arr->getIndex(global, i);
      if (item.isNumber()) {
        out->transferred_ports.push_back(item.toInt32(global));
      }
    }
  }
}

void DrainPortOnOwnerThread(PortState* port) {
#if defined(CORK_ENABLE_RUST)
  void** raw_msgs = nullptr;
  size_t raw_count = 0;
  uint8_t is_closed = 0;
  JSC::JSGlobalObject* global = nullptr;
  JSC::JSValue on_msg_fn;
  JSC::JSValue on_close_fn;
  {
    std::lock_guard<std::mutex> lk(port->mu);
    if (!port->owner_global) return;
    global = port->owner_global;
    if (port->on_message) on_msg_fn = port->on_message.get();
    if (port->on_close) on_close_fn = port->on_close.get();
  }
  cork_rust_port_drain(port->id, &raw_msgs, &raw_count, &is_closed);

  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_CATCH_SCOPE(vm);

  if (raw_count > 0) {
    JSC::JSObject* fn_obj = (on_msg_fn && on_msg_fn.isObject()) ? on_msg_fn.getObject() : nullptr;
    auto call_data = fn_obj ? JSC::getCallData(fn_obj) : JSC::CallData{};
    const bool callable = fn_obj && call_data.type != JSC::CallData::Type::None;
    for (size_t i = 0; i < raw_count; ++i) {
      std::unique_ptr<SerializedMsg> msg(static_cast<SerializedMsg*>(raw_msgs[i]));
      if (callable && msg) {
        JSC::MarkedArgumentBuffer args;
        args.append(BuildMsgObject(global, *msg));
        JSC::call(global, fn_obj, call_data, JSC::jsUndefined(), args);
        if (scope.exception()) (void)scope.tryClearException();
      }
    }
    cork_rust_ptr_list_free(raw_msgs, raw_count);
    if (callable) {
      DrainTicks(global);
      vm.drainMicrotasks();
      DrainTicks(global);
    }
  }

  if (is_closed && on_close_fn && on_close_fn.isObject()) {
    JSC::JSObject* fn_obj = on_close_fn.getObject();
    auto call_data = JSC::getCallData(fn_obj);
    if (call_data.type != JSC::CallData::Type::None) {
      JSC::MarkedArgumentBuffer args;
      JSC::call(global, fn_obj, call_data, JSC::jsUndefined(), args);
      if (scope.exception()) (void)scope.tryClearException();
    }
    {
      std::lock_guard<std::mutex> lk(port->mu);
      port->on_message.clear();
      port->on_close.clear();
      port->owner_global = nullptr;
    }
    if (auto* w = static_cast<uv_async_t*>(cork_rust_port_take_wake(port->id))) {
      CloseAsyncHandle(w);
    }
  }
#else
  std::deque<SerializedMsg> local;
  bool should_close = false;
  JSC::JSGlobalObject* global = nullptr;
  JSC::JSValue on_msg_fn;
  JSC::JSValue on_close_fn;
  {
    std::lock_guard<std::mutex> lk(port->mu);
    if (!port->owner_global) return;
    global = port->owner_global;
    if (port->started && !port->queue.empty()) {
      local.swap(port->queue);
    }
    should_close = port->closed;
    if (port->on_message) on_msg_fn = port->on_message.get();
    if (port->on_close) on_close_fn = port->on_close.get();
  }

  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_CATCH_SCOPE(vm);

  if (!local.empty() && on_msg_fn && on_msg_fn.isObject()) {
    JSC::JSObject* fn_obj = on_msg_fn.getObject();
    auto call_data = JSC::getCallData(fn_obj);
    if (call_data.type != JSC::CallData::Type::None) {
      for (auto& msg : local) {
        JSC::MarkedArgumentBuffer args;
        args.append(BuildMsgObject(global, msg));
        JSC::call(global, fn_obj, call_data, JSC::jsUndefined(), args);
        if (scope.exception()) (void)scope.tryClearException();
      }
      DrainTicks(global);
      vm.drainMicrotasks();
      DrainTicks(global);
    }
  }

  if (should_close && on_close_fn && on_close_fn.isObject()) {
    JSC::JSObject* fn_obj = on_close_fn.getObject();
    auto call_data = JSC::getCallData(fn_obj);
    if (call_data.type != JSC::CallData::Type::None) {
      JSC::MarkedArgumentBuffer args;
      JSC::call(global, fn_obj, call_data, JSC::jsUndefined(), args);
      if (scope.exception()) (void)scope.tryClearException();
    }
    std::lock_guard<std::mutex> lk(port->mu);
    port->on_message.clear();
    port->on_close.clear();
    port->owner_global = nullptr;
    if (port->wake) {
      uv_async_t* w = port->wake;
      port->wake = nullptr;
      CloseAsyncHandle(w);
    }
  }
#endif
}

// createChannel() -> [id1, id2]
JSC::EncodedJSValue JsCreateChannel(JSC::JSGlobalObject* global,
                                                  JSC::CallFrame*) {
  auto p1 = std::make_shared<PortState>();
  auto p2 = std::make_shared<PortState>();
#if defined(CORK_ENABLE_RUST)
  cork_rust_port_create_channel(&p1->id, &p2->id);
  {
    std::lock_guard<std::mutex> lk(g_registry_mu);
    g_ports[p1->id] = p1;
    g_ports[p2->id] = p2;
  }
#else
  {
    std::lock_guard<std::mutex> lk(g_registry_mu);
    p1->id = g_next_port_id++;
    p2->id = g_next_port_id++;
    p1->peer = p2;
    p2->peer = p1;
    g_ports[p1->id] = p1;
    g_ports[p2->id] = p2;
  }
#endif
  JSC::VM& vm = global->vm();
  JSC::JSArray* arr = JSC::JSArray::tryCreate(
      vm, global->arrayStructureForIndexingTypeDuringAllocation(JSC::ArrayWithContiguous), 2);
  arr->putDirectIndex(global, 0, JSC::jsNumber(p1->id));
  arr->putDirectIndex(global, 1, JSC::jsNumber(p2->id));
  return JSC::JSValue::encode(arr);
}

// attachPort(id, onMessage, onClose)
JSC::EncodedJSValue JsAttachPort(JSC::JSGlobalObject* global,
                                               JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  JSC::JSValue on_msg = call_frame->argument(1);
  JSC::JSValue on_cls = call_frame->argument(2);
  auto port = LookupPort(id);
  if (!port) return JSC::JSValue::encode(JSC::jsBoolean(false));

  uv_loop_s* loop = event_loop();
  if (!loop) return JSC::JSValue::encode(JSC::jsBoolean(false));

#if defined(CORK_ENABLE_RUST)
  uv_async_t* candidate = nullptr;
  if (!cork_rust_port_get_wake(id)) {
    candidate = new uv_async_t{};
    candidate->data = port.get();
    uv_async_init(loop, candidate, [](uv_async_t* h) {
      auto* p = static_cast<PortState*>(h->data);
      DrainPortOnOwnerThread(p);
    });
  }
  {
    std::lock_guard<std::mutex> lk(port->mu);
    port->owner_global = global;
    JSC::VM& vm = global->vm();
    if (on_msg.isObject()) port->on_message.set(vm, on_msg);
    if (on_cls.isObject()) port->on_close.set(vm, on_cls);
  }
  uint8_t installed = 0, should_unref = 0, should_wake = 0;
  uint8_t ok = cork_rust_port_attach(id, candidate, &installed, &should_unref, &should_wake);
  if (!ok) {
    if (candidate) CloseAsyncHandle(candidate);
    std::lock_guard<std::mutex> lk(port->mu);
    port->on_message.clear();
    port->on_close.clear();
    port->owner_global = nullptr;
    return JSC::JSValue::encode(JSC::jsBoolean(false));
  }
  if (candidate && !installed) {
    CloseAsyncHandle(candidate);
  } else if (candidate && installed && should_unref) {
    uv_unref(reinterpret_cast<uv_handle_t*>(candidate));
  }
  if (should_wake) {
    if (auto* w = static_cast<uv_async_t*>(cork_rust_port_get_wake(id))) {
      uv_async_send(w);
    }
  }
  return JSC::JSValue::encode(JSC::jsBoolean(true));
}

// startPort(id)
JSC::EncodedJSValue JsStartPort(JSC::JSGlobalObject* global,
                                              JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  uint8_t should_ref = 0, should_wake = 0;
  if (auto* w = static_cast<uv_async_t*>(cork_rust_port_start(id, &should_ref, &should_wake))) {
    if (should_ref) uv_ref(reinterpret_cast<uv_handle_t*>(w));
    if (should_wake) uv_async_send(w);
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// refPort(id, refed)
JSC::EncodedJSValue JsRefPort(JSC::JSGlobalObject* global,
                                            JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  bool refed = call_frame->argument(1).toBoolean(global);
  uint8_t should_ref = 0;
  if (auto* w = static_cast<uv_async_t*>(cork_rust_port_ref(id, refed ? 1 : 0, &should_ref))) {
    if (should_ref) uv_ref(reinterpret_cast<uv_handle_t*>(w));
    else uv_unref(reinterpret_cast<uv_handle_t*>(w));
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// detachPort(id) — detaches from current thread before transferring to another thread
JSC::EncodedJSValue JsDetachPort(JSC::JSGlobalObject* global,
                                               JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  if (auto port = LookupPort(id)) {
    std::lock_guard<std::mutex> lk(port->mu);
    port->on_message.clear();
    port->on_close.clear();
    port->owner_global = nullptr;
  }
  if (auto* w = static_cast<uv_async_t*>(cork_rust_port_detach(id))) {
    CloseAsyncHandle(w);
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// closePort(id)
JSC::EncodedJSValue JsClosePort(JSC::JSGlobalObject* global,
                                              JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  if (auto port = LookupPort(id)) {
    std::lock_guard<std::mutex> lk(port->mu);
    port->on_message.clear();
    port->on_close.clear();
    port->owner_global = nullptr;
  }
  void* self_wake = nullptr;
  void* peer_wake = nullptr;
  cork_rust_port_close(id, &self_wake, &peer_wake);
  if (self_wake) CloseAsyncHandle(static_cast<uv_async_t*>(self_wake));
  if (peer_wake) uv_async_send(static_cast<uv_async_t*>(peer_wake));
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// postMessage(portId, payload, transferredBuffers, sharedBuffers, transferredPorts)
JSC::EncodedJSValue JsPostMessage(JSC::JSGlobalObject* global,
                                                JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  std::string payload = ToUtf8(global, call_frame->argument(1));
  int32_t peer_id = cork_rust_port_post_check(id);
  if (peer_id == 0) return JSC::JSValue::encode(JSC::jsBoolean(false));

  auto msg = std::make_unique<SerializedMsg>();
  ExtractMsgFromArgs(global, payload, call_frame->argument(2),
                     call_frame->argument(3), call_frame->argument(4), msg.get());
  void* peer_wake = nullptr;
  if (!cork_rust_port_enqueue(peer_id, msg.get(), &peer_wake)) {
    return JSC::JSValue::encode(JSC::jsBoolean(false));
  }
  msg.release();
  if (peer_wake) uv_async_send(static_cast<uv_async_t*>(peer_wake));
  return JSC::JSValue::encode(JSC::jsBoolean(true));
}

// receiveMessageOnPort(portId) -> msg object or undefined
JSC::EncodedJSValue JsReceiveMessageOnPort(
    JSC::JSGlobalObject* global, JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  void* raw = cork_rust_port_receive(id);
  if (!raw) return JSC::JSValue::encode(JSC::jsUndefined());
  std::unique_ptr<SerializedMsg> msg(static_cast<SerializedMsg*>(raw));
  return JSC::JSValue::encode(BuildMsgObject(global, *msg));
}
#else
  std::lock_guard<std::mutex> lk(port->mu);
  if (port->closed) return JSC::JSValue::encode(JSC::jsBoolean(false));
  port->owner_global = global;
  JSC::VM& vm = global->vm();
  if (on_msg.isObject()) port->on_message.set(vm, on_msg);
  if (on_cls.isObject()) port->on_close.set(vm, on_cls);

  if (!port->wake) {
    port->wake = new uv_async_t{};
    port->wake->data = port.get();
    uv_async_init(loop, port->wake, [](uv_async_t* h) {
      auto* p = static_cast<PortState*>(h->data);
      DrainPortOnOwnerThread(p);
    });
    if (!port->started || !port->refed) {
      uv_unref(reinterpret_cast<uv_handle_t*>(port->wake));
    }
  }
  if (port->started && !port->queue.empty() && port->wake) {
    uv_async_send(port->wake);
  }
  return JSC::JSValue::encode(JSC::jsBoolean(true));
}

// startPort(id)
JSC::EncodedJSValue JsStartPort(JSC::JSGlobalObject* global,
                                              JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  auto port = LookupPort(id);
  if (!port) return JSC::JSValue::encode(JSC::jsUndefined());
  std::lock_guard<std::mutex> lk(port->mu);
  port->started = true;
  if (port->wake) {
    if (port->refed) uv_ref(reinterpret_cast<uv_handle_t*>(port->wake));
    if (!port->queue.empty()) uv_async_send(port->wake);
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// refPort(id, refed)
JSC::EncodedJSValue JsRefPort(JSC::JSGlobalObject* global,
                                            JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  bool refed = call_frame->argument(1).toBoolean(global);
  auto port = LookupPort(id);
  if (!port) return JSC::JSValue::encode(JSC::jsUndefined());
  std::lock_guard<std::mutex> lk(port->mu);
  port->refed = refed;
  if (port->wake) {
    if (refed && port->started) {
      uv_ref(reinterpret_cast<uv_handle_t*>(port->wake));
    } else {
      uv_unref(reinterpret_cast<uv_handle_t*>(port->wake));
    }
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// detachPort(id) — detaches from current thread before transferring to another thread
JSC::EncodedJSValue JsDetachPort(JSC::JSGlobalObject* global,
                                               JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  auto port = LookupPort(id);
  if (!port) return JSC::JSValue::encode(JSC::jsUndefined());
  std::lock_guard<std::mutex> lk(port->mu);
  port->on_message.clear();
  port->on_close.clear();
  port->owner_global = nullptr;
  port->started = false;
  if (port->wake) {
    uv_async_t* w = port->wake;
    port->wake = nullptr;
    CloseAsyncHandle(w);
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// closePort(id)
JSC::EncodedJSValue JsClosePort(JSC::JSGlobalObject* global,
                                              JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  auto port = LookupPort(id);
  if (!port) return JSC::JSValue::encode(JSC::jsUndefined());
  {
    std::lock_guard<std::mutex> lk(port->mu);
    port->closed = true;
    port->on_message.clear();
    port->on_close.clear();
    port->owner_global = nullptr;
    if (port->wake) {
      uv_async_t* w = port->wake;
      port->wake = nullptr;
      CloseAsyncHandle(w);
    }
  }
  std::shared_ptr<PortState> peer = port->peer.lock();
  if (peer) {
    std::lock_guard<std::mutex> plk(peer->mu);
    peer->closed = true;
    if (peer->wake) uv_async_send(peer->wake);
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// postMessage(portId, payload, transferredBuffers, sharedBuffers, transferredPorts)
JSC::EncodedJSValue JsPostMessage(JSC::JSGlobalObject* global,
                                                JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  std::string payload = ToUtf8(global, call_frame->argument(1));
  auto port = LookupPort(id);
  if (!port) return JSC::JSValue::encode(JSC::jsBoolean(false));
  std::shared_ptr<PortState> peer;
  {
    std::lock_guard<std::mutex> lk(port->mu);
    if (port->closed) return JSC::JSValue::encode(JSC::jsBoolean(false));
    peer = port->peer.lock();
  }
  if (!peer) return JSC::JSValue::encode(JSC::jsBoolean(false));

  SerializedMsg msg;
  ExtractMsgFromArgs(global, payload, call_frame->argument(2),
                     call_frame->argument(3), call_frame->argument(4), &msg);

  std::lock_guard<std::mutex> plk(peer->mu);
  if (peer->closed) return JSC::JSValue::encode(JSC::jsBoolean(false));
  peer->queue.push_back(std::move(msg));
  if (peer->wake) {
    uv_async_send(peer->wake);
  }
  return JSC::JSValue::encode(JSC::jsBoolean(true));
}

// receiveMessageOnPort(portId) -> msg object or undefined
JSC::EncodedJSValue JsReceiveMessageOnPort(
    JSC::JSGlobalObject* global, JSC::CallFrame* call_frame) {
  int32_t id = call_frame->argument(0).toInt32(global);
  auto port = LookupPort(id);
  if (!port) return JSC::JSValue::encode(JSC::jsUndefined());
  SerializedMsg msg;
  {
    std::lock_guard<std::mutex> lk(port->mu);
    if (port->queue.empty()) return JSC::JSValue::encode(JSC::jsUndefined());
    msg = std::move(port->queue.front());
    port->queue.pop_front();
  }
  return JSC::JSValue::encode(BuildMsgObject(global, msg));
}
#endif

void WorkerEntry(void* arg) {
  auto* st = static_cast<WorkerState*>(arg);
  SetIsMainThread(false);
  t_thread_id = st->thread_id;
  t_parent_port_id = st->worker_port_id;
  t_has_worker_data = !st->worker_data.payload.empty();
  t_worker_data = std::move(st->worker_data);
  t_env_data_payload = std::move(st->env_data_payload);

  int32_t code = 0;
  {
    cork::CorkVM vm;
    for (const auto& ea : st->exec_argv) {
      if (ea == "--expose-gc" || ea == "--expose_gc") {
        vm.EnableExposeGc();
        break;
      }
    }
    if (!vm.Initialise()) {
#if defined(CORK_ENABLE_RUST)
      const char* err = "Failed to initialise worker CorkVM";
      if (auto* w = static_cast<uv_async_t*>(cork_rust_worker_events_mark_exit(
              st->rust_events, 1, err, std::strlen(err)))) {
        uv_async_send(w);
      }
#else
      std::lock_guard<std::mutex> lk(st->event_mu);
      st->error_message = "Failed to initialise worker CorkVM";
      st->exit_code = 1;
      st->exit_pending = true;
      if (st->parent_wake) uv_async_send(st->parent_wake);
#endif
      return;
    }
    if (st->capture_stdout || st->capture_stderr) {
      SetWorkerStdioSink(WorkerStdioCallback, st);
    }
    vm.InstallProcessObject(st->exec_path, st->argv, st->exec_argv);
    if (st->has_custom_env) {
      JSC::JSGlobalObject* wg = vm.global();
      JSC::VM& wvm = wg->vm();
      JSC::JSLockHolder lock(wvm);
      auto cs = DECLARE_CATCH_SCOPE(wvm);
      JSC::JSValue procVal = wg->get(wg, JSC::Identifier::fromString(wvm, "process"_s));
      if (!cs.exception() && procVal.isObject()) {
        JSC::JSObject* envObj = JSC::JSFinalObject::create(wvm, wg->objectStructureForObjectConstructor());
        for (const auto& kv : st->custom_env) {
          envObj->putDirect(wvm, JSC::Identifier::fromString(wvm, WTF::String::fromUTF8(kv.first.c_str())),
                            JSC::jsString(wvm, WTF::String::fromUTF8(kv.second.c_str())));
        }
        procVal.getObject()->putDirect(wvm, JSC::Identifier::fromString(wvm, "env"_s), envObj);
      }
      if (cs.exception()) (void)cs.tryClearException();
    }

    auto* term_async = new uv_async_t{};
    term_async->data = st;
    uv_async_init(vm.loop().uv(), term_async, [](uv_async_t* h) {
      auto* s = static_cast<WorkerState*>(h->data);
      if (s->terminate_requested.load()) {
        SetRequestedExitCode(1);
#if defined(CORK_ENABLE_RUST)
        if (auto* w = static_cast<uv_async_t*>(cork_rust_port_force_close(s->worker_port_id, 1))) {
          CloseAsyncHandle(w);
        }
#else
        if (auto p = LookupPort(s->worker_port_id)) {
          std::lock_guard<std::mutex> lk(p->mu);
          p->closed = true;
          if (p->wake) {
            uv_async_t* w = p->wake;
            p->wake = nullptr;
            CloseAsyncHandle(w);
          }
        }
#endif
        if (uv_loop_s* l = s->worker_loop.load()) {
          uv_walk(l, [](uv_handle_t* handle, void*) {
            if (!uv_is_closing(handle)) uv_unref(handle);
          }, nullptr);
          uv_stop(l);
        }
      }
    });
    uv_unref(reinterpret_cast<uv_handle_t*>(term_async));
    st->worker_term_async.store(term_async);
    st->worker_loop.store(vm.loop().uv());
    st->worker_jsc_vm.store(&vm.vm());

#if defined(CORK_ENABLE_RUST)
    if (auto* w = static_cast<uv_async_t*>(cork_rust_worker_events_mark_online(st->rust_events))) {
      uv_async_send(w);
    }
#else
    {
      std::lock_guard<std::mutex> lk(st->event_mu);
      st->online_pending = true;
      if (st->parent_wake) uv_async_send(st->parent_wake);
    }
#endif

    if (!st->terminate_requested.load()) {
      std::vector<std::string> preload_modules;
      for (size_t i = 0; i < st->exec_argv.size(); ++i) {
        const std::string& f = st->exec_argv[i];
        if ((f == "--require" || f == "-r") && i + 1 < st->exec_argv.size()) {
          preload_modules.push_back(st->exec_argv[++i]);
        } else if (f.rfind("--require=", 0) == 0) {
          preload_modules.push_back(f.substr(10));
        }
      }
      bool ok = preload_modules.empty() ? true : vm.Preload(preload_modules);
      if (ok) {
        ok = st->is_eval ? vm.EvalModule(st->eval_code, st->filename)
                         : vm.RunMain(st->filename);
      }
      if (!ok) {
        code = vm.RequestedExitCode();
        if (code < 0) code = 1;
#if defined(CORK_ENABLE_RUST)
        const char* err = "Worker execution failed";
        cork_rust_worker_events_set_error_if_empty(st->rust_events, err, std::strlen(err));
#else
        std::lock_guard<std::mutex> lk(st->event_mu);
        if (st->error_message.empty()) {
          st->error_message = "Worker execution failed";
        }
#endif
      } else {
        code = vm.Run();
      }
    } else {
      code = 1;
    }

    st->worker_loop.store(nullptr);
    st->worker_jsc_vm.store(nullptr);
    st->worker_term_async.store(nullptr);
    CloseAsyncHandle(term_async);
    uv_run(vm.loop().uv(), UV_RUN_NOWAIT);
  }
  SetWorkerStdioSink(nullptr, nullptr);

  // Close the worker's parentPort side if still open so the parent loop can drain.
  if (auto p = LookupPort(st->worker_port_id)) {
    std::lock_guard<std::mutex> lk(p->mu);
#if !defined(CORK_ENABLE_RUST)
    p->closed = true;
    p->wake = nullptr;
#endif
    p->on_message.clear();
    p->on_close.clear();
    p->owner_global = nullptr;
  }
#if defined(CORK_ENABLE_RUST)
  cork_rust_port_force_close(st->worker_port_id, 0);
  if (auto* w = static_cast<uv_async_t*>(cork_rust_worker_events_mark_exit(
          st->rust_events, code, nullptr, 0))) {
    uv_async_send(w);
  }
#else
  {
    std::lock_guard<std::mutex> lk(st->event_mu);
    st->exit_code = code;
    st->exit_pending = true;
    if (st->parent_wake) uv_async_send(st->parent_wake);
  }
#endif
}

void DrainWorkerEventsOnParent(WorkerState* st) {
  bool online = false;
  bool exited = false;
  int32_t exit_code = 0;
  std::string err_msg;
  std::deque<WorkerState::StdioChunk> chunks;
  JSC::JSGlobalObject* global = nullptr;
  JSC::JSValue cb_val;
#if defined(CORK_ENABLE_RUST)
  {
    CorkRustWorkerEventBatch batch{};
    cork_rust_worker_events_drain(st->rust_events, &batch);
    online = batch.online != 0;
    exited = batch.exited != 0;
    exit_code = batch.exit_code;
    if (batch.error_message) err_msg = batch.error_message;
    for (size_t i = 0; i < batch.num_chunks; ++i) {
      if (batch.chunks[i].data && batch.chunks[i].len > 0) {
        chunks.push_back(WorkerState::StdioChunk{
            batch.chunks[i].fd,
            std::string(reinterpret_cast<const char*>(batch.chunks[i].data),
                        batch.chunks[i].len)});
      }
    }
    cork_rust_worker_event_batch_free(&batch);
    std::lock_guard<std::mutex> lk(st->event_mu);
    global = st->parent_global;
    if (st->parent_on_event) cb_val = st->parent_on_event.get();
  }
#else
  {
    std::lock_guard<std::mutex> lk(st->event_mu);
    online = st->online_pending;
    st->online_pending = false;
    exited = st->exit_pending;
    st->exit_pending = false;
    exit_code = st->exit_code;
    err_msg = std::move(st->error_message);
    st->error_message.clear();
    chunks.swap(st->stdio_chunks);
    global = st->parent_global;
    if (st->parent_on_event) cb_val = st->parent_on_event.get();
  }
#endif
  if (!global || !cb_val || !cb_val.isObject()) return;

  JSC::VM& vm = global->vm();
  JSC::JSLockHolder lock(vm);
  auto scope = DECLARE_CATCH_SCOPE(vm);
  JSC::JSObject* fn = cb_val.getObject();
  auto call_data = JSC::getCallData(fn);
  if (call_data.type != JSC::CallData::Type::None) {
    if (online) {
      JSC::MarkedArgumentBuffer args;
      args.append(NewString(vm, "online"));
      args.append(JSC::jsUndefined());
      JSC::call(global, fn, call_data, JSC::jsUndefined(), args);
      if (scope.exception()) (void)scope.tryClearException();
    }
    for (const auto& c : chunks) {
      if (c.data.empty()) continue;
      JSC::MarkedArgumentBuffer args;
      args.append(NewString(vm, c.fd == 2 ? "stderr" : "stdout"));
      args.append(NewUint8ArrayFrom(
          global, reinterpret_cast<const uint8_t*>(c.data.data()), c.data.size()));
      JSC::call(global, fn, call_data, JSC::jsUndefined(), args);
      if (scope.exception()) (void)scope.tryClearException();
    }
    if (!err_msg.empty()) {
      JSC::MarkedArgumentBuffer args;
      args.append(NewString(vm, "error"));
      args.append(NewString(vm, err_msg));
      JSC::call(global, fn, call_data, JSC::jsUndefined(), args);
      if (scope.exception()) (void)scope.tryClearException();
    }
    if (exited) {
      JSC::MarkedArgumentBuffer args;
      args.append(NewString(vm, "exit"));
      args.append(JSC::jsNumber(exit_code));
      JSC::call(global, fn, call_data, JSC::jsUndefined(), args);
      if (scope.exception()) (void)scope.tryClearException();
    }
    DrainTicks(global);
    vm.drainMicrotasks();
    DrainTicks(global);
  }

  if (exited) {
    if (!st->joined) {
      uv_thread_join(&st->thread);
      st->joined = true;
    }
    {
      std::lock_guard<std::mutex> lk(st->event_mu);
      st->parent_on_event.clear();
      st->parent_global = nullptr;
    }
#if defined(CORK_ENABLE_RUST)
    if (auto* w = static_cast<uv_async_t*>(cork_rust_worker_events_take_wake(st->rust_events))) {
      CloseAsyncHandle(w);
    }
#else
    {
      std::lock_guard<std::mutex> lk(st->event_mu);
      if (st->parent_wake) {
        uv_async_t* w = st->parent_wake;
        st->parent_wake = nullptr;
        CloseAsyncHandle(w);
      }
    }
#endif
  }
}

// spawnWorker(opts, onEvent) -> { threadId, parentPortId }
JSC::EncodedJSValue JsSpawnWorker(JSC::JSGlobalObject* global,
                                                JSC::CallFrame* call_frame) {
  JSC::VM& vm = global->vm();
  JSC::JSObject* opts = call_frame->argument(0).toObject(global);
  JSC::JSValue on_event = call_frame->argument(1);
  if (!opts) return JSC::JSValue::encode(JSC::jsUndefined());

  auto get_str = [&](const char* key) -> std::string {
    JSC::JSValue v = GetProperty(global, opts, key);
    if (v.isUndefinedOrNull()) return {};
    return ToUtf8(global, v);
  };

  auto p_parent = std::make_shared<PortState>();
  auto p_worker = std::make_shared<PortState>();
  auto st = std::make_shared<WorkerState>();
#if defined(CORK_ENABLE_RUST)
  cork_rust_port_create_channel(&p_parent->id, &p_worker->id);
  {
    std::lock_guard<std::mutex> lk(g_registry_mu);
    g_ports[p_parent->id] = p_parent;
    g_ports[p_worker->id] = p_worker;
    st->thread_id = g_next_thread_id++;
    st->parent_port_id = p_parent->id;
    st->worker_port_id = p_worker->id;
    g_workers[st->thread_id] = st;
  }
#else
  {
    std::lock_guard<std::mutex> lk(g_registry_mu);
    p_parent->id = g_next_port_id++;
    p_worker->id = g_next_port_id++;
    p_parent->peer = p_worker;
    p_worker->peer = p_parent;
    g_ports[p_parent->id] = p_parent;
    g_ports[p_worker->id] = p_worker;

    st->thread_id = g_next_thread_id++;
    st->parent_port_id = p_parent->id;
    st->worker_port_id = p_worker->id;
    g_workers[st->thread_id] = st;
  }
#endif

  st->filename = get_str("filename");
  st->is_eval = opts->get(global, JSC::Identifier::fromString(vm, "eval"_s)).toBoolean(global);
  if (st->is_eval) st->eval_code = get_str("evalCode");
  st->capture_stdout = opts->get(global, JSC::Identifier::fromString(vm, "stdout"_s)).toBoolean(global);
  st->capture_stderr = opts->get(global, JSC::Identifier::fromString(vm, "stderr"_s)).toBoolean(global);
  st->exec_path = process_args().exec_path;
  st->argv = {st->exec_path, st->filename};
  JSC::JSValue ea_val = GetProperty(global, opts, "execArgv");
  if (ea_val.isObject()) {
    JSC::JSObject* ea_obj = ea_val.getObject();
    JSC::JSValue len_v = GetProperty(global, ea_obj, "length");
    uint32_t len = len_v.isNumber() ? static_cast<uint32_t>(len_v.asNumber()) : 0;
    for (uint32_t i = 0; i < len; ++i) {
      std::string flag = ToUtf8(global, ea_obj->getIndex(global, i));
      if (flag == "--") break;
      st->exec_argv.push_back(std::move(flag));
    }
  } else {
    st->exec_argv = process_args().execArgv;
  }
  st->env_data_payload = get_str("envDataPayload");
  JSC::JSValue env_val = GetProperty(global, opts, "envPairs");
  if (env_val.isObject()) {
    st->has_custom_env = true;
    JSC::JSObject* env_arr = env_val.getObject();
    JSC::JSValue len_v = GetProperty(global, env_arr, "length");
    uint32_t len = len_v.isNumber() ? static_cast<uint32_t>(len_v.asNumber()) : 0;
    for (uint32_t i = 0; i + 1 < len; i += 2) {
      st->custom_env.emplace_back(
          ToUtf8(global, env_arr->getIndex(global, i)),
          ToUtf8(global, env_arr->getIndex(global, i + 1)));
    }
  }

  JSC::JSValue wd_payload =
      opts->get(global, JSC::Identifier::fromString(vm, "workerDataPayload"_s));
  if (!wd_payload.isUndefinedOrNull()) {
    ExtractMsgFromArgs(
        global, ToUtf8(global, wd_payload),
        opts->get(global, JSC::Identifier::fromString(vm, "workerDataTBufs"_s)),
        opts->get(global, JSC::Identifier::fromString(vm, "workerDataSBufs"_s)),
        opts->get(global, JSC::Identifier::fromString(vm, "workerDataTPorts"_s)),
        &st->worker_data);
  }

  uv_loop_s* loop = event_loop();
  if (!loop) return JSC::JSValue::encode(JSC::jsUndefined());

  st->parent_global = global;
  if (on_event.isObject()) st->parent_on_event.set(vm, on_event);
  auto* pwake = new uv_async_t{};
  pwake->data = st.get();
  uv_async_init(loop, pwake, [](uv_async_t* h) {
    auto* s = static_cast<WorkerState*>(h->data);
    DrainWorkerEventsOnParent(s);
  });
#if defined(CORK_ENABLE_RUST)
  cork_rust_worker_events_set_wake(st->rust_events, pwake);
#else
  st->parent_wake = pwake;
#endif

  uv_thread_options_t thread_opts{};
  thread_opts.flags = UV_THREAD_HAS_STACK_SIZE;
  thread_opts.stack_size = 2u * 1024u * 1024u;  // 2 MiB x32 stack
  int rc = uv_thread_create_ex(&st->thread, &thread_opts, WorkerEntry, st.get());
  if (rc != 0) {
#if defined(CORK_ENABLE_RUST)
    cork_rust_worker_events_take_wake(st->rust_events);
#else
    st->parent_wake = nullptr;
#endif
    CloseAsyncHandle(pwake);
    Throw(global, NewSystemError(global, rc, "uv_thread_create_ex", {})); return JSC::JSValue::encode(JSC::jsUndefined());
  }

  JSC::JSObject* res = NewPlainObject(global).getObject();
  res->putDirect(vm, JSC::Identifier::fromString(vm, "threadId"_s),
                 JSC::jsNumber(st->thread_id));
  res->putDirect(vm, JSC::Identifier::fromString(vm, "parentPortId"_s),
                 JSC::jsNumber(st->parent_port_id));
  return JSC::JSValue::encode(res);
}

// terminateWorker(threadId)
JSC::EncodedJSValue JsTerminateWorker(JSC::JSGlobalObject* global,
                                                    JSC::CallFrame* call_frame) {
  int32_t tid = call_frame->argument(0).toInt32(global);
  auto st = LookupWorker(tid);
  if (!st) return JSC::JSValue::encode(JSC::jsUndefined());
  st->terminate_requested.store(true);
  if (JSC::VM* wvm = st->worker_jsc_vm.load()) {
    wvm->notifyNeedTermination();
  }
  if (uv_async_t* term = st->worker_term_async.load()) {
    uv_async_send(term);
  }
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// refWorker(threadId, refed)
JSC::EncodedJSValue JsRefWorker(JSC::JSGlobalObject* global,
                                              JSC::CallFrame* call_frame) {
  int32_t tid = call_frame->argument(0).toInt32(global);
  bool refed = call_frame->argument(1).toBoolean(global);
  auto st = LookupWorker(tid);
  if (!st) return JSC::JSValue::encode(JSC::jsUndefined());
#if defined(CORK_ENABLE_RUST)
  if (auto* w = static_cast<uv_async_t*>(cork_rust_worker_events_get_wake(st->rust_events))) {
    if (refed) uv_ref(reinterpret_cast<uv_handle_t*>(w));
    else uv_unref(reinterpret_cast<uv_handle_t*>(w));
  }
#else
  std::lock_guard<std::mutex> lk(st->event_mu);
  if (st->parent_wake) {
    if (refed) uv_ref(reinterpret_cast<uv_handle_t*>(st->parent_wake));
    else uv_unref(reinterpret_cast<uv_handle_t*>(st->parent_wake));
  }
#endif
  return JSC::JSValue::encode(JSC::jsUndefined());
}

// getThreadContext() -> { isMainThread, threadId, parentPortId, workerData, envDataPayload }
JSC::EncodedJSValue JsGetThreadContext(JSC::JSGlobalObject* global,
                                                     JSC::CallFrame*) {
  JSC::VM& vm = global->vm();
  JSC::JSObject* res = NewPlainObject(global).getObject();
  res->putDirect(vm, JSC::Identifier::fromString(vm, "isMainThread"_s),
                 JSC::jsBoolean(IsMainThread()));
  res->putDirect(vm, JSC::Identifier::fromString(vm, "threadId"_s),
                 JSC::jsNumber(t_thread_id));
  res->putDirect(vm, JSC::Identifier::fromString(vm, "parentPortId"_s),
                 JSC::jsNumber(t_parent_port_id));
  if (t_has_worker_data) {
    res->putDirect(vm, JSC::Identifier::fromString(vm, "workerData"_s),
                   BuildMsgObject(global, t_worker_data));
    t_has_worker_data = false;
  }
  if (!t_env_data_payload.empty()) {
    res->putDirect(vm, JSC::Identifier::fromString(vm, "envDataPayload"_s),
                   NewString(vm, t_env_data_payload));
  }
  return JSC::JSValue::encode(res);
}

JSC::EncodedJSValue ProvideWorker(JSC::JSGlobalObject* global, const std::string& name) {
  (void)name;
  JSC::JSObject* target = NewPlainObject(global).getObject();
  auto reg = [&](const char* name, JSC::NativeFunction fn) {
    SetProperty(global, target, name, NewFunction(global, name, fn));
  };
  reg("createChannel", JsCreateChannel);
  reg("attachPort", JsAttachPort);
  reg("startPort", JsStartPort);
  reg("refPort", JsRefPort);
  reg("detachPort", JsDetachPort);
  reg("closePort", JsClosePort);
  reg("postMessage", JsPostMessage);
  reg("receiveMessageOnPort", JsReceiveMessageOnPort);
  reg("spawnWorker", JsSpawnWorker);
  reg("terminateWorker", JsTerminateWorker);
  reg("refWorker", JsRefWorker);
  reg("getThreadContext", JsGetThreadContext);
  return JSC::JSValue::encode(target);
}

const BindingRegistrar kWorkerRegistrar("worker", ProvideWorker);

}  // namespace
}  // namespace bindings
}  // namespace cork

#endif  // CORK_ENABLE_JSC
