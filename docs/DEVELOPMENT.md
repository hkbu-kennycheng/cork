# Cork Development & Build Guide

This guide covers building Cork locally on `x86_64`, cross-building and testing for **Linux x32**, running CTest and the upstream Node.js compatibility suite, and working with CI.

## Prerequisites (`x86_64` Host)

Install the build toolchain and native libraries (Debian/Ubuntu):

```bash
sudo apt-get update && sudo apt-get install -y \
  cmake ninja-build g++ pkg-config python3 perl ruby bison flex gperf \
  libicu-dev libssl-dev zlib1g-dev libbrotli-dev libzstd-dev
```

## Building on `x86_64`

1. **Build pinned `libuv`** into `build/deps/libuv-host`:
   ```bash
   ./scripts/build-libuv-x32.sh host
   ```
2. **Build static `JSCOnly`** for native `x86_64` (choose JIT or CLoop):
   ```bash
   # Full JIT (LLInt + Baseline + DFG + FTL) -> build/jsc-host-jit
   ./scripts/build-jsc-host.sh --jit

   # Or faster Baseline-only JIT -> build/jsc-host-jit-baseline
   ./scripts/build-jsc-host.sh --baseline-only

   # Or portable CLoop (mirrors x32 / required for ASan) -> build/jsc-host-cloop
   ./scripts/build-jsc-host.sh --cloop
   ```
3. **Bundle the embedded JS standard library** (required after any edit under `lib/`):
   ```bash
   python3 scripts/bundle_stdlib.py
   ```
4. **Configure and build `build-jsc`**:
   ```bash
   cmake -S . -B build-jsc -G Ninja \
     -DCORK_ABI=native \
     -DCORK_ENABLE_JSC=ON \
     -DCORK_LIBUV_BUILD_DIR="$PWD/build/deps/libuv-host" \
     -DCORK_JSC_BUILD_DIR="$PWD/build/jsc-host-vm"
   cmake --build build-jsc -j1
   ```

## Running Unit & ABI Tests

```bash
# CTest (resolver, cjs_loader, esm_loader, module_matrix, abi_x32, event_loop, check_no_long, event_loop_order_js)
ctest --test-dir build-jsc --timeout 15 --output-on-failure

# Standalone zero-long ABI lint
python3 scripts/check-no-long.py src
```

## Running the Upstream Node.js Compatibility Suite

1. **Sync pinned Node.js tests** (`v24.22.3`, recorded in `tests/node-compat/UPSTREAM_VERSION`):
   ```bash
   ./scripts/sync-node-tests.sh
   ```
2. **Run a wave** (e.g., Wave 3 `parallel`):
   ```bash
   python3 tests/node-compat/run.py \
     --arch-mode x86_64 \
     --binary "$PWD/build-jsc/cork" \
     --no-strict --jobs 2 \
     --suite parallel \
     --wave wave3-modules-fs \
     --report-dir reports/x86_64/w3p
   ```
3. **Run a single upstream test**:
   ```bash
   ./build-jsc/cork "$PWD/tests/vendor/node/test/parallel/test-stream-pipeline.js"
   ```

Available waves in `tests/node-compat/config.json`:
- `wave1-primitives` (`parallel`)
- `wave2-core-loop` (`parallel`, `sequential`)
- `wave3-modules-fs` (`parallel`, `es-module`, `sequential`)
- `wave4-net-crypto-wpt` (`parallel`, `wpt`)
- `wave5-napi` (`node-api`, `js-native-api`)

## Building & Testing for Linux x32

Cork uses a pinned Gentoo x32 container (`docker/Dockerfile.x32` / `docker.io/kennycheng/gentoo-stage4:x32-systemd`) with `-mx32` (`cmake/toolchain-x32.cmake`):

```bash
# Build x32 libuv & run libuv tests
./scripts/build-libuv-x32.sh all

# Build x32 Cork inside the x32 container
./scripts/build-cork-x32.sh all

# Build and run the x32 N-API addon test
./scripts/build-napi-tests-x32.sh

# Profile x32 virtual address space and RSS usage
./scripts/profile-x32-memory.sh
```

## Continuous Integration (`.github/workflows/ci.yml`)

Every push and pull request runs three jobs:
1. **`Runner self-tests`** — Validates `tests/node-compat/run.py` against upstream Node test fixtures.
2. **`Build A · x86_64 + ASan/UBSan`** — Builds Cork with AddressSanitizer + UndefinedBehaviorSanitizer, runs CTest (8/8), and runs Waves 1–4 + `os` compatibility suites.
3. **`Build B · linux-x32 (podman)`** — Runs `check-no-long.py`, builds Cork for Linux x32 inside Podman, and runs Waves 1–4 + `os` compatibility suites on x32.

## Development Rules

- Always run `python3 scripts/bundle_stdlib.py` after editing any file in `lib/` before rebuilding.
- Never use raw `long` or `unsigned long` in `src/` — use fixed-width types (`int32_t`, `int64_t`, `size_t`, `ssize_t`).
- Keep `ctest --test-dir build-jsc --timeout 15 --output-on-failure` green before committing.
