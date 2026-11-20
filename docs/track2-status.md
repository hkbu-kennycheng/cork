# Track 2 — Phase 2 Status

Minimal Host Shell, libuv Event Loop & x32 ABI Guards.

## TL;DR

| Step | Status | Notes |
|------|--------|-------|
| 2.1 x32 ABI guards | ✅ Done | `src/abi/{x32_guards.hpp,safe_casts.hpp}`, `scripts/check-no-long.py`, `tests/abi/test_x32_abi.cpp` — builds & passes on both x86_64 LP64 and x32. |
| 2.2 libuv x32 build | ✅ Done | `deps/libuv.pin` (v1.48.0), `scripts/build-libuv-x32.sh` — `uv_run_tests_a` passes 435/435 on x32, plus `tests/abi/test_uv_on_x32.cpp` (large-file, stat boundary, signal, epoll, timer). |
| 2.3 Host shell + engine + loop | ✅ Done (host-only) | `CMakeLists.txt`, `src/main.cpp`, `src/loop/{event_loop,timers,microtask_checkpoint}.{hpp,cpp}`, `src/engine/{cork_vm,cork_global_object}.{hpp,cpp}` (gated on `CORK_ENABLE_JSC`). |
| 2.4 Validation gate | ✅ Done | `tests/unit/test_event_loop.cpp` (8 tests) + `tests/unit/test_event_loop_order.js` (7 tests, validated against Node v24.14). |

## Step 2.1 — Compile-time x32 ABI guards

`src/abi/x32_guards.hpp` asserts, under `#if defined(__x86_64__) && defined(__ILP32__)`:
- `sizeof(void*) == 4`, `sizeof(long) == 4`, `sizeof(size_t) == 4`, `sizeof(ptrdiff_t) == 4`
- `sizeof(off_t) == 8`, `sizeof(time_t) == 8`
- `sizeof(struct stat) == 144`, `offsetof(struct stat, st_size) == 48`
- `sizeof(struct timespec) == 16`, `offsetof(struct timespec, tv_nsec) == 8`

On LP64 x86_64 (the ASan/UBSan host target) only the pointer-width-independent facts are asserted so the same header builds on both ABIs.

`src/abi/safe_casts.hpp` provides bounded conversions:
- `toJSNumber(int64_t, double&)` — rejects values outside `±(2^53−1)` (`Number.MAX_SAFE_INTEGER`).
- `fromJSNumber(double, int64_t&)` — rejects NaN/Inf/fractional/unsafe.
- `toSize(int64_t, size_t&)` — rejects negatives and `> SIZE_MAX` (critical on x32 where `size_t` is 32-bit).
- `sizeToJSNumber(size_t, double&, needs_bigint&)` — reports when BigInt is required.

`scripts/check-no-long.py` is the codebase rule enforcer: bans `long` / `unsigned long` as type tokens across `src/` (comments and string/char literals stripped; inline `// no-long: allow` opt-out for the unavoidable `sizeof(long)` checks in the guards themselves).

`tests/abi/test_x32_abi.cpp` verifies:
- pointer/long/size_t/off_t/time_t widths,
- `struct stat` / `timespec` layouts,
- 5 GiB + 12345 byte sparse file written, seeked past 4 GiB, read back, stat'd — all on x32 (signed 32-bit `off_t` would fail),
- `time_t` past 2038 (`gmtime_r` on epoch 2208988800),
- `uv_fs`-independent VAS probe: two concurrent 2 GiB `MAP_NORESERVE` reservations fail on x32 (3 GiB VA ceiling) and succeed on LP64.

Results:
- Host (x86_64 LP64, gcc 14.3.0): **ALL ABI CHECKS PASSED**
- Host (ASan+UBSan): **ALL ABI CHECKS PASSED**
- x32 (Gentoo stage4 x32 container, gcc 16.2.1): **ALL ABI CHECKS PASSED** (`sizeof(void*)=4 size_t=4 off=8 long=4 struct stat=144`)

## Step 2.2 — Pinned libuv x32 build

`deps/libuv.pin` pins `v1.48.0` (sha256 `8c253adb0f800926a6cbd1c6576abae0bc8eb86a4f891049b72f9e5b7dc58f33`). The source tree is gitignored; `scripts/build-libuv-x32.sh` downloads, verifies, unpacks to `deps/libuv-1.48.0/`, and builds a static library.

