#!/usr/bin/env bash
#
# sync-node-tests.sh — Pin & vendor the upstream nodejs/node test sources used
# by the Cork compatibility harness (Track 4, Step 1).
#
# Performs a blobless, sparse checkout of the official Node.js repository into
# tests/vendor/node, then records the exact tag in
# tests/node-compat/UPSTREAM_VERSION.
#
# Usage:
#   scripts/sync-node-tests.sh [NODE_TAG]
#
#   NODE_TAG defaults to the latest real v24.x LTS tag, but may be overridden
#   either positionally ($1) or via the NODE_TAG environment variable.
#
# Notes:
#   * tests/vendor/ is gitignored — vendored sources are never committed.
#   * The checkout is re-created from scratch on every run so that a version
#     bump can never leave stale files behind.
#
set -euo pipefail

# --- Resolve repository root (works from anywhere) ---------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

UPSTREAM_URL="${NODE_REPO_URL:-https://github.com/nodejs/node.git}"

# Latest real Node.js v24 LTS tag (verified via
#   git ls-remote --tags https://github.com/nodejs/node.git
# ). Kept as the default; override with $1 or $NODE_TAG.
DEFAULT_NODE_TAG="v24.22.3"
NODE_TAG="${1:-${NODE_TAG:-${DEFAULT_NODE_TAG}}}"

VENDOR_DIR="${REPO_ROOT}/tests/vendor"
NODE_DIR="${VENDOR_DIR}/node"
VERSION_FILE="${REPO_ROOT}/tests/node-compat/UPSTREAM_VERSION"

# Sparse paths we actually need for the harness. Everything else (src/, deps/,
# tools/, ...) is excluded so the checkout stays small.
SPARSE_PATHS=(
  test/common
  test/fixtures
  test/parallel
  test/sequential
  test/es-module
  test/wpt
  test/js-native-api
  test/node-api
)

log()  { printf '\033[1;34m[sync]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[sync]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[sync] error:\033[0m %s\n' "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || die "git is required but was not found on PATH"

log "Upstream : ${UPSTREAM_URL}"
log "Tag      : ${NODE_TAG}"
log "Vendor   : ${NODE_DIR}"

# --- Fresh clone -------------------------------------------------------------
if [[ -e "${NODE_DIR}" ]]; then
  log "Removing previous checkout at ${NODE_DIR}"
  rm -rf "${NODE_DIR}"
fi
mkdir -p "${VENDOR_DIR}"

log "Cloning (blobless + sparse)…"
git clone \
  --depth 1 \
  --filter=blob:none \
  --sparse \
  --branch "${NODE_TAG}" \
  "${UPSTREAM_URL}" \
  "${NODE_DIR}"

cd "${NODE_DIR}"

# --- Sparse checkout of the test tree ---------------------------------------
log "Configuring sparse-checkout (${#SPARSE_PATHS[@]} paths)…"
git sparse-checkout set --cone "${SPARSE_PATHS[@]}"

# --- Sanity check ------------------------------------------------------------
required=(
  "test/common/index.js"
  "test/parallel"
  "test/sequential"
)
for rel in "${required[@]}"; do
  if [[ ! -e "${rel}" ]]; then
    die "expected vendored path '${rel}' is missing after sparse checkout — tag '${NODE_TAG}' may be invalid or moved"
  fi
done

# What did we actually resolve? Use the checked-out commit for the record.
COMMIT="$(git rev-parse HEAD)"
RESOLVED_TAG="$(git describe --tags --exact-match 2>/dev/null || echo "${NODE_TAG}")"

# --- Record the version ------------------------------------------------------
mkdir -p "$(dirname "${VERSION_FILE}")"
{
  printf '%s\n' "${RESOLVED_TAG}"
} > "${VERSION_FILE}"

log "Vendored ${RESOLVED_TAG} @ ${COMMIT:0:12}"
log "Recorded version in ${VERSION_FILE#"${REPO_ROOT}/"}"

# --- Summary -----------------------------------------------------------------
file_count="$(find test -type f | wc -l | tr -d ' ')"
log "Done — ${file_count} files under ${NODE_DIR#"${REPO_ROOT}/"}/test"
