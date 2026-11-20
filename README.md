# Cork

A Node.js-compatible JavaScriptCore (JSCOnly) runtime targeting the **Linux x32 ABI** (`x86_64` instruction set with 32-bit `ILP32` pointers).

## Architecture

- `docker/` — Reproducible x32 container build toolchain (`Dockerfile.x32`)
- `deps/` — Pinned dependencies (`webkit` JSCOnly + x32 patches, `libuv`, `llhttp`, `ada`, `simdutf`, `openssl`)
- `src/abi/` — Compile-time x32 ABI guards (`x32_guards.hpp`) & safe numeric casts
- `src/engine/` — JSC VM, `CorkGlobalObject`, microtask hooks, V8-compatible stack traces
- `src/loop/` — `libuv` <-> JSC event loop & Node.js turn model (`nextTick`, microtasks, timers, `setImmediate`)
- `src/loader/` — Unified Node.js module resolver, CommonJS `require()`, and JSC ESM loader hooks
- `src/bindings/` — Native C++20 bindings (`fs`, `net`, `buffer`, `crypto`, `process`, etc.)
- `src/napi/` — N-API compatibility layer (Phase 6)
- `lib/` — Embedded JS implementations of `node:*` modules
- `scripts/` — Automation scripts (`sync-node-tests.sh`, build helpers)
- `tests/` — x32 ABI tests, unit tests, and upstream `nodejs/node` compatibility runner

See `PLAN.md` for the full phased implementation plan and upstream Node.js compatibility testing strategy.
