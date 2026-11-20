// Cork — native binding helpers shared by src/bindings/binding_*.cpp.
//
// Every binding self-registers with BuiltinRegistry via a static registrar
// (constructor at dlopen/init time). The engine bootstrap (Track 2) calls:
//   cork::bindings::SetProcessArgs()  — argv/execPath for internalBinding('process')
//   cork::bindings::SetEventLoop()    — the libuv loop for async fs/timers
// before running any JS.
//
// All JS interop goes through the JavaScriptCore C++ API (modern WebKit:
// JSGlobalObject* + CallFrame*, no ExecState); the whole module compiles only
// when JSC headers are available (CORK_HAS_JSC).
//
// x32 ABI: int32_t/int64_t/size_t only; no `long` in any signature. The
// abi/x32_guards.hpp static asserts enforce this once merged with Track 2.
#pragma once

#if __has_include(<JavaScriptCore/JavaScriptCore.h>)
#include <JavaScriptCore/JavaScriptCore.h>

#include <cstdint>
#include <string>
#include <vector>

#include "loader/builtin_registry.hpp"

#if __has_include("abi/x32_guards.hpp")
#include "abi/x32_guards.hpp"
#endif

struct uv_loop_s;  // libuv forward decl

namespace cork {
namespace bindings {

// ---------------------------------------------------------------------------
// Embedder-supplied process parameters.
// ---------------------------------------------------------------------------
struct ProcessArgs {
  std::vector<std::string> argv;
  std::vector<std::string> execArgv;
  std::string exec_path;
  std::string node_version = "22.11.0";
};
ProcessArgs& process_args();
void SetProcessArgs(ProcessArgs args);

void SetEventLoop(uv_loop_s* loop);
uv_loop_s* event_loop();

// process.exit(code): the process binding records the requested code and
// stops the loop; the bootstrap exits with RequestedExitCode() after uv_run
// (-1 = no exit requested).
void SetRequestedExitCode(int code);
int RequestedExitCode();

// ---------------------------------------------------------------------------
// JSC helper utilities (JSC-guarded). Modern WebKit signatures:
// JSC::JSGlobalObject* + JSC::CallFrame* (JSC::ExecState was removed).
// ---------------------------------------------------------------------------
JSValue NewString(JSC::VM& vm, const std::string& utf8);
JSValue NewNumber(JSC::VM& vm, double value);
JSValue NewInteger(JSC::JSGlobalObject* global, int64_t value);  // BigInt if > 2^31
std::string ToUtf8(JSC::JSGlobalObject* global, JSC::JSValue value);
JSValue NewPlainObject(JSC::JSGlobalObject* global);
JSValue NewFunction(JSC::JSGlobalObject* global, const char* name,
                    JSC::NativeFunction fn);
void SetProperty(JSC::JSGlobalObject* global, JSC::JSObject* target,
                 const char* name, JSC::JSValue value);
JSValue GetProperty(JSC::JSGlobalObject* global, JSC::JSObject* target,
                    const char* name);
// Uint8Array over a freshly-allocated zero-filled ArrayBuffer (Buffer's
// backing store; Buffer extends Uint8Array).
JSValue NewUint8Array(JSC::JSGlobalObject* global, size_t length);
// Encodes `data` (len bytes) in `encoding` and returns a UTF-8 std::string.
std::string EncodedToString(const uint8_t* data, size_t len,
                            const std::string& encoding);
// Extracts the backing store of a Uint8Array/ArrayBuffer. Returns false when
// the value is not byte-addressable. `data` points into the ArrayBuffer's
// memory (valid for the call; async paths MUST PinBuffer).
bool GetBackingStore(JSC::JSValue value, uint8_t** data, size_t* length);
// Pins an ArrayBuffer backing store for the lifetime of an async request
// (x32 rule: never raw uint8_t* across ticks — the heap-allocated
// WTF::RefPtr<JSC::ArrayBuffer> keeps the RefCounted store alive;
// UnpinBuffer releases on completion).
void* PinBuffer(JSC::JSValue value);
void UnpinBuffer(void* pin);

// Calls a JS function with (this=undefined, args); swallows JS exceptions.
void InvokeCallback(JSC::JSGlobalObject* global, JSC::JSValue callback,
                    std::initializer_list<JSValue> args);
// Node-shaped system error: `code` = uv_err_name(uv_err), `.errno`,
// `.syscall`, `.path` (uv_err is the negative libuv status, e.g. -ENOENT).
JSValue NewSystemError(JSC::JSGlobalObject* global, int uv_err,
                       const char* syscall, const std::string& path);
// Plain JS Error (message only), for non-UV failures.
JSValue NewError(JSC::JSGlobalObject* global, const std::string& message);

// Tick plumbing: lib/process.js calls binding.setTickCallback(fn); the loop
// drains by invoking DrainTicks once per turn.
void SetTickCallbackFn(JSC::VM& vm, JSC::JSValue callback);
void DrainTicks(JSC::JSGlobalObject* global);

// Registration helper: binds `provider` under `name` at static-init time.
struct BindingRegistrar {
  BindingRegistrar(const char* name, cork::loader::BindingProvider provider) {
    cork::loader::RegisterBuiltinBinding(name, std::move(provider));
  }
};

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC