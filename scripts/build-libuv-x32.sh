#!/usr/bin/env bash
#
# Fetch and build the pinned libuv as a *static* library for Cork.
#
# Targets:
#   host        Native x86_64 LP64 build (optionally with ASan/UBSan).
#   x32         -mx32 build, produced inside the x32 container
#               (CORK_X32_IMAGE, default kennycheng/gentoo-stage4:x32-openrc).
#   x32-tests   x32 build + run the upstream uv_run_tests suite.
#
# The libuv source is never committed; it is downloaded at the tag/SHA pinned in
# deps/libuv.pin into deps/libuv-<tag>/ (gitignored). Build outputs land in
#   build/deps/libuv-<abi>/{lib,include}
# and that directory is what CMake consumes via -DCORK_LIBUV_BUILD_DIR.
#
# Usage:
#   scripts/build-libuv-x32.sh [host|all|x32|x32-tests]   (default: all)
#   CORK_SANITIZE=1 scripts/build-libuv-x32.sh host
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PIN_FILE="$REPO_ROOT/deps/libuv.pin"
X32_IMAGE="${CORK_X32_IMAGE:-docker.io/kennycheng/gentoo-stage4:x32-openrc}"
JOBS="${CORK_JOBS:-$(nproc 2>/dev/null || echo 4)}"
SANITIZE="${CORK_SANITIZE:-0}"

die() { echo "build-libuv-x32: $*" >&2; exit 1; }
log() { echo "[libuv] $*"; }

[[ -f "$PIN_FILE" ]] || die "missing $PIN_FILE"
# shellcheck disable=SC1090
source "$PIN_FILE"
[[ -n "${LIBUV_TAG:-}" && -n "${LIBUV_SHA256:-}" && -n "${LIBUV_URL:-}" ]] \
  || die "deps/libuv.pin must define LIBUV_TAG, LIBUV_SHA256, LIBUV_URL"

# The GitHub archive tarballs strip the leading 'v' from the tag, e.g.
# archive/refs/tags/v1.48.0.tar.gz -> libuv-1.48.0/.
TAG_NOV="${LIBUV_TAG#v}"
SRC_DIR="$REPO_ROOT/deps/libuv-$TAG_NOV"
TARBALL="$REPO_ROOT/deps/.cache/libuv-$LIBUV_TAG.tar.gz"

fetch_source() {
  mkdir -p "$(dirname "$TARBALL")"
  if [[ ! -f "$TARBALL" ]]; then
    log "downloading $LIBUV_URL"
    curl -fsSL "$LIBUV_URL" -o "$TARBALL.part"
    mv "$TARBALL.part" "$TARBALL"
  fi
  local got
  got="$(sha256sum "$TARBALL" | awk '{print $1}')"
  [[ "$got" == "$LIBUV_SHA256" ]] || die "SHA-256 mismatch for $TARBALL (got $got)"
  if [[ ! -d "$SRC_DIR" ]]; then
    log "unpacking $LIBUV_TAG"
    tar -xzf "$TARBALL" -C "$REPO_ROOT/deps"
    [[ -d "$SRC_DIR" ]] || die "expected $SRC_DIR after unpack"
  fi
  log "source at $SRC_DIR (tag $LIBUV_TAG)"
}

# ---- host (native x86_64 LP64, optional sanitizers) -------------------------
build_host() {
  local out="$REPO_ROOT/build/deps/libuv-host"
  local cflags="-O2 -g -fPIC -D_GNU_SOURCE"
  local lflags=""
  if [[ "$SANITIZE" != "0" ]]; then
    cflags="$cflags -fsanitize=address,undefined -fno-omit-frame-pointer -O1"
    lflags="-fsanitize=address,undefined"
  fi
  log "host build -> $out (sanitize=$SANITIZE)"
  rm -rf "$out"
  cmake -S "$SRC_DIR" -B "$out" \
    -DCMAKE_BUILD_TYPE=RelWithDebInfo \
    -DLIBUV_BUILD_SHARED=OFF \
    -DBUILD_TESTING=OFF \
    -DCMAKE_C_FLAGS="$cflags" \
    -DCMAKE_EXE_LINKER_FLAGS="$lflags" \
    -DCMAKE_SHARED_LINKER_FLAGS="$lflags" >/dev/null
  cmake --build "$out" --target uv_a -j "$JOBS"
  stage_headers "$out"
  log "host libuv: $(ls "$out"/*.a | head -1)"
}

# Copies libuv's public headers into the build dir so consumers only need one
# -I path.
stage_headers() {
  local out="$1"
  mkdir -p "$out/include"
  cp -r "$SRC_DIR/include/uv" "$out/include/" 2>/dev/null || true
  cp "$SRC_DIR/include/uv.h" "$out/include/" 2>/dev/null || true
}

# ---- x32 (containerized -mx32 build) ---------------------------------------
# Runs `_build_x32_inner` inside the x32 image with the repo + build dir
# mounted. CMake's compiler checks honour the env-provided toolchain flags.
x32_cc() { echo "gcc -mx32"; }
x32_cxx() { echo "g++ -mx32"; }

