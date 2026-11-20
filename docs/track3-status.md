# Track 3 Status — Phase 3 (module system) + Phase 4 (Tier 1–2 stdlib)

Branch: `feat/p3-4-loader-stdlib`

Status: **implementation complete** (pure-C++ cores + unit tests passing; the
JSC-facing glue is written but must be compile-verified once Track 2's engine
bootstrap lands).

## What's done

### Step 3.1 — bundler + registry + Tier 1 stdlib
- `scripts/bundle_stdlib.py` — compiles `lib/**/*.js` into a generated C++
  table (`src/loader/generated/stdlib_data.{hpp,cpp}`); `int32_t` lengths
  (x32-safe), hex-escaped chunks, module-id mapping:
  `lib/fs.js`→`fs`, `lib/fs/promises.js`→`fs/promises`,
  `lib/foo/index.js`→`foo`.
- `src/loader/builtin_registry.{hpp,cpp}` — singleton owning the embedded
  source table + `internalBinding()` provider registry (JSC-guarded).
- `lib/`: internal/errors, internal/validators, process, buffer
  (Buffer extends Uint8Array, MAX_LENGTH 0x3FFFFFFF), console +
  internal/console/constructor, events, timers, path (posix+win32), util,
  assert, url (URL/URLSearchParams re-export + legacy parse/format/resolve).

### Step 3.2 — unified resolver (dependency-free C++20)
- `src/loader/resolver.{hpp,cpp}` (~1700 lines): full Node ESM algorithm
  (PACKAGE_RESOLVE/EXPORTS/IMPORTS with conditions, subpath `*` patterns,
  self-reference, first-package-wins node_modules walk-up) + CJS legacy
  loader (LOAD_AS_FILE with extension probing, LOAD_AS_DIRECTORY, main/index
  probing) + format detection (`.mjs`→module, `.cjs`→commonjs, `.json`→json,
  `.js` governed by nearest package.json `type`).
- `tests/unit/test_resolver.cpp`: **101/101 checks pass** with plain
  `g++ -std=c++20 -Isrc`.

### Step 3.3 — CJS loader
- `src/loader/cjs_loader.{hpp,cpp}`:
  - `LoadCjsSource` (file read + BOM strip + format), `WrapCjsSource`
    (Node wrapper), `LexCjsNamedExports` (static named-export lexer:
    `exports.x=`, `module.exports={…}`, `Object.defineProperty`),
    `BuildCjsEsmWrapper`.
  - `CjsLoaderCore`: resolve/require.resolve + record cache with Node's
    **cache-before-eval** circular-require semantics; failed loads evicted.
  - `CjsLoader` (JSC-guarded) class shell.
- `lib/module.js`: `Module._load/_compile/_resolveFilename/_nodeModulePaths`,
  `require.cache/resolve`, `Module.builtinModules`, `createRequire`,
  `isBuiltin`, `runMain`, `Module.wrap`.
- `tests/unit/test_cjs_loader.cpp`: **68/68 pass**.

### Step 3.4 — ESM loader
- `src/loader/esm_loader.{hpp,cpp}`:
  - `EsmLoaderCore`: Resolve (ESM conditions) + Fetch — verbatim ESM source;
    JSON → `export default` + top-level-key named exports; CJS targets
    (files **and** builtins) → synthetic interop wrappers with static named
    exports via `LexCjsNamedExports`.
  - `LexJsonTopLevelKeys`, `BuildJsonEsmSource`, `BuildBuiltinEsmSource`,
    `ComputeImportMeta` (url/filename/dirname).
  - `EsmLoader` (JSC-guarded): JSC `ModuleLoader` vtable intentionally left
    to Track 2's bootstrap; delegates to `core()`.
- `tests/unit/test_esm_loader.cpp`: **65/65 pass**.

### Step 3.5 — module-matrix fixtures
- `tests/unit/module-matrix/`: circular-cjs (a↔b partial exports),
  circular-esm (live bindings), esm-imports-cjs (named + default interop),
  cjs-dynamic-import (import() from CJS), subpath-exports (conditions +
  patterns), node-prefix-override (builtin beats node_modules decoy).
- `tests/unit/test_module_matrix.cpp`: **30/30 pass**.

### Phase 4 — native bindings + Tier 2 stdlib
- `src/bindings/binding_{common,process,buffer,fs,os,timers}.cpp`
  (JSC-guarded; register via static registrars):
  - **common**: process-args/event-loop/exit-code globals, JSC helpers,
    ArrayBuffer pin/unpin (x32 async rule), Node-shaped system errors,
    tick plumbing.
  - **process**: argv/env/cwd/chdir/exit/std-streams/hrtime/memoryUsage.
  - **buffer**: full codec set + all read*/write*/compare/indexOf/swap
    primitives over the JSC backing store.
  - **fs**: sync family incl. `{bigint:true}` BigInt stats (int64 off_t →
    BigInt), async family via `FsRequest` state machine with ArrayBuffer
    pinning across uv ticks.
  - **os**, **timers** (uv_timer + engine-registered firer).
- Tier 2 lib: os, fs (full callback + sync + `fs.promises` surface),
  fs/promises, stream (+ promises), string_decoder, url.

## Integration interfaces for Track 2

