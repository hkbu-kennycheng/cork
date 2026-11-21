#!/usr/bin/env bash
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${CORK_X32_IMAGE:-cork-x32-builder:latest}"
SHARED="/home/kenny/workspace/cork"

podman run --rm -v "$REPO_ROOT":/cork -v "$SHARED":"$SHARED":ro -w /cork "$IMAGE" /bin/bash -c "
  set -e
  mkdir -p /cork/build-x32
  gcc -mx32 -O2 -g -fPIC -shared \
    -I/cork/src/napi \
    -I/cork/build/deps/libuv-x32/include \
    /cork/tests/napi/addon_x32_test.c \
    -o /cork/build-x32/addon_x32_test.node
  file /cork/build-x32/addon_x32_test.node
  /cork/build-x32/cork /cork/tests/napi/test_napi_addon.js
"
