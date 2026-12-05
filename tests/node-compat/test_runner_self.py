#!/usr/bin/env python3
"""Self-tests for the Cork node-compat runner (tests/node-compat/run.py).

Runs with either ``pytest`` or the stdlib ``unittest`` runner:

    python3 tests/node-compat/test_runner_self.py
    pytest tests/node-compat/test_runner_self.py

Covers:
  * ``// Flags:`` / ``// Env:`` directive parsing
  * unsupported-flag auto-skip and ``--expose-gc`` mapping
  * skip-rule matching (x32-va-limit, v8-only, ...)
  * timeout handling
  * baseline regression (PASS->FAIL) and XPASS (FAIL->PASS) detection
  * baseline round-trip
  * a dry-run against the synced tests/vendor/node tree
  * a real Wave 1 run against the system ``node`` (or a mock binary)
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))

import run as nc  # noqa: E402

VENDOR = REPO_ROOT / "tests" / "vendor" / "node"
CONFIG = nc.load_config(HERE / "config.json")


def _write(dir_: Path, name: str, body: str) -> Path:
    p = dir_ / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(textwrap.dedent(body), encoding="utf-8")
    return p


class DirectiveParsingTests(unittest.TestCase):
    def test_flags_parsed(self):
        with tempfile.TemporaryDirectory() as td:
            p = _write(Path(td), "t.js", """\
                // Flags: --expose-internals --no-warnings
                // Env: FOO=bar BAZ=qux
                'use strict';
            """)
            flags, envs = nc.parse_directives(p)
            self.assertEqual(flags, ["--expose-internals", "--no-warnings"])
            self.assertEqual(envs, {"FOO": "bar", "BAZ": "qux"})

    def test_no_directives(self):
        with tempfile.TemporaryDirectory() as td:
            p = _write(Path(td), "t.js", "// nothing\nconsole.log(1);\n")
            flags, envs = nc.parse_directives(p)
            self.assertEqual(flags, [])
            self.assertEqual(envs, {})

    def test_env_only(self):
        with tempfile.TemporaryDirectory() as td:
            p = _write(Path(td), "t.js", "// Env: A=1\n")
            flags, envs = nc.parse_directives(p)
            self.assertEqual(flags, [])
            self.assertEqual(envs, {"A": "1"})


class FlagHandlingTests(unittest.TestCase):
    def test_unsupported_match_with_value(self):
        bad = nc.first_unsupported_flag(
            ["--no-warnings", "--max-old-space-size=512", "--cpu-prof"],
            CONFIG["unsupportedFlags"],
        )
        self.assertIsNotNone(bad)
        self.assertEqual(bad[0], "--max-old-space-size=512")
        self.assertEqual(bad[1], "--max-old-space-size")

    def test_unsupported_none(self):
        self.assertIsNone(
            nc.first_unsupported_flag(["--no-warnings", "--expose-gc"], CONFIG["unsupportedFlags"])
        )

    def test_expose_gc_mapping(self):
        mapped = nc.map_flags(["--expose-gc", "--no-warnings"], CONFIG["flagMap"])
        self.assertEqual(mapped, ["--expose-gc", "--no-warnings"])

    def test_legacy_expose_gc_alias_mapped(self):
        mapped = nc.map_flags(["--expose_gc", "--no-warnings"], CONFIG["flagMap"])
        self.assertEqual(mapped, ["--expose-gc", "--no-warnings"])


class SkipRuleTests(unittest.TestCase):
    def test_x32_rule(self):
        hit = nc.match_skip("test/parallel/test-heap-limits-something.js", CONFIG["skip"])
        self.assertIsNotNone(hit)
        self.assertEqual(hit[0], "x32-va-limit")

    def test_v8_rule(self):
        hit = nc.match_skip("test/parallel/test-v8-flags.js", CONFIG["skip"])
        self.assertEqual(hit[0], "v8-only")

    def test_inspector_rule(self):
        hit = nc.match_skip("test/parallel/test-inspector-session.js", CONFIG["skip"])
        self.assertEqual(hit[0], "unimplemented-inspector")

    def test_no_match(self):
        self.assertIsNone(nc.match_skip("test/parallel/test-assert.js", CONFIG["skip"]))

    def test_wave_matching(self):
        wave = CONFIG["waves"]["wave1-primitives"]
        self.assertTrue(nc.match_wave("test/parallel/test-assert.js", wave))
        self.assertFalse(nc.match_wave("test/parallel/test-net-connect.js", wave))


class BaselineTests(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "baseline-x.txt"
            results = [
                nc.Result("test/parallel/a.js", nc.PASS),
                nc.Result("test/parallel/b.js", nc.FAIL),
                nc.Result("test/parallel/c.js", nc.SKIP),
            ]
            nc.write_baseline(path, results, "parallel", "v24.22.3")
            loaded = nc.load_baseline(path)
            self.assertEqual(loaded["test/parallel/a.js"], nc.PASS)
            self.assertEqual(loaded["test/parallel/b.js"], nc.FAIL)
            self.assertEqual(loaded["test/parallel/c.js"], nc.SKIP)

    def test_regression_detected(self):
        baseline = {"test/parallel/a.js": nc.PASS, "test/parallel/b.js": nc.PASS}
        results = [
            nc.Result("test/parallel/a.js", nc.FAIL),  # regression
            nc.Result("test/parallel/b.js", nc.PASS),
        ]
        regs, xp = nc.diff_results(baseline, results)
        self.assertEqual(len(regs), 1)
        self.assertEqual(regs[0]["test"], "test/parallel/a.js")
        self.assertEqual(xp, [])

    def test_xpass_detected(self):
        baseline = {"test/parallel/b.js": nc.FAIL}
        results = [nc.Result("test/parallel/b.js", nc.PASS)]
        regs, xp = nc.diff_results(baseline, results)
        self.assertEqual(regs, [])
        self.assertEqual(len(xp), 1)
        self.assertEqual(xp[0]["now"], nc.PASS)

    def test_missing_previously_passing_is_regression(self):
        baseline = {"test/parallel/a.js": nc.PASS}
        regs, xp = nc.diff_results(baseline, [])
        self.assertEqual(len(regs), 1)
        self.assertEqual(regs[0]["now"], "MISSING")

    def test_skip_never_regresses(self):
        baseline = {"test/parallel/a.js": nc.PASS}
        regs, xp = nc.diff_results(baseline, [nc.Result("test/parallel/a.js", nc.SKIP)])
        self.assertEqual(regs, [])
        self.assertEqual(xp, [])


class ExecutionTests(unittest.TestCase):
    def _mock_binary(self, td: Path, script: str) -> Path:
        binp = td / "cork-mock"
        binp.write_text("#!/usr/bin/env bash\n" + textwrap.dedent(script), encoding="utf-8")
        binp.chmod(binp.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)
        return binp

    def test_pass_and_fail_exit_codes(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            binp = self._mock_binary(td, """\
                # Last arg is the test path; exit 0 for "pass", 1 for "fail".
                case "$*" in
                  *fail*) exit 1 ;;
                  *skip*) exit 4 ;;
                  *) exit 0 ;;
                esac
            """)
            root = td / "root"
            (root / "test" / "parallel").mkdir(parents=True)
            test = _write(root / "test" / "parallel", "test-pass.js", "// ok\n")
            conf = {"defaults": {"timeoutMs": 2000}, "flagMap": {}, "skip": {}, "unsupportedFlags": []}
            t = nc.Test(path=test, rel="test/parallel/test-pass.js", suite="parallel")
            r = nc.run_one(t, binary=str(binp), root=root, config=conf,
                           timeout_ms=2000, preload=None)
            self.assertEqual(r.status, nc.PASS)

            test2 = _write(root / "test" / "parallel", "test-fail.js", "// fail\n")
            t2 = nc.Test(path=test2, rel="test/parallel/test-fail.js", suite="parallel")
            r2 = nc.run_one(t2, binary=str(binp), root=root, config=conf,
                            timeout_ms=2000, preload=None)
            self.assertEqual(r2.status, nc.FAIL)

            test3 = _write(root / "test" / "parallel", "test-skip.js", "// skip\n")
            t3 = nc.Test(path=test3, rel="test/parallel/test-skip.js", suite="parallel")
            r3 = nc.run_one(t3, binary=str(binp), root=root, config=conf,
                            timeout_ms=2000, preload=None)
            self.assertEqual(r3.status, nc.SKIP)

    def test_timeout(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            binp = self._mock_binary(td, "sleep 5\n")
            root = td / "root"
            (root / "test" / "parallel").mkdir(parents=True)
            test = _write(root / "test" / "parallel", "test-slow.js", "// slow\n")
            conf = {"defaults": {}, "flagMap": {}, "skip": {}, "unsupportedFlags": []}
            t = nc.Test(path=test, rel="test/parallel/test-slow.js", suite="parallel")
            r = nc.run_one(t, binary=str(binp), root=root, config=conf,
                           timeout_ms=300, preload=None)
            self.assertEqual(r.status, nc.TIMEOUT)
            self.assertLess(r.duration_ms, 3000)

    def test_missing_binary_is_error(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            root = td / "root"
            (root / "test" / "parallel").mkdir(parents=True)
            test = _write(root / "test" / "parallel", "test-x.js", "// x\n")
            conf = {"defaults": {}, "flagMap": {}, "skip": {}, "unsupportedFlags": []}
            t = nc.Test(path=test, rel="test/parallel/test-x.js", suite="parallel")
            r = nc.run_one(t, binary=str(td / "does-not-exist"), root=root,
                           config=conf, timeout_ms=2000, preload=None)
            self.assertEqual(r.status, nc.ERROR)


class DiscoveryTests(unittest.TestCase):
    @unittest.skipUnless(VENDOR.is_dir(), "vendored node test tree not synced")
    def test_discovers_tests(self):
        tests = nc.discover(VENDOR, ["parallel"])
        self.assertGreater(len(tests), 1000)
        self.assertTrue(all(t.rel.startswith("test/parallel/") for t in tests))

    @unittest.skipUnless(VENDOR.is_dir(), "vendored node test tree not synced")
    def test_cli_dry_run(self):
        with tempfile.TemporaryDirectory() as td:
            rc = nc.main([
                "--suite", "parallel",
                "--wave", "wave1-primitives",
                "--dry-run",
                "--report-dir", td,
            ])
            self.assertEqual(rc, 0)


class SystemNodeWave1Tests(unittest.TestCase):
    """End-to-end: run Wave 1 against the real system node (if present)."""

    @unittest.skipUnless(VENDOR.is_dir(), "vendored node test tree not synced")
    @unittest.skipUnless(os.environ.get("CORK_SYSTEM_NODE_REAL", "1") == "1",
                         "CORK_SYSTEM_NODE_REAL=0")
    def test_wave1_against_system_node(self):
        node = None
        # Prefer an actual node install (skip stub wrappers installed by some
        # CI tooling). Fall back to a simple mock if nothing real is present.
        for cand in ("node", "nodejs"):
            p = subprocess.run(["bash", "-lc", f"command -v {cand}"],
                               capture_output=True, text=True)
            if p.returncode == 0 and p.stdout.strip():
                ver = subprocess.run([p.stdout.strip(), "--version"], capture_output=True, text=True)
                if ver.returncode == 0 and ver.stdout.strip().startswith("v"):
                    node = p.stdout.strip()
                    break
        if node is None:
            self.skipTest("no usable system node binary found")

        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            rc = nc.main([
                "--suite", "parallel",
                "--wave", "wave1-primitives",
                "--binary", node,
                "--jobs", "4",
                "--timeout-scale", "1",
                "--no-strict",
                "--report-dir", str(td),
            ])
            report = json.loads((td / "report-parallel.json").read_text())
            self.assertEqual(rc, 0)
            # Wave 1 on a real node must overwhelmingly pass.
            self.assertGreater(report["summary"]["pass"], 0)
            self.assertGreaterEqual(report["summary"]["passRate"], 80.0,
                                    f"unexpectedly low pass rate on real node: {report['summary']}")


class CommittedBaselinePolicyTests(unittest.TestCase):
    """Guard: committed baseline-<suite>.txt files must come from real Cork
    runs, never from a system-node snapshot.

    Rationale: diffing early Cork CI against a node-produced baseline produces
    false "PASS -> FAIL" regressions. The node snapshot is kept as a *reference*
    (reference-*.txt) and must never masquerade as the baseline.
    """

    def test_no_baseline_generated_from_node_snapshot(self):
        offenders = []
        for candidate in HERE.glob("baseline-*.txt"):
            text = candidate.read_text(encoding="utf-8")
            head = "\n".join(text.splitlines()[:6])
            if "Reference snapshot" in head:
                offenders.append(candidate.name)
            # A reference snapshot is dominated by PASS lines; a fresh Cork
            # baseline will not pass 90%+ of Wave 1 on day one.
            body = [ln for ln in text.splitlines() if ln and not ln.startswith("#")]
            if len(body) > 10:
                pass_count = sum(1 for ln in body if ln.split(None, 1)[0].upper() == "PASS")
                if pass_count / len(body) > 0.9:
                    offenders.append(f"{candidate.name} (node-snapshot shape)")
        self.assertEqual(
            offenders, [],
            f"baseline files look like node snapshots: {offenders}. "
            "Regenerate from a real Cork run with --update-baseline.",
        )

    def test_reference_snapshot_kept_separate(self):
        # The reference snapshot must exist under its reference- prefix.
        refs = list(HERE.glob("reference-*.txt"))
        self.assertTrue(any(r.name == "reference-node-v24-parallel.txt" for r in refs),
                        "expected reference-node-v24-parallel.txt to exist")
        for ref in refs:
            self.assertNotIn("baseline-", ref.name,
                             f"{ref.name} is a reference snapshot, not a baseline")


if __name__ == "__main__":
    unittest.main(verbosity=2)
