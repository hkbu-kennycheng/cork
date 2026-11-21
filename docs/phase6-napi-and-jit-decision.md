# Phase 6: N-API v8 Shim on x32 & LLInt/Baseline JIT Decision Record

## 1. N-API v8 Shim Over JavaScriptCore (`src/napi/`)

### Overview
Cork provides a full **N-API v8** implementation (`process.versions.napi = '8'`, `process.versions.modules = '127'`) over the JavaScriptCore C++ API (`JSC::JSGlobalObject*` + `JSC::VM`) compiled for the Linux **x32 ABI** (`__x86_64__ && __ILP32__`, `-mx32`).

### Architecture & x32 ABI Guarantees
- **Exported Symbol Table (`ENABLE_EXPORTS ON` / `-rdynamic`):** The `cork` executable exports all `napi_*` C symbols with default visibility (`NAPI_EXTERN`). Native `.node` addons compiled as x32 ELF shared objects (`ELF 32-bit LSB shared object, x86-64`) load via `dlopen(filename, RTLD_LAZY | RTLD_LOCAL)` and resolve `napi_*` symbols directly against the host executable.
- **Zero `long` / `unsigned long` Enforcement:** Every header (`js_native_api_types.h`, `js_native_api.h`, `node_api_types.h`, `node_api.h`, `napi_jsc.hpp`) and implementation (`napi_jsc.cpp`) strictly uses `int32_t`, `uint32_t`, `int64_t`, `uint64_t`, and `size_t` (32-bit on x32), verified by `scripts/check-no-long.py src` (`0` violations) and `include/abi/x32_guards.hpp`.
- **Handle Scopes & GC Safety:** `napi_value` points to a `napi_value__` slot inside the active `napi_handle_scope__`'s `std::deque<napi_value__>`. Using `std::deque` guarantees pointer stability across scope growth while `JSC::Strong<JSC::Unknown>` pins cell values against JSC conservative/generational GC collection for the lifetime of the handle scope.
- **Module Loading (`process.dlopen` & `require('./addon.node')`):**
  - Supports both `NAPI_MODULE(modname, regfunc)` static constructor registration (`napi_module_register`) and `NAPI_MODULE_INIT()` symbol export (`napi_register_module_v1`).
  - Integrated into both `src/loader/cjs_loader.cpp` (`CjsLoader::Require`) and `lib/module.js` (`Module._extensions['.node']` -> `process.dlopen`).
- **Async Work & Threadsafe Functions:**
  - `napi_create_async_work` / `napi_queue_async_work` dispatches execute callbacks onto the `libuv` worker threadpool via `uv_queue_work` and runs completion callbacks + Node turn checkpoints (`DrainTicks` + `vm.drainMicrotasks()`) on the JS thread.
  - `napi_create_threadsafe_function` / `napi_call_threadsafe_function` marshals cross-thread calls via a mutex-guarded queue and a `uv_async_t` wakeup handle on the thread's `uv_loop_t`.

### Verification
- Built and executed `tests/napi/addon_x32_test.c` + `tests/napi/test_napi_addon.js` via `scripts/build-napi-tests-x32.sh`:
  - Verified `sizeof(void*) == 4`, `sizeof(size_t) == 4`, `sizeof(int64_t) == 8` inside the loaded `.node` shared library.
  - Verified numeric/string creation, `Buffer` backing-store read/write (`napi_get_buffer_info` / `napi_create_buffer`), error creation and throwing (`napi_throw_type_error`), class wrapping (`napi_define_class` / `napi_wrap` / `napi_unwrap`), `libuv` async work + promises (`napi_create_async_work` / `napi_create_promise`), and direct `process.dlopen`.

## 2. Optional x32 LLInt Assembly & Baseline JIT Feasibility Decision

### Evaluation
In Phase 1, Cork configured WebKit `JSCOnly` (`webkitgtk-2.54.3`) on x32 with:
- `WTF_CPU_X86_64` disabled in favor of generic 32-bit pointer NaN-boxing (`JSVALUE32_64`, 8-byte boxed `JSValue` with 32-bit payload/pointer tag).
- `ENABLE_JIT=OFF`, `ENABLE_FTL_JIT=OFF`, `ENABLE_DFG_JIT=OFF`, using the portable C++ **CLoop** interpreter (`LLInt` C++ backend).

Enabling native x86-64 `LLInt` offlineasm or the Baseline JIT on x32 would require:
1. Rewriting WebKit's `LowLevelInterpreter64.asm` and `MacroAssemblerX86_64` to emit 64-bit registers (`%rax`–`%r15`) while reading/writing 32-bit pointers and 8-byte `JSVALUE32_64` tags (or adapting `JSVALUE64` to zero-extend 32-bit pointers without colliding with x32 stack/mmap addresses in `0x00000000`–`0xffffffff`).
2. Auditing every JIT call convention (`JSC_HOST_CALL`, CCallHelpers, probe trampolines) for the Linux x32 System V ABI where pointers are 4 bytes in memory structs (`CallFrame`, `Register`) while register arguments use 64-bit registers.

### Decision: Stay on CLoop (`JSVALUE32_64`) for Cork v1.0
- **Rationale:** The CLoop `JSVALUE32_64` backend is 100% deterministic, memory-safe across all x32 pointer boundaries, requires zero architecture-specific JIT executable memory pages (`PROT_EXEC`), and achieves compact x32 memory footprints (`VmSize` ~52 MiB / `VmRSS` ~24 MiB vs. multi-gigabyte 64-bit V8/JSC JIT reservations).
- **Future Path:** If JIT acceleration is pursued in a future release, adopting `JSVALUE64` with 32-bit zero-extended pointer guards in `MacroAssemblerX86_64` (similar to V8 pointer compression cages) is the recommended design rather than mixing `JSVALUE32_64` struct layouts with 64-bit offlineasm.
