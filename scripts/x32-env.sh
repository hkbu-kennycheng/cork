#!/usr/bin/env bash
# =============================================================================
# Cork — x32 build environment helper
# =============================================================================
# Usage:
#   scripts/x32-env.sh build            # build the cork-x32-builder image
#   scripts/x32-env.sh verify           # run the ABI gate inside the image
#   scripts/x32-env.sh shell            # interactive shell in the image
#   scripts/x32-env.sh run -- CMD ARGS  # run CMD inside the image (repo mounted)
#
# Notes:
#   - Works with podman (preferred) or docker (auto-detected).
#   - The repo root is bind-mounted at /cork inside the container.
# =============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="cork-x32-builder:latest"
DOCKERFILE="${REPO_ROOT}/docker/Dockerfile.x32"

# Pick a container runtime.
if command -v podman >/dev/null 2>&1; then
  CTN="podman"
elif command -v docker >/dev/null 2>&1; then
  CTN="docker"
else
  echo "ERROR: neither podman nor docker found in PATH." >&2
  exit 1
fi

build() {
  echo "==> Building ${IMAGE} from ${DOCKERFILE}"
  # x32 images are built with a plain build; no --privileged required.
  "${CTN}" build -f "${DOCKERFILE}" -t "${IMAGE}" "$(dirname "${DOCKERFILE}")"
}

verify() {
  echo "==> ABI verification gate inside ${IMAGE}"
  "${CTN}" run --rm --arch=x32 "${IMAGE}" bash -ec '
    set -e
    echo "--- compiler targets ---"
    gcc -dumpmachine
    g++ -dumpmachine
    echo "--- C x32 compile+exec ---"
    echo "int main(){return 0;}" | gcc -mx32 -x c - -o /tmp/test_x32
    file /tmp/test_x32
    file /tmp/test_x32 | grep -q "ELF 32-bit LSB.*x86-64"
    /tmp/test_x32
    echo "--- C++20 x32 compile+exec ---"
    printf "#include <ranges>\nint main(){return 0;}\n" | g++ -std=c++20 -mx32 -x c++ - -o /tmp/test_cxx20
    file /tmp/test_cxx20 | grep -q "ELF 32-bit LSB.*x86-64"
    /tmp/test_cxx20
    echo "--- tools ---"
    for t in cmake ninja python3 ruby perl bison flex gperf pkg-config file gdb git; do
      command -v "$t" >/dev/null || { echo "MISSING: $t" >&2; exit 1; }
    done
    cmake --version | head -1
    ninja --version
    echo "ALL ABI CHECKS PASSED"
  '
}

shell() {
  exec "${CTN}" run --rm -it \
    -v "${REPO_ROOT}:/cork:Z" \
    -w /cork \
    "${IMAGE}" bash -l
}

run() {
  # x32-env.sh run -- <cmd> [args...]
  [[ "${1:-}" == "--" ]] && shift
  exec "${CTN}" run --rm \
    -v "${REPO_ROOT}:/cork:Z" \
    -w /cork \
    "${IMAGE}" "$@"
}

case "${1:-}" in
  build)   shift; build "$@" ;;
  verify)  shift; verify "$@" ;;
  shell)   shift; shell "$@" ;;
  run)     shift; run "$@" ;;
  *)
    sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 1 ;;
esac
