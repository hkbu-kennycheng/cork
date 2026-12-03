# Cork Development, Build & Release Guide

This guide covers building Cork locally on `x86_64` (including static standalone binaries), cross-building and testing for **Linux x32**, running CTest, the upstream Node.js compatibility suite, the real-world npm matrix, and publishing GitHub Releases.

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
   # JIT (LLInt + Baseline + DFG) -> build/jsc-host-jit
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
     -DCORK_JSC_BUILD_DIR="$PWD/build/jsc-host-jit"
   cmake --build build-jsc -j1
   ```

### Rust Core (`-DCORK_ENABLE_RUST=ON`, Default)

Cork's Rust core (`rust/cork_rust/`) is enabled by default and requires only the Rust standard toolchain (zero external crates). Pass `-DCORK_ENABLE_RUST=OFF` if you need a pure-C++20 fallback build:

```bash
# Run Rust unit tests (36 tests)
cargo test --manifest-path rust/cork_rust/Cargo.toml

# Optional: verify Linux x32 staticlib cross-compilation
rustup target add x86_64-unknown-linux-gnux32
cargo build --manifest-path rust/cork_rust/Cargo.toml --release --target x86_64-unknown-linux-gnux32

# Configure and build Cork with Rust enabled
cmake -S . -B build-jsc -G Ninja \
  -DCORK_ABI=native \
  -DCORK_ENABLE_JSC=ON \
  -DCORK_LIBUV_BUILD_DIR="$PWD/build/deps/libuv-host" \
  -DCORK_JSC_BUILD_DIR="$PWD/build/jsc-host-jit"
cmake --build build-jsc -j1
ctest --test-dir build-jsc --timeout 15 --output-on-failure  # 12/12 including rust_ffi
```

### Building Static Standalone Release Binaries

Cork provides two CMake static-linking modes:

- **100% static ELF (`-DCORK_FULLY_STATIC=ON`)**: Zero dynamic library dependencies (`file` reports `statically linked`, no `DYNAMIC` section). Ideal for minimal/scratch containers; disables dynamic `dlopen()` of `.node` addons.
  ```bash
  cmake -S . -B build-static -G Ninja \
    -DCMAKE_BUILD_TYPE=Release \
    -DCORK_ABI=native \
    -DCORK_ENABLE_JSC=ON \
    -DCORK_FULLY_STATIC=ON \
    -DCORK_LIBUV_BUILD_DIR="$PWD/build/deps/libuv-host" \
    -DCORK_JSC_BUILD_DIR="$PWD/build/jsc-host-jit"
  cmake --build build-static -j1 --target cork
  strip build-static/cork
  ```
- **Static third-party deps + dynamic `libc` (`-DCORK_STATIC_DEPS=ON`)**: Statically links ICU, OpenSSL, zlib, brotli, zstd, `libstdc++`, and `libgcc` while keeping `libc`/`libm`/`libdl` dynamic and `-rdynamic` enabled so `.node` N-API addons work portably across Linux distros.

## Running Unit, ABI & Ecosystem Tests

```bash
# CTest (11/11: resolver, cjs_loader, esm_loader, module_matrix, abi_x32,
#        event_loop, check_no_long, event_loop_order_js, wasm_js, jit_mode_js,
#        stress_large_sparse_file_js)
ctest --test-dir build-jsc --timeout 15 --output-on-failure

# Standalone zero-long ABI lint
python3 scripts/check-no-long.py src

