# Phase 5: Node.js v24 Compatibility, Ecosystem Smoke Suite & x32 Memory Profile

## 1. Upstream Node.js (`test/parallel`) Wave Results on x32
- **Wave 1 (`wave1-primitives` — Buffer, TextEncoder/TextDecoder, URL, EventEmitter):** `7 / 35` passing (`20.0%`, up from `4 / 35` baseline).
- **Wave 2 (`wave2-core-loop` — process, nextTick, timers, EventEmitter, util/assert):** `64 / 172` passing (`37.21%`, up from `12 / 172` baseline).
- **Wave 3 (`wave3-modules-fs` — CJS/ESM resolver, fs, path, stream):** `80 / 541` passing (`14.79%`).
- **Wave 4 (`wave4-net-crypto-wpt` — net, dns, http, https/tls, crypto, zlib, worker_threads, fetch/webstreams):** `152 / 1,070` passing (`14.21%`).
- **Key Compatibility Fixes Landed in Phase 5:**
  - Ported `lib/assert.js`, `lib/internal/assert/{assertion_error,calltracker,myers_diff}.js` (declaring private fields `#trackerMap` and `#trackers` for JSC), `lib/util.js`, `lib/internal/util/{comparisons,types}.js` (`isDeepStrictEqual` + full boxed-primitive/object predicate set), `lib/internal/errors.js`, `lib/test.js` (`node:test` runner), and `fs.mkdtemp`/`fs.mkdtempSync`/`fs.promises.mkdtemp`.
  - Fixed multi-thread `worker_threads` safety across `src/loader/cjs_loader.cpp` (`thread_local CjsLoader* g_active_loader`) and native binding handle registries (`binding_fs.cpp`, `binding_net.cpp`, `binding_crypto.cpp`, `binding_zlib.cpp`, `binding_tls.cpp`).

## 2. Real-World Ecosystem Smoke Suite (`tests/npm-smoke/run_smoke.js`)
- Verified x32 ABI invariants (`process.arch === 'x32'`, `process.versions.napi === '8'`), `assert.CallTracker`, and `util.isDeepStrictEqual`.
- Verified CJS package resolution (`package.json` + router module loading), Express-style HTTP middleware server + client roundtrips with `zlib` gzip compression and OpenSSL SHA-256 HMAC verification, `worker_threads` + `SharedArrayBuffer`/`Atomics`, and x32 N-API `.node` native addon execution (`ALL PHASE 5 NPM SMOKE TESTS PASSED`).

## 3. x32 Virtual Address & RSS Memory Profile (`scripts/profile-x32-memory.sh`)
| Stage | `t_s` | `VmSize` (kB / MiB) | `VmRSS` (kB / MiB) | VMAs (`regions`) | Arena `gaps` | Largest VMA (kB) | `largest%` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Bootstrap & stdlib init | `0.0s` | `81,420 kB` (`79.5 MiB`) | `20,788 kB` (`20.3 MiB`) | `76` | `3` | `32,332 kB` | `38.3%` |
| HTTP + gzip + OpenSSL HMAC | `0.1s` | `122,388 kB` (`119.5 MiB`) | `28,844 kB` (`28.2 MiB`) | `89` | `3` | `32,332 kB` | `25.7%` |
| Worker VM + N-API `.node` addon | `0.2s` | `208,604 kB` (`203.7 MiB`) | `33,056 kB` (`32.3 MiB`) | `130` | `3` | `32,332 kB` | `15.5%` |

Peak virtual address reservation across multi-VM worker + N-API threadpool execution is `203.7 MiB` (~5.0% of the 4 GiB x32 VA limit) with `32.3 MiB` physical RSS and only `3` arena gaps.
