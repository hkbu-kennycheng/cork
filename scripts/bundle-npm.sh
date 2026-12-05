#!/usr/bin/env bash
# Bundle pinned npm + bin/npm & bin/npx wrappers into a Cork distribution tree.
#
# Usage:
#   scripts/bundle-npm.sh <dist-dir> [--skip-verify]
#
# Environment variables:
#   NPM_VERSION       Pinned npm release (default: 10.9.2, matching Node v22.11.0)
#   NPM_TARBALL_PATH  Optional pre-downloaded npm-<version>.tgz path
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <dist-dir> [--skip-verify]" >&2
  exit 2
fi

DIST_DIR="$1"
SKIP_VERIFY="0"
if [ "${2:-}" = "--skip-verify" ]; then
  SKIP_VERIFY="1"
fi

NPM_VERSION="${NPM_VERSION:-10.9.2}"
NPM_URL="https://registry.npmjs.org/npm/-/npm-${NPM_VERSION}.tgz"

mkdir -p "${DIST_DIR}/bin" "${DIST_DIR}/lib/node_modules"

TARBALL="${NPM_TARBALL_PATH:-}"
TMP_TARBALL=""
if [ -z "${TARBALL}" ]; then
  TMP_TARBALL="$(mktemp /tmp/cork-npm-XXXXXX.tgz)"
  trap 'rm -f "${TMP_TARBALL}"' EXIT
  echo "==> Downloading npm@${NPM_VERSION} from ${NPM_URL}"
  curl -fsSL "${NPM_URL}" -o "${TMP_TARBALL}"
  TARBALL="${TMP_TARBALL}"
fi

rm -rf "${DIST_DIR}/lib/node_modules/npm"
mkdir -p "${DIST_DIR}/lib/node_modules/npm"
tar -xzmf "${TARBALL}" --no-same-owner --strip-components=1 -C "${DIST_DIR}/lib/node_modules/npm"

if [ ! -f "${DIST_DIR}/lib/node_modules/npm/bin/npm-cli.js" ] || \
   [ ! -f "${DIST_DIR}/lib/node_modules/npm/bin/npx-cli.js" ]; then
  echo "error: extracted npm archive is missing bin/npm-cli.js or bin/npx-cli.js" >&2
  exit 1
fi

cat > "${DIST_DIR}/bin/npm" <<'EOF'
#!/bin/sh
set -e
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
exec "${SCRIPT_DIR}/cork" "${SCRIPT_DIR}/../lib/node_modules/npm/bin/npm-cli.js" "$@"
EOF

cat > "${DIST_DIR}/bin/npx" <<'EOF'
#!/bin/sh
set -e
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
exec "${SCRIPT_DIR}/cork" "${SCRIPT_DIR}/../lib/node_modules/npm/bin/npx-cli.js" "$@"
EOF

chmod +x "${DIST_DIR}/bin/npm" "${DIST_DIR}/bin/npx"

if [ "${SKIP_VERIFY}" != "1" ] && [ -x "${DIST_DIR}/bin/cork" ]; then
  echo "==> Verifying bundled npm & npx in ${DIST_DIR}"
  V_NPM="$("${DIST_DIR}/bin/npm" --version)"
  V_NPX="$("${DIST_DIR}/bin/npx" --version)"
  V_CNPM="$("${DIST_DIR}/bin/cork" npm --version)"
  V_CNPX="$("${DIST_DIR}/bin/cork" npx --version)"
  echo "  bin/npm --version      = ${V_NPM}"
  echo "  bin/npx --version      = ${V_NPX}"
  echo "  bin/cork npm --version = ${V_CNPM}"
  echo "  bin/cork npx --version = ${V_CNPX}"
  for got in "${V_NPM}" "${V_NPX}" "${V_CNPM}" "${V_CNPX}"; do
    if [ "${got}" != "${NPM_VERSION}" ]; then
      echo "error: expected npm ${NPM_VERSION}, got '${got}'" >&2
      exit 1
    fi
  done
fi
