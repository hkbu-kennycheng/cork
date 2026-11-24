# Cork — Phase 4 Status (Node-compat wave program)

Updated: 2026-11-24

## Goal

Make upstream Node.js v24.22.3 `test/parallel` tests pass under Cork (the
Node-compatible JavaScriptCore runtime, x32 ABI) via the node-compat harness
(`tests/node-compat/run.py`).

## Wave pass rates (baseline-parallel.txt, 4260 tracked tests)

Verified full-wave runs on HEAD binary, 2026-11-24 (jobs 8, --no-strict):

| Wave | Scope | PASS/total | Executed | Notes |
|------|-------|-----------|----------|-------|
| wave1-primitives | assert/buffer/error/util/json/... | 22/44 (50.0%) | 35 (9 skip) | assert+util+buffer fixes (62.86% executed); +4 XPASS; 0 regressions |
| wave2-core-loop | next-tick/timers/process/events | 114/190 (60.0%) | 172 (18 skip) | was 95; +25 process-API fixes (537e7a9); 0 regressions |
| wave3-modules-fs | module/require/fs/path/stream | 145/606 (23.9%) | 562 (44 skip) | +16 vs docs' 129 (url/querystring/wave-pattern fixes); 0 regressions |
| wave4-net-crypto-wpt | net/http/https/dns/crypto/tls/WPT | 724/1137 (63.7%) | 1070 (67 skip) | +565 vs docs' 159/473 (js_exit + http + net teardown + WPT scope growth); 0 regressions |
| wave5-napi | node-api/js-native-api | — | — | not started |

Wave pass rate on executed: wave1 62.9% (22/35), wave2 66.3% (114/172),
wave3 25.8% (145/562), wave4 67.7% (724/1070).

Baseline totals: 1283 PASS / 2281 FAIL / 132 TIMEOUT / 564 SKIP.
All waves verified 0 regressions vs baseline (2 stale PASS entries corrected
2026-11-24: test-assert.js needs assert/strict; test-net-child-process-connect-reset
needs process.send/IPC — both fail identically on the pre-Phase-4 binary, whose
silent uncaught-exception swallowing made them PASS).

## Fixes landed this session (main)

- `20f9064` fs: native binding completions + loop pending phase (Node order)
  + realpath.native — 31 baseline flips.
- `b44d05d` http: Node v24 HTTP stack port (JSHTTPParser, IncomingMessage,
  Agent) + tls capi int32 casts — 14 flips.
- `b84a7b8` stream: `stream/consumers` builtin + 5 latent JS fixes
  (comparisons.js uncurried primordials, text-encoding U+FFFD semantics,
  webstreams microtask re-pull removal, stream objectMode, ERR_INVALID_STATE).
- `7db0dd4` **process: `process.exit` terminates synchronously** (js_exit emits
  'exit' via `process.emit` then `std::exit` on the main thread; workers keep
  the RequestedExitCode/loop-exit path). Root cause of the 54-test
  "Cannot use common.mustCall*() in process exit handler" cluster: JS kept
  executing after process.exit, so later common.mustCall registrations threw at
  exit time. Unblocks https 68/69 PASS + crypto 144/144 PASS. 192 baseline
  flips.
- `3680835` wave3 baseline +18 (same root cause).
- **Uncommitted**: makeCallable for http/https Server/Agent (22-test "class
  constructor Server without `new`" bucket; 11 http-filter fixes, 0
  regressions) + net.js path-validation fix (`opts.path != null`, Node's
  `!!path` convention for `path: null` from Agent).
