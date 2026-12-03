# Cork Architecture

Cork is a C++20 Node.js-compatible JavaScript runtime built on **WebKit JavaScriptCore (JSCOnly)** and **libuv**, targeting the **Linux x32 ABI** (`__x86_64__ && __ILP32__`) as well as standard LP64 `x86_64` Linux.

## Repository Layout

- `docker/` — Reproducible x32 container build toolchain (`Dockerfile.x32`)
- `cmake/` — Cross-compilation and ABI toolchains (`toolchain-x32.cmake`)
- `deps/` — Pinned dependency manifests and patches (`webkit` JSCOnly + x32/JIT patches, `libuv`)
- `include/node/` — Public Node-API v8–v10 headers (`node_api.h`, `node_api_types.h`, `js_native_api.h`, `js_native_api_types.h`) shipped in release tarballs
- `src/abi/` — Compile-time x32 ABI guards (`x32_guards.hpp`) and safe numeric casts (`safe_casts.hpp`)
- `src/engine/` — JSC VM initialization, `CorkGlobalObject`, microtask hooks, unhandled rejection handling, GC stack scrubbing, and exception formatting
- `src/loop/` — `libuv` ↔ JSC event loop integration and Node.js turn model (`process.nextTick`, microtask checkpoint, timers, `setImmediate`)
- `src/loader/` — Unified Node.js module resolver (CJS/ESM, `exports`/`imports`, nested `package.json` type overrides), CommonJS `require()`, JSC ESM loader hooks, and generated embedded stdlib (`src/loader/generated/stdlib_data.{hpp,cpp}`)
- `src/bindings/` — Native C++20 bindings exposed via `internalBinding()` (`fs`, `net`, `tls`, `http`, `dns`, `dgram`, `crypto`, `zlib`/brotli/zstd, `buffer` with WebKit `simdutf` Base64/Base64url, `process`, `vm`, `worker_threads`, `child_process`, `os`, `wasm`)
- `src/wasm/` — Portable C++20 WebAssembly 1.0 (+ Post-MVP) decoder, validator & interpreter (zero-JIT, x32-safe)
- `src/napi/` — N-API v8–v10 C compatibility shim (`js_native_api.h`, `node_api.h`, `napi_jsc.cpp`)
- `rust/cork_rust/` — Zero-external-crate (`std`-only) Rust `staticlib` and C FFI header (`include/cork_rust.h`) backing runtime subsystems by default (`-DCORK_ENABLE_RUST=ON`)
- `lib/` — 119 embedded JavaScript implementations of `node:*` standard library modules (bundled into C++ by `scripts/bundle_stdlib.py`)
- `scripts/` — Build, stdlib bundling, ABI linting (`check-no-long.py`), upstream N-API addon builder (`build-upstream-napi-addons.py`), memory profiling, and upstream test sync helpers
- `tests/` — x32 ABI tests, C++ unit tests, C/C++20 N-API addon tests, 17-package real-world npm matrix (`tests/npm-smoke/packages/`), stress tests (`tests/stress/`), benchmarks (`tests/bench/`), and the upstream `nodejs/node` compatibility runner (`tests/node-compat/`)
- `reports/` — Recorded Node.js compatibility and benchmark reports per architecture

## Core Design Principles

### 1. Linux x32 ABI Discipline (`__x86_64__ && __ILP32__`)
- On Linux x32, pointers, `size_t`, `ptrdiff_t`, and `long` are **4 bytes**, while `off_t`, `time_t`, `int64_t`, and `struct stat` timestamps/sizes are **8 bytes**.
- `src/abi/x32_guards.hpp` enforces `static_assert` layout checks at compile time (`sizeof(void*) == 4`, `sizeof(off_t) == 8`, `sizeof(struct stat) == 144`).
- `scripts/check-no-long.py` enforces zero raw `long` / `unsigned long` types across `src/` so every integer width is explicit (`int32_t`, `int64_t`, `size_t`, `ssize_t`).

