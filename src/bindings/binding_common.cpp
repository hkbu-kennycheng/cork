// Cork — native binding helper implementation. See binding_common.hpp.
// x32 ABI: int32_t/int64_t/size_t only; no `long`.
#include "bindings/binding_common.hpp"

#if defined(CORK_HAS_JSC)

#include <uv.h>

#include <JavaScriptCore/ArrayBuffer.h>
#include <JavaScriptCore/ArrayPrototype.h>
#include <JavaScriptCore/ErrorInstance.h>
#include <JavaScriptCore/JSBigInt.h>
#include <JavaScriptCore/JSFunction.h>
#include <JavaScriptCore/JSObject.h>
#include <JavaScriptCore/JSGlobalObject.h>
#include <JavaScriptCore/TypedArrayViewInlines.h>
#include <JavaScriptCore/VM.h>

#include <cstring>
#include <string>

namespace cork {
namespace bindings {

// ---------------------------------------------------------------------------
// Process args / event loop (set by the engine bootstrap before running JS).
// ---------------------------------------------------------------------------
namespace {
ProcessArgs g_process_args;
uv_loop_s* g_loop = nullptr;
JSC::Strong<JSC::Unknown> g_tick_callback;
int g_requested_exit_code = -1;
}  // namespace

ProcessArgs& process_args() { return g_process_args; }
void SetProcessArgs(ProcessArgs args) { g_process_args = std::move(args); }

void SetEventLoop(uv_loop_s* loop) { g_loop = loop; }
uv_loop_s* event_loop() { return g_loop; }

void SetRequestedExitCode(int code) { g_requested_exit_code = code; }
int RequestedExitCode() { return g_requested_exit_code; }

// ---------------------------------------------------------------------------
// JS helpers.
// ---------------------------------------------------------------------------
JSValue NewString(JSC::VM& vm, const std::string& utf8) {
  return JSC::jsString(vm, String::fromUTF8(utf8.data(),
                                            static_cast<int>(utf8.size())));
}

JSValue NewNumber(JSC::VM& vm, double value) { return JSC::jsNumber(value); }

JSValue NewInteger(JSC::ExecState* exec, int64_t value) {
  // Exact-int32 fits in a JS number; beyond that, BigInt (x32-safe int64_t).
  if (value >= INT32_MIN && value <= UINT32_MAX)
    return JSC::jsNumber(static_cast<double>(value));
  return JSC::JSBigInt::createFrom(exec->vm(), value);
}

std::string ToUtf8(JSC::ExecState* exec, JSC::JSValue value) {
  JSString* str = value.toString(exec);
  if (!str) return {};
  String utf16 = jsCast<JSString*>(str)->value(exec);
  auto utf8 = utf16.utf8();
  return std::string(utf8.characters8(), utf8.length());
}

JSValue NewPlainObject(JSC::ExecState* exec) {
  return constructWithoutArguments(
      exec, exec->lexicalGlobalObject()->objectStructure(),
      ConstructMode::NonCustom);
}

JSValue NewFunction(JSC::ExecState* exec, const char* name,
                    JSC::NativeFunction fn) {
  return JSC::JSFunction::create(exec->vm(), exec->lexicalGlobalObject(), 0,
                                 name, fn);
}

void SetProperty(JSC::ExecState* exec, JSObject* target, const char* name,
                 JSValue value) {
  target->putDirect(exec->vm(), Identifier::fromString(exec, name), value,
                    static_cast<unsigned>(PropertyAttribute::DontEnum));
}

JSValue GetProperty(JSC::ExecState* exec, JSObject* target, const char* name) {
  return target->get(exec, Identifier::fromString(exec, name));
}

JSValue NewUint8Array(JSC::ExecState* exec, size_t length) {
  VM& vm = exec->vm();
  JSC::ArrayBuffer* buffer = JSC::ArrayBuffer::create(newArray, length);
  return JSC::constructArrayBuffer(exec, exec->lexicalGlobalObject(), buffer);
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

bool GetBackingStore(JSC::ExecState* exec, JSC::JSValue value, uint8_t** data,
                     size_t* length) {
  VM& vm = exec->vm();
  ArrayBuffer* buffer = nullptr;
  size_t offset = 0;
  size_t len = 0;
  if (JSObject* obj = value.getObject()) {
    if (auto* typed = jsDynamicCast<Uint8Array*>(vm, obj)) {
      offset = typed->byteOffset();
      len = typed->byteLength();
      buffer = typed->buffer();
    } else if (auto* ab = jsDynamicCast<ArrayBuffer*>(vm, obj)) {
      len = ab->byteLength();
      buffer = ab;
    } else if (jsCast<JSObject*>(obj)) {
      // Generic ArrayBufferView (Buffer extends Uint8Array, so the Uint8Array
      // branch covers Cork's usage; other views are rejected).
      return false;
    }
  }
  if (!buffer) return false;
  *data = static_cast<uint8_t*>(buffer->data()) + offset;
  *length = len;
  return true;
}

void* PinBuffer(JSC::VM& vm, JSC::JSValue value) {
  JSObject* obj = value.getObject();
  if (!obj) return nullptr;
  ArrayBuffer* buffer = nullptr;
  if (auto* typed = jsDynamicCast<Uint8Array*>(vm, obj)) {
    buffer = typed->buffer();
  } else if (auto* ab = jsDynamicCast<ArrayBuffer*>(vm, obj)) {
    buffer = ab;
  }
  if (!buffer) return nullptr;
  // Heap-allocated Strong keeps the backing store alive across event-loop
  // ticks (x32 rule: raw pointers never cross tick boundaries).
  return new Strong<ArrayBuffer>(vm, buffer);
}

void UnpinBuffer(void* pin) { delete static_cast<Strong<ArrayBuffer>*>(pin); }

void InvokeCallback(JSC::ExecState* exec, JSValue callback,
                    std::initializer_list<JSValue> args) {
  CallData call_data;
  if (getCallData(callback, call_data) == CallType::None) return;
  MarkedArgumentBuffer argv;
  for (JSValue v : args) argv.append(v);
  auto scope = DECLARE_THROW_SCOPE(exec->vm());
  CallFrameTrampoline frame(exec);
  call(exec, callback, call_data, &argv);
  // Binding callbacks are fire-and-forget: real failures reach the user
  // through uncaughtException; swallow JS exceptions here.
  clearException(&scope);
}

JSValue NewError(JSC::ExecState* exec, const std::string& message) {
  return createError(exec, String::fromUTF8(message.data(),
                                            static_cast<int>(message.size())));
}

JSValue NewSystemError(JSC::ExecState* exec, int uv_err, const char* syscall,
                       const std::string& path) {
  VM& vm = exec->vm();
  const char* code = uv_err_name(uv_err);
  std::string msg = std::string(code) + ": " + uv_strerror(uv_err) + ", " +
                    syscall + (path.empty() ? "" : " '" + path + "'");
  JSValue error = createError(
      exec, String::fromUTF8(msg.data(), static_cast<int>(msg.size())));
  if (JSObject* obj = jsDynamicCast<JSObject*>(vm, error)) {
    SetProperty(exec, obj, "code", NewString(vm, code));
    SetProperty(exec, obj, "errno", NewNumber(vm, uv_err));
    SetProperty(exec, obj, "syscall", NewString(vm, syscall));
    if (!path.empty()) SetProperty(exec, obj, "path", NewString(vm, path));
  }
  return error;
}

// ---------------------------------------------------------------------------
// Tick plumbing.
// ---------------------------------------------------------------------------
void SetTickCallbackFn(JSC::ExecState* exec, JSValue callback) {
  g_tick_callback = Strong<Unknown>(exec->vm(), callback);
}

void DrainTicks(JSC::ExecState* exec) {
  if (!g_tick_callback) return;
  VM& vm = exec->vm();
  auto scope = DECLARE_THROW_SCOPE(vm);
  CallData call_data;
  if (getCallData(g_tick_callback.get(), call_data) == CallType::None) return;
  MarkedArgumentBuffer argv;
  CallFrameTrampoline frame(exec);
  call(exec, g_tick_callback.get(), call_data, &argv);
  clearException(&scope);
}

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC
