#!/usr/bin/env bash
# =============================================================================
# Cork — build JavaScriptCore (JSCOnly) for native x86_64 (LP64)
# =============================================================================
# Companion to scripts/build-jsc-x32.sh for Cork's dual-mode build:
#   - Linux x32 (ILP32): scripts/build-jsc-x32.sh  (CLoop interpreter)
#   - Native x86_64:     scripts/build-jsc-host.sh (JIT by default, or CLoop)
#
# Usage:
#   scripts/build-jsc-host.sh                 # Full JIT (LLInt+Baseline+DFG+FTL)
#   scripts/build-jsc-host.sh --jit           # Same as default
#   scripts/build-jsc-host.sh --baseline-only # Faster build: LLInt + Baseline JIT
#   scripts/build-jsc-host.sh --cloop         # Portable CLoop (matches x32)
#   scripts/build-jsc-host.sh --asan          # CLoop + ASan/UBSan
#   scripts/build-jsc-host.sh --clone         # (re)clone WebKit per deps/webkit.pin
#   scripts/build-jsc-host.sh --clean         # remove target build dir first
#   scripts/build-jsc-host.sh --no-patch      # skip applying webkit-patches
#   scripts/build-jsc-host.sh --build-dir DIR # override output directory
#   scripts/build-jsc-host.sh -j N            # parallel ninja jobs (default: nproc)
#
# Output:
#   --jit           -> build/jsc-host-jit/
#   --baseline-only -> build/jsc-host-jit-baseline/
#   --cloop         -> build/jsc-host-cloop/
#   --asan          -> build/jsc-host-asan/
# =============================================================================
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WEBKIT="${REPO}/deps/webkit"
PATCH_DIR="${REPO}/deps/webkit-patches"
PIN_FILE="${REPO}/deps/webkit.pin"

MODE="jit"          # jit | baseline | cloop | asan
BUILD_DIR=""
JOBS="${JOBS:-$(nproc 2>/dev/null || echo 2)}"
DO_CLONE=0
DO_CLEAN=0
DO_PATCH=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --jit)           MODE="jit"; shift ;;
    --baseline-only) MODE="baseline"; shift ;;
    --cloop)         MODE="cloop"; shift ;;
    --asan)          MODE="asan"; shift ;;
    --clone)         DO_CLONE=1; shift ;;
    --clean)         DO_CLEAN=1; shift ;;
    --no-patch)      DO_PATCH=0; shift ;;
    --build-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: --build-dir requires a path" >&2; exit 2; }
      BUILD_DIR="$2"; shift 2 ;;
    -j)
      [[ $# -ge 2 ]] || { echo "ERROR: -j requires a count" >&2; exit 2; }
      JOBS="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,27p' "$0"; exit 0 ;;
    *)
      echo "ERROR: unknown argument: $1" >&2; exit 2 ;;
  esac
done

ARCH="$(uname -m)"
if [[ "${ARCH}" != "x86_64" && "${ARCH}" != "aarch64" ]]; then
  echo "WARNING: host arch '${ARCH}' may not support JSC JIT; use --cloop if configure fails." >&2
fi

if [[ -z "${BUILD_DIR}" ]]; then
  case "${MODE}" in
    jit)      BUILD_DIR="${REPO}/build/jsc-host-jit" ;;
    baseline) BUILD_DIR="${REPO}/build/jsc-host-jit-baseline" ;;
    cloop)    BUILD_DIR="${REPO}/build/jsc-host-cloop" ;;
    asan)     BUILD_DIR="${REPO}/build/jsc-host-asan" ;;
  esac
fi

# --- 1. Fetch WebKit at the pinned ref (shallow, never committed to git) ---
REF=""
if [[ "${DO_CLONE}" == 1 || ! -f "${WEBKIT}/CMakeLists.txt" ]]; then
  [[ -f "${PIN_FILE}" ]] || { echo "ERROR: ${PIN_FILE} missing" >&2; exit 1; }
  REF="$(awk '/^ref:/{print $2}' "${PIN_FILE}")"
  echo "==> Shallow-cloning WebKit ${REF} into ${WEBKIT}"
  rm -rf "${WEBKIT}"
  git clone --depth 1 --branch "${REF##refs/tags/}" \
    "$(awk '/^repo:/{print $2}' "${PIN_FILE}")" "${WEBKIT}"
fi
if [[ -z "${REF}" ]]; then
  REF="$(awk '/^ref:/{print $2}' "${PIN_FILE}")"
fi

# --- 2. Verify checkout matches pinned commit ------------------------------
PIN_COMMIT="$(awk '/^commit:/{print $2}' "${PIN_FILE}")"
GOT_COMMIT="$(git -C "${WEBKIT}" rev-parse HEAD)"
if [[ "${GOT_COMMIT}" != "${PIN_COMMIT}" ]]; then
  echo "ERROR: deps/webkit HEAD ${GOT_COMMIT} != pinned ${PIN_COMMIT}" >&2
  exit 1
fi
echo "==> WebKit checkout OK: ${GOT_COMMIT:0:12} (${REF})"