- **Util + types + Buffer ArrayBuffer/callable fixes** (verified in Lima
  `archlinux` Podman `docker.io/kennycheng/gentoo-stage4:x32-systemd`, `ctest`
  9/9, `wave1-primitives` 22/35 = 62.86%):
  - `lib/util.js`: wired `inspect`, `format`, `formatWithOptions`, and
    `stripVTControlCharacters` to `internal/util/inspect`.
  - `lib/internal/util/util-binding.js`: excluded `TypedArray` integer indices
    (`0..length-1`) in `getOwnNonIndexProperties`.
  - `lib/internal/util/types.js`: replaced `toString`-based boxed-primitive
    checks with `*.prototype.valueOf.call` internal-slot checks; exported
    `isExternal`.
  - `lib/buffer.js`: made `Buffer(...)` callable without `new`, added
    `isRealArrayBuffer` + `fromArrayBuffer` bounds/`NaN` validation, and added
    `Buffer.prototype.parent`.

## In flight / pending

- **URL + querystring port** (agent 166fd50f, DONE, integrated to main):
  - New: lib/querystring.js, lib/internal/querystring.js,
    lib/internal/constants.js, lib/punycode.js; rewritten lib/url.js (WHATWG +
    faithful legacy port, fileURLToPath/pathToFileURL/urlToHttpOptions,
    DEP0169/DEP0170). Bundle is now 65 modules.
  - lib/internal/errors.js: createErrorType binds `this` for message factories
    (Node's makeNodeErrorWithCode); ERR_INVALID_URL/ERR_INVALID_FILE_URL_PATH
    attach `err.input`; ERR_INVALID_URI → URIError.
  - lib/internal/process/warning.js: latent bug — `onWarning` used bare `path`
    (never required) → every process.emitWarning threw (blocks all deprecation
    warnings). Fixed with lazy require.
  - lib/http.js: validateObject(options) in Server constructor (Node parity).
  - Verified: wave1 0 regressions from the port (the 3 assert-test failures
    reproduce identically on the pre-port binary — stale baseline PASS entries
    for tests that require the unimplemented `assert/strict` module; they fail
    on 3680835 too).
  - wave3 wave patterns extended with `test-url*`/`test-querystring*` (the 22
    baseline entries were orphaned from wave membership). Results: url filter
    12/17 PASS (8 fixes; remaining fails are URLPattern-class tests and
    spawn-subprocess tests — out of scope), querystring 4/4 (4 fixes). 12
    baseline flips.
- **HTTP parity agent** (0cc1c6e2, DONE, /tmp/cork-http2): full Node v24
  _http_outgoing/_http_server/_http_client/_http_agent port + async_hooks +
  diagnostics_channel + internal/streams/state + internal/util + debuglog.
  **REJECTED** (2026-11-24): measured against current main, the port scores
  38 fixes vs 65 regressions on the wave4 http filter — net negative. Its
  wave4 http-filter "24 regressions" were artifacts (its binary predates
  main's http fixes). The /tmp/cork-http2 worktree is the reference copy if
  pieces are cherry-picked later; do not port wholesale.
- **Process API parity agent** (747846f5, DONE, integrated to main as 537e7a9):
  - Native (binding_process.cpp): credentials setters setuid/setgid/seteuid/
    setegid/setgroups/initgroups with Node's status-code protocol (0 ok,
    1/2 unknown credential via getpwnam/getgrnam, -errno syscall failure);
    js_execve (fixed: execve(path, ...) — agent's code executed args[0]);
    getActiveRequests. binding_common: active-resource registry as
    insertion-ordered vector (deepStrictEqual order) with JS-callable
    register/unregister.
  - JS: new lib/internal/process/per_thread.js (89th module) — signals table,
    kill (pid int32 check, `sig ||= 'SIGTERM'`, ERR_UNKNOWN_SIGNAL,
    ErrnoException with code/errno/syscall), cpuUsage/threadCpuUsage
    (RangeError validation), execve (validation + ENOENT stderr protocol),
    credential wrappers, emitExperimentalWarning. process.js wires all of it
    + availableMemory/constrainedMemory/getActiveResourcesInfo/
    _getActiveRequests/_getActiveHandles. timers.js registers Timeout/
    Immediate resources (unregistered before the one-shot callback runs);
    net.js registerHandle at 4 sites; fs.js registers FSReqCallback.
  - errors.js: ERR_UNKNOWN_SIGNAL/ERR_FEATURE_UNAVAILABLE_ON_PLATFORM/
    ERR_WORKER_UNSUPPORTED_OPERATION + ERR_INVALID_ARG_VALUE.RangeError.
  - Wave2: 114/190 PASS (+25 fixed, 0 true regressions). 5 PASS->FAIL
    baseline corrections (process.binding, child.send IPC, exitCode delete
    message, fetch-throw mustCall, uncaught-exception-monitor hang) all fail
    identically on the pre-port binary = stale baseline entries, not
    regressions.
  - test-timers-user-call regression fixed in integration: runGuarded uses
    Reflect.apply so user-patched .call/.apply on callbacks don't throw.
- Full-wave verification (waves 1-4, 2026-11-24, HEAD binary): 0 regressions
  across all waves. Wave4 jumped 159→724 PASS (scope grew to 1137 tests as
  WPT/dns/https entries entered the wave; js_exit + http + net teardown +
  process-API fixes lifted the pass count). Wave3 129→145. 2 more stale
  baseline PASS->FAIL corrections (test-assert.js,
  test-net-child-process-connect-reset.js — the latter is the IPC/process.send
  gap: the child calls process.send, unimplemented; the old binary silently
  swallowed the uncaught exception → stale PASS).

## Key facts for future sessions

- js_exit is main-thread-gated: `IsMainThread()` (binding_common) set false by
  WorkerEntry; workers signal via RequestedExitCode/RequestLoopExit. A worker
  calling process.exit must NOT std::exit the process.
- `--filter` is a substring match over wave patterns; a test not matched by any
  wave pattern is never executed (the 22 test-url/querystring baseline entries
  were invisible this way — now added to wave3).
- Stale baseline entries: test-assert.js, test-assert-fail-deprecation.js,
  test-assert-if-error.js are marked PASS in baseline-parallel.txt but fail on
  every recent binary (need `assert/strict` module + Node assert message
  parity). They are NOT regressions from the url port (verified on /tmp/cork-baseline).
- The URL agent's errors.js dropped `ERR_INVALID_URL`/`ERR_INVALID_FILE_URL_HOST`
  from `codes` (lib/internal/fetch.js needs both) — preserved in main's port.
- Worktree cleanup (2026-11-24, DONE): /tmp/cork-assert, /tmp/cork-process,
  /tmp/cork-url removed; branches agent/assert-parity, agent/process-apis,
  agent/url-modules deleted (all content verified integrated into main).
  /tmp/cork-http2 KEPT as the rejected-HTTP-port cherry-pick reference.
- /tmp/cork-baseline: saved pre-Phase-4 binary for regression adjudication.
  Its uncaught-exception handling silently swallowed throws (exit 0) — tests
  that throw uncaught pass on it; current binary exits 1 on uncaught, so
  such baseline PASS entries are stale. Use it for adjudication, not parity.

## Build/test commands (x32 container-only)

- Build: `podman run --rm -v $(pwd):/cork:Z localhost/cork-x32-builder:latest bash -c 'cd /cork && make -C build-x32 -j8 cork'`
- ctest: `... ctest --test-dir build-x32` (9/9 required)
- check-no-long: `python3 scripts/check-no-long.py` (exit 0 required)
- Rebundle stdlib after any lib/*.js edit:
  `python3 scripts/bundle_stdlib.py --lib-dir lib --out-header src/loader/generated/stdlib_data.hpp --out-source src/loader/generated/stdlib_data.cpp`
- Wave run: `... python3 tests/node-compat/run.py --suite parallel --wave <wave> [--filter SUBSTR] --binary /cork/build-x32/cork --preload /cork/tests/node-compat/preload.js --arch-mode x32 --jobs 8 --no-strict`
