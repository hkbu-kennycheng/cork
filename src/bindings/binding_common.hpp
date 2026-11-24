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
#include <JavaScriptCore/JavaScript.h>
#include <JavaScriptCore/JSCJSValue.h>
#include <JavaScriptCore/JSCellInlines.h>

#include <cstdint>
#include <string>
#include <vector>

#include "loader/builtin_registry.hpp"

#if __has_include("abi/x32_guards.hpp")
#include "abi/x32_guards.hpp"
#endif

struct uv_loop_s;  // libuv forward decl
struct uv_async_s;  // libuv forward decl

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

// process.exit(code): force EventLoop::Run to break out of its iteration loop.
// uv_stop alone is not enough: a ref'd handle that is still open (e.g. a
// listening net.Server) keeps uv_loop_alive() true, so Run() starts a new
// uv_run iteration and blocks in epoll forever.
void RequestLoopExit(int code);

// True on the main thread (thread_local, set false by WorkerEntry). Worker
// threads must never call std::exit from process.exit: it would terminate the
// entire process. Workers signal completion via RequestedExitCode()/loop exit.
bool IsMainThread();
void SetIsMainThread(bool is_main);

using WorkerStdioSink = bool (*)(void* user, int fd, const char* data, size_t len);
void SetWorkerStdioSink(WorkerStdioSink sink, void* user);
bool TryWriteWorkerStdio(int fd, const char* data, size_t len);

// ---------------------------------------------------------------------------
// JSC helper utilities (JSC-guarded). Modern WebKit signatures:
// JSC::JSGlobalObject* + JSC::CallFrame* (JSC::ExecState was removed).
// ---------------------------------------------------------------------------
JSC::JSValue NewString(JSC::VM& vm, const std::string& utf8);
JSC::JSValue NewNumber(JSC::VM& vm, double value);
JSC::JSValue NewInteger(JSC::JSGlobalObject* global, int64_t value);  // BigInt if > 2^31
std::string ToUtf8(JSC::JSGlobalObject* global, JSC::JSValue value);
JSC::JSValue NewPlainObject(JSC::JSGlobalObject* global);
JSC::JSValue NewFunction(JSC::JSGlobalObject* global, const char* name,
                    JSC::NativeFunction fn);
void SetProperty(JSC::JSGlobalObject* global, JSC::JSObject* target,
                 const char* name, JSC::JSValue value);
JSC::JSValue GetProperty(JSC::JSGlobalObject* global, JSC::JSObject* target,
                    const char* name);
// Uint8Array over a freshly-allocated zero-filled ArrayBuffer (Buffer's
// backing store; Buffer extends Uint8Array).
JSC::JSValue NewUint8Array(JSC::JSGlobalObject* global, size_t length);
// Uint8Array over a freshly-allocated ArrayBuffer initialized from
// [data, data+length) (Buffer.isView-compatible with Buffer.from(view)).
JSC::JSValue NewUint8ArrayFrom(JSC::JSGlobalObject* global, const uint8_t* data,
                               size_t length);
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
                    std::initializer_list<JSC::JSValue> args);
// Node-shaped system error: `code` = uv_err_name(uv_err), `.errno`,
// `.syscall`, `.path` (uv_err is the negative libuv status, e.g. -ENOENT).
JSC::JSValue NewSystemError(JSC::JSGlobalObject* global, int uv_err,
                       const char* syscall, const std::string& path);
// Plain JS Error (message only), for non-UV failures.
JSC::JSValue NewError(JSC::JSGlobalObject* global, const std::string& message);
// Throws a JS exception on `global`'s VM using a local ThrowScope (host
// functions cannot thread a DECLARE_THROW_SCOPE through every call site).
void Throw(JSC::JSGlobalObject* global, JSC::JSValue exception);