# --- 3. Apply patches (idempotent; x32 guards are no-ops on x86_64 LP64) ---
if [[ "${DO_PATCH}" == 1 && -d "${PATCH_DIR}" ]]; then
  shopt -s nullglob
  for p in "${PATCH_DIR}"/*.patch; do
    echo "==> Applying $(basename "$p")"
    if ( cd "${WEBKIT}" && git apply --check "$p" 2>/dev/null ); then
      ( cd "${WEBKIT}" && git apply "$p" )
    elif ( cd "${WEBKIT}" && git apply --reverse --check "$p" 2>/dev/null ); then
      echo "    (already applied)"
    else
      echo "ERROR: patch $(basename "$p") failed" >&2; exit 1
    fi
  done
  shopt -u nullglob
fi

# --- 4. Clean ---------------------------------------------------------------
if [[ "${DO_CLEAN}" == 1 ]]; then
  echo "==> Cleaning ${BUILD_DIR}"
  rm -rf "${BUILD_DIR}"
fi

# --- 5. Mode-specific CMake flags ------------------------------------------
# Note: ENABLE_WEBASSEMBLY is kept OFF so Cork's own portable C++20 Wasm engine
# (src/wasm/) stays the single, consistent WebAssembly implementation across
# both x86_64 and x32 builds.
CMAKE_MODE_ARGS=()
EXTRA_CFLAGS=""
EXTRA_CXXFLAGS="-Wno-error=implicit-function-declaration"
EXTRA_LDFLAGS=""

case "${MODE}" in
  jit)
    # LLInt + Baseline JIT + DFG Optimizing JIT (FTL/B3 stays OFF when
    # ENABLE_WEBASSEMBLY=OFF because WebKit 2.54.3 B3 references Wasm-GC types).
    CMAKE_MODE_ARGS+=(
      -DENABLE_C_LOOP=OFF
      -DENABLE_JIT=ON
      -DENABLE_DFG_JIT=ON
      -DENABLE_FTL_JIT=OFF
    )
    ;;
  baseline)
    CMAKE_MODE_ARGS+=(
      -DENABLE_C_LOOP=OFF
      -DENABLE_JIT=ON
      -DENABLE_DFG_JIT=OFF
      -DENABLE_FTL_JIT=OFF
    )
    ;;
  cloop)
    CMAKE_MODE_ARGS+=(
      -DENABLE_C_LOOP=ON
      -DENABLE_JIT=OFF
      -DENABLE_DFG_JIT=OFF
      -DENABLE_FTL_JIT=OFF
    )
    ;;
  asan)
    CMAKE_MODE_ARGS+=(
      -DENABLE_C_LOOP=ON
      -DENABLE_JIT=OFF
      -DENABLE_DFG_JIT=OFF
      -DENABLE_FTL_JIT=OFF
    )
    EXTRA_CFLAGS="-fsanitize=address,undefined -fno-omit-frame-pointer"
    EXTRA_CXXFLAGS="-fsanitize=address,undefined -fno-omit-frame-pointer -Wno-error=implicit-function-declaration"
    EXTRA_LDFLAGS="-fsanitize=address,undefined"
    ;;
esac

echo "==> Configuring JSCOnly for native ${ARCH} (mode=${MODE}) -> ${BUILD_DIR}"
cmake -S "${WEBKIT}" -B "${BUILD_DIR}" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DPORT=JSCOnly \
  -DENABLE_STATIC_JSC=ON \
  -DENABLE_BUILTIN_GENERATOR=ON \
  -DUSE_SYSTEM_MALLOC=ON \
  -DENABLE_SAMPLING_PROFILER=OFF \
  -DENABLE_WEBASSEMBLY=OFF \
  -DENABLE_DOCUMENTATION=OFF \
  -DENABLE_TOOLS=ON \
  "${CMAKE_MODE_ARGS[@]}" \
  ${EXTRA_CFLAGS:+-DCMAKE_C_FLAGS="${EXTRA_CFLAGS}"} \
  -DCMAKE_CXX_FLAGS="${EXTRA_CXXFLAGS}" \
  ${EXTRA_LDFLAGS:+-DCMAKE_EXE_LINKER_FLAGS="${EXTRA_LDFLAGS}"} \
  ${EXTRA_LDFLAGS:+-DCMAKE_SHARED_LINKER_FLAGS="${EXTRA_LDFLAGS}"} \
  -DCMAKE_INSTALL_PREFIX="${BUILD_DIR}/install"

# --- 6. Build ---------------------------------------------------------------
# Ensure no non-symlink duplicate headers remain in PrivateHeaders/JavaScriptCore
# (GCC #pragma once compares canonical paths and errors if a copied file shadows
# the source header).
if [[ -d "${BUILD_DIR}/JavaScriptCore/PrivateHeaders/JavaScriptCore" ]]; then
  for h in InlineCacheCompiler.h JIT.h; do
    target="${BUILD_DIR}/JavaScriptCore/PrivateHeaders/JavaScriptCore/${h}"
    if [[ -f "${target}" && ! -L "${target}" ]]; then
      rm -f "${target}"
    fi
  done
fi
echo "==> Building target 'jsc' (-j${JOBS})" 
ninja -C "${BUILD_DIR}" -j "${JOBS}" jsc

# --- 7. ABI & smoke gate ----------------------------------------------------
echo "==> ABI & smoke gate"
file "${BUILD_DIR}/bin/jsc" | grep -E "ELF 64-bit LSB" \
  || { echo "ERROR: jsc is not ELF 64-bit!" >&2; exit 1; }
"${BUILD_DIR}/bin/jsc" -e '
  let s = 0;
  for (let i = 0; i < 100000; i++) s += i;
  print("host jsc OK (mode='"${MODE}"'), sum=" + s);
'

echo "==> DONE: ${BUILD_DIR}"
echo "    Build Cork against this JSC:"
echo "      cmake -S . -B build-jit -G Ninja -DCORK_ENABLE_JSC=ON -DCORK_JSC_BUILD_DIR=${BUILD_DIR}"
echo "      cmake --build build-jit"
