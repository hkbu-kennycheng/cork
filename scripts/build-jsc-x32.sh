#!/usr/bin/env bash
# =============================================================================
# Cork — build JavaScriptCore (JSCOnly, C-loop) for the x32 ABI
# =============================================================================
# Runs INSIDE the cork-x32-builder image with the repo mounted at /cork.
#
#   scripts/build-jsc-x32.sh            # configure + build jsc
#   scripts/build-jsc-x32.sh --clone    # (re)clone WebKit per deps/webkit.pin
#   scripts/build-jsc-x32.sh --clean    # remove build dir first
#   scripts/build-jsc-x32.sh --no-patch # skip applying webkit-patches (debug)
#
# Output: build/jsc-x32/  (bin/jsc, lib/libJavaScriptCore.a, lib/libWTF.a)
# =============================================================================
set -euo pipefail

REPO="/cork"
[[ -d "${REPO}" ]] || REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WEBKIT="${REPO}/deps/webkit"
PATCH_DIR="${REPO}/deps/webkit-patches"
PIN_FILE="${REPO}/deps/webkit.pin"
BUILD_DIR="${REPO}/build/jsc-x32"
JOBS="${JOBS:-8}"

DO_CLONE=0
DO_CLEAN=0
DO_PATCH=1
for a in "$@"; do
  case "$a" in
    --clone)    DO_CLONE=1 ;;
    --clean)    DO_CLEAN=1 ;;
    --no-patch) DO_PATCH=0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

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

# --- 2. Verify the checkout matches the pinned commit ----------------------
PIN_COMMIT="$(awk '/^commit:/{print $2}' "${PIN_FILE}")"
GOT_COMMIT="$(git -C "${WEBKIT}" rev-parse HEAD)"
if [[ "${GOT_COMMIT}" != "${PIN_COMMIT}" ]]; then
  echo "ERROR: deps/webkit HEAD ${GOT_COMMIT} != pinned ${PIN_COMMIT}" >&2
  exit 1
fi
echo "==> WebKit checkout OK: ${GOT_COMMIT:0:12} (${REF})"

# --- 3. Apply x32 patches (idempotent) --------------------------------------
if [[ "${DO_PATCH}" == 1 && -d "${PATCH_DIR}" ]]; then
  shopt -s nullglob
  for p in "${PATCH_DIR}"/*.patch; do
    echo "==> Applying $(basename "$p")"
    if ( cd "${WEBKIT}" && git apply --check "$p" 2>/dev/null ); then
      ( cd "${WEBKIT}" && git apply "$p" )
    else
      # Already applied (or re-run): accept if --check fails on an already
      # modified tree, otherwise hard-fail.
      if ( cd "${WEBKIT}" && git apply --reverse --check "$p" 2>/dev/null ); then
        echo "    (already applied)"
      else
        echo "ERROR: patch $(basename "$p") failed" >&2; exit 1
      fi
    fi
  done
  shopt -u nullglob
fi

# --- 4. Clean ----------------------------------------------------------------
if [[ "${DO_CLEAN}" == 1 ]]; then
  echo "==> Cleaning ${BUILD_DIR}"
  rm -rf "${BUILD_DIR}"
fi

# --- 5. Configure (Ninja, JSCOnly, C-loop, static) ---------------------------
echo "==> Configuring JSCOnly for x32"
cmake -S "${WEBKIT}" -B "${BUILD_DIR}" -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="${REPO}/cmake/toolchain-x32.cmake" \
  -DCMAKE_BUILD_TYPE=Release \
  -DPORT=JSCOnly \
  -DENABLE_STATIC_JSC=ON \
  -DENABLE_JIT=OFF \
  -DENABLE_DFG_JIT=OFF \
  -DENABLE_FTL_JIT=OFF \
  -DENABLE_BUILTIN_GENERATOR=ON \
  -DENABLE_C_LOOP=ON \
  -DUSE_SYSTEM_MALLOC=ON \
  -DENABLE_SAMPLING_PROFILER=OFF \
  -DENABLE_WEBASSEMBLY=OFF \
  -DCMAKE_C_FLAGS="-mx32" \
  -DCMAKE_CXX_FLAGS="-mx32 -Wno-error=implicit-function-declaration" \
  -DCMAKE_EXE_LINKER_FLAGS="-mx32" \
  -DCMAKE_SHARED_LINKER_FLAGS="-mx32" \
  -DENABLE_DOCUMENTATION=OFF \
  -DENABLE_TOOLS=ON \
  -DCMAKE_INSTALL_PREFIX="${BUILD_DIR}/install"

# --- 6. Build ----------------------------------------------------------------
echo "==> Building target 'jsc' (-j${JOBS})"
ninja -C "${BUILD_DIR}" jsc

# --- 7. ABI gate -------------------------------------------------------------
echo "==> ABI gate"
file "${BUILD_DIR}/bin/jsc" | grep -E "ELF 32-bit LSB.*x86-64" \
  || { echo "ERROR: jsc is not ELF 32-bit x86-64!" >&2; exit 1; }
"${BUILD_DIR}/bin/jsc" -e 'print("x32 jsc OK, ptr size probe: " + (2**53).toString());'

echo "==> DONE: ${BUILD_DIR}/bin/jsc"
