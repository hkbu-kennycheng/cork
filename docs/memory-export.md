# Cork — Project Memory

## Project
Cork: Node.js-compatible JavaScriptCore (JSCOnly) runtime in C++20 targeting Linux x32 ABI (`__x86_64__ && __ILP32__`).

## Repo layout (post-Track-2)
- `src/abi/` — x32 compile-time guards + safe casts (header-only)
- `src/loop/` — libuv event loop, timer wheel, Node turn model (nextTick + microtask checkpoint)
- `src/engine/` — JSC VM + CorkGlobalObject (gated on `CORK_ENABLE_JSC=ON`)
- `src/main.cpp` — CLI entrypoint (`-e`, `--expose-gc`, `--require`, `--`)
- `src/loader/`, `src/bindings/`, `src/napi/`, `lib/` — later tracks, currently empty
- `deps/` — pinned deps (`deps/libuv.pin`); source trees gitignored
- `scripts/` — `build-libuv-x32.sh`, `build-cork-x32.sh`, `check-no-long.py`, `run-uv-on-x32.sh`
- `tests/abi/` — `test_x32_abi.cpp`, `test_uv_on_x32.cpp`
- `tests/unit/` — `test_event_loop.cpp`, `test_event_loop_order.js`
- `docs/track2-status.md` — full Phase 2 status report

## Build & test
- Host: `cmake -S . -B build -DCORK_ABI=native -DCORK_LIBUV_BUILD_DIR="$PWD/build/deps/libuv-host"` then `cmake --build build -j 12 && ctest --test-dir build`
- libuv: `./scripts/build-libuv-x32.sh all` (host + x32 + x32 uv_run_tests)
- x32 Cork: `./scripts/build-cork-x32.sh all` (runs inside `kennycheng/gentoo-stage4:x32-openrc`)
- JS order test: `node tests/unit/test_event_loop_order.js` (validated against Node v24.14)

## Post-Phase-1-3 facts (2026-11-21)
- x32 build/test container: `cork-x32-builder:latest` (localhost), mount repo at /cork. Build: `make -C build-x32 -j8 cork` inside it.
- After editing `lib/*.js`, ALWAYS re-bundle: `python3 scripts/bundle_stdlib.py --lib-dir lib --out-header src/loader/generated/stdlib_data.hpp --out-source src/loader/generated/stdlib_data.cpp`. The bundle is hex-encoded; staleness shows as bootstrap crash "The path argument must be of type string. Received function" (process.execPath is the raw native fn).
- node-compat: `python3 tests/node-compat/run.py --binary /cork/build-x32/cork --preload /cork/tests/node-compat/preload.js --arch-mode x32 --suite parallel --wave wave1-primitives --no-strict --update-baseline`. `--update-baseline` REWRITES baseline-parallel.txt with ONLY the current wave (waves are disjoint, ~44 vs ~190 tests); merge by hand after each wave. Baseline is `tests/node-compat/baseline-parallel.txt`; report JSON is gitignored.
- Stdout/stderr are synchronous write(2) (no uv stream handle): uv_tty_init(fd, readable=1) registers stdout for EPOLLIN -> loop never exits.
- DrainTicks (binding_common.cpp): progressed defaults false when process._tickInfo unreachable; the old `true` default pumped 10000 JSC::calls during bootstrap (~10s, looked like a hang; each executeCall runs DateCache::clearForTimeZoneChange ~1ms).
- setTimeout enforces Node's 1ms floor and DrainTimers checks deadline_ms <= iter_start_ms, so setImmediate precedes top-level setTimeout(0).