# Real-world 17-package npm compatibility matrix
npm --prefix tests/npm-smoke/packages ci --no-audit --no-fund
./build-jsc/cork "$PWD/tests/npm-smoke/packages/run_matrix.js"
```

## Running the Upstream Node.js Compatibility Suite

1. **Sync pinned Node.js tests** (`v24.22.3`, recorded in `tests/node-compat/UPSTREAM_VERSION`):
   ```bash
   ./scripts/sync-node-tests.sh
   ```
2. **Build upstream N-API test addons** (for `wave5-napi`):
   ```bash
   python3 scripts/build-upstream-napi-addons.py --arch-mode x86_64 \
     --out-root "$PWD/build-jsc/napi-addons" --jobs 4
   ```
3. **Run a wave** (e.g., Wave 5 `js-native-api`):
   ```bash
   CORK_NAPI_ADDON_ROOT="$PWD/build-jsc/napi-addons" \
   python3 tests/node-compat/run.py \
     --arch-mode x86_64 \
     --binary "$PWD/build-jsc/cork" \
     --no-strict --jobs 4 \
     --suite js-native-api \
     --wave wave5-napi \
     --report-dir reports/x86_64/w5-napi
   ```

Available waves in `tests/node-compat/config.json`:
- `wave1-primitives` (`parallel`)
- `wave2-core-loop` (`parallel`, `sequential`)
- `wave3-modules-fs` (`parallel`, `es-module`, `sequential`)
- `wave4-net-crypto-wpt` (`parallel`, `wpt`)
- `wave5-napi` (`js-native-api`, `node-api`)

## Building & Testing for Linux x32

Cork uses a pinned Gentoo x32 container (`docker/Dockerfile.x32` / `docker.io/kennycheng/gentoo-stage4:x32-systemd`) with `-mx32` (`cmake/toolchain-x32.cmake`):

```bash
./scripts/build-libuv-x32.sh all
./scripts/build-cork-x32.sh all
./scripts/build-napi-tests-x32.sh
./scripts/profile-x32-memory.sh
```

## Continuous Integration & Releases

### CI (`.github/workflows/ci.yml`)

Every push and pull request runs five jobs:
1. **`Runner self-tests`** — Validates `tests/node-compat/run.py` against upstream Node test fixtures.
2. **`Build A · x86_64 + ASan/UBSan`** — Builds Cork (with Rust enabled by default) + AddressSanitizer/UndefinedBehaviorSanitizer, runs CTest (12/12), C/C++20 N-API addons, npm smoke + 17-package real-world matrix, stress tests, and Waves 1–5 + `os`.
3. **`Build B · linux-x32 (podman)`** — Runs `check-no-long.py`, cross-compiles `libcork_rust.a` for `linux-x32` and builds Cork inside Podman, verifies CTest (12/12), x32 C/C++20 N-API addons, npm smoke + 17-package matrix, stress tests, enforces the `<= 64 MiB` RSS budget gate, and runs Waves 1–5 + `os` on x32.
4. **`Build C · x86_64 + JIT`** — Builds Cork (with Rust enabled by default) against cached x86_64 JIT JSC (`LLInt` + Baseline + DFG), verifies JIT and `--jitless` runtime modes, and runs CTest (12/12), Waves 1–5 + `os`, npm smoke + 17-package matrix, and benchmarks.
5. **`Build D · Rust (x86_64 + linux-x32)`** — Runs `cargo test` (36/36), builds and tests Cork with `-DCORK_ENABLE_RUST=ON` on both native `x86_64` and `linux-x32` (Podman), and verifies CTest (12/12 including `rust_ffi`), npm smoke, and the 17-package real-world matrix.

### Cutting a GitHub Release (`.github/workflows/release.yml`)

Push a semantic version tag (`v*.*.*`) to build, verify, checksum, and automatically publish standalone release tarballs (`cork-linux-x86_64-static.tar.gz`, `cork-linux-x86_64.tar.gz`, `cork-linux-x32.tar.gz`, and `SHA256SUMS.txt`) to GitHub Releases:

```bash
git tag -a v0.1.0 -m "Cork v0.1.0"
git push origin v0.1.0
```

You can also trigger `.github/workflows/release.yml` manually via **Actions → release → Run workflow** (`workflow_dispatch`) to dry-run tarball packaging or publish a specified tag/prerelease.

## Development Rules

- Always run `python3 scripts/bundle_stdlib.py` after editing any file in `lib/` before rebuilding.
- Never use raw `long` or `unsigned long` in `src/` — use fixed-width types (`int32_t`, `int64_t`, `size_t`, `ssize_t`).
- Keep `ctest --test-dir build-jsc --timeout 15 --output-on-failure` green before committing.
