# Cork — Phase 5 & Phase 6 Implementation Plan

**Baseline**: Commit `86e8a4a` on `main` (PR #7 merged, Waves 1–4 100% passing on both `x86_64 + ASan/UBSan` and `linux-x32 (podman)` CI, CTest 8/8).

This document defines the detailed engineering plan for **Phase 5** (ecosystem compatibility, skip reduction, memory/stability hardening, and release readiness) and **Phase 6** (full upstream N-API parity, native addon developer toolchain, and performance/JIT evaluation).

## Current Baseline Summary

| Area | Current State |
| :--- | :--- |
| **Waves 1–4 (`nodejs/node` v24.22.3)** | 100% pass rate on all executed tests across `w1` (30), `w2p` (165), `w2s` (2), `w3p` (551), `w3e` (75), `w3s` (2), `w4p` (1,064), `w4w` (23) on CI (`x86_64` ASan/UBSan & `x32`). |
| **Skipped Tests (Waves 1–4)** | 193 tests currently skipped across `w1`–`w4` (`tests/node-compat/config.json`). |
| **N-API (`src/napi/`)** | N-API v8 shim implemented (`process.versions.napi = '8'`); custom `tests/napi/addon_x32_test.c` passes; upstream `test/js-native-api` (55 tests) and `test/node-api` (44 tests) not yet wired into `wave5-napi` CI. |
| **Ecosystem Smoke (`tests/npm-smoke/`)** | Synthetic smoke script passes; real-world npm package matrix not yet automated in CI. |
| **Memory Profile (`x32`)** | ~20.3–32.3 MiB RSS / ~79.5–203.7 MiB VmSize (~5% of 4 GiB VA limit) on baseline smoke; not yet regression-gated in CI. |

## Phase 5: Ecosystem Compatibility, Stability & Release Readiness

### Goal
Move Cork from "passes Waves 1–4 unit/compat suites" to "reliably runs real-world Node.js applications and npm packages on Linux x32 with enforced memory/stability budgets and clean end-user packaging."

### Workstream 5.1 — Skip Audit & Remaining Node.js v24 Compatibility
1. **Audit all 193 Wave 1–4 skipped tests** in `tests/node-compat/config.json`:
   - Classify each skip into: (a) **Permanent engine/ABI limitation** (e.g., V8 heap/inspector, WebAssembly under CLoop, >4 GiB VA allocations on x32) vs. (b) **Recoverable feature gap** (missing CLI flags, minor `fs`/`stream`/`http`/`crypto` edge cases).
   - Unskip and fix recoverable tests in batches, targeting a measurable reduction in non-engine skips while keeping CI 100% green.
2. **Expand `test/parallel` coverage beyond Waves 1–4**:
   - Add targeted Wave 5 compatibility buckets in `tests/node-compat/config.json` for `test-child-process-*`, `test-cluster-*`, `test-worker-*`, `test-zlib-*`, `test-perf-hooks-*`, `test-diagnostics-channel-*`, `test-webstreams-*`, and `test-fetch-*`.
   - Track pass rates in `reports/{x86_64,x32}/w5-extra/`.
3. **Eliminate intermittent JSC GC concurrency flakes**:
   - Investigate the rare full-GC `structureID is zero` crash observed once in `test-stream-iter-cross-realm.js` under parallel load (audit `vm` cross-realm `JSC::Strong` roots and `CorkGlobalObject` cell marking in `src/bindings/binding_vm.cpp` and `src/engine/`).

### Workstream 5.2 — Real-World npm Ecosystem Validation
1. **Build a pinned real-world package smoke matrix** under `tests/npm-smoke/packages/`:
   - **Web / HTTP**: `express`, `koa`, `ws`, `cookie`, `body-parser`
   - **CLI & Utilities**: `commander`, `yargs`, `chalk`, `semver`, `zod`, `lodash`
   - **Build / Parsing (pure JS)**: `acorn`, `terser`, `yaml`, `marked`, `typescript` (`tsc --noEmit` on a sample project)
   - **HTTP Client**: `undici` / `axios` against local test servers
2. **Automate ecosystem tests in CI**:
   - Add an `Ecosystem smoke` step to both `Build A (x86_64 + ASan/UBSan)` and `Build B (linux-x32)` so regressions in real npm packages are caught immediately.

### Workstream 5.3 — x32 Memory, Leak, & Stress Hardening
1. **CI memory regression gate**:
   - Run `scripts/profile-x32-memory.sh` in `Build B (linux-x32)` and enforce budget ceilings (e.g., peak `VmSize <= 256 MiB`, peak `VmRSS <= 64 MiB`, arena gaps `<= 8` on the standard smoke workload).
2. **Long-running stress tests** (`tests/stress/`):
   - HTTP keep-alive & pipelining soak (10,000+ requests, verifying zero FD/socket leaks).
   - Worker thread churn (spawn/terminate 50+ workers with `FileHandle` / `MessagePort` / `ArrayBuffer` transfers under ASan/UBSan).
   - `FileHandle` GC finalizer & stream backpressure soak under `--expose-gc`.
   - 64-bit file offset & large sparse file tests on x32 (`off_t` > 2 GiB / > 4 GiB).

### Workstream 5.4 — CLI Polish & Release Packaging
1. **Complete end-user CLI ergonomics** (`src/main.cpp`):
   - Support `-v`/`--version`, `-h`/`--help` (complete flag list), `-c`/`--check` (syntax check without execution), `--env-file=<path>`, and clean non-interactive stdin piping (`echo "..." | cork`).
2. **Reproducible release artifacts**:
   - Add a release workflow producing stripped `cork-linux-x32.tar.gz` and `cork-linux-x86_64.tar.gz` archives containing `bin/cork`, `include/node/` (N-API headers), and `LICENSE`/`README.md`.
   - Document installation and container usage in `README.md`.

### Phase 5 Exit Criteria
- [ ] All recoverable skips audited and documented in `docs/COMPATIBILITY.md`.
- [ ] Cross-realm GC root audit complete; 50x stress loop of `test-stream-iter-cross-realm.js` passes with 0 crashes under ASan.
- [ ] Real-world npm smoke matrix passes in CI on both `x86_64` and `linux-x32`.
- [ ] x32 memory profile automated and passing within VA/RSS budgets in CI.
- [ ] CLI flags (`-v`, `-h`, `-c`, `--env-file`, stdin) implemented and tested.

## Phase 6: Upstream N-API Parity, Native Addon Toolchain & Performance

### Goal
Achieve high pass rates on upstream Node.js `js-native-api` (55 tests) and `node-api` (44 tests) suites on both `x86_64` and `linux-x32`, provide a turnkey native addon build workflow for x32 users, and optimize hot-path runtime performance.

### Workstream 6.1 — Upstream `wave5-napi` Test Harness & Addon Builder
1. **Automate upstream N-API test addon compilation**:
   - Extend `tests/node-compat/run.py` (or add `scripts/build-upstream-napi-addons.py`) to compile the C/C++ test addons under `tests/vendor/node/test/js-native-api/` and `tests/vendor/node/test/node-api/` using `src/napi/` headers (`-shared -fPIC` on `x86_64`, `-mx32 -shared -fPIC` inside Podman on `x32`).
   - Output compiled `.node` binaries into a writable build directory (compatible with read-only `/cork` mounts in Podman CI).
2. **Establish `wave5-napi` baseline & CI job**:
   - Run `tests/node-compat/run.py --suite js-native-api --wave wave5-napi` and `--suite node-api --wave wave5-napi` on both `x86_64` and `x32`.
   - Record baseline reports in `reports/{x86_64,x32}/w5-napi/` and wire `wave5-napi` into `.github/workflows/ci.yml`.

### Workstream 6.2 — N-API v8/v9/v10 Completeness (`src/napi/napi_jsc.cpp`)
Systematically fix failures from the 99 upstream `js-native-api` + `node-api` tests in priority order:
1. **Core values, types & conversions** (`js-native-api`):
   - `napi_bigint` (`napi_create_bigint_int64`/`uint64`/`words`, lossless checks), `napi_date`, `napi_object_freeze`/`napi_object_seal`, `napi_type_tag_object`/`napi_check_object_type_tag`, `napi_get_all_property_names` filters.
   - TypedArray / DataView / ArrayBuffer detachment (`napi_detach_arraybuffer`, `napi_is_detached_arraybuffer`) and external ArrayBuffer/Buffer finalizers.
2. **Lifecycle, scopes & GC safety**:
   - Escapable handle scopes (`napi_open_escapable_handle_scope`, `napi_escape_handle`) with double-escape detection.
   - Weak/strong `napi_ref` refcounting (`napi_create_reference`, `napi_reference_ref`/`unref`, `napi_delete_reference`) backed by `JSC::Weak` / `JSC::Strong`.
   - Environment instance data (`napi_set_instance_data`/`napi_get_instance_data`) and synchronous + async env cleanup hooks (`napi_add_env_cleanup_hook`, `napi_add_async_cleanup_hook`) triggered on both main process exit and worker thread teardown.
3. **Async work, ThreadSafeFunction & exceptions** (`node-api`):
   - `napi_threadsafe_function` max queue size, blocking vs. non-blocking modes, `napi_acquire`/`napi_release`/`napi_abort`, and `ref`/`unref` interaction with `uv_loop_t`.
   - `napi_async_init` / `napi_make_callback` / `napi_async_destroy` integration with `async_hooks` and Node's `nextTick`/microtask turn model.
   - `napi_throw_*`, `napi_is_exception_pending`, `napi_get_and_clear_last_exception`, `napi_fatal_exception`, `node_api_create_syntax_error`.
   - Multi-thread / `worker_threads` N-API addon loading (`NAPI_MODULE_INIT` context-awareness without shared global state).

### Workstream 6.3 — End-User Native Addon Toolchain for x32
1. **Public N-API header layout**:
   - Install/export standard `include/node/{node_api.h,node_api_types.h,js_native_api.h,js_native_api_types.h}` headers compatible with `node-addon-api` (C++ wrapper) and `node-gyp --nodedir`.
2. **Real-world C/C++ N-API addon verification**:
   - Compile and test at least two real-world `node-addon-api` C++ addons on x32 (e.g., a SQLite or hashing/compression N-API addon) to validate C++ exception/finalizer interop and x32 struct alignment.
3. **Developer guide**:
   - Add `docs/NATIVE_ADDONS.md` documenting how to compile `.node` addons for Cork x32 using `gcc -mx32`, `cmake-js`, or `node-gyp`.

### Workstream 6.4 — Performance Profiling & Optional JIT Evaluation
1. **Benchmark suite (`tests/bench/`)**:
   - Track startup time, HTTP req/s (`http.createServer`), Buffer/stream throughput, JSON parse/stringify, and `crypto` SHA-256/AES-GCM on both `x86_64` and `x32` vs. Node.js v24.
2. **High-ROI non-JIT optimizations**:
   - Lazy-load infrequently used `lib/` modules during bootstrap to cut startup latency and initial RSS.
   - Eliminate unnecessary copies on `Buffer` ↔ `uv_buf_t` paths in `binding_fs.cpp`, `binding_net.cpp`, and `binding_http.cpp`.
3. **Scoped x32 JIT feasibility spike (go/no-go gate)**:
   - Prototype `JSVALUE64` with 32-bit zero-extended pointer guards in WebKit's `MacroAssemblerX86_64` on a separate experimental branch (as outlined in `docs/phase6-napi-and-jit-decision.md`).
   - Evaluate memory overhead (`VmSize`/`VmRSS`), pass rate on Waves 1–4, and maintenance cost against CLoop before deciding whether to merge JIT support for a post-1.0 release.

### Phase 6 Exit Criteria
- [ ] `wave5-napi` (`js-native-api` + `node-api`) automated in CI on both `x86_64 + ASan/UBSan` and `linux-x32`.
- [ ] >= 95% pass rate on non-V8-specific tests across all 99 upstream `js-native-api` + `node-api` tests on both `x86_64` and `x32` with zero ASan/UBSan errors.
- [ ] At least 2 real-world `node-addon-api` C++ addons compile and pass tests on `linux-x32`.
- [ ] Benchmark baseline recorded and documented; JIT spike decision recorded (go/no-go).

## Execution Sequence & Milestones

| Milestone | Scope | Primary Deliverables |
| :--- | :--- | :--- |
| **M5.1** | Skip audit + GC flake root-cause + extra Wave 5 buckets | `docs/COMPATIBILITY.md`, `vm` root fix, expanded `config.json` |
| **M5.2** | Real-world npm smoke matrix + x32 memory CI gate + stress tests | `tests/npm-smoke/packages/`, `tests/stress/`, CI budget check |
| **M5.3** | CLI polish (`-v`, `-h`, `-c`, `--env-file`, stdin) + release tarballs | `src/main.cpp` updates, `.github/workflows/release.yml` |
| **M6.1** | Upstream N-API addon builder + `wave5-napi` CI baseline | `scripts/build-upstream-napi-addons.py`, `reports/*/w5-napi/` |
| **M6.2** | Upstream `js-native-api` (55) & `node-api` (44) parity fixes | `src/napi/napi_jsc.cpp` updates, >= 95% pass rate on x86_64 & x32 |
| **M6.3** | `node-addon-api` x32 toolchain + headers + `docs/NATIVE_ADDONS.md` | `include/node/` headers, verified real C++ addons |
| **M6.4** | Benchmarks, hot-path optimizations, & optional JIT spike | `tests/bench/`, performance report, JIT go/no-go record |
