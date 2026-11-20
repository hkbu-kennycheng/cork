#!/usr/bin/env bash
# =============================================================================
# Cork — export JSCOnly include paths and static link libraries
# =============================================================================
# Emits shell eval-able variables so Track 2 (Node bindings) and Track 3
# (N-API loader) can link against the static JSCOnly build produced by
# scripts/build-jsc-x32.sh.
#
#   eval "$(scripts/export-jsc-paths.sh)"
#   echo "$CORK_JSC_INCLUDE_DIR"
#   echo "$CORK_JSC_STATIC_LIBS"
# =============================================================================
set -euo pipefail

REPO="/cork"
[[ -d "${REPO}" ]] || REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD="${REPO}/build/jsc-x32"
WK="${REPO}/deps/webkit"

if [[ ! -f "${BUILD}/bin/jsc" ]]; then
  echo "ERROR: ${BUILD}/bin/jsc not found — run scripts/build-jsc-x32.sh first." >&2
  exit 1
fi

# JSCOnly ships private headers under build/JavaScriptCore/PrivateHeaders
# (i.e. build/jsc-x32/JavaScriptCore/PrivateHeaders/JavaScriptCore/...).
# Public headers live under .../Headers/JavaScriptCore. For #include
# <JavaScriptCore/...> or <wtf/...>, the *parent* of these dirs is what
# belongs on the include path.
INCLUDES=(
  "${BUILD}/JavaScriptCore/PrivateHeaders"
  "${BUILD}/JavaScriptCore/Headers"
  "${BUILD}/WTF/Headers"
  "${BUILD}/WTF/PrivateHeaders"
  "${BUILD}/bmalloc/Headers"
  "${BUILD}/bmalloc/PrivateHeaders"
  # Generated forwarders live in DerivedSources; JSCOnly also keeps a copy
  # under build/jsc-x32/DerivedSources.
  "${BUILD}/DerivedSources"
  # Source-tree headers referenced directly by some build files.
  "${WK}/Source"
  # System + x32 multiarch dirs (WebKit on Linux expects the compiler's
  # native include path; /usr/include/...-gnux32 is a Gentoo convention).
  "/usr/include"
  "/usr/include/x86_64-pc-linux-gnux32"
)

INCLUDE_STR=""; for d in "${INCLUDES[@]}"; do
  [[ -d "$d" ]] && INCLUDE_STR+="-I${d} "
done

LIBS=(
  "${BUILD}/lib/libJavaScriptCore.a"
  "${BUILD}/lib/libWTF.a"
  "${BUILD}/lib/libbmalloc.a"
)
# System libraries JSC static archive requires (link order matters: JSC
# objects reference ICU/zlib/pthread/dl/m/rt; crypto is only needed by
# TLS-using JSC builds, keep it harmless if present).
SYS_LIBS=(
  -licui18n -licuuc -licudata
  -lz -lm -lpthread -ldl -lrt
)
LIBSTR=""; for l in "${LIBS[@]}"; do [[ -f "$l" ]] && LIBSTR+="$(printf '%s ' "$l")"; done
for l in "${SYS_LIBS[@]}"; do LIBSTR+="$l "; done

cat <<EOF
export CORK_JSC_HOME="${BUILD}"
export CORK_JSC_BIN="${BUILD}/bin/jsc"
export CORK_JSC_INCLUDE_DIR="${BUILD}/JavaScriptCore/PrivateHeaders"
export CORK_JSC_INCLUDES="${INCLUDE_STR% }"
export CORK_JSC_STATIC_LIBS="${LIBSTR% }"
export CORK_JSC_LIBDIR="${BUILD}/lib"
export CORK_X32_LIBDIR="/usr/libx32"
export CORK_ABI="x32"
export CORK_TRIPLE="x86_64-unknown-linux-gnux32"
EOF