#!/usr/bin/env bash
#
# build-napi-tests-x32.sh — Compile upstream N-API / js-native-api C fixtures
# into x32 `.node` shared libraries for the Phase 6 ABI conformance gates.
#
# Node's test suites ship `.c` files (`test/js-native-api/*/*.c`,
# `test/node-api/test_*/test_*.c`) plus a `binding.gyp` per directory. We do not
# want to depend on `node-gyp` (which needs a V8/Node headers install and the
# host toolchain), so this helper drives CMake/Ninja directly, producing one
# `*.node` per source file with:
#
#     -mx32 -shared -fPIC -I<node headers>
#
# Usage:
#   scripts/build-napi-tests-x32.sh [--out DIR] [--jobs N] [--keep] [SUBDIR ...]
#
#   SUBDIR   optional subset of directories to build (default: all of
#            test/js-native-api and test/node-api). Matched as a path suffix.
#
# Environment:
#   NODE_SRC        vendored node tree        (default tests/vendor/node)
#   NODE_INCLUDE    node headers dir          (default $NODE_SRC/src)
#   CORK_CC / CORK_CXX            compiler   (default: x32-gcc / x32-g++)
#   ZLIB_HEADERS / ARCH_INCLUDE   optional extra -I dirs
#   NAPI_X32_OUT    output dir                (default build-napi-x32)
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

NODE_SRC="${NODE_SRC:-${REPO_ROOT}/tests/vendor/node}"
NODE_INCLUDE="${NODE_INCLUDE:-${NODE_SRC}/src}"
CORK_CC="${CORK_CC:-x32-gcc}"
OUT_DIR="${NAPI_X32_OUT:-${REPO_ROOT}/build-napi-x32}"
JOBS="$(nproc 2>/dev/null || echo 2)"
KEEP=0
FROM_CMAKE=0
SELECT=()

log()  { printf '\033[1;34m[napi]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[napi]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[napi] error:\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)      OUT_DIR="$2"; shift 2 ;;
    --out=*)    OUT_DIR="${1#*=}"; shift ;;
    --jobs)     JOBS="$2"; shift 2 ;;
    --jobs=*)   JOBS="${1#*=}"; shift ;;
    --keep)     KEEP=1; shift ;;
    --cmake)    FROM_CMAKE=1; shift ;;
    -h|--help)  sed -n '2,30p' "$0"; exit 0 ;;
    -*)         die "unknown option: $1" ;;
    *)          SELECT+=("$1"); shift ;;
  esac
done

[[ -d "${NODE_SRC}/test" ]] || die "vendored node tree not found at ${NODE_SRC} — run scripts/sync-node-tests.sh"
if [[ ! -f "${NODE_INCLUDE}/js_native_api.h" ]]; then
  warn "N-API headers missing at ${NODE_INCLUDE} (looked for js_native_api.h)."
  warn "  A full node checkout or Cork's own N-API headers must be provided via NODE_INCLUDE=<dir>."
fi

command -v cmake >/dev/null 2>&1 || die "cmake is required"
command -v ninja >/dev/null 2>&1 || warn "ninja not found; CMake will fall back to make"
command -v "${CORK_CC}" >/dev/null 2>&1 || warn "compiler '${CORK_CC}' not on PATH — set CORK_CC (e.g. x32-gcc / gcc with -mx32)"

# --- Gather C sources --------------------------------------------------------
mapfile -t SOURCES < <(
  find "${NODE_SRC}/test/js-native-api" "${NODE_SRC}/test/node-api" \
       -name '*.c' -type f 2>/dev/null | sort
)
[[ ${#SOURCES[@]} -gt 0 ]] || die "no *.c fixtures found under test/js-native-api or test/node-api"

# Optional subset filtering by path suffix.
if [[ ${#SELECT[@]} -gt 0 ]]; then
  filtered=()
  for src in "${SOURCES[@]}"; do
    for want in "${SELECT[@]}"; do
      if [[ "${src}" == *"${want}"* ]]; then filtered+=("${src}"); break; fi
    done
  done
  SOURCES=("${filtered[@]}")
  [[ ${#SOURCES[@]} -gt 0 ]] || die "no sources matched the requested SUBDIR filters"
fi

log "Sources : ${#SOURCES[@]} .c files"
log "Headers : ${NODE_INCLUDE}"
log "Output  : ${OUT_DIR}"
log "CC      : ${CORK_CC}"

mkdir -p "${OUT_DIR}"

# --- Generate a CMake project ------------------------------------------------
GEN_DIR="$(mktemp -d "${OUT_DIR}/cmake.XXXXXX")"
cleanup() { [[ "${KEEP}" -eq 1 ]] || rm -rf "${GEN_DIR}"; }
trap cleanup EXIT

{
  echo "cmake_minimum_required(VERSION 3.20)"
  echo "project(cork_napi_tests_x32 C)"
  echo "set(CMAKE_C_STANDARD 11)"
  echo "set(CMAKE_POSITION_INDEPENDENT_CODE ON)"
  echo "set(NAPI_NODE_INCLUDE \"${NODE_INCLUDE}\")"
  echo "add_compile_options(-mx32 -fPIC -O2 -g -Wall -Wno-unused-parameter)"
  echo "include_directories(\${NAPI_NODE_INCLUDE})"
  extra_incs=()
  [[ -n "${ZLIB_HEADERS:-}" ]] && extra_incs+=("${ZLIB_HEADERS}")
  [[ -n "${ARCH_INCLUDE:-}" ]] && extra_incs+=("${ARCH_INCLUDE}")
  for inc in "${extra_incs[@]}"; do echo "include_directories(\"${inc}\")"; done

  idx=0
  for src in "${SOURCES[@]}"; do
    target="napi_mod_${idx}"
    # Sanitise the source path into a stable output name.
    rel="${src#"${NODE_SRC}/test/"}"
    outname="$(printf '%s' "${rel%.c}" | tr '/ ' '__').node"
    echo "add_library(${target} MODULE \"${src}\")"
    echo "set_target_properties(${target} PROPERTIES"
    echo "  PREFIX \"\" SUFFIX \".node\""
    echo "  OUTPUT_NAME \"${outname%.node}\""
    echo "  LIBRARY_OUTPUT_DIRECTORY \"${OUT_DIR}\")"
    idx=$((idx + 1))
  done
} > "${GEN_DIR}/CMakeLists.txt"

# --- Configure & build -------------------------------------------------------
GEN="Ninja"
command -v ninja >/dev/null 2>&1 || GEN="Unix Makefiles"

log "Configuring…"
cmake -S "${GEN_DIR}" -B "${GEN_DIR}/build" -G "${GEN}" \
  -DCMAKE_C_COMPILER="${CORK_CC}" \
  -DCMAKE_BUILD_TYPE=Release \
  >/dev/null

log "Building (${JOBS} jobs)…"
set +e
cmake --build "${GEN_DIR}/build" --parallel "${JOBS}"
rc=$?
set -e

built="$(find "${OUT_DIR}" -name '*.node' -type f | wc -l | tr -d ' ')"
if [[ ${rc} -ne 0 ]]; then
  warn "build reported failures — ${built} .node files produced (see output above)"
  exit "${rc}"
fi

log "Done — ${built} .node modules under ${OUT_DIR#"${REPO_ROOT}/"}"
