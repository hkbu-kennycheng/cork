# Cork

[![ci](https://github.com/hkbu-kennycheng/cork/actions/workflows/ci.yml/badge.svg)](https://github.com/hkbu-kennycheng/cork/actions/workflows/ci.yml)

Cork is a lightweight, Node.js-compatible JavaScript runtime powered by **JavaScriptCore** (`JSCOnly`) and **libuv**, built for the **Linux x32 ABI** (`x86_64` instruction set with 32-bit `ILP32` pointers) and standard `x86_64` Linux.

## Why Cork?

- **Compact memory footprint**: Runs real-world HTTP, crypto, WebAssembly, and worker workloads in **~54 MiB RSS** on Linux x32 (enforced `<= 64 MiB` CI budget, ~5% of the 4 GiB x32 virtual address space).
- **Dual-mode execution**: Uses JavaScriptCore's portable CLoop interpreter (`JSVALUE32_64`, zero `PROT_EXEC` pages) on Linux x32, and supports full JSC JIT (`LLInt` + Baseline + DFG, with `--jitless` runtime toggle) on native `x86_64`.
- **High Node.js v24 & zero-setup npm compatibility**: Implements CommonJS, ES Modules (`import`/`export`, `require(esm)`), `node:*` built-ins, Web APIs, portable WebAssembly, `worker_threads`, **N-API v8–v10** native C/C++20 addons (`.node`), `simdutf`-accelerated Base64/Base64url codecs, and real-world npm packages (`express`, `koa`, `ws`, `axios`, `typescript`, `terser`, `zod`, `yargs`, `commander`, `chalk`, `lodash`, `yaml`, `marked`, `acorn`, `semver`, `cookie`, `body-parser`) — with `npm` and `npx` bundled out of the box in release archives.
- **Standalone static binaries**: Supports 100% statically linked ELF executables (`-DCORK_FULLY_STATIC=ON`, zero `.so` dependencies) as well as static-deps standalone builds (`-DCORK_STATIC_DEPS=ON`, dynamic `libc` for N-API `.node` addon loading).
- **Rust core (`rust/cork_rust/`)**: Ships a zero-external-crate (`std`-only) Rust `staticlib` unconditionally backing the WebAssembly runtime & validator, module resolver, CJS/ESM lexers, CLI parser, event loop state machines, Buffer codecs, and native binding/N-API queues for both `x86_64` and `linux-x32`.

## Installation (GitHub Releases)

Download a prebuilt standalone release archive from [GitHub Releases](https://github.com/hkbu-kennycheng/cork/releases) (latest: [`v0.1.1`](https://github.com/hkbu-kennycheng/cork/releases/tag/v0.1.1)):

| Archive | Target | Linking | Best For |
| :--- | :--- | :--- | :--- |
| `cork-linux-x86_64-static.tar.gz` | Linux `x86_64` | 100% static ELF (`-static`, zero `.so` deps) | Minimal containers, scratch images, zero-dependency deployment |
| `cork-linux-x86_64.tar.gz` | Linux `x86_64` | Static third-party deps + dynamic `libc` | Portable `x86_64` with full `.node` N-API addon `dlopen` support |
| `cork-linux-x32-static.tar.gz` | Linux `x32` (`ILP32`) | 100% static x32 ELF (`-static`, zero `.so` deps) | Runs directly on any `x86_64` Linux kernel with `CONFIG_X86_X32_ABI=y` — no x32 rootfs needed |
| `cork-linux-x32.tar.gz` | Linux `x32` (`ILP32`) | Static third-party deps + dynamic x32 `libc` | Low-memory Linux x32 environments with x32 `.node` addon support |

```bash
tar -xzf cork-linux-x86_64.tar.gz
export PATH="$PWD/cork-linux-x86_64/bin:$PATH"
cork --version
npm --version
```

Each archive includes `bin/cork`, bundled `npm` & `npx` (`bin/npm`, `bin/npx`, and `lib/node_modules/npm/`), public N-API headers under `include/node/`, and `README.md`. Verify downloads against `SHA256SUMS.txt`.

## Quick Start

Run a JavaScript file (CommonJS or ES module) or pipe from stdin:

```bash
cork app.js
cork app.mjs
echo "console.log('hello from stdin')" | cork
```

Use bundled `npm` and `npx` directly (either via the `bin/npm` & `bin/npx` wrappers on `PATH` or through `cork npm` / `cork npx`):

```bash
npm --version
npm install express
npx tsc --version

# Equivalent built-in subcommands:
cork npm install express
cork npx tsc --version
```

Evaluate inline code or check syntax:

```bash
cork -v
cork -c app.js
cork -e "console.log(process.arch, process.versions.napi)"
cork -p "1 + 2"
cork --input-type=module -e "import os from 'node:os'; console.log(os.platform())"
```

Preload modules, load `.env` files, and pass script arguments:

```bash
cork --env-file=.env -r ./setup.js app.js --port 8080
cork --expose-gc memory-check.js
cork --jitless app.js
```

### Common CLI Options

| Flag / Subcommand | Description |
| :--- | :--- |
| `npm [args...]` | Run the bundled `npm` CLI directly through Cork |
| `npx [args...]` | Run the bundled `npx` CLI directly through Cork |
| `-v`, `--version` | Print Cork/Node version and exit |
| `-h`, `--help` | Print CLI help and exit |
| `-c`, `--check` | Syntax-check script without executing |
| `-e`, `--eval <code>` | Evaluate inline JavaScript code |
| `-p`, `--print <code>` | Evaluate inline code and print the result |
| `--input-type=<commonjs\|module>` | Set module type for `--eval` or stdin input |
| `-r`, `--require <module>` | Preload a CommonJS module before running the entry script |
| `--import <module>` | Preload an ES module before running the entry script |
| `--env-file=<path>` | Load environment variables from a `.env` file |
| `--expose-gc` | Expose `globalThis.gc()` for manual garbage collection |
| `--jitless` | Disable JSC JIT at runtime on `x86_64` JIT builds |
| `--no-warnings` | Suppress runtime and deprecation warnings |
| `--experimental-stream-iter` | Enable experimental stream iterator APIs |
| `--` | Stop processing runtime flags; pass remaining arguments to the script |

## Supported Node.js & Web APIs

Cork implements 119 embedded Node.js v24 built-in modules (accessible with or without the `node:` prefix):

| Category | Modules |
| :--- | :--- |
| **Core & Utilities** | `assert`, `assert/strict`, `buffer` (`simdutf` Base64/Base64url), `console`, `constants`, `events`, `process`, `punycode`, `querystring`, `string_decoder`, `timers`, `timers/promises`, `url`, `util`, `util/types` |
| **Modules & Execution** | `module` (CommonJS & ESM, `require(esm)`, `exports`/`imports`, dual-package `dist/package.json`), `vm`, `worker_threads`, `child_process`, `cluster` |
| **Filesystem & Streams** | `fs`, `fs/promises`, `path`, `readline`, `readline/promises`, `stream`, `stream/promises`, `stream/web`, `zlib` (gzip, deflate, brotli, zstd) |
| **Networking & Security** | `crypto`, `dgram`, `dns`, `dns/promises`, `http`, `https`, `http2` (h2c & h2/TLS, HPACK, multiplexing, compat API), `net`, `quic` (`node:quic`, encrypted UDP streams & datagrams), `tls` |
| **Storage & Diagnostics** | `sqlite` (`node:sqlite`, embedded Rust SQLite engine), `async_hooks`, `diagnostics_channel`, `perf_hooks`, `test` (`node:test`), `os`, `tty` |
| **Native Addons** | **N-API v8–v10** (`process.dlopen`, `require('./addon.node')`, public `include/node/` headers, C++20 addon support) |
| **Web Standard Globals** | `fetch`, `Headers`, `Request`, `Response`, `URL`, `URLSearchParams`, `TextEncoder`, `TextDecoder`, `crypto.subtle` (WebCrypto), `ReadableStream` / `WritableStream` / `TransformStream`, `EventTarget`, `AbortController`, `structuredClone`, `MessageChannel`, `WebAssembly` (Wasm 1.0 + Bulk Memory, Sign-Extension, Non-Trapping Float-to-Int, Reference Types, Streaming API) |

## Compatibility & CI Status (Node.js v24.22.3)

Continuously verified across 4 GitHub Actions jobs (`Runner self-tests`, `Build A · x86_64 + ASan/UBSan`, `Build B · linux-x32 (QEMU)`, and `Build C · x86_64 + JIT`) on `ubuntu-latest`. Per-run test and benchmark reports are published in each [GitHub Actions](https://github.com/hkbu-kennycheng/cork/actions/workflows/ci.yml) job summary and workflow artifacts:

| Suite | Scope | `x86_64 + JIT` | `linux-x32 (QEMU)` | `x86_64 + ASan/UBSan` |
| :--- | :--- | :---: | :---: | :---: |
| **Wave 1** (`parallel`) | Core primitives (`assert`, `buffer`, `util`, `url`, `events`) | **30/30 (100%)** | **30/30 (100%)** | **30/30 (100%)** |
| **Wave 2** (`parallel` + `sequential`) | Event loop, timers, `process`, `nextTick` | **171/171 (100%)** | **171/171 (100%)** | **171/171 (100%)** |
| **Wave 3** (`parallel` + `es-module` + `sequential`) | CJS/ESM loader, `fs`, `path`, `stream`, `readline` | **631/631 (100%)** | **631/631 (100%)** | **631/631 (100%)** |
| **Wave 4** (`parallel` + `wpt`) | `net`, `http`, `https`, `tls`, `dns`, `dgram`, `crypto`, `zlib`, `worker_threads`, WPT | **1,088/1,088 (100%)** | **1,088/1,088 (100%)** | **1,088/1,088 (100%)** |
| **Wave 5 N-API** (`js-native-api` + `node-api`) | Upstream Node-API v8–v10 C/C++ addon suites (non-V8) | **101/101 (100%)** | **101/101 (100%)** | **101/101 (100%)** |
| **Wave 6** (`parallel`) | `diagnostics_channel`, `stream2`, WebStreams, `vm`, `async_hooks`, `domain`, `zlib`, `util`, `child_process`, `worker_threads`, `cluster`, `stdio`/`tty`/`repl` | **371/371 (100%)** | **371/371 (100%)** | **371/371 (100%)** |
| **Wave 7** (`parallel`) | `http2` (client, server, compat API, streams, h2/h2c) | **56/56 (100%)** | **56/56 (100%)** | **56/56 (100%)** |
| **Wave 8** (`parallel`, real OpenSSL) | `crypto`, `webcrypto`, `tls`, `https` (`NODE_SKIP_CRYPTO` unset) | **105/105 (100%)** | **105/105 (100%)** | **105/105 (100%)** |
| **Wave 9** (`sequential`) | `net`, `http`, `dgram`, `fs`, `child_process`, `nextTick`, `stream2` | **12/12 (100%)** | **12/12 (100%)** | **12/12 (100%)** |
| **`os` Suite** (`parallel`) | Platform & OS bindings (`test-os-*`) | **6/6 (100%)** | **6/6 (100%)** | **6/6 (100%)** |
| **Node-Compat Total** | All executed Node.js v24.22.3 suites | **2,469/2,469 (100%)** | **2,469/2,469 (100%)** | **2,469/2,469 (100%)** |
| **Real-World npm Matrix** | 17 pinned npm packages (`express`, `koa`, `ws`, `axios`, `typescript`, `terser`, `zod`, `chalk`, etc.) | **12/12 (100%)** | **12/12 (100%)** | **12/12 (100%)** |
| **CTest & Rust Unit Tests** | ABI guards, `rust_ffi`, loaders, event loop, Wasm, JIT, HTTP/2, SQLite, QUIC (`+ 39/39 cargo test` in Build A) | **12/12 (100%)** | **16/16 (100%)** | **12/12 (100%)** |

## Current Limitations

- **No V8-specific APIs**: V8 heap snapshots, inspector protocol (`node:inspector`), and V8 native C++ addons are not supported (use N-API addons instead).
- **100% static ELF (`-DCORK_FULLY_STATIC=ON`)**: Disables dynamic `dlopen()` of `.node` native addons; use the standard `cork-linux-x86_64.tar.gz` or `cork-linux-x32.tar.gz` archive if your application loads native `.node` addons.

## Documentation

- [Architecture Overview](docs/ARCHITECTURE.md) — Repository layout, x32 ABI invariants, dual-mode JSC, `simdutf`, event loop, module loader, WebAssembly, and N-API design
- [Compatibility & Skip Audit](docs/COMPATIBILITY.md) — Node.js v24 suite pass rates, skip classifications, N-API parity, and npm ecosystem matrix
- [Native Addons Guide](docs/NATIVE_ADDONS.md) — Building C and C++20 N-API `.node` addons for Cork on `x86_64` and `linux-x32`
- [Development, Build & Release Guide](docs/DEVELOPMENT.md) — Building Cork (including static standalone binaries), running tests, and cutting GitHub Releases
- [Phase 5 & 6 Plan](docs/PHASE5_6_PLAN.md) — Completed Phase 5 & 6 milestones and exit criteria
