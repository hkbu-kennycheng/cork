// Cork — N-API v8 shim over the JavaScriptCore C++ API (x32 ABI).
//
// This translation unit implements the full N-API v8 surface declared in
// js_native_api.h / node_api.h against a JSC::JSGlobalObject* + JSC::VM.
// All napi_* symbols are exported from the cork executable (ENABLE_EXPORTS
// / -rdynamic) so dlopen'd .node addons bind directly to this binary.
//
// Design:
//  - napi_env__ wraps the global object, the libuv loop, handle-scope stack,
//    reference table, pending-exception slot, and cleanup hooks.
//  - napi_value is a pointer to a ValueBox (JSValue + Strong root) stored in
//    the current scope's deque — deque storage keeps the pointer stable across
//    GC and deque growth (deque references are stable; vector ones are not).
//  - napi_ref keeps a JSC::Strong<JSC::Unknown> while refcount > 0 and a
//    JSC::Weak<JSC::Unknown> at refcount 0.
//  - napi_add_finalizer / napi_wrap use a private JSC::WeakHandleOwner so GC
//    finalization invokes the addon's napi_finalize callback.
//  - napi_queue_async_work runs the execute hook on the libuv threadpool via
//    uv_queue_work; the complete hook is invoked on the main (JS) thread.
//  - napi_create_threadsafe_function uses a uv_async_t to deliver calls from
//    worker threads into the main loop.
//
// x32 ABI: no `long`/`unsigned long` anywhere (see scripts/check-no-long.py);
// include/abi/x32_guards.hpp is included to enforce the pointer-width invariants.

#pragma once

#include <string>

#include "abi/x32_guards.hpp"
#include "js_native_api.h"
#include "node_api.h"

namespace JSC {
class JSGlobalObject;
class VM;
class JSValue;
}  // namespace JSC

struct uv_loop_s;

namespace cork {
namespace napi_impl {

// Process-wide default N-API env (lazily created; single VM, single loop).
// Returns nullptr when JSC is unavailable.
napi_env GetDefaultEnv(JSC::JSGlobalObject* global, uv_loop_s* loop);

// Load a .node addon: dlopen(RTLD_LAZY|RTLD_LOCAL), pick up the NAPI_MODULE
// static-constructor registration (napi_module_register) or the exported
// napi_register_module_v1 symbol, invoke the init function with a fresh
// exports object, and assign the result to module.exports.
// Returns true on success. On failure fills *error and returns false.
bool Dlopen(JSC::JSGlobalObject* global, uv_loop_s* loop,
            const std::string& filename, JSC::JSValue module_object,
            std::string* error);

// True when `path` ends with ".node" (for the loader's addon routing).
bool IsAddonPath(const std::string& path);

// Run async cleanup hooks, env cleanup hooks, and instance_data finalizer
// for the current thread's N-API environment.
bool DrainPendingFinalizers(JSC::JSGlobalObject* global);
void MaybeCollectForGcGlobal(JSC::JSGlobalObject* global);
void RunPreExitFinalizers(JSC::JSGlobalObject* global);
void CleanupDefaultEnv();

}  // namespace napi_impl
}  // namespace cork