// Tick plumbing: lib/process.js calls binding.setTickCallback(fn); the loop
// drains by invoking DrainTicks once per turn. Returns whether the JS-side
// drain was invoked (the queue itself empties inside processTicks()).
void SetTickCallbackFn(JSC::VM& vm, JSC::JSValue callback);
bool DrainTicks(JSC::JSGlobalObject* global);

// Timer plumbing: libuv timer callbacks (UvTimerCb) only flag the timer as
// `due`; the JS callbacks are invoked on the embedder stack by DrainTimers,
// which the loop calls once per turn. Acquires the JSC lock internally.
// iter_start_ms is the loop iteration start time in uv_now() ms; timers
// whose deadline is after this (i.e. became due during this iteration) are
// skipped so they fire in the next iteration's timers phase.
void DrainTimers(JSC::JSGlobalObject* global, uint64_t iter_start_ms = 0);

// Child-process plumbing: uv callbacks buffer output / flag exit; the JS
// onexit/ondata callbacks are invoked on the embedder stack by
// DrainProcesses (the loop tick hook, JSC lock held).
void DrainProcesses(JSC::JSGlobalObject* global);

// Net/DNS plumbing (binding_net.cpp): uv socket/DNS callbacks append to
// per-socket/per-request event queues; DrainNet / DrainDns invoke the JS
// handlers on the embedder stack (loop tick hook, JSC lock held).
void DrainNet(JSC::JSGlobalObject* global);
void DrainDns(JSC::JSGlobalObject* global);

// FS plumbing (binding_fs.cpp): uv_fs_* completions snapshot their result on
// the libuv threadpool thread; DrainFs invokes the JS callbacks on the
// embedder stack (loop tick hook, JSC lock held).
void DrainFs(JSC::JSGlobalObject* global);

// DNS/UDP plumbing (binding_cares.cpp / binding_udp.cpp): uv_getaddrinfo /
// uv_getnameinfo completions and uv_udp recv/send/close events are queued
// without the JSC lock; DrainCares / DrainUdp invoke the JS handlers on the
// embedder stack (loop tick hook, JSC lock held).
void DrainCares(JSC::JSGlobalObject* global);
void DrainUdp(JSC::JSGlobalObject* global);

// Synchronous write(2) to fd 2 (fatal-exception printing; safe post-loop).
void StderrWrite(const std::string& text);

// ---------------------------------------------------------------------------
// Active-resource registry: backs process.getActiveResourcesInfo(),
// process._getActiveRequests() and process._getActiveHandles() (Node's
// Environment active_handles_/active_requests_ lists). Bindings register a
// JS-visible object (a timer's wrapper, an fs request, a net socket) with a
// Node-style type string ('Timeout', 'Immediate', 'FSReqCallback', ...).
// Registration/unregistration happens on the JS thread (loop tick hook), so
// the Strong<> handles are always destroyed under the JSC lock.
// ---------------------------------------------------------------------------
int64_t RegisterActiveResource(JSC::JSGlobalObject* global, JSC::JSValue obj,
                               const char* type, bool is_handle);
void UnregisterActiveResource(int64_t id);
std::vector<std::string> ActiveResourceTypes();
std::vector<JSC::JSValue> ActiveHandleObjects(JSC::JSGlobalObject* global);
std::vector<JSC::JSValue> ActiveRequestObjects(JSC::JSGlobalObject* global);

// Wire the loop's nextTick kick (uv_async_t) so lib/process.js requestTick
// can wake the loop out of uv__io_poll after scheduling a nextTick.
void SetTickKick(uv_loop_s* loop, uv_async_s* kick);
// Signal the kick (uv_async_send). No-op if SetTickKick was never called.
void KickTick();

// Registration helper: binds `provider` under `name` at static-init time.
struct BindingRegistrar {
  BindingRegistrar(const char* name, cork::loader::BindingProvider provider) {
    cork::loader::RegisterBuiltinBinding(name, std::move(provider));
  }
};

}  // namespace bindings
}  // namespace cork

#endif  // CORK_HAS_JSC