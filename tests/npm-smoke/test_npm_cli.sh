#!/usr/bin/env bash
# End-to-end smoke test for bundled `cork npm` and `cork npx` CLI workflows.
#
# Usage:
#   bash tests/npm-smoke/test_npm_cli.sh /path/to/cork
#
# Optional env:
#   NPM_VERSION       (default: 10.9.2)
#   NPM_TARBALL_PATH  (path to pre-fetched npm-<version>.tgz for offline/QEMU runs)
set -euo pipefail

CORK_BIN="${1:?Usage: $0 /path/to/cork}"
if [ ! -x "${CORK_BIN}" ]; then
  echo "error: cork binary not executable: ${CORK_BIN}" >&2
  exit 1
fi
CORK_BIN="$(cd "$(dirname "${CORK_BIN}")" && pwd)/$(basename "${CORK_BIN}")"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NPM_VERSION="${NPM_VERSION:-10.9.2}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cork-npm-cli-smoke.XXXXXX")"
trap 'rm -rf "${TMP_DIR}"' EXIT

# 1. Stage a portable Cork prefix with bundled npm & npx
PREFIX="${TMP_DIR}/prefix"
mkdir -p "${PREFIX}/bin"
cp "${CORK_BIN}" "${PREFIX}/bin/cork"
chmod +x "${PREFIX}/bin/cork"
ln -sf "${PREFIX}/bin/cork" "${PREFIX}/bin/node"
NPM_VERSION="${NPM_VERSION}" bash "${REPO_ROOT}/scripts/bundle-npm.sh" "${PREFIX}"

export PATH="${PREFIX}/bin:${PATH}"
export npm_config_cache="${TMP_DIR}/npm-cache"
export npm_config_update_notifier="false"
export npm_config_fund="false"
export npm_config_audit="false"

echo "[npm-cli-smoke] 1. Verifying cork npm / bin/npm / cork npx / bin/npx --version..."
V1="$("${PREFIX}/bin/cork" npm --version)"
V2="$("${PREFIX}/bin/npm" --version)"
V3="$("${PREFIX}/bin/cork" npx --version)"
V4="$("${PREFIX}/bin/npx" --version)"
[ "${V1}" = "${NPM_VERSION}" ] || { echo "FAIL: cork npm --version got '${V1}'" >&2; exit 1; }
[ "${V2}" = "${NPM_VERSION}" ] || { echo "FAIL: bin/npm --version got '${V2}'" >&2; exit 1; }
[ "${V3}" = "${NPM_VERSION}" ] || { echo "FAIL: cork npx --version got '${V3}'" >&2; exit 1; }
[ "${V4}" = "${NPM_VERSION}" ] || { echo "FAIL: bin/npx --version got '${V4}'" >&2; exit 1; }

# 2. Stage a local project with a local dependency + CLI bin
APP_DIR="${TMP_DIR}/app"
mkdir -p "${APP_DIR}/node_modules/.bin" "${APP_DIR}/node_modules/hello-cork-pkg/bin"
cat <<'PKGJSON' > "${APP_DIR}/package.json"
{
  "name": "cork-smoke-app",
  "version": "1.0.0",
  "private": true
}
PKGJSON
cat <<'DEPPKG' > "${APP_DIR}/node_modules/hello-cork-pkg/package.json"
{
  "name": "hello-cork-pkg",
  "version": "1.0.0",
  "main": "index.js",
  "bin": {
    "hello-cork": "bin/hello-cork.js"
  }
}
DEPPKG
cat <<'DEPIDX' > "${APP_DIR}/node_modules/hello-cork-pkg/index.js"
'use strict';
module.exports = { greeting: 'hello from cork npm' };
DEPIDX
cat <<'DEPBIN' > "${APP_DIR}/node_modules/hello-cork-pkg/bin/hello-cork.js"
#!/usr/bin/env node
'use strict';
const { greeting } = require('../index.js');
console.log(`${greeting} (${process.argv.slice(2).join(',')})`);
DEPBIN
chmod +x "${APP_DIR}/node_modules/hello-cork-pkg/bin/hello-cork.js"
ln -sf "../hello-cork-pkg/bin/hello-cork.js" "${APP_DIR}/node_modules/.bin/hello-cork"

(
  cd "${APP_DIR}"

  echo "[npm-cli-smoke] 2. Verifying cork npm prefix..."
  PFX="$("${PREFIX}/bin/cork" npm prefix)"
  [ "${PFX}" = "${APP_DIR}" ] || { echo "FAIL: npm prefix got '${PFX}', expected '${APP_DIR}'" >&2; exit 1; }

  echo "[npm-cli-smoke] 3. Verifying cork npm pkg set / get..."
  "${PREFIX}/bin/cork" npm pkg set scripts.check="cork -e \"console.log('script-ok:' + require('hello-cork-pkg').greeting)\""
  GOT="$("${PREFIX}/bin/cork" npm pkg get scripts.check)"
  echo "  scripts.check = ${GOT}"
  echo "${GOT}" | grep -q "script-ok" || { echo "FAIL: npm pkg get mismatch: ${GOT}" >&2; exit 1; }

  echo "[npm-cli-smoke] 4. Verifying cork npm run check..."
  RUN_OUT="$("${PREFIX}/bin/cork" npm run --silent check)"
  echo "  npm run check = ${RUN_OUT}"
  [ "${RUN_OUT}" = "script-ok:hello from cork npm" ] || { echo "FAIL: npm run output '${RUN_OUT}'" >&2; exit 1; }

  echo "[npm-cli-smoke] 5. Verifying cork npx --no-install hello-cork..."
  NPX_OUT="$("${PREFIX}/bin/cork" npx --no-install hello-cork a b)"
  echo "  npx output = ${NPX_OUT}"
  [ "${NPX_OUT}" = "hello from cork npm (a,b)" ] || { echo "FAIL: npx output '${NPX_OUT}'" >&2; exit 1; }
)

echo "[npm-cli-smoke] PASS: all cork npm / cork npx end-to-end checks succeeded!"
