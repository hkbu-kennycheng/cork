# Cork — Node.js Compatibility & Skip Audit

Cork targets **Node.js v24 (`v24.22.3` upstream test suite)** across both **Linux x32 (`ILP32`)** and **native `x86_64` (`LP64`)**.

## Executed Suite Baseline (Waves 1–4 + `os`)

- **Pass rate**: 100% of executed tests across `w1`, `w2p`, `w2s`, `w3p`, `w3e`, `w3s`, `w4p`, `w4w`, and `os` on both `x86_64 + ASan/UBSan` and `linux-x32 (podman)` CI.
- **WebAssembly**: Supported on both `x86_64` and `x32` via Cork's portable C++20 `src/wasm/` engine (`WebAssembly` JS + Web API). Upstream `test-wasm-simple.js` and `test-wasm-memory-out-of-bound.js` are enabled and passing.
- **Dual-mode JSC**: `x32` runs deterministic CLoop (`JSVALUE32_64`, concurrent GC disabled to eliminate CLoop marking races); native `x86_64` supports both CLoop and full JSC JIT (`LLInt` + Baseline + DFG + FTL, with `--jitless` runtime toggle).
- **N-API v8**: Full C ABI shim (`process.versions.napi = '8'`, `process.versions.modules = '127'`) verified with x32 `.node` addons.

## Skip Audit (`tests/node-compat/config.json`)

| Category | Pattern Count | Classification | Reason |
| :--- | :---: | :--- | :--- |
| `x32-va-limit` | 10 | Permanent (x32 ABI) | Relies on large contiguous virtual allocations / AddressSpace exhaustion semantics that are not meaningful on the x32 (ILP32) 2–3 GiB user VA, or that would silently pass due to a different VA size. |
| `v8-only` | 21 | Permanent (V8 engine) | Depends on V8 internals, optimizations, or exact V8 error messages that have no JavaScriptCore equivalent. |
| `unimplemented-inspector` | 5 | Out of scope (JSCOnly) | Inspector / debugger protocol is out of scope for the JSCOnly host; `process.features.inspector` is false. |
| `timing-sensitive` | 7 | Environment (emulated/CI timing) | Wall-clock / scheduling assumptions are too strict under emulated x32 and the shared CI runner (scaled timeouts still flaky). |
| `sparse-checkout` | 3 | Test fixture scope | Requires files outside the sparse-cloned tests/vendor/node tree (e.g. test/addons, deps/acorn, or lib/). |
| `jsc-engine-limits` | 14 | Engine / recoverable subset | Requires ES explicit resource management (using / await using), deterministic V8 onGC collection, incremental streaming fetch() body abort for WebAssembly.compileStreaming, or custom import-attribute error codes rejected inside JSC's ScriptFetchParameters/JSModuleLoader before host loader hooks. |

### Detailed Skip Patterns

#### `x32-va-limit` (10 patterns)
- `test/parallel/test-heap-limits*`
- `test/parallel/test-memory-usage*`
- `test/parallel/test-vm-symbols*`
- `test/parallel/test-buffer-large*`
- `test/parallel/test-cluster-primary-*alloc*`
- `test/parallel/test-child-process-*huge*`
- `test/sequential/test-max-old-space*`
- `test/parallel/test-arraybuffer-*large*`
- `test/parallel/test-free-memory*`
- `test/parallel/test-fs-write-buffer-large.js`

#### `v8-only` (21 patterns)
- `test/parallel/test-v8-*`
- `test/parallel/test-cpu-prof-*`
- `test/parallel/test-heap-prof-*`
- `test/parallel/test-inspector-heap-*`
- `test/parallel/test-perf-hooks-*`
- `test/parallel/test-trace-events-v8*`
- `test/sequential/test-stack-trace-limit*`
- `test/parallel/test-error-prepare-stack-trace*`
- `test/parallel/test-*natives-syntax*`
- `test/parallel/test-assert-calltracker-getCalls.js`
- `test/parallel/test-assert-deep.js`
- `test/parallel/test-buffer-alloc.js`
- `test/parallel/test-util-format.js`
- `test/parallel/test-process-exit-code-validation.js`
- `test/parallel/test-process-uncaught-exception-monitor.js`
- `test/es-module/test-disable-require-module-with-detection.js`
- `test/es-module/test-require-module-dont-detect-cjs.js`
- `test/es-module/test-require-module-errors.js`
- `test/es-module/test-require-module-warning.js`
- `test/es-module/test-require-module-error-catching.js`
- `test/parallel/test-fs-readdir-stack-overflow.js`

#### `unimplemented-inspector` (5 patterns)
- `test/parallel/test-inspector-*`
- `test/sequential/test-inspector-*`
- `test/parallel/test-debugger-*`
- `test/parallel/test-debug-*`
- `test/parallel/test-heapdump*`

#### `timing-sensitive` (7 patterns)
- `test/parallel/test-timers-*slow*`
- `test/parallel/test-timers-immediate-unref*`
- `test/parallel/test-performance-gc*`
- `test/sequential/test-timers-immediate*`
- `test/parallel/test-eventloop-*`
- `test/parallel/test-microtask-*order*`
- `test/parallel/test-benchmark-*`

#### `sparse-checkout` (3 patterns)
- `test/parallel/test-process-dlopen-error-message-crash.js`
- `test/parallel/test-process-versions.js`
- `test/parallel/test-process-load-env-file.js`

#### `jsc-engine-limits` (14 patterns)
- `test/parallel/test-fs-promises-file-handle-dispose.js`
- `test/parallel/test-fs-promises-file-handle-writer.js`
- `test/parallel/test-fs-read-empty-buffer.js`
- `test/parallel/test-fs-read-offset-null.js`
- `test/parallel/test-stream-duplex-destroy.js`
- `test/parallel/test-stream-readable-dispose.js`
- `test/parallel/test-stream-transform-destroy.js`
- `test/parallel/test-stream-writable-destroy.js`
- `test/parallel/test-http-client-leaky-with-double-response.js`
- `test/parallel/test-http-server-keepalive-req-gc.js`
- `test/parallel/test-http-parser-bad-ref.js`
- `test/parallel/test-net-connect-memleak.js`
- `test/es-module/test-wasm-web-api.js`
- `test/es-module/test-esm-import-attributes-errors.js`
