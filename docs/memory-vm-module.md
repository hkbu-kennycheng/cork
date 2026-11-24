# vm module (landed 2026-11-23, main 2392569 + f6ff8c5)

## Architecture
- `lib/vm.js` over `internalBinding('vm')` (`src/bindings/binding_vm.cpp`): JSC realms via `VmRealmGlobal` (plain JSGlobalObject subclass — NOT CorkGlobalObject, which carries Node-turn-model state). Registry `g_contexts` of `Strong<JSGlobalObject>` keyed by int32 id; sandbox→realm sync-in (`setGlobal`) before each run + sync-out (`getGlobals`, own enumerable string props — JSC built-ins are non-enumerable) after every run, success AND throw (Node contextify keeps sandbox live by reference: `vm.runInNewContext('x=1', sandbox)` must set `sandbox.x`).
- Results are `[ok, value, thrown]` triples; vm.js rethrows `value` by reference so cross-realm `e instanceof RangeError` works (the error object carries its realm prototype chain).
- `src/vendor/jsc-private/JavaScriptCore/JSCast.h` = local copy because installed PrivateHeaders are symlinks into deps checkout, unresolvable inside the x32 container. CMakeLists prepends this dir to `_jsc_incs`.
- `VM::exception()/clearException()` are PRIVATE in JSC — use `DECLARE_THROW_SCOPE` + `scope.tryClearException()` (no `clearException()` on ThrowScope in this WebKit rev).

## Verification (main f6ff8c5/878963a)
- ctest 9/9. vm battery: 20 PASS / 39 FAIL / 37 skip of 96 test-vm-*. Baseline flipped +20 (test: 878963a).
- 3 mandatory wave1 tests (test-assert, test-assert-partial-deep-equal, test-buffer-alloc) STILL FAIL — NOT vm-module gaps:
  - test-assert: Cork AssertionError lacks Node's diff/`addEllipsis` message format (`Expected values to be strictly equal:\n+ actual - expected\n\n+ X\n- Y`) and `assert/strict` module; ~12 subtests. Port Node's assertion_error.js + inspect diff when working on assert.
  - test-buffer-alloc: fails at line 14 — JSC allows `new Uint8Array(2^30)`; Node throws "Invalid typed array length". Engine-level, blocks before vm usage (line 1154).
  - test-assert-partial-deep-equal: 6/115 subtests left (Error-cause edge cases).
- Agent's parity work (landed as f6ff8c5): full port of Node v24 `comparisons.js` + cross-realm `types.js` (Symbol.toStringTag-based, never instanceof) + URL toStringTag.

## Environment gotchas (this session)
- Worktree /tmp/cork-w1-vm build-x32 CMakeCache was `CORK_ABI=native` (agent misconfigured; links x86-64 libuv against x32 → ld arch errors). Must be `-DCORK_ABI=x32` inside the container.
- `--rm` podman containers persist writes to bind mounts (verified), but make relink of the 98MB binary is flaky across container runs: `rm -f build-x32/cork && make cork` forces a real relink. Binary root-owned (container root writes).
- Container has NO `node` binary — use host node for --check.
- A parallel agent (60376651) squash-merged the vm commit to main itself (dc943fc) mid-session; check `git log --oneline -3` before merging.
- test-vm battery filter: skip `*module* *symbols* *util-lazy* *sigint* *timeout* *low-stack* *measure*` (ESM modules/symbols/sigint/timeout/measure-memory out of scope).
- test-vm-run-in-new-context needs `--expose-gc` (flags check; NODE_SKIP_FLAG_CHECK bypasses).
