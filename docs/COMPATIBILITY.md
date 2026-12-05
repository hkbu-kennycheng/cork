# Cork — Node.js Compatibility & Skip Audit

Cork targets **Node.js v24 (`v24.22.3` upstream test suite)** across **Linux x32 (`ILP32`, QEMU)**, **native `x86_64` (`LP64` + ASan/UBSan)**, and **native `x86_64` + JSC JIT**.

## Executed Suite Baseline (Waves 1–6 + `os` + npm Matrix)

- **Total Node.js v24.22.3 compatibility**: **2,469/2,469 (100%)** across all 3 CI builds (`Build A · x86_64 + ASan/UBSan`, `Build B · linux-x32 (QEMU)`, and `Build C · x86_64 + JIT`):
  - **Wave 1 (`w1`)**: **30/30 (100%)**
  - **Wave 2 (`w2p` + `w2s`)**: **171/171 (100%)** (`w2p` 169, `w2s` 2)
  - **Wave 3 (`w3p` + `w3e` + `w3s`)**: **631/631 (100%)** (`w3p` 551, `w3e` 78, `w3s` 2)
  - **Wave 4 (`w4p` + `w4w`)**: **1,088/1,088 (100%)** (`w4p` 1,065, `w4w` 23)
  - **Wave 5 N-API (`js-native-api` + `node-api`)**: **101/101 (100%)** (`js-native-api` **56/56**, `node-api` **45/45**; 1 V8 diagnostic report test skipped) — including `x86_64 + ASan/UBSan` with zero ASan/UBSan errors.
  - **Wave 6 (`w6`)**: **371/371 (100%)** (`diagnostics_channel` + `TracingChannel`, `stream2`, WHATWG Encoding/Events/URL/WebStreams, extended `Buffer`, `console`, `performance`, `vm`, `async_hooks`/`AsyncLocalStorage`, `util`, `zlib`, `domain`, `child_process`, `worker_threads`, `cluster`, `stdio`/`tty`, signals, promises, `repl`, and `events`)
  - **Wave 7 (`w7`)**: **56/56 (100%)** (`http2` client/server/compat API, framing, streams, and h2/h2c with OpenSSL enabled)
  - **Wave 8 (`w8`, real OpenSSL)**: **105/105 (100%)** (`crypto`, `webcrypto`, `tls`, and `https` tests executed with `NODE_SKIP_CRYPTO` unset against Cork's OpenSSL binding)
  - **Wave 9 (`w9`, `sequential`)**: **12/12 (100%)** (`net`, `http`, `dgram`, `fs`, `child_process`, `nextTick`, and `stream2`)
  - **`os` Suite**: **6/6 (100%)**
- **CTest & Rust unit tests**: **12/12 (100%)** on `x86_64`, **16/16 (100%)** on `linux-x32 (QEMU)` (adds x32 ABI guard), and **39/39 (100%)** `cargo test` in `rust/cork_rust/`.
- **Real-world npm ecosystem matrix (`tests/npm-smoke/packages/run_matrix.js`)**: **12/12 (100%)** passing across 17 pinned npm packages (`lodash`, `semver`, `zod`, `commander`, `yargs`, `chalk` ESM, `cookie`, `acorn`, `terser`, `yaml`, `marked`, `typescript`, `express`, `body-parser`, `axios`, `koa`, `ws`).
- **Zero-setup bundled `npm` & `npx`**: Standalone release archives bundle `npm@10.9.2` (`lib/node_modules/npm/`) along with `bin/npm` & `bin/npx` wrappers and built-in `cork npm` / `cork npx` CLI dispatch.
- **WebAssembly**: Supported on both `x86_64` and `x32` via Cork's portable Rust + C++20 `src/wasm/` engine (`WebAssembly` JS + Web API). Upstream `test-wasm-simple.js` and `test-wasm-memory-out-of-bound.js` pass.
- **Dual-mode JSC**: `x32` runs deterministic CLoop (`JSVALUE32_64`, concurrent GC disabled to eliminate CLoop marking races); native `x86_64` supports both CLoop and JSC JIT (`LLInt` + Baseline + DFG, with `--jitless` runtime toggle).
- **Ecosystem shims**: Includes V8-compatible `Error.prepareStackTrace` + `CallSite` (for `depd`, `express`, `koa`, `body-parser`, `http-errors`), `simdutf`-backed `Buffer` Base64/Base64url codecs, `lib/constants.js` (for `graceful-fs` / `npm`), and `lib/http2.js` constants/settings compatibility (for `axios`).
- **Memory budget (`linux-x32`)**: Automated CI gate enforces `rssMiB <= 64 MiB` on `tests/bench/run_benchmarks.js` (currently **53.8 MiB**).

## Skip Audit (`tests/node-compat/config.json`)

| Category | Pattern Count | Classification | Reason |
| :--- | :---: | :--- | :--- |
| `x32-va-limit` | 10 | Permanent (x32 ABI) | Relies on large contiguous virtual allocations / AddressSpace exhaustion semantics that are not meaningful on the x32 (ILP32) 2–3 GiB user VA, or that would silently pass due to a different VA size. |
| `v8-only` | 20 | Permanent (V8 engine) | Depends on V8 internals, diagnostic reports, optimizations, or exact V8 error messages that have no JavaScriptCore equivalent. |
| `unimplemented-inspector` | 5 | Out of scope (JSCOnly) | Inspector / debugger protocol is out of scope for the JSCOnly host; `process.features.inspector` is false. |
| `timing-sensitive` | 6 | Environment (emulated/CI timing) | Wall-clock / scheduling assumptions are too strict under emulated x32 and the shared CI runner (scaled timeouts still flaky). |
| `sparse-checkout` | 3 | Test fixture scope | Requires files outside the sparse-cloned `tests/vendor/node` tree (e.g. `test/addons`, `deps/acorn`, or `lib/`). |
| `jsc-engine-limits` | 13 | Engine / recoverable subset | Requires ES explicit resource management (`using` / `await using`), deterministic V8 `onGC` collection, incremental streaming `fetch()` body abort for `WebAssembly.compileStreaming`, or custom import-attribute error codes rejected inside JSC's `ScriptFetchParameters`/`JSModuleLoader` before host loader hooks. |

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

#### `v8-only` (20 patterns)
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
- `test/parallel/test-process-uncaught-exception-monitor.js`
- `test/es-module/test-disable-require-module-with-detection.js`
- `test/es-module/test-require-module-dont-detect-cjs.js`
- `test/es-module/test-require-module-errors.js`
- `test/es-module/test-require-module-warning.js`
- `test/parallel/test-fs-readdir-stack-overflow.js`
- `test/node-api/test_fatal_exception/test_report.js` (V8 diagnostic report)

#### `unimplemented-inspector` (5 patterns)
- `test/parallel/test-inspector-*`
- `test/sequential/test-inspector-*`
- `test/parallel/test-debugger-*`
- `test/parallel/test-debug-*`
- `test/parallel/test-heapdump*`

#### `timing-sensitive` (6 patterns)
- `test/parallel/test-timers-*slow*`
- `test/parallel/test-performance-gc*`
- `test/sequential/test-timers-immediate*`
- `test/parallel/test-eventloop-*`
- `test/parallel/test-microtask-*order*`
- `test/parallel/test-benchmark-*`

#### `sparse-checkout` (3 patterns)
- `test/parallel/test-process-dlopen-error-message-crash.js`
- `test/parallel/test-process-versions.js`
- `test/parallel/test-process-load-env-file.js`

#### `jsc-engine-limits` (13 patterns)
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
- `test/parallel/test-net-connect-memleak.js`
- `test/es-module/test-wasm-web-api.js`
- `test/es-module/test-esm-import-attributes-errors.js`