### 2. Dual-Mode JavaScriptCore (`x32` CLoop + `x86_64` JIT)
- **Linux x32 (`CORK_ABI=x32`)**: WebKit JSCOnly is compiled with `ENABLE_C_LOOP=ON`, `ENABLE_JIT=OFF`, `ENABLE_WEBASSEMBLY=OFF`, using 8-byte `JSVALUE32_64` NaN-boxing. This keeps virtual address reservations compact (~5% of x32's 4 GiB VA space, ~54 MiB RSS) and eliminates `PROT_EXEC` JIT pages. CMake rejects linking a JIT-enabled JSC build when `CORK_ABI=x32`.
- **Native `x86_64` (`CORK_ABI=native`)**: Supports either **JSC JIT** (`scripts/build-jsc-host.sh --jit` or `--baseline-only`, with `ENABLE_C_LOOP=OFF`, `ENABLE_JIT=ON`, `ENABLE_DFG_JIT=ON`) or **CLoop** (`scripts/build-jsc-host.sh --cloop` / `--asan`). WebKit's `ENABLE_WEBASSEMBLY` remains `OFF` in both modes so Cork's portable `src/wasm/` engine is uniform across ABIs.
- **Runtime inspection & toggle**: `process.config.variables.cork_jsc_jit` (`1`/`0`) and `process.config.variables.cork_jsc_mode` (`cloop`, `jitless`, `jit-baseline`, `jit-dfg`, `jit-ftl`) report the active mode; `--jitless` or `CORK_NO_JIT=1` disables JIT at runtime on JIT builds. See [Phase 6 N-API & JIT Decision Record](phase6-napi-and-jit-decision.md) for the x32 JIT evaluation.

### 3. Event Loop & Turn Model (`src/loop/`)
- Every `libuv` callback enters a Node.js turn checkpoint: JS callback execution → `process.nextTick` queue drain → JSC microtask queue drain (`vm.drainMicrotasks()`) → repeat until both queues are empty.
- Worker threads (`lib/worker_threads.js` + `src/bindings/binding_worker.cpp`) run isolated `JSC::VM` + `uv_loop_t` instances per thread, with `thread_local` loader and native handle registries.

### 4. Module System, Embedded Stdlib & SIMD Codecs (`src/loader/`, `src/bindings/`, `lib/`)
- `scripts/bundle_stdlib.py` compiles all `lib/**/*.js` files (119 modules) into `src/loader/generated/stdlib_data.{hpp,cpp}` so the `cork` binary is self-contained.
- `src/loader/resolver.cpp` implements Node.js CJS and ESM resolution (including `package.json` `exports`, `imports`, conditional exports, subdirectory `"type"` overrides, `require(esm)`, and `.node` native addons).
- `src/bindings/binding_buffer.cpp` and `src/bindings/binding_common.cpp` use WebKit's statically linked `simdutf` 8.2.0 (`<wtf/SIMDUTF.h>`) for SIMD-accelerated Base64/Base64url encoding and zero-copy decoding with Node.js forgiving semantics on both `x86_64` and `x32`.

### 5. N-API v8–v10 Layer (`src/napi/`, `include/node/`)
- Standard `cork` builds export all `napi_*` / `node_api_*` C symbols (`ENABLE_EXPORTS ON` / `-rdynamic`) and achieve 100% pass rate on non-V8 upstream `js-native-api` (56/56) and `node-api` (45/45) suites on `x32` and `x86_64 + JIT`.
- `napi_value` slots are stored in `std::deque<napi_value__>` inside each `napi_handle_scope__` and pinned via `JSC::Strong<JSC::Unknown>` for GC safety and pointer stability.

### 6. Static Standalone Packaging (`CMakeLists.txt`, `.github/workflows/release.yml`)
- `-DCORK_STATIC_DEPS=ON` statically links all third-party libraries (JSC, WTF, bmalloc, libuv, ICU, OpenSSL, zlib, brotli, zstd, `libstdc++`, `libgcc`) while keeping `libc` dynamic so `.node` N-API addons and glibc NSS work across Linux distributions.
- `-DCORK_FULLY_STATIC=ON` adds `-static` (and disables `ENABLE_EXPORTS`) to produce a 100% statically linked, single-file ELF executable (~61 MiB stripped) with zero dynamic library dependencies.

### 7. Rust Core (`rust/cork_rust/`, `-DCORK_ENABLE_RUST=ON` by default)
- Compiled as a `std`-only `staticlib` (`lto = true`, `panic = "abort"`, zero third-party crates) targeting both `x86_64-unknown-linux-gnu` and `x86_64-unknown-linux-gnux32`.
- Exposed to C++ via fixed-width C ABI declarations in `rust/cork_rust/include/cork_rust.h` (zero raw `long` types, preserving `x32` ABI safety).
- Enabled by default (`-DCORK_ENABLE_RUST=ON`); pass `-DCORK_ENABLE_RUST=OFF` to build the pure-C++20 fallback paths.
- Migrated Rust modules under `rust/cork_rust/src/`:
  - **WebAssembly**: `wasm_validator.rs` (binary structural validator) and `wasm_runtime.rs` (Wasm 1.0 + Post-MVP decoder, instantiator, and stack-machine interpreter)
  - **Module Loader & CLI**: `resolver.rs` (unified CJS/ESM resolver & path/URL helpers), `esm_loader.rs` (data URL & `import.meta` helpers), `cjs_lexer.rs` (CJS named-export lexer, ESM detector, TLA scanner, wrapper builder), and `cli.rs` (CLI argument & `NODE_OPTIONS` parser)
  - **Event Loop & Timers**: `event_loop.rs` (nextTick/microtask turn checkpoint & timer wheel) and `timers.rs` (JS timers binding state machine)
  - **Core Bindings**: `buffer.rs` (all 7 Buffer codecs, bulk ops, typed numeric I/O), `worker.rs` (`worker_threads` & `MessagePort` cross-thread queues), `net.rs` (TCP/IPC, UDP, `dns`, and `c-ares` queues + `DNS_ORDER_*` sorting), `child_process.rs` (stdio parsing, signal mapping, IPC line framing, async child/IPC queues), `fs.rs` (open flags, thread-safe async completion queue, stat/timespec/watch helpers, `Dir` cursor registry), `process_os.rs` (`hrtime`, `cpuUsage`, credential parsing, MAC/CIDR formatting), and `crypto_tls_zlib.rs` (UUID v4, `randomInt` bounds, constant-time `timingSafeEqual`, ALPN wire matching, RAII thread-local handle registry)
  - **N-API**: `napi.rs` (thread-safe bounded `napi_threadsafe_function` queue & lifecycle state machine, deduplicating LIFO env cleanup-hook registry)

## Historical Phase & Track Reports

- [Track 1 Status](track1-status.md) — x32 toolchain & standalone JSCOnly build
- [Track 2 Status](track2-status.md) — Host shell, libuv event loop & x32 ABI guards
- [Track 3 Status](track3-status.md) — Module loader & Tier 1–2 stdlib
- [Track 4 Status](track4-status.md) — Upstream Node.js compatibility harness
- [Integration P1–P3 Status](integration-p1-p3-status.md) — Master integration baseline
- [Phase 4 Status](phase4-status.md) — Waves 1–4 Node.js compatibility bring-up
- [Phase 5 Compat & Memory Report](phase5-compat-and-memory-report.md) — Initial smoke suite & x32 memory profile
- [Phase 6 N-API & JIT Decision](phase6-napi-and-jit-decision.md) — N-API v8–v10 architecture & CLoop vs. JIT decision
