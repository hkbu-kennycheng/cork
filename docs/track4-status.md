# Track 4 Status — Upstream Node.js Compatibility Harness

Branch: `feat/node-compat-harness`

## Deliverables

### Step 1 — Pinned & vendored upstream tests — DONE
- `scripts/sync-node-tests.sh`: blobless (`--filter=blob:none`) sparse clone of
  `nodejs/node` into `tests/vendor/node`, cone sparse-checkout of the 8 required
  paths (`test/common`, `fixtures`, `parallel`, `sequential`, `es-module`,
  `wpt`, `js-native-api`, `node-api`).
- Pinned tag: **v24.22.3** — verified as the latest real official v24.x LTS tag
  via `git ls-remote --tags https://github.com/nodejs/node.git` (v24.22.3 is the
  newest v24 tag; v26.13.1 exists but is Current, not LTS). Override with
  `scripts/sync-node-tests.sh <tag>` or `$NODE_TAG`.
- `tests/node-compat/UPSTREAM_VERSION` records the synced version.
- Verified locally: full sync completes in ~34s, 9,990 vendored files.
  `tests/vendor/` is gitignored — no vendored files are committed.

### Step 2 — Bring-up preload & runner config — DONE
- `tests/node-compat/preload.js`: `--require` shim that fills in the properties
  `test/common/index.js` reads eagerly (`process.features.*`,
  `process.config.variables.*`, `process.config.target_defaults`) with
  conservative defaults (no i18n, no inspector, asan/ubsan off). Purely additive:
  native Cork values are never overwritten.
- `tests/node-compat/config.json`: `upstreamVersion`, `defaults`
  (`timeoutMs: 30000`, `timeoutScale: 4`, env), `unsupportedFlags` (the 6 flags
  in the plan), `flagMap` (`--expose-gc`), 4 categorized `skip` rule groups
  (`x32-va-limit`, `v8-only`, `unimplemented-inspector`, `timing-sensitive`)
  with glob patterns derived from the actual v24.22.3 tree (1,008 tests carry
  `// Flags:` headers), and all 5 onboarding waves with `phase` metadata.

### Step 3 — Declarative compatibility runner — DONE
- `tests/node-compat/run.py` (Python 3, stdlib only):
  - `// Flags:` / `// Env:` header parsing (mirrors `parseTestMetadata` in
    upstream `test/common/index.js`).
  - Unsupported-flag auto-skip recorded as `skipped: flag:<flag>`; `--expose-gc`
    mapped via `flagMap`; legacy `--expose_gc` alias dropped.
  - `--preload` (default: config `preload`), `--no-preload`, `--timeout-scale`,
    `--timeout-ms`, `--jobs`, `--filter`, `--wave`, `--dry-run`,
    `--update-baseline`, `--arch-mode {x86_64,x32}` (selects default binary).
  - Isolated `TMPDIR` + `NODE_TEST_DIR` per test (upstream `common/tmpdir.js`
    writes under `NODE_TEST_DIR`); exit code 4 → SKIP (upstream convention).
  - Parallel (ThreadPoolExecutor) for `parallel`/`es-module`/`wpt`; serial for
    `sequential` and `--suite all`.
  - Regression (`PASS -> FAIL/TIMEOUT/ERROR/MISSING`) and XPASS
    (`FAIL/... -> PASS`) detection vs `baseline-<suite>.txt`; non-zero exit
    on deviations (unless `--no-strict`).
  - JSON report `report-<suite>.json` + pass-rate summary printout.
- `tests/node-compat/test_runner_self.py`: 23 unittest cases (also pytest-compatible)
  covering flag/env parsing, unsupported-flag skips, `--expose-gc` mapping,
  all skip-rule categories, wave matching, timeout, missing-binary ERROR,
  baseline round-trip, regression/XPASS/missing detection, dry-run against the
  vendored tree, and a live Wave 1 run against the system `node`.
  **Result: 23/23 pass.**

### Step 4 — Phase 5–6 scaffolds & dual-target CI — DONE
- `.github/workflows/ci.yml`: dual-target matrix per the rule:
  - **Build A**: native x86_64, clang + ASan/UBSan.
  - **Build B**: `linux-x32` via `docker/Dockerfile.x32` (buildx + gha cache).
  - Both run ABI tests (`ctest -R abi`), unit tests (`ctest -L unit`), and the
    wave compatibility suites. Wave 1 is blocking; waves 2+ report-only until
    their phases go green. A third job runs the runner self-tests.
  - Note: `docker/Dockerfile.x32` is owned by another track; `ci.yml` references
    it as documented.
- `scripts/build-napi-tests-x32.sh`: discovers all `.c` fixtures under
  `test/js-native-api` + `test/node-api`, generates a CMake/Ninja project
  compiling each to a `.node` module with `-mx32 -shared -fPIC` (gcc/ninja
  pipeline validated on the host; `x32-gcc`/`NODE_INCLUDE` are the Phase-6
  integration points — headers aren't vendored by the sparse checkout).
- `scripts/profile-x32-memory.sh`: samples `/proc/<pid>/maps` + `VmSize`/`VmRSS`
  on an interval (or launches the command itself), reporting region count,
  >1 MiB inter-region gaps, largest-region ratio, and an optional `--json`
  export for CI time-series diffing. Verified against live processes.

## Verification log
- `scripts/sync-node-tests.sh` — clean run, `UPSTREAM_VERSION` = `v24.22.3`.
- `python3 tests/node-compat/test_runner_self.py` — **23 passed, 0 failed**.
- Wave 1 against system `node v24.14.0`: 35 executed, 34 PASS, 1 FAIL, 9 rule
  skips → 97.14% (the single failure is a known upstream deep-equality edge
  case unrelated to the harness).
- The Wave 1 system-node result is kept as a *reference snapshot* in
  `tests/node-compat/reference-node-v24-parallel.txt` (informational only).
  It is deliberately **not** committed as `baseline-parallel.txt`: a
  node-produced baseline would make early Cork CI red with false "PASS -> FAIL"
  regressions. Real baselines are generated from actual Cork runs via
  `--update-baseline` (guarded by `CommittedBaselinePolicyTests`).

## Known gaps / follow-ups
- `--arch-mode` selects the default binary; actual x32 binary paths are
  placeholders (`build-x32/cork`) until the x32 build lands.
- N-API builds require Node headers (`NODE_INCLUDE`); the sparse checkout
  excludes `src/` by design.
- Wave pattern globs in `config.json` are starting heuristics; they should be
  re-tuned once real Cork failures are visible (wave membership is the point of
  progressive onboarding, not a fixed contract).