### Headers
| Header | API |
|---|---|
| `src/loader/resolver.hpp` | `Resolver::{resolve, require_resolve, detect_format_for_url, get_package_json_config, clear_cache}`, error type `ResolverError` (`.code()`, `.url()`), format enum, path/URL helpers, `set_builtin_modules`. |
| `src/loader/cjs_loader.hpp` | `CjsLoaderCore` (pure C++), `LoadCjsSource`/`WrapCjsSource`/`LexCjsNamedExports`/`BuildCjsEsmWrapper`, `CjsLoader` (JSC). |
| `src/loader/esm_loader.hpp` | `EsmLoaderCore::{Resolve, Fetch, ResolveAndFetch}`, `EsmLoader` (JSC) + `ComputeImportMeta`. |
| `src/loader/builtin_registry.hpp` | `BuiltinRegistry::instance()`, `RegisterEmbeddedModule`, `LoadEmbeddedSources`, `Lookup/Has/IsPublic/PublicModuleIds`, `RegisterBuiltinBinding(name, provider)`. |
| `src/bindings/binding_common.hpp` | `SetProcessArgs`, `SetEventLoop`, `RequestedExitCode`, `DrainTicks`, `PinBuffer`/`UnpinBuffer`. |

### Engine bootstrap must (before running JS)
1. `BuiltinRegistry::instance().LoadEmbeddedSources()`.
2. `cork::bindings::SetProcessArgs({argv, execArgv, execPath})`.
3. `uv_loop_t* loop = uv_default_loop(); cork::bindings::SetEventLoop(loop);`
4. Register the async bridges:
   - timers: `SetTimerFirer(fn)` — runs the JS callback for a due timer id
     with the live ExecState (see `binding_timers.cpp`).
   - fs: `SetFsCompleter(fn)` — runs the finished FsRequest's JS callback
     (err, result) with the live ExecState (see `binding_fs.cpp`).
5. Install the CJS loader globals (`__corkRequire`, `__corkResolveFilename`,
   `__corkResolvePaths`, `__corkBuiltinIds`, `__corkIsBuiltin`,
   `__corkCompileWrapper`) on globalThis (contract documented in
   `lib/module.js`).
6. Create the `EsmLoader` and register its `CorkModuleLoader` (Track 2 owns
   the JSC vtable) on the VM; CJS interop wrappers call `__corkRequire`.
7. Each loop turn: `DrainTicks(exec)` (nextTick), run due timers via the
   firer, drain fs completions via the completer; exit code from
   `RequestedExitCode()` (default 0).

### Binding contracts (from lib/*.js)
| Binding | Methods (see files for signatures) |
|---|---|
| `process` | argv, argv0, execArgv, execPath, platform, arch, pid, ppid, getTitle/setTitle, versions, env/setEnv/deleteEnv, cwd/chdir, exit/abort, stdoutWrite/stderrWrite, *IsTTY, hrtime, memoryUsage, setTickCallback, uvVersion |
| `buffer` | allocateFast, byteLengthUTF8, fromUTF8, fromEncoded, write, toString, fillString, fillBuffer, copy, compare, compareRanges, indexOf*/lastIndexOf*, swap16/32/64, read*/write* (incl. Big*/Float/Double), maxStringLength |
| `fs` | constants, parseFlags, stat*/lstat*/fstat* (async+sync), readFile*/writeFile*/appendFile*, open/close/read/write (async+sync), unlink/rmdir/mkdir/readdir/readlink/realpath/rename/access/chmod/chown (sync+async), copyFile*, symlink* |
| `os` | tmpdir, hostname, release, type, machine, uptime, loadavg, totalmem, freemem, cpus, version, networkInterfaces, userInfo, get/setPriority, homeDir, getuid/getgid/geteuid/getegid, groups |
| `timers` | setTimeout/clearTimeout, setInterval/clearInterval, setImmediate/clearImmediate, ref/unref/refreshTimer, activeCount, queueMicrotask |

### x32 compliance
- No `long`/`unsigned long` anywhere (grep-verified).
- `Buffer.constants.MAX_LENGTH = 0x3FFFFFFF` (1 GiB).
- Async fs I/O pins the JSC `ArrayBuffer` via `Strong` in the request
  (`uv_req->data`); raw `uint8_t*` never crosses a tick.
- Stats off_t via `int64_t` → JS BigInt for `{bigint:true}`.

## Verification
```
g++ -std=c++20 -Isrc tests/unit/test_resolver.cpp src/loader/resolver.cpp -o /tmp/t1 && /tmp/t1   # 101/101
g++ -std=c++20 -Isrc tests/unit/test_cjs_loader.cpp src/loader/cjs_loader.cpp src/loader/resolver.cpp src/loader/builtin_registry.cpp src/loader/generated/stdlib_data.cpp -o /tmp/t2 && /tmp/t2   # 68/68
g++ -std=c++20 -Isrc tests/unit/test_esm_loader.cpp src/loader/esm_loader.cpp src/loader/cjs_loader.cpp src/loader/resolver.cpp src/loader/builtin_registry.cpp src/loader/generated/stdlib_data.cpp -o /tmp/t3 && /tmp/t3   # 65/65
g++ -std=c++20 -Isrc tests/unit/test_module_matrix.cpp src/loader/resolver.cpp src/loader/builtin_registry.cpp src/loader/cjs_loader.cpp src/loader/esm_loader.cpp src/loader/generated/stdlib_data.cpp -o /tmp/t4 && /tmp/t4   # 30/30
```

## Known follow-ups
- The JSC-facing code (`binding_*.cpp`, `CjsLoader`/`EsmLoader` JSC classes,
  `CorkModuleLoader`) is written against the local WebKit tree's C++ API;
  Track 2 must compile-verify once the engine lands (no JSC headers were
  available in this environment to build it).
- `fs.copyFileSync/symlink/symlinkSync` and `fs.watchFile/unwatchFile` are
  referenced by lib/fs.js but not yet bound natively (currently undefined at
  call time); wire them in `binding_fs.cpp` when touching fs next.
- `internalBinding('util')` is not used by lib/util.js (pure JS) — no util
  binding needed.