Targets:
- `host` — native x86_64 LP64 build (optionally `CORK_SANITIZE=1` for ASan/UBSan).
- `x32` — `-mx32` build inside the x32 container; produces `build/deps/libuv-x32/libuv.a`.
- `x32-tests` — x32 build + run the upstream `uv_run_tests_a` suite.
- `all` — host + x32 + x32-tests.

### x32 `uv_run_tests_a` results

435 tests run, **435 pass, 0 fail** (TAP saved at `build/deps/libuv-x32/uv_run_tests.x32.tap`). Highlighted tests relevant to the Node turn model:
- `fs_file_pos_after_op_with_offset` — 64-bit offsets through libuv
- `fs_fstat`, `fs_stat_batch_multiple`, `fs_statfs` — stat struct layout
- `fs_write_alotof_bufs_with_offset` — large offset writes
- `poll_nested_epoll`, `poll_multiple_handles`, `poll_duplex` — epoll backend
- `signal_multiple_loops`, `signal_pending_on_close`, `we_get_signal`, `we_get_signals_mixed` — `uv_signal_t`
- `timer` family, `thread_*`, `process_title_*` — core handle lifecycle

The suite is run as an unprivileged user (`uvtest`) because libuv refuses to run as root; the build script handles this with `python3 -c 'os.setuid(...)'` since the x32 image has no `setpriv`/`adduser`.

### Cork-specific uv-on-x32 test

