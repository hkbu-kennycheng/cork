# Cork — Track 1 (Phase 1) Status: Reproducible x32 Toolchain & Standalone JSCOnly Build

**Branch:** `feat/p1-toolchain-jsc`
**Date:** 2026-11-20
**Status:** ✅ All Phase 1 deliverables complete and verified.

## Summary

Cork is a Node.js-compatible JavaScriptCore (JSCOnly) runtime for the Linux
x32 ABI (`__x86_64__ && __ILP32__`). Track 1 delivers the reproducible x32
build environment, a patched WebKit JSCOnly static build, and the validation
stress gate. Tracks 2/3 (Node bindings + N-API loader) can now link against
the artifacts documented below.

## Deliverables

### Step 1.1 — Reproducible x32 Build Environment

| Artifact | Path | Notes |
|---|---|---|
| Dockerfile | `docker/Dockerfile.x32` | Multi-stage, pinned base image by digest |
| Helper script | `scripts/x32-env.sh` | `build` / `verify` / `shell` / `run` subcommands |
| CMake toolchain | `cmake/toolchain-x32.cmake` | Sets `-mx32`, library search paths |

**Base image decision — Gentoo x32, not Debian ports x32:**
Debian sid/ports x32 (`ftp.ports.debian.org/debian-ports`, arch `x32`) is
alive and debootstraps cleanly (verified: x32 ELF32-on-x86-64 binaries
execute natively on the host kernel, `CONFIG_X86_X32_ABI=y`). **However**
Debian ships no x32-native C++ toolchain (`gcc-x32-linux-gnu` does not
exist; Debian's x32 port is bootstrapped by native builders). A
reproducible, self-contained Dockerfile producing a full C++20 (g++ ≥ 13)
x32-native compiler + ICU x32 dev libraries is not achievable via apt
alone. Gentoo's x32 project (github.com/hkbu-kennycheng/gentoo-x32-docker)
provides exactly that, fully binhosted:

- Base: `docker.io/kennycheng/gentoo-stage4@sha256:cd8147d15076ba12448a65284dacb990ec94c2fb5cc132ae9c697cd6355f5d28`
  (Gentoo stage4, `x86_64-pc-linux-gnux32`, gcc 16.2.1, OpenRC).
- Tools present in stage4 world set: gcc/g++ 16.2 (full C++20), cmake 4.3,
  ninja 1.13, python 3.14, ruby, perl, bison, flex, gperf, pkg-config, file,
  git, curl, ICU 78, zlib, OpenSSL, harfbuzz, libxml2.
- gdb 16.3 is built in-image from the ::gentoo ebuild with the x32-overlay
  patch tree auto-applied (overlay pinned to `47b302f7`, same commit stage4
  was built with).
- Image build: `scripts/x32-env.sh build` (or `podman build -f
  docker/Dockerfile.x32 -t cork-x32-builder:latest docker/`). No
  `--privileged` needed; runs under rootless podman.

**Verification gate (all pass inside the image):**
- `gcc -mx32` / `g++ -std=c++20 -mx32` compile + execute → ELF 32-bit LSB
  x86-64, interpreter `/libx32/ld-linux-x32.so.2`, exit 0.
- `sizeof(void*) == 4` (ILP32 confirmed).

### Step 1.2 — WebKit JSCOnly for x32

| Artifact | Path |
|---|---|
| Pin file | `deps/webkit.pin` |
| x32 patches | `deps/webkit-patches/0001-x32-abi-detection.patch` |
| Build script | `scripts/build-jsc-x32.sh` |

**Pinned release:** `refs/tags/webkitgtk-2.54.3`, commit
`eb74cd57254e5b9738fbaa5ad13df320a68a7119`. WebKit source is NOT committed;
`scripts/build-jsc-x32.sh --clone` shallow-clones it into `deps/webkit/`
(git-ignored).

**x32 patch (`0001-x32-abi-detection.patch`)** — 3 hunks:
1. `Source/WTF/wtf/PlatformCPU.h`: `CPU(X86_64)` now requires
   `!defined(__ILP32__)` → on x32, `WTF_CPU_UNKNOWN` (Debian's
   `WTF_CPU_UNKNOWN`/`JSVALUE32_64` CLoop strategy).
2. `Source/bmalloc/bmalloc/BPlatform.h`: `GIGACAGE_ENABLED` now requires
   `BCPU(ADDRESS64)` — Gigacage's 4 GiB VA reservation is disabled on x32.
3. `Source/cmake/WebKitCommon.cmake`: `CMAKE_CXX_COMPILER_ABI STREQUAL
   "ELF X32"` → `WTF_CPU_UNKNOWN` (drives `OFFLINE_ASM_BACKEND=C_LOOP`).

**Build configuration** (`scripts/build-jsc-x32.sh`):
```
-PORT=JSCOnly -DCMAKE_BUILD_TYPE=Release
-DENABLE_STATIC_JSC=ON
-DENABLE_JIT=OFF -DENABLE_DFG_JIT=OFF -DENABLE_FTL_JIT=OFF
-DENABLE_C_LOOP=ON -DUSE_SYSTEM_MALLOC=ON
-DENABLE_SAMPLING_PROFILER=OFF -DENABLE_WEBASSEMBLY=OFF
-DCMAKE_TOOLCHAIN_FILE=cmake/toolchain-x32.cmake
```
Built with Ninja, `-j8`: 2673 targets, ~90 s on this host.

**Output:** `build/jsc-x32/` — `bin/jsc` (ELF 32-bit LSB x86-64),
`lib/libJavaScriptCore.a`, `lib/libWTF.a`, `lib/libbmalloc.a`.

### Step 1.3 — Validation Gate

**`tests/unit/jsc_stress.js`** — exercises the memory paths that break
under x32's 4 GiB VA:
1. 2M (stress: 6M) short-lived objects with GC pressure.
2. ArrayBuffers up to 512 MiB (dual-live 512 MiB + 1 GiB single), page-touched.
3. Promise chains depth 5,000 (stress: 20,000) + 500-way fan-out.
4. `FinalizationRegistry` with 100k (stress: 500k) registrations.

**Results:** all checks pass, both normal and `--mode=stress`; zero
segfaults, no VA exhaustion.

**Link-path documentation:** `scripts/export-jsc-paths.sh` emits
eval-able `CORK_JSC_*` variables (include dirs, static libs, system libs,
triple). A verified host program
(`WTF::initialize()` → `JSC::initialize()` → `VM::create` →
`JSGlobalObject::create` → `evaluate("1+2*3")` → `7`) links against the
static archives and runs correctly. Host requirements (discovered during
verification, encoded in the script's usage):
- `-std=c++2b -fno-rtti -DNDEBUG -DRELEASE_WITHOUT_OPTIMIZATIONS -O2`
  (match the WebKit build flags: RTTI off, asserts off).
- `-DUSE_SYSTEM_MALLOC=1 -fvisibility=hidden`.
- Include: `deps/webkit/Source`, `build/jsc-x32/JavaScriptCore/{Private,}Headers`,
  `WTF/Headers`, `bmalloc/{,Private}Headers`, `DerivedSources`.
- Link: `libJavaScriptCore.a libWTF.a libbmalloc.a -licui18n -licuuc
  -licudata -lz -lm -lpthread -ldl -lrt`.

## Reproduce

```sh
# 1. Build the x32 builder image
scripts/x32-env.sh build

# 2. Verify the ABI gate
scripts/x32-env.sh verify

# 3. Clone + patch + build JSCOnly (inside container)
scripts/x32-env.sh run -- scripts/build-jsc-x32.sh --clone --clean

# 4. Run the stress gate
scripts/x32-env.sh run -- build/jsc-x32/bin/jsc tests/unit/jsc_stress.js
```

## Known limitations / follow-ups

- `jsc` shell is dynamically linked (needs `/libx32/ld-linux-x32.so.2` +
  libicu/libz at runtime); the static archives are for Track 2/3 embedding.
- `deps/webkit` is ~8 GB checked out; git-ignored, re-clone via
  `--clone`.
- The `--mode=stress` flag must be passed after `--` (jsc CLI convention),
  or set `CORK_STRESS=1` env.