build_x32() {
  local out="$REPO_ROOT/build/deps/libuv-x32"
  log "x32 build -> $out inside $X32_IMAGE"
  [[ -d "$SRC_DIR" ]] || die "source not fetched (run fetch first)"
  rm -rf "$out"
  mkdir -p "$out"
  podman run --rm \
    -v "$SRC_DIR":/src:ro \
    -v "$out":/out \
    -e CORK_JOBS="$JOBS" \
    -e X32_SRC=/src -e X32_OUT=/out \
    -w /tmp \
    "$X32_IMAGE" /bin/bash -c '
      set -euo pipefail
      export CC="gcc -mx32" CXX="g++ -mx32"
      export CFLAGS="-O2 -g -fPIC -D_GNU_SOURCE"
      cmake -S /src -B /out \
        -DCMAKE_SYSTEM_NAME=Linux \
        -DCMAKE_SYSTEM_PROCESSOR=x86_64 \
        -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++ \
        -DCMAKE_C_FLAGS="-mx32 -O2 -g -fPIC -D_GNU_SOURCE" \
        -DCMAKE_EXE_LINKER_FLAGS="-mx32" \
        -DCMAKE_SHARED_LINKER_FLAGS="-mx32" \
        -DCMAKE_MODULE_LINKER_FLAGS="-mx32" \
        -DCMAKE_STATIC_LINKER_FLAGS="" \
        -DCMAKE_BUILD_TYPE=RelWithDebInfo \
        -DBUILD_TESTING=ON >/dev/null
      echo "configured targets:"; cmake --build /out --target help 2>/dev/null | grep -i 'uv_run_tests' || true
      cmake --build /out --target uv_a -j "$CORK_JOBS"
      cmake --build /out --target uv_run_tests_a -j "$CORK_JOBS" || \
        cmake --build /out --target uv_run_tests -j "$CORK_JOBS"
      mkdir -p /out/include
      cp -r /src/include/uv /out/include/ 2>/dev/null || true
      cp /src/include/uv.h /out/include/ 2>/dev/null || true
      echo "x32 libuv built:"; ls -1 /out/*.a
    '
  log "x32 libuv -> $out"
}

# ---- run upstream uv_run_tests under x32 -----------------------------------
run_x32_tests() {
  local out="$REPO_ROOT/build/deps/libuv-x32"
  [[ -d "$out" ]] || die "x32 build missing; run: $0 x32"
  local bin
  bin="$(find "$out" -maxdepth 2 -name 'uv_run_tests_a' -type f | head -1)"
  [[ -n "$bin" ]] || die "uv_run_tests_a not found under $out"
  log "running $(basename "$bin") under x32 ($X32_IMAGE)"
  # libuv refuses to run as root, and the image is root by default, so drop
  # privileges. The tests read test/fixtures/... relative to the source dir, so
  # we mount a private copy of the source tree writable by the test user. The
  # raw TAP output is saved under $out so Track 2 status can quote it.
  local tap="$out/uv_run_tests.x32.tap"
  podman run --rm \
    -v "$out":/out \
    -v "$SRC_DIR":/src:ro \
    "$X32_IMAGE" /bin/bash -c '
      set -e
      id uvtest >/dev/null 2>&1 || useradd -m uvtest 2>/dev/null || useradd uvtest
      mkdir -p /work && cp -a /src /work/src && chown -R uvtest:uvtest /work
      cd /work/src
      python3 - <<"PY"
import os, pwd
pw = pwd.getpwnam("uvtest")
os.setgroups([]); os.setgid(pw.pw_gid); os.setuid(pw.pw_uid)
os.execv("/out/uv_run_tests_a", ["/out/uv_run_tests_a"])
PY
    ' | tee "$tap"
  # uv_run_tests_a returns non-zero when any sub-test fails; parse TAP to find
  # the failing test names. A few fs tests fail under overlayfs because they
  # require the fixture tree and kernel support the container does not expose;
  # record them and continue so the important signal (xfail/pass split) lands
  # in docs/track2-status.md.
  local failures
  failures="$(grep -E '^not ok ' "$tap" | sed 's/^not ok [0-9]* - //' | tr '\n' ' ')"
  if [[ -n "$failures" ]]; then
    log "some x32 tests failed: $failures"
    log "full TAP at $tap"
    return 1
  fi
  log "uv_run_tests_a PASSED on x32"
}

main() {
  local target="${1:-all}"
  case "$target" in
    fetch)      fetch_source ;;
    host)       fetch_source; build_host ;;
    x32)        fetch_source; build_x32 ;;
    x32-tests)  fetch_source; build_x32; run_x32_tests ;;
    all)        fetch_source; build_host; build_x32; run_x32_tests ;;
    *)          die "unknown target '$target' (host|all|x32|x32-tests|fetch)" ;;
  esac
}

main "$@"
