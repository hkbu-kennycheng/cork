# Cork

Cork is a lightweight, Node.js-compatible JavaScript runtime powered by **JavaScriptCore** (`JSCOnly`) and **libuv**, built for the **Linux x32 ABI** (`x86_64` instruction set with 32-bit `ILP32` pointers) and standard `x86_64` Linux.

## Why Cork?

- **Compact memory footprint**: Runs typical HTTP, crypto, and worker workloads in ~20–32 MiB RSS (~204 MiB virtual address reservation, ~5% of the 4 GiB x32 address space).
- **Dual-mode execution**: Uses JavaScriptCore's portable CLoop interpreter (`JSVALUE32_64`, zero `PROT_EXEC` pages) on Linux x32, and supports optional JSC JIT (`LLInt` + Baseline + DFG + FTL) on native `x86_64`.
- **High Node.js v24 compatibility**: Implements CommonJS, ES Modules (`import`/`export`), `node:*` built-ins, Web APIs, `worker_threads`, and **N-API v8** native addons (`.node`).

## Quick Start

Run a JavaScript file (CommonJS or ES module):

```bash
cork app.js
cork app.mjs
```

Evaluate inline code:

```bash
# Run a snippet
cork -e "console.log(process.arch, process.versions.napi)"

# Evaluate and print the result
cork -p "1 + 2"

# Evaluate as an ES module
cork --input-type=module -e "import os from 'node:os'; console.log(os.platform())"
```

Preload modules and pass script arguments:

```bash
cork -r ./setup.js app.js --port 8080
cork --expose-gc memory-check.js
```

### Common CLI Options

| Flag | Description |
| :--- | :--- |
| `-e`, `--eval <code>` | Evaluate inline JavaScript code |
| `-p`, `--print <code>` | Evaluate inline code and print the result |
| `--input-type=<commonjs\|module>` | Set module type for `--eval` or stdin input |
| `-r`, `--require <module>` | Preload a CommonJS module before running the entry script |
| `--expose-gc` | Expose `globalThis.gc()` for manual garbage collection |
| `--jitless` | Disable JSC JIT at runtime on `x86_64` JIT builds |
| `--no-warnings` | Suppress runtime and deprecation warnings |
| `--experimental-stream-iter` | Enable experimental stream iterator APIs |
| `--` | Stop processing runtime flags; pass remaining arguments to the script |

## Supported Node.js & Web APIs

Cork implements core Node.js v24 built-in modules (accessible with or without the `node:` prefix):

| Category | Modules |
| :--- | :--- |
| **Core & Utilities** | `assert`, `assert/strict`, `buffer`, `console`, `events`, `process`, `punycode`, `querystring`, `string_decoder`, `timers`, `timers/promises`, `url`, `util`, `util/types` |
| **Modules & Execution** | `module` (CommonJS & ESM, package `exports`/`imports`), `vm`, `worker_threads`, `child_process`, `cluster` |
| **Filesystem & Streams** | `fs`, `fs/promises`, `path`, `readline`, `readline/promises`, `stream`, `stream/promises`, `stream/web`, `zlib` |
| **Networking & Security** | `crypto`, `dgram`, `dns`, `dns/promises`, `http`, `https`, `net`, `tls` |
| **Diagnostics & Testing** | `async_hooks`, `diagnostics_channel`, `perf_hooks`, `test` (`node:test`), `os`, `tty` |
| **Native Addons** | N-API v8 (`process.dlopen` and `require('./addon.node')`) |
| **Web Standard Globals** | `fetch`, `Headers`, `Request`, `Response`, `URL`, `URLSearchParams`, `TextEncoder`, `TextDecoder`, `crypto.subtle` (WebCrypto), `ReadableStream` / `WritableStream` / `TransformStream`, `EventTarget`, `AbortController`, `structuredClone`, `MessageChannel`, `WebAssembly` (Wasm 1.0 + Bulk Memory, Sign-Extension, Non-Trapping Float-to-Int, Reference Types, Streaming API) |

## Compatibility Status (Node.js v24.22.3)

Tested against upstream `nodejs/node` (`v24.22.3`) on both `x86_64` (with ASan/UBSan) and `linux-x32`:

| Suite | Scope | Executed | Pass Rate |
| :--- | :--- | :---: | :---: |
| Wave 1 (`parallel`) | Core primitives (`assert`, `buffer`, `util`, `url`, `events`) | 30 | 100% |
| Wave 2 (`parallel` + `sequential`) | Event loop, timers, `process`, `nextTick` | 167 | 100% |
| Wave 3 (`parallel` + `es-module` + `sequential`) | CJS/ESM loader, `fs`, `path`, `stream`, `readline` | 628 | 100% |
| Wave 4 (`parallel` + `wpt`) | `net`, `http`, `https`, `tls`, `dns`, `dgram`, `crypto`, `zlib`, `worker_threads`, WPT | 1,087 | 100% |

## Current Limitations

- **No V8-specific APIs**: V8 heap snapshots, inspector protocol (`node:inspector`), and V8 native C++ addons are not supported (use N-API addons instead).
- **Selected Node.js modules not yet implemented**: `node:http2`, `node:sqlite`, and `node:quic` are not currently included.

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md) — Repository layout, x32 ABI invariants, event loop, module loader, and N-API design
- [Development & Build Guide](docs/DEVELOPMENT.md) — Building Cork for `x86_64` and `linux-x32`, running CTest, and running the Node.js compatibility suite
- [Phase 5 & 6 Roadmap](docs/PHASE5_6_PLAN.md) — Detailed implementation plan for ecosystem readiness, memory hardening, full N-API test parity, and performance optimization