`tests/abi/test_uv_on_x32.cpp` (built by `scripts/run-uv-on-x32.sh`) verifies on x32:
- 5 GiB + 12345 byte sparse file via `uv_fs_ftruncate` / `uv_fs_read` / `uv_fs_write` at offset 4 GiB + 7,
- `uv_fs_stat` on a file with `mtime = INT32_MAX` (the largest value libuv's `uv_timespec_t.tv_sec` can carry on x32 — see `deps/libuv-1.48.0/include/uv.h:362`; timestamps past 2038 are an upstream libuv limitation, issue #3864),
- `uv_signal_t` delivering `SIGUSR1` exactly once,
- `uv_poll_t` on a pipe (epoll backend),
- 1 ms `uv_timer_t` firing.

Results: **ALL UV-ON-X32 CHECKS PASSED**.

## Step 2.3 — Host shell, engine & loop

### `CMakeLists.txt`

- `CORK_ABI` (`native` | `x32`) selects the target ABI. `x32` adds `-mx32` to compile and link options.
- `CORK_ENABLE_JSC` (default OFF) gates the engine layer so ABI/loop tests build and run before Track 1 finishes JSCOnly.
- `CORK_LIBUV_BUILD_DIR` points at a libuv static build (`build/deps/libuv-{host,x32}`); if unset, CMake falls back to a system libuv so the host tests can build in a bare environment.
- `CORK_JSC_BUILD_DIR` is required when `CORK_ENABLE_JSC=ON`.
- `CORK_ENABLE_ASAN` adds `-fsanitize=address,undefined` for host builds.

### `src/loop/`

- `event_loop.{hpp,cpp}` — owns the `uv_loop_t`, the `TimerWheel`, the `MicrotaskCheckpoint`, and a dedicated `uv_check_t` + 0 ms "kick" `uv_timer_t` pair backing `setImmediate`. `Run()` drives `uv_run(UV_RUN_ONCE)` and injects a checkpoint after each turn; `beforeExit` / `exit` / `exitCode` are modelled with the standard Node semantics (`beforeExit` may schedule more work; `exit` fires exactly once).
- `timers.{hpp,cpp}` — single `uv_timer_t` backing a min-heap of `TimerEntry` keyed by `(deadline, insertion_order)` so ties break FIFO like Node. `setTimeout`/`setInterval` clamp delays to `[0, 2^31−1]` (anything larger becomes 1 ms, matching Node). `clearTimeout`/`clearInterval` are O(1) via a hash map + tombstone.
- `microtask_checkpoint.{hpp,cpp}` — implements Node's A/B/C checkpoint:
  - **Step A**: drain `process.nextTick` queue completely (including re-entrant enqueues).
  - **Step B**: drain JSC Promise microtasks (`vm.drainMicrotasks()` via the installed hook) and the host-side FIFO.
  - **Step C**: loop back to A if microtasks enqueued new nextTicks.

  `DrainHostOnly()` is the same logic without the JSC hook, used by the host-only unit tests.

### `src/engine/` (gated on `CORK_ENABLE_JSC=ON`)

- `cork_vm.{hpp,cpp}` — owns a `JSC::VM*`, a `CorkGlobalObject*`, and the `EventLoop`. `Evaluate()` runs a JS source string and drains the checkpoint; `RunFile()` reads a file from disk; `InstallProcessObject()` installs `process.execPath` / `platform` / `arch` / `exitCode`.
- `cork_global_object.{hpp,cpp}` — subclasses `JSC::JSGlobalObject`; installs `process`, `console`, the nextTick queue, and a `promiseRejectionTracker` that emits `unhandledRejection` / `rejectionHandled` on `process`. `formatStackTrace()` produces V8-compatible `"    at fn (file:line:col)"` strings. `--expose-gc` support is stubbed for Track 4 to wire to `vm.heap.collectAllGarbage()`.

### `src/main.cpp`

CLI entrypoint supporting `<script>`, `-e`/`--eval`, `--expose-gc`, `--require`/`-r`, and `--`. `process.execPath` is resolved via `readlink("/proc/self/exe")`. When `CORK_ENABLE_JSC=0` the binary prints a banner and exits 0 so it can be smoke-tested before Track 1 lands.

## Step 2.4 — Validation gate

### C++ loop unit tests (`tests/unit/test_event_loop.cpp`)

8 tests, all passing on both x86_64 and x32:
1. `testCheckpointInterleaving` — nextTick / microtask A-B-C ordering.
2. `testReentrantNextTick` — re-entrant nextTick enqueues drain fully.
3. `testTimerOrder` — setTimeout 0 / 5 / 10 ms fire in deadline order.
4. `testPhaseOrder` — sync code, then nextTick + microtask, then timer + immediate.
5. `testImmediateReentrant` — two setImmediates run in FIFO order.
6. `testBeforeExitAndExit` — beforeExit fires, exit fires, exitCode = 42 is honoured.
7. `testBeforeExitSchedulesWork` — beforeExit schedules a timer; loop re-enters; beforeExit fires twice; exit fires once.
8. `testClearInterval` — clearInterval from within a timer stops future interval fires.

### JS event-loop order test (`tests/unit/test_event_loop_order.js`)

Validated against Node v24.14.0. Seven tests, each run in its own child process so the event log is isolated:
1. `checkpoint-interleaving` — `tick:1, micro:1, micro:2, tick:from-micro` (Node 24 drains microtasks to completion before re-checking nextTick).
2. `reentrant-nextTick` — `a, b, c` (nextTicks drain fully including re-entrant enqueues).
3. `timer-vs-immediate` — `immediate, timer:0` (check phase runs before a 0 ms timer whose deadline has not yet elapsed).
4. `nextTick-before-immediate` — `nextTick, microtask, immediate`.
5. `fs-callback-order` — `nextTick, immediate, fs:cb, timer:0, timer:1` (fs callback runs in the pending phase after the first poll, before the timers fire in the next uv iteration).
6. `before-exit-and-exit` — `beforeExit, exit:0`.
7. `exit-code` — `process.exitCode = 7` is honoured; child exits with code 7.

Driver re-execs each test with `spawnSync` so each has its own event log and exit-code; the `exit-code` test's status 7 is treated as a pass.

## Build & test commands

```sh
# Host (x86_64 LP64) with ASan/UBSan
cmake -S . -B build -DCORK_ABI=native \
  -DCORK_LIBUV_BUILD_DIR="$PWD/build/deps/libuv-host"
cmake --build build -j 12
ctest --test-dir build --output-on-failure

# libuv (host + x32 + x32 tests)
./scripts/build-libuv-x32.sh all

# Cork on x32 (inside the x32 container)
./scripts/build-cork-x32.sh all

# Cork's uv-on-x32 smoke test
./scripts/run-uv-on-x32.sh

# JS event-loop order test (needs Node or a cork with CORK_ENABLE_JSC=ON)
node tests/unit/test_event_loop_order.js
```

## Out of scope (deferred to later tracks)

- Wiring `CorkGlobalObject` to a real JSCOnly build (Track 1 dependency).
- `process.nextTick` / `setTimeout` / `setImmediate` JS bindings (Track 4).
- `promiseRejectionTracker` → `process.emit('unhandledRejection', ...)` (Track 4).
- `--expose-gc` → `vm.heap.collectAllGarbage()` (Track 4).
- V8-compatible stack trace formatting from real JSC error objects (Track 4).
- `src/loader/`, `lib/`, `src/bindings/`, `src/napi/`, `tests/node-compat/` (Tracks 3–6).