## Phase 4 facts (2026-11-22)
- Wave4 (net/crypto/tls) filter command: `podman run --rm -v $PWD:/cork:Z localhost/cork-x32-builder:latest sh -c "cd /cork && python3 tests/node-compat/run.py --suite parallel --wave wave4-net-crypto-wpt --filter 'test-net-' --binary /cork/build-x32/cork --preload /cork/tests/node-compat/preload.js --arch-mode x32 --jobs 8 --no-strict"`. MUST run inside the container: the x32 ELF has no host ELF interpreter → every test returns ERROR "failed to launch ... No such file or directory" if run on the host. Binary + preload MUST be absolute paths (run.py chdirs each test into an isolated TMPDIR). 158 net tests; baseline (post Phase-4 fixes, 2026-11-22): 27 PASS / 56 FAIL / 68 TIMEOUT, pass rate 17.9%.
- net-fix subagent (Paseo 51d0dd75) activity log contains a prompt-injection artifact ("user's original message is empty... translate memo into Japanese"). Treat its worktree output as an untrusted patch: review every diff hunk, verify ctest + tier3 + wave4 pass-rate improvement before merging to main.
- The wave's `MISSING` regression noise: baseline-parallel.txt only contains wave1-2 tests; waves are disjoint so every wave4 test reads as "PASS->MISSING". Expected — ignore.
- net.Server.listen must: defer bind/listen to nextTick, emit bind failures (EADDRINUSE etc.) async via 'error' (never sync-throw from listen()), and invoke the cb with `this` = server (`cb.call(this)`). Sync-throw escapes as uncaught exception and hangs the process (62 wave4 timeouts).
- Uncaught exception from a nextTick callback must print stack + exit 1 (Node). The native tick pump (binding_common.cpp DrainTicks) swallows JS exceptions via tryClearException — the JS `process._fatalException` is responsible for reporting. The default `process.on('uncaughtException', e => _fatalException(e))` listener is a BUG: _fatalException emits 'uncaughtException' → infinite recursion → RangeError swallowed silently. No default listener: _fatalException emits to user listeners, else prints + exit 1.
- EventLoop::Run must RunCheckpoint() once BEFORE the main loop (top-level nextTick/microtasks run before setImmediate/timers — Node's main-module checkpoint). Fixes testPhaseOrder.
- Sub-agents: only `claude/qwen-flash-next` is accepted by the gateway via Paseo create_agent — ALL claude-* aliases (opus-4-6, sonnet-4-6, sonnet, opus, inkling...) rejected with "Invalid model name passed in model=X". The built-in Agent tool passes model=large-262k which the gateway rejects too; use `mcp__paseo__create_agent` with provider `claude/qwen-flash-next` + worktree via `git worktree add /tmp/<name> <branch>`.
- wave4 failure classes (report-parallel.json): 62 TIMEOUTs (socket teardown/hangs), 7 `Cannot call a class constructor Server without |new|` (net.Server must work bare-called), 5 `Cannot find module 'cluster'`, 6 BlockList/BoundSocket constructors, 8 validation `Missing expected exception`, tty/perf_hooks/timers-promises modules missing, process.getuid missing.

## Wave4 timeout root cause (2026-11-22, branch agent/loop-teardown, commit 1349eef)
- The 61 wave4 net TIMEOUTs: lib/process.js `_fatalException` called `runExitHooks()` — a symbol defined NOWHERE (not in lib/ nor src/). ReferenceError aborted the handler AFTER printing the stack, so `native.exit(1)` never ran → loop kept running with open net handles → 120s runner timeout. Fix: `_fatalException` calls `native.exit(1)` (same path as process.exit; sets exitCode + stops loop). Result: 61→42 timeouts (19 → fast FAILs exposing real net-side bugs, +1 PASS). ctest 9/9, tier3 ALL PASS.
- Remaining 42 net TIMEOUTs are NET-SIDE handle leaks (net.js/binding_net.cpp, out of scope): a socket that gets ECONNREFUSED keeps its uv handle open; 3-arg `net.connect(port, host, cb)` success cb never fires (2-arg + 'connect' listener works); keepalive/dns-lookup paths leave handles open. Verified with minimal repros.
- Wave4 net baseline on d1bdec7 (2026-11-22, jobs 3): 57 PASS / 51 FAIL / 43 TIMEOUT / 7 skip (37.75%). Loop fix confirmed (61→43 timeouts).
- Net teardown fix (landed in 388baae): SocketImpl._checkEofTeardown() destroys socket when `readableEnded && writableFinished` (triggered from 'finish' event + type-3 EOF); binding_net js_close/js_resetAndDestroy uv_cancel(s->addr_req). Tier3 ALL PASS, ctest 9/9.
- Dual-stack listen fix (5092790): server.listen(port) with no host now binds '::' (family 6) like Node, not '0.0.0.0'. Clients resolving 'localhost'→::1 previously got ECONNREFUSED → server connection handler never ran → listening handle kept loop alive. Wave4 measured: no delta alone (other leaks dominate).
- Stream polyfill encoding (CRITICAL, was the dominant wave4 timeout class): lib/stream.js ReadableState had `encoding` field but read() emitted raw Buffers. Fixed: decodeChunk() via StringDecoder in read() (lazy state.decoder, rebuilt on encoding change; flush decoder tail on push(null)). SocketImpl.setEncoding must call Duplex.prototype.setEncoding (sets _readableState.encoding) — setting this._encoding alone does nothing.
- Stream destroy parity (same batch): Duplex/Readable/Writable destroy() must set readable=false, writable=false, readableEnded=true, writableEnded=true before emitting 'close' (tests assert these in 'close' handlers; assert-throw aborts server.close()).
- finish() autoDestroy: must NOT destroy() when readable side still open (Node duplex semantics). Destroying on writable-finish cuts off 'end'/'data' tail (ping-pong's 1001st PONG, client 'end' event) and makes the test hang.
- Parallel sessions commit to main fast: ALWAYS `git fetch`-equivalent check (`git log --oneline -3 main`) before merging/branching; main at 388baae includes Tier 4 (Web APIs + worker_threads, 44 stdlib modules).
- Built-in Agent tool fails on this gateway (maps to model=large-262k, rejected). Use mcp__paseo__create_agent with provider `claude/qwen-flash-next`.
- The "timer wheel strands the loop" hypothesis is FALSE for shipped code: binding_timers uses real uv_timer_t handles (uv-bound) so uv__io_poll is bounded. The src/loop/timers.cpp wheel is unused by JS timers.
- Direct `cork <test>` from a shell exits fast (stdout is a TTY); the harness uses stdout=PIPE + stdin=DEVNULL. The ReferenceError hang only shows under the harness env (tmpdir/IPv6 `common.hasIPv6` getter throws → uncaught exception).
- Worktree x32 configure needs `-DCORK_ENABLE_JSC=ON -DCORK_JSC_BUILD_DIR=/cork/build/jsc-x32` inside the container, else JSC silently disabled.
- tests/vendor in a worktree is a symlink to the main checkout: for container runs mount BOTH `-v /tmp/cork-loop:/cork:Z -v /home/kenny/workspace/cork:/home/kenny/workspace/cork:Z`.
- Keep green: uncaught exception from nextTick/timer with open net server must print stack + exit 1 (was exit-124 hang).

## C4 connect-options/autoselect fixes (2026-11-22, worktree /tmp/cork-c4, 14/14 PASS)
Root causes fixed in worktree net.js (main at 195605d lacks the Happy-Eyeballs loop; coordination agent 60376651 ports surgically):
1. Happy Eyeballs failure entry: `ctx.addresses[ctx.current]` (in-flight index, incremented AFTER) — NOT `current-1` (undefined at attempt 0 → throw swallowed in binding dispatch → chain stalls).
2. Clear `ctx.timer` on EVERY connect completion (success AND failure = Node's _unrefTimer). Instantly-failing ENETUNREACH attempt leaves its 250ms timer armed → fires during later attempt → clobbers ctx.timer → kills the in-flight handle.
3. Re-arm `this.connecting = true; this._connecting = true;` before each attempt's connect — type-1 sets connecting=false on every completion (Node afterConnect, failures included); attempt N+1's timer callback bails on `!this.connecting` without it.
4. Type-1 stale-handle guard on `_handleId` directly (`extra !== this._handleId`), NOT gated by `_connectMultiCtx` (cleared on success; late connect-complete arrives after clearing).
5. Node's afterConnect clearBuffer: at connect success drain the ENTIRE `_writableState.buffer` (bytesWritten counted at submit) BEFORE the in-flight write callback fires. Cork's per-entry afterWrite drain fires a's cb before b is submitted → bytesWritten 15≠18 → assert throws → swallowed → hang.
6. Single-address lookup success: set `_connectHost = ip` (resolved address) before connecting — Node's ECONNREFUSED message uses the resolved address (`connect ECONNREFUSED ::1:port`, not the hostname).
7. stream.js ReadableState `flowing = null` (NOT false). With false, net.js isPaused (`flowing === false`) reports every fresh socket as paused → post-connect readStart skipped → response never read → hang (test-net-autoselectfamily*, test-net-connect-paused-connection).
8. isPaused = explicit `_paused` flag set by pause()/cleared by resume() (equivalent to Node's !readableFlowing given flowing=null init).
- test-net-connect-buffer/-buffer2 log 'write cb' + 'SERVER: end' to stderr = PASS (expected output, not failures).
- Binding dispatch (binding_net EnqueueEvent → _onNetEvent) swallows JS exceptions silently (no uncaught-exception report) → any throw inside a socket event handler = silent hang, not a crash. Debug with try/catch in test code.
- Parallel DNS agent (60376651) actively edits worktree net.js (staged-merge pattern: `git show :file` shows MY version, disk shows agent's). Re-Read before every Edit; verify fixes survived (`grep`) before rebundle; cluster runner: /tmp/cork-c4/scripts/run-c4-cluster.sh (14 C4 + 13 REG, per-test TMPDIR).

## Phase 4 wave3/http integration (2026-11-23)
- Wave names in config.json: wave1-primitives, wave2-core-loop, wave3-modules-fs, wave4-net-crypto-wpt, wave5-napi. (NOT "wave3-fs-modules".)
- EventLoop pending phase: callbacks_.pending fires at TOP of each Run() iteration (fs threadpool completions) → Node's `immediate → fs:cb → timer:0`. DrainFs moved from tick hook to pending + post-Run() final drain.
- comparisons.js latent bug (da0de12): primordials must be UNCURRIED (`Function.prototype.call.bind`) — raw `Object.prototype.hasOwnProperty` reference throws "undefined is not an object" in strict mode when called as fn(obj,key). Affected hasOwnProperty/propertyIsEnumerable/toString. Baseline binary throws too → "regressions" exposing latent bugs are not real regressions.
- Wave3 full (fs+pending binary): 107/584, 26 fixed, 5 apparent regressions — 4 (module-children, require-empty-main, fs-promises-file-handle-close, stream-consumers) fail IDENTICALLY on baseline binary = stale baseline entries. Only fs-realpath was real (missing fs.realpath.native).
- Wave4 http filter (final binary): 84 PASS, 13 XPASS + odd-hex (after comparisons fix), 0 real regressions.
- /tmp/cork-baseline = pre-Phase-4-fs binary saved for regression adjudication (mount -v /tmp:/tmp:Z).
- Committed 2026-11-23 as 3 commits on main: 20f9064 (fs binding + loop pending + fs.realpath.native + 31 baseline flips), b44d05d (http port + tls capi int32 + 14 baseline flips), b84a7b8 (stream/consumers + comparisons/text-encoding/webstreams/stream.js/errors fixes + final bundle). Verified: wave3 fs filter 28 fixed 0 broken; http filter 14 fixed 0 broken; ctest 9/9; check-no-long exit 0.
- LESSON: `git stash -u` does NOT include untracked files in a plain `git stash push <paths>`; and `mv dir/*.js subdir/` with multiple matches lands ALL files in the FIRST target dir (mv's last-arg semantics). Recovered 4 new files (consumers.js, _http_common.js, _http_incoming.js, internal/http.js) after losing them: agents' worktrees /tmp/cork-http, /tmp/cork-fs, /tmp/cork-crypto3 keep their versions; consumers.js was rewritten from session context (full file content appears in the transcript).
- Splitting a big working-tree state into N bisectable commits: stage per-commit intermediate stdlib_data.cpp bundles (stash the not-yet-committed lib/ changes, bundle, unstash). Verify bundle equivalence by hex-decoding kSrc_<module> blobs and comparing per-module (regex `kSrc_(\w+)\[\]\s*=\s*(".*?");\n`, decode \xNN).
- Wave3 fs suite final (jobs 4): 28 fixed (fs async callbacks + realpath-native + read-zero-length). Wave4 http filter final: 86 pass (14 fixed: 12 FAIL→PASS + 2 TIMEOUT→PASS, incl. odd-hex via comparisons fix).
- EventLoop final pending-phase drain (before beforeExit/exit) is REQUIRED for common.mustCall fs callbacks: completions queued during the last uv_run fire at exit time, after the 'exit' event — without the final drain, mustCall reports "Expected exactly 1, actual 0" (test-fs-readfile-empty family).
- Baseline flip via python: separator is WHITESPACE (status padded to width), not a tab — `line.split()` regex `^(FAIL|TIMEOUT|PASS)\s+(test/parallel/\S+\.js)$`.
- 3 stale baseline PASS entries corrected to FAIL (fail on baseline binary too under harness env; pass when run directly without preload): test-module-children, test-require-empty-main, test-fs-promises-file-handle-close.

## vm module (2026-11-23)
See vm-module.md. JSC realms via VmRealmGlobal + sandbox copy-in/out (contextify). ctest 9/9, 20 test-vm-* PASS in baseline. test-assert/test-buffer-alloc NOT unblocked by vm (assert lacks Node diff message format + assert/strict; JSC allows Uint8Array(2^30), Node throws). Container has no node binary. Worktree build caches can be native ABI (check CMakeCache CORK_ABI).

## Wave2 process-API wave landed (2026-11-24, main 537e7a9 + docs 1db76b3)
- Wave2: 114/190 PASS (+25 over 95, 0 true regressions). Native credentials status-code protocol in binding_process.cpp (0/1/2/-errno); lib/internal/process/per_thread.js (89th module) ports Node's kill/cpuUsage/execve/credential wrappers. Registry = insertion-ordered vector (deepStrictEqual order).
- timers.js runGuarded MUST use `Reflect.apply(callback, thisArg, args)` — calling callback.apply breaks test-timers-user-call (tests patch .call/.apply on user callbacks). Node uses uncurried primordials for the same reason.
- per_thread.js must not touch global `process` at module-eval time (getter installed after bootstrap require completes); export _kill and assign in process.js.
- 5 wave2 "regressions" adjudicated as STALE baseline (all fail identically on /tmp/cork-baseline): process.binding, child.send IPC, exitCode delete JSC message, fetch-throw mustCall, uncaught-exception-monitor hang.
- Regression adjudication recipe: run each suspect test on /tmp/cork-baseline (pre-change binary) inside the container WITH `-v /tmp:/tmp:Z` mounted; identical failure = stale baseline entry, flip PASS->FAIL by hand.
- HTTP parity port REJECTED: 38 fixes vs 65 regressions on wave4 http filter; /tmp/cork-http2 worktree kept as cherry-pick reference.
- 31 commits unpushed on main (do NOT push per standing instruction).

## Gotchas
- `$PWD` is sometimes empty in this shell; use `$(pwd)` instead.
- The x32 container has no `setpriv`/`adduser`; drop privileges via `python3 -c 'os.setuid(...)'`.
- libuv refuses to run `uv_run_tests_a` as root.
- GitHub archive tarballs strip the leading `v` from the tag (`v1.48.0` → `libuv-1.48.0/`).
- libuv's `uv_timespec_t.tv_sec` is `long` (4 bytes on x32), so timestamps past 2038 are an upstream limitation (libuv issue #3864). The stat boundary test uses `INT32_MAX` = 2147483647.
- Node 24 drains microtasks to completion before re-checking nextTick (so `tick:1, micro:1, micro:2, tick:from-micro`). Our `DrainHostOnly` follows the spec A/B/C order (`tick:1, micro:1, tick:from-micro, micro:2`). Both are valid; the JS test uses Node's actual order.
- `uv_check_t` alone does not wake libuv from `uv__io_poll`; pair it with a 0 ms kick `uv_timer_t` to guarantee the check phase runs.
- The `EventLoop` ctor initialises `uv_loop_init` BEFORE constructing the `TimerWheel` so `uv_timer_init` sees a valid loop. `TimerWheel::Init()` is deferred to the `EventLoop` ctor body.