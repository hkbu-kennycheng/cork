# Phase 1–3 Master Integration — Wave 1–2 Node.js Compatibility Baseline

Date: 2026-11-21 · Branch: `main` · Target: Linux x32 (`__x86_64__ && __ILP32__`)

## Scope

This integration pass landed the Wave 1/2 stdlib and bindings
(`child_process`, `net`, `worker_threads`, plus `fs`/`util`/`buffer`
updates), fixed the bootstrap regressions introduced by the `process`
binding rewrite, and established the committed Node.js test-suite
compatibility baseline for waves 1 and 2.

## Build

- `cork-x32-builder:latest` container, `make -C build-x32 -j8 cork` →
  `[100%] Built target cork`, clean.
- `python3 scripts/check-no-long.py src` → **0 `long` violations**.
- Stdlib re-bundled via `scripts/bundle_stdlib.py` (23 modules) — the
  bootstrap crash below was caused by a stale `stdlib_data.cpp` bundle.

## Regressions found and fixed

1. **`process.execPath` was a function (`The "path" argument must be of
   type string. Received function` at `lib/module.js:251`).**
   `src/bindings/binding_process.cpp` changed the native binding from
   data properties (`native.execPath`) to functions (`native.execPath()`),
   and `lib/process.js` was updated to call them — but the bundled
   `stdlib_data.cpp` was never regenerated, so the runtime kept loading
   the old `process.js`, which assigned the raw function.
   Fix: re-run `scripts/bundle_stdlib.py` after every `lib/` edit.

2. **Every process hung (~10 s) when stdout was redirected to a file.**
   Two independent causes, both in the binding/loop integration:

   - `StdWrite` wrote through a `uv_tty_t` initialised with
     `readable=1`. That registers fd 1/2 for `EPOLLIN`: an active, ref'd
     handle that never fires on stdout, so `uv_loop_alive()` stayed true
     and `uv_run(UV_RUN_ONCE)` blocked in `epoll_wait` for the life of
     the process. Fix: `process.stdout/stderr` now write **synchronously
     via `write(2)`** (matches Node's POSIX behavior for non-TTY stdio)
     and open no loop handle at all.
   - `DrainTicks` (`src/bindings/binding_common.cpp`) defaulted
     `progressed = true` when `process._tickInfo` is unreachable. During
     bootstrap `globalThis.process` is not assigned until
     `require('process')` returns, so the first nested drain pumped the
     full 10000-iteration loop; each `JSC::call` entry re-runs
     `DateCache::clearForTimeZoneChange` (~1 ms), costing ~10 s per run.
     Fix: `progressed` now defaults to `false` (the pump stops on the
     first pass that runs no callbacks).

3. **`setTimeout(fn, 0)` fired before top-level `setImmediate`.**
   `js_setTimeout` honoured the raw 0 ms delay, and `DrainTimers` ignored
   its `iter_start_ms` parameter, so a 0 ms timer was due in the
   registering iteration's timers phase — before the same iteration's
   check phase. Fixes: Node's 1 ms timeout floor
   (`if (ms < 1) ms = 1;` in `js_setTimeout`) and `DrainTimers` now
   enforces `deadline_ms <= iter_start_ms`, so a timer registered from
   top-level JS fires on the *next* iteration, matching Node's
   `setImmediate`-before-`setTimeout(fn,0)` order.

## Verification (all inside `cork-x32-builder:latest`)

- `build-x32/cork -e 'typeof process.execPath'` → `string` ✓
- Event-loop order suite: `./build-x32/cork tests/unit/test_event_loop_order.js`
  → **all 7 sub-cases pass** (checkpoint-interleaving, reentrant-nextTick,
  timer-vs-immediate, nextTick-before-immediate, fs-callback-order,
  before-exit-and-exit, exit-code).
- `test/common` preload smoke:
  `cork --require tests/node-compat/preload.js -e "require('…/test/common')"`
  → `COMMON_OK= function` ✓
- `scripts/check-no-long.py src` → 0 violations ✓
- Temp debug scratch files (`t*.js`, `tmp_dbg*.js`) removed from the repo root.

## Node.js compatibility baseline (upstream v24.22.3, suite `parallel`)

Commands (x32, preload, `--no-strict --update-baseline`):

```
python3 tests/node-compat/run.py --binary /cork/build-x32/cork \
  --preload /cork/tests/node-compat/preload.js --arch-mode x32 \
  --suite parallel --wave wave1-primitives  --no-strict --update-baseline
python3 tests/node-compat/run.py --binary /cork/build-x32/cork \
  --preload /cork/tests/node-compat/preload.js --arch-mode x32 \
  --suite parallel --wave wave2-core-loop   --no-strict --update-baseline
```

| Wave              | total | executed | pass | fail | timeout | skip | pass rate |
|-------------------|-------|----------|------|------|---------|------|-----------|
| wave1-primitives  |  44   |   35     |  4   |  30  |   1     |  9   | 11.43 %   |
| wave2-core-loop   | 190   |  172     | 66   | 101  |   5     |  18  | 38.37 %   |

Both waves' results are deterministic across repeat runs (Wave 2
reproduced 66 pass exactly). The merged baseline
(`tests/node-compat/baseline-parallel.txt`) holds all 234 wave1+wave2
tests: 70 PASS / 131 FAIL / 6 TIMEOUT / 27 SKIP. Wave-2 runs must be
followed by a baseline merge (`--update-baseline` rewrites the file with
only the current wave's tests).

Main known failure classes for the next phase:

- Wave 1: missing `node:test` module, `assert` deep-equal/stack-precision,
  `util.inspect` format fidelity, web-platform globals (DOMException,
  TextEncoder, webcrypto, webstreams).
- Wave 2: `node:util.types`, timer precision/`unref` semantics,
  `process` env/stdio edge cases, `EventTarget` fidelity, worker threads.
