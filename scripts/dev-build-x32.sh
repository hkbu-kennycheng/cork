#!/usr/bin/env bash
# Dev helper: configure + build + test Cork x32 inside the container.
# Assumes deps/webkit, build/jsc-x32, build/deps, tests/vendor are symlinked
# into the worktree (gitignored).
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${CORK_X32_IMAGE:-cork-x32-builder:latest}"
JOBS="${CORK_JOBS:-$(nproc 2>/dev/null || echo 4)}"

# The worktree symlinks (deps/webkit, build/jsc-x32, build/deps, tests/vendor)
# point at absolute host paths outside $REPO_ROOT. Bind-mount the shared
# workspace at its absolute path so those symlinks resolve inside the container.
SHARED="/home/kenny/workspace/cork"
podman run --rm -v "$REPO_ROOT":/cork -v "$SHARED":"$SHARED":ro \
  -w /cork "$IMAGE" /bin/bash -c "
  set -e
  if [ ! -f build-x32/CMakeCache.txt ]; then
    cmake -S /cork -B /cork/build-x32 \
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
      -DCORK_ENABLE_JSC=ON \
      -DCORK_JSC_BUILD_DIR=/cork/build/jsc-x32 \
      -DCORK_LIBUV_BUILD_DIR=/cork/build/deps/libuv-x32
  fi
  cmake --build /cork/build-x32 -j $JOBS
  if [ \"${1:-}\" = test ]; then ctest --test-dir /cork/build-x32 --output-on-failure; fi
"
