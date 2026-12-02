// Cork — native binding helper implementation. See binding_common.hpp.
// Modern WebKit API: JSGlobalObject* + CallFrame* (no ExecState), JSCell
// casts via WTF::dynamicDowncast<T>(value), ArrayBuffer pinning via
// WTF::RefPtr<JSC::ArrayBuffer> (RefCounted, not a JSCell).
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/ArrayBuffer.h>
#include <JavaScriptCore/ArrayPrototype.h>
#include <JavaScriptCore/CallFrame.h>
#include <JavaScriptCore/Exception.h>
#include <JavaScriptCore/JSObjectInlines.h>
#include <JavaScriptCore/Strong.h>

#include <JavaScriptCore/ErrorInstance.h>
#include <JavaScriptCore/JSArrayBuffer.h>
#include <JavaScriptCore/JSBigInt.h>
#include <JavaScriptCore/JSFunction.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/JSGenericTypedArrayView.h>
#include <JavaScriptCore/JSTypedArrays.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/ThrowScope.h>
#include <JavaScriptCore/VM.h>
#include <wtf/RefPtr.h>

#include <cstring>
#include <span>
#include <string>
#include <unordered_map>
#include <vector>

#include "loop/event_loop.hpp"

namespace cork {
namespace bindings {

using JSC::EncodedJSValue;
using JSC::JSValue;
using JSC::jsUndefined;
using JSC::JSUint8Array;

// ---------------------------------------------------------------------------
// Process args / event loop (set by the engine bootstrap before running JS).
// ---------------------------------------------------------------------------
namespace {
thread_local ProcessArgs g_process_args;
thread_local uv_loop_s* g_loop = nullptr;
thread_local JSC::Strong<JSC::Unknown> g_tick_callback;
thread_local int g_requested_exit_code = -1;
thread_local uv_async_s* g_tick_kick = nullptr;
thread_local bool g_is_main_thread = true;
thread_local WorkerStdioSink g_worker_stdio_sink = nullptr;
thread_local void* g_worker_stdio_user = nullptr;
}  // namespace

ProcessArgs& process_args() { return g_process_args; }
void SetProcessArgs(ProcessArgs args) { g_process_args = std::move(args); }

void SetEventLoop(uv_loop_s* loop) { g_loop = loop; }
uv_loop_s* event_loop() { return g_loop; }

void SetTickKick(uv_loop_s* loop, uv_async_s* kick) {
  (void)loop;
  g_tick_kick = kick;
}

void KickTick() {
  if (g_tick_kick) uv_async_send(g_tick_kick);
}

void SetRequestedExitCode(int code) { g_requested_exit_code = code; }
int RequestedExitCode() { return g_requested_exit_code; }

bool IsMainThread() { return g_is_main_thread; }
void SetIsMainThread(bool is_main) { g_is_main_thread = is_main; }

void SetWorkerStdioSink(WorkerStdioSink sink, void* user) {
  g_worker_stdio_sink = sink;
  g_worker_stdio_user = user;
}

bool TryWriteWorkerStdio(int fd, const char* data, size_t len) {
  if (!g_worker_stdio_sink) return false;
  return g_worker_stdio_sink(g_worker_stdio_user, fd, data, len);
}

void RequestLoopExit(int code) {
  SetRequestedExitCode(code);
  uv_loop_s* loop = event_loop();
  if (!loop) return;
  // The EventLoop registers itself as the loop's data pointer in its ctor.
  static_cast<cork::EventLoop*>(uv_loop_get_data(loop))->RequestExit(code);
}

// ---------------------------------------------------------------------------
// JS helpers.
// ---------------------------------------------------------------------------
JSValue NewString(JSC::VM& vm, const std::string& utf8) {
  return JSC::jsString(vm, String::fromUTF8(std::span<const char>(utf8.data(), utf8.size())));
}

JSValue NewNumber(JSC::VM& vm, double value) { return JSC::jsNumber(value); }

JSValue NewInteger(JSC::JSGlobalObject* global, int64_t value) {
  // Exact-int32 fits in a JS number; beyond that, BigInt (x32-safe int64_t).
  if (value >= INT32_MIN && value <= UINT32_MAX)
    return JSC::jsNumber(static_cast<double>(value));
  return JSC::JSBigInt::createFrom(global, value);
}

std::string ToUtf8(JSC::JSGlobalObject* global, JSC::JSValue value) {
  JSC::JSString* str = value.toString(global);
  if (!str) return {};
  String utf16 = str->value(global);
  auto utf8 = utf16.utf8();
  auto span = utf8.span();
  return std::string(span.data(), span.size());
}

JSValue NewPlainObject(JSC::JSGlobalObject* global) {
  return JSC::constructEmptyObject(global, global->objectPrototype());
}

JSValue NewFunction(JSC::JSGlobalObject* global, const char* name,
                    JSC::NativeFunction fn) {
  return JSC::JSFunction::create(
      global->vm(), global, 0, WTF::String::fromUTF8(name), fn,
      JSC::ImplementationVisibility::Public);
}

void SetProperty(JSC::JSGlobalObject* global, JSC::JSObject* target,
                 const char* name, JSC::JSValue value) {
  target->putDirect(global->vm(),
                    JSC::Identifier::fromString(
                        global->vm(), WTF::String::fromUTF8(name)),
                    value, static_cast<unsigned>(JSC::PropertyAttribute::None));
}

JSValue GetProperty(JSC::JSGlobalObject* global, JSC::JSObject* target,
                    const char* name) {
  return target->get(
      global, JSC::Identifier::fromString(global->vm(),
                                          WTF::String::fromUTF8(name)));
}

JSValue NewUint8Array(JSC::JSGlobalObject* global, size_t length) {
  // ArrayBuffer::create(newArray) zero-fills; JSGenericTypedArrayView::create
  // wraps it in a Uint8Array view (modern WebKit has no createUint8Array
  // free function; construct via JSUint8Array::create directly).
  RefPtr<JSC::ArrayBuffer> buffer =
      JSC::ArrayBuffer::tryCreate(length, 1);
  if (!buffer) return JSC::jsNull();
  return JSC::JSUint8Array::create(global, global->typedArrayStructure(JSC::TypeUint8, false), buffer.get(), 0, length);
}

JSValue NewUint8ArrayFrom(JSC::JSGlobalObject* global, const uint8_t* data,
                          size_t length) {
  // create(span<const uint8_t>) copies the bytes into a fresh backing store.
  RefPtr<JSC::ArrayBuffer> buffer = JSC::ArrayBuffer::create(
      std::span<const uint8_t>(data, length));
  if (!buffer) return JSC::jsNull();
  return JSC::JSUint8Array::create(global, global->typedArrayStructure(JSC::TypeUint8, false), buffer.get(), 0, length);
}

std::string EncodedToString(const uint8_t* data, size_t len,
                            const std::string& encoding) {
  // Canonical encodings mirror binding_buffer.cpp's codec set.
  if (encoding == "hex") {
    static const char* kDigits = "0123456789abcdef";
    std::string out;
    out.reserve(len * 2);
    for (size_t i = 0; i < len; ++i) {
      out += kDigits[data[i] >> 4];
      out += kDigits[data[i] & 0xF];
    }
    return out;
  }
  if (encoding == "base64" || encoding == "base64url") {
    static const char* kStd = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    static const char* kUrl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    bool url = encoding == "base64url";
    const char* alphabet = url ? kUrl : kStd;
    std::string out;
    out.reserve(((len + 2) / 3) * 4);
    size_t i = 0;
    for (; i + 2 < len; i += 3) {
      uint32_t v = (static_cast<uint32_t>(data[i]) << 16) |
                   (static_cast<uint32_t>(data[i + 1]) << 8) | data[i + 2];
      out += alphabet[(v >> 18) & 0x3F];
      out += alphabet[(v >> 12) & 0x3F];
      out += alphabet[(v >> 6) & 0x3F];
      out += alphabet[v & 0x3F];
    }
    size_t rem = len - i;
    if (rem == 1) {
      uint32_t v = static_cast<uint32_t>(data[i]) << 16;
      out += alphabet[(v >> 18) & 0x3F];
      out += alphabet[(v >> 12) & 0x3F];
      if (!url) out += "==";
    } else if (rem == 2) {
      uint32_t v = (static_cast<uint32_t>(data[i]) << 16) |
                   (static_cast<uint32_t>(data[i + 1]) << 8);
      out += alphabet[(v >> 18) & 0x3F];
      out += alphabet[(v >> 12) & 0x3F];
      out += alphabet[(v >> 6) & 0x3F];
      if (!url) out += '=';
    }
    return out;
  }
  if (encoding == "ucs2" || encoding == "utf16le") {
    // UTF-16LE bytes -> UTF-8.
    std::string out;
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
    if (i < len) out += static_cast<char>(data[i]);  // dangling byte
    return out;
  }
  // utf8 / ascii / latin1: passthrough (latin1 JS strings are byte-identical).
  return std::string(reinterpret_cast<const char*>(data), len);
}

bool GetBackingStore(JSC::JSValue value, uint8_t** data, size_t* length) {
  // JSArrayBufferView is the JSCell base of all typed arrays. The backing
  // ArrayBuffer is RefCounted (not a JSCell): possiblySharedBuffer() covers
  // both materialized and shared cases; unsharedBuffer() is for callers that
  // require a non-shared buffer. dynamicDowncast<T>(JSValue) is the modern
  // (1-arg) cast.
  if (JSC::JSArrayBufferView* view = dynamicDowncast<JSC::JSArrayBufferView>(value)) {
    RefPtr<JSC::ArrayBuffer> buffer = view->possiblySharedBuffer();
    if (!buffer) return false;
    *data = static_cast<uint8_t*>(buffer->data()) + view->byteOffset();
    *length = view->byteLength();
    return true;
  }
  if (JSC::JSArrayBuffer* ab = dynamicDowncast<JSC::JSArrayBuffer>(value)) {
    JSC::ArrayBuffer* buffer = ab->impl();
    if (!buffer) return false;
    *data = static_cast<uint8_t*>(buffer->data());
    *length = buffer->byteLength();
    return true;
  }
  return false;
}

void* PinBuffer(JSC::JSValue value) {
  // ArrayBuffer is RefCounted (NOT a JSCell): Strong<> would not compile.
  // buffer->ref() keeps the backing store alive across ticks; UnpinBuffer
  // releases it. possiblySharedBuffer() handles views whose ArrayBuffer has
  // not been materialized (fast/wasteful modes) as well as shared ones.
  JSC::JSArrayBufferView* view = dynamicDowncast<JSC::JSArrayBufferView>(value);
  JSC::ArrayBuffer* buffer = nullptr;
  if (view) {
    RefPtr<JSC::ArrayBuffer> b = view->possiblySharedBuffer();
    if (b) buffer = b.leakRef();
  } else if (JSC::JSArrayBuffer* ab = dynamicDowncast<JSC::JSArrayBuffer>(value)) {
    buffer = ab->impl();
    if (buffer) buffer->ref();
  }
  return buffer;
}

void UnpinBuffer(void* pin) {
  if (pin) static_cast<JSC::ArrayBuffer*>(pin)->deref();
}

void InvokeCallback(JSC::JSGlobalObject* global, JSC::JSValue callback,
                    std::initializer_list<JSValue> args) {
  JSC::VM& vm = global->vm();
  JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
  JSC::CallData call_data = JSC::getCallData(callback);
  if (call_data.type == JSC::CallData::Type::None) return;
  JSC::MarkedArgumentBuffer argv;
  for (JSValue v : args) argv.append(v);
  JSC::ArgList args_list(argv);
  JSC::call(global, callback, call_data, jsUndefined(), args_list);
  // Binding callbacks are fire-and-forget: real failures reach the user
  // through uncaughtException; swallow JS exceptions here.
  if (scope.exception()) scope.tryClearException();
}

JSValue NewError(JSC::JSGlobalObject* global, const std::string& message) {
  return JSC::createError(
      global, String::fromUTF8(std::span<const char>(message.data(), message.size())));
}

void Throw(JSC::JSGlobalObject* global, JSC::JSValue exception) {
  auto scope = DECLARE_THROW_SCOPE(global->vm());
  JSC::throwException(global, scope, exception);
}

JSValue NewSystemError(JSC::JSGlobalObject* global, int uv_err,
                       const char* syscall, const std::string& path) {
  JSC::VM& vm = global->vm();
  const char* code = uv_err_name(uv_err);
  std::string msg = std::string(code) + ": " + uv_strerror(uv_err) + ", " +
                    syscall + (path.empty() ? "" : " '" + path + "'");
  auto scope = DECLARE_THROW_SCOPE(vm);
  JSC::JSObject* error = JSC::createError(
      global, String::fromUTF8(std::span<const char>(msg.data(), msg.size())));
  SetProperty(global, error, "code", NewString(vm, code));
  if (scope.exception()) { scope.release(); return JSC::jsUndefined(); }
  {
    JSC::PutPropertySlot slot(error);
    error->methodTable()->put(error, global, JSC::Identifier::fromString(vm, "errno"_s), NewNumber(vm, uv_err), slot);
  }
  if (scope.exception()) { scope.release(); return JSC::jsUndefined(); }
  SetProperty(global, error, "syscall", NewString(vm, syscall));
  if (scope.exception()) { scope.release(); return JSC::jsUndefined(); }
  if (!path.empty()) {
    SetProperty(global, error, "path", NewString(vm, path));
    if (scope.exception()) { scope.release(); return JSC::jsUndefined(); }
  }
  return error;
}

// ---------------------------------------------------------------------------
// Tick plumbing.
// ---------------------------------------------------------------------------
void SetTickCallbackFn(JSC::VM& vm, JSC::JSValue callback) {
  g_tick_callback = JSC::Strong<JSC::Unknown>(vm, callback);
}

bool DrainTicks(JSC::JSGlobalObject* global) {
  if (!g_tick_callback) return false;
  JSC::VM& vm = global->vm();
  bool ran_any = false;
  // Pump until processTicks reports an empty queue (process._tickInfo.count
  // == 0). Each pass drains the queue fully, so the loop terminates as soon
  // as a pass runs nothing; this is what makes re-entrant nextTicks (a
  // callback enqueuing another) run within a single drain.
  for (int it = 0; it < 10000; ++it) {
    JSC::ThrowScope scope = DECLARE_THROW_SCOPE(vm);
    JSC::CallData call_data = JSC::getCallData(g_tick_callback.get());
    if (call_data.type == JSC::CallData::Type::None) return ran_any;
    JSC::MarkedArgumentBuffer argv;
    JSC::ArgList args_list(argv);
    JSC::call(global, g_tick_callback.get(), call_data, jsUndefined(),
              args_list);
    if (scope.exception()) scope.tryClearException();
    // processTicks() records how many callbacks it ran in process._tickInfo
    // (see lib/process.js); 0 means the queue is quiescent. When _tickInfo is
    // not reachable (bootstrap: globalThis.process is not assigned until
    // require('process') returns), stop the pump. Defaulting to "progress"
    // here pumped the loop a full 10000 times during bootstrap: every
    // JSC::call entry runs DateCache::clearForTimeZoneChange, so 10000
    // iterations cost ~10s and every process looked hung.
    JSC::JSValue process =
        global->get(global, JSC::Identifier::fromString(vm, "process"_s));
    bool progressed = false;
    if (JSC::JSObject* proc = dynamicDowncast<JSC::JSObject>(process)) {
      JSC::JSValue info =
          proc->get(global, JSC::Identifier::fromString(vm, "_tickInfo"_s));
      if (JSC::JSObject* info_obj = dynamicDowncast<JSC::JSObject>(info)) {
        JSC::JSValue count =
            info_obj->get(global, JSC::Identifier::fromString(vm, "count"_s));
        if (count.isNumber()) progressed = count.toNumber(global) > 0;
      }
    }
    if (progressed) ran_any = true;
    else break;
  }
  return ran_any;
}

// ---------------------------------------------------------------------------
// Active-resource registry. Mirrors Node's Environment active_handles_ /
// active_requests_ vectors: bindings register the JS-visible object that
// represents an async operation (net socket, fs request, timer wrapper) with
// a Node-style constructor-name string. process.getActiveResourcesInfo()
// projects the type strings; _getActiveHandles() returns the handle-side
// objects; _getActiveRequests() returns the request-side objects.
//
// All mutations happen on the JS thread (setTimeout/setImmediate/fs.open/net
// handle creation and their teardown paths), so Strong<> destruction always
// runs under the JSC lock. Registration order preserves Node's list order.
// ---------------------------------------------------------------------------
namespace {
struct ActiveResource {
  int64_t id;
  JSC::Strong<JSC::Unknown> obj;
  std::string type;
  bool is_handle;
};
// Insertion-ordered (Node's Environment active_handles_/active_requests_
// are vectors): test-process-getactiveresources.js deepStrictEquals the type
// array, so iteration order must be registration order, not hash order.
thread_local std::vector<ActiveResource> g_active_resources;
thread_local int64_t g_next_active_resource_id = 1;
}  // namespace

int64_t RegisterActiveResource(JSC::JSGlobalObject* global, JSC::JSValue obj,
                               const char* type, bool is_handle) {
  ActiveResource res;
  res.id = g_next_active_resource_id++;
  res.obj = JSC::Strong<JSC::Unknown>(global->vm(), obj);
  res.type = type;
  res.is_handle = is_handle;
  g_active_resources.push_back(std::move(res));
  return res.id;
}

void UnregisterActiveResource(int64_t id) {
  for (size_t i = 0; i < g_active_resources.size(); ++i) {
    if (g_active_resources[i].id == id) {
      g_active_resources.erase(g_active_resources.begin() + i);
      return;
    }
  }
}

std::vector<std::string> ActiveResourceTypes() {
  std::vector<std::string> out;
  out.reserve(g_active_resources.size());
  for (auto& res : g_active_resources) {
    out.push_back(res.type);
  }
  return out;
}

std::vector<JSC::JSValue> ActiveHandleObjects(JSC::JSGlobalObject* global) {
  std::vector<JSC::JSValue> out;
  (void)global;
  for (auto& res : g_active_resources) {
    if (res.is_handle && res.obj) out.push_back(res.obj.get());
  }
  return out;
}

std::vector<JSC::JSValue> ActiveRequestObjects(JSC::JSGlobalObject* global) {
  std::vector<JSC::JSValue> out;
  (void)global;
  for (auto& res : g_active_resources) {
    if (!res.is_handle && res.obj) out.push_back(res.obj.get());
  }
  return out;
}

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC