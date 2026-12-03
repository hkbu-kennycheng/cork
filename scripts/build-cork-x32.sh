#!/usr/bin/env bash
# Configure + build + test Cork for the x32 ABI inside the x32 container.
#
# Usage:
#   scripts/build-cork-x32.sh [configure|build|test|all]   (default: all)
#
# The build tree lands in build-x32/ (gitignored). Requires the pinned libuv
# x32 build to exist (scripts/build-libuv-x32.sh x32).
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
X32_IMAGE="${CORK_X32_IMAGE:-docker.io/kennycheng/gentoo-stage4:x32-openrc}"
JOBS="${CORK_JOBS:-$(nproc 2>/dev/null || echo 4)}"
BUILD_DIR="$REPO_ROOT/build-x32"
LIBUV_DIR="$REPO_ROOT/build/deps/libuv-x32"

[[ -d "$LIBUV_DIR" ]] || { echo "missing $LIBUV_DIR; run scripts/build-libuv-x32.sh x32 first" >&2; exit 1; }

CORK_ENABLE_RUST="${CORK_ENABLE_RUST:-ON}"
RUST_CMAKE_ARGS="-DCORK_ENABLE_RUST=${CORK_ENABLE_RUST}"
build_rust_x32() {
  if [[ "$CORK_ENABLE_RUST" != "ON" ]]; then return 0; fi
  export PATH="${HOME}/.cargo/bin:${PATH}"
  mkdir -p "$BUILD_DIR"
  cargo build --manifest-path "$REPO_ROOT/rust/cork_rust/Cargo.toml" \
    --target-dir "$BUILD_DIR/rust-target" --release --target x86_64-unknown-linux-gnux32
  RUST_CMAKE_ARGS="-DCORK_ENABLE_RUST=ON -DCORK_RUST_PREBUILT_LIB=/cork/build-x32/rust-target/x86_64-unknown-linux-gnux32/release/libcork_rust.a"
}

target="${1:-all}"
run() { podman run --rm -v "$REPO_ROOT":/cork -w /cork "$X32_IMAGE" /bin/bash -c "$1"; }

case "$target" in
  configure)
    rm -rf "$BUILD_DIR"
    build_rust_x32
    run "cmake -S /cork -B /cork/build-x32 \
          -DCMAKE_BUILD_TYPE=RelWithDebInfo \
          -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++ \
          -DCMAKE_C_FLAGS='-mx32 -O2 -g' \
          -DCMAKE_CXX_FLAGS='-mx32 -O2 -g' \
          -DCMAKE_EXE_LINKER_FLAGS='-mx32' \
          -DCMAKE_SHARED_LINKER_FLAGS='-mx32' \
          -DCMAKE_MODULE_LINKER_FLAGS='-mx32' \
          -DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER \
          -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY \
          -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY \
          -DCORK_ABI=x32 \
          -DCORK_LIBUV_BUILD_DIR=/cork/build/deps/libuv-x32 \
          ${RUST_CMAKE_ARGS}"
    ;;
  build)
    run "cmake --build /cork/build-x32 -j $JOBS"
    ;;
  test)
    run "ctest --test-dir /cork/build-x32 --output-on-failure"
    ;;
  all)
    rm -rf "$BUILD_DIR"
    build_rust_x32
    run "cmake -S /cork -B /cork/build-x32 \
          -DCMAKE_BUILD_TYPE=RelWithDebInfo \
          -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++ \
          -DCMAKE_C_FLAGS='-mx32 -O2 -g' \
          -DCMAKE_CXX_FLAGS='-mx32 -O2 -g' \
          -DCMAKE_EXE_LINKER_FLAGS='-mx32' \
          -DCMAKE_SHARED_LINKER_FLAGS='-mx32' \
          -DCMAKE_MODULE_LINKER_FLAGS='-mx32' \
          -DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER \
          -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY \
          -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY \
          -DCORK_ABI=x32 \
          -DCORK_LIBUV_BUILD_DIR=/cork/build/deps/libuv-x32 \
          ${RUST_CMAKE_ARGS} && \
        cmake --build /cork/build-x32 -j $JOBS && \
        ctest --test-dir /cork/build-x32 --output-on-failure"
    ;;
  *) echo "unknown target '$target' (configure|build|test|all)" >&2; exit 1 ;;
esac