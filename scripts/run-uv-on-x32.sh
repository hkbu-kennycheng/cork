#!/usr/bin/env bash
# Compile + run tests/abi/test_uv_on_x32.cpp against the libuv-x32 build made by
# scripts/build-libuv-x32.sh. Used both by hand and by the docs/track2-status.md
# evidence collector.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$REPO_ROOT/build/deps/libuv-x32}"
X32_IMAGE="${CORK_X32_IMAGE:-docker.io/kennycheng/gentoo-stage4:x32-openrc}"
[[ -d "$OUT" ]] || { echo "missing $OUT; run scripts/build-libuv-x32.sh x32 first" >&2; exit 1; }
# Use a scratch dir for the built binary so the source tree stays read-only.
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp "$REPO_ROOT/tests/abi/test_uv_on_x32.cpp" "$WORK/test_uv_on_x32.cpp"
podman run --rm \
  -v "$WORK":/work \
  -v "$OUT":/out:ro \
  "$X32_IMAGE" /bin/bash -c '
    set -e
    g++ -mx32 -std=c++20 -O2 -Wall -Wextra \
      -I/out/include \
      /work/test_uv_on_x32.cpp \
      /out/libuv.a -o /work/uv_on_x32 -lpthread -ldl -lrt
    /work/uv_on_x32
  '