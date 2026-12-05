#!/usr/bin/env python3
"""Declarative compatibility runner for the upstream nodejs/node test suite.

Cork targets the Linux x32 ABI and runs on JavaScriptCore rather than V8, so a
large fraction of upstream tests either cannot pass yet or are meaningless on
this target.  This runner makes the *expected* status of every test explicit
(via a committed baseline file) and turns every deviation into a signal:

  * PASS -> FAIL   = regression  (must investigate)
  * FAIL -> PASS   = untracked fix / XPASS (update the baseline)

It parses the Node.js ``// Flags:`` and ``// Env:`` header directives, honours
the ``unsupportedFlags`` / ``flagMap`` / ``skip`` sections of ``config.json``,
runs each test inside an isolated temp dir, and executes tests in parallel for
the concurrency-safe suites.

Usage
-----
    tests/node-compat/run.py --suite parallel --wave wave1-primitives
    tests/node-compat/run.py --suite parallel --filter crypto --jobs 8
    tests/node-compat/run.py --suite parallel --update-baseline
    tests/node-compat/run.py --suite parallel --dry-run
    tests/node-compat/run.py --suite parallel --arch-mode x32 --binary ./build-x32/cork

Results are written to ``report-<suite>.json`` and a pass-rate summary is
printed to stdout.  The process exit code is non-zero if any regression or
XPASS is detected (unless ``--no-strict`` is given).
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

HERE = Path(__file__).resolve().parent
DEFAULT_CONFIG = HERE / "config.json"

# Suites that upstream runs concurrently; everything else serialises.
PARALLEL_SUITES = {"parallel", "es-module", "wpt"}

# Outcome kinds.
PASS = "PASS"
FAIL = "FAIL"
SKIP = "SKIP"
TIMEOUT = "TIMEOUT"
ERROR = "ERROR"

FLAG_RE = re.compile(r"^//\s*Flags:\s+(.*)$")
ENV_RE = re.compile(r"^//\s*Env:\s+(.*)$")


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
def load_config(path: Path) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def resolve_repo_root(config_path: Path) -> Path:
    """tests/node-compat/config.json -> repo root."""
    return config_path.resolve().parent.parent.parent


# ---------------------------------------------------------------------------
# Directive parsing
# ---------------------------------------------------------------------------
def parse_directives(path: Path) -> Tuple[List[str], Dict[str, str]]:
    """Extract the ``// Flags:`` and ``// Env:`` directives from a test file.

    Mirrors ``test/common/index.js::parseTestMetadata`` (which only reads the
    first ~1500 bytes) but scans the whole header block for robustness.
    """
    flags: List[str] = []
    envs: Dict[str, str] = {}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            head = fh.read(4096)
    except OSError:
        return flags, envs
    for line in head.splitlines():
        m = FLAG_RE.match(line)
        if m:
            flags = [f for f in m.group(1).split() if f]
            continue
        m = ENV_RE.match(line)
        if m and not envs:
            for token in m.group(1).split():
                if "=" in token:
                    k, _, v = token.partition("=")
                    envs[k] = v
    return flags, envs


# ---------------------------------------------------------------------------
# Flag handling
# ---------------------------------------------------------------------------
def flag_name(flag: str) -> str:
    """``--max-old-space-size=512`` -> ``--max-old-space-size``."""
    return flag.split("=", 1)[0]


def first_unsupported_flag(
    flags: Sequence[str], unsupported: Iterable[str]
) -> Optional[Tuple[str, str]]:
    """Return ``(original_flag, matched_unsupported)`` for the first unsupported flag."""
    unsupported = list(unsupported)
    for flag in flags:
        name = flag_name(flag)
        for bad in unsupported:
            if name == bad:
                return flag, bad
    return None


def map_flags(flags: Sequence[str], flag_map: Dict[str, str]) -> List[str]:
    """Apply ``flagMap``; drop unknown ``--expose_gc``-style aliases we can't honour."""
    mapped: List[str] = []
    for flag in flags:
        name = flag_name(flag)
        if name in flag_map:
            mapped.append(flag_map[name])
        elif name == "--expose_gc":  # legacy alias used by a handful of tests
            continue
        else:
            mapped.append(flag)
    return mapped


# ---------------------------------------------------------------------------
# Skip matching
# ---------------------------------------------------------------------------
def match_skip(rel_path: str, skip_rules: Dict[str, dict]) -> Optional[Tuple[str, str]]:
    """Return ``(category, reason)`` if the test matches a skip rule."""
    for category, rule in skip_rules.items():
        for pat in rule.get("patterns", []):
            if glob.fnmatch.fnmatch(rel_path, pat):
                return category, rule.get("reason", category)
    return None


def match_wave(rel_path: str, wave: dict) -> bool:
    pats = wave.get("patterns", [])
    if not pats:
        return True
    return any(glob.fnmatch.fnmatch(rel_path, p) for p in pats)


# ---------------------------------------------------------------------------
# Test discovery
# ---------------------------------------------------------------------------
@dataclass
class Test:
    path: Path
    rel: str  # path relative to the vendored node root, e.g. "test/parallel/x.js"
    suite: str

    @property
    def name(self) -> str:
        return self.rel


def discover(root: Path, suites: Sequence[str]) -> List[Test]:
    tests: List[Test] = []
    for suite in suites:
        suite_dir = root / "test" / suite
        if not suite_dir.is_dir():
            continue
        for path in sorted(suite_dir.rglob("*.js")):
            rel = path.relative_to(root).as_posix()
            tests.append(Test(path=path, rel=rel, suite=suite))
    return tests


# ---------------------------------------------------------------------------
# Execution
# ---------------------------------------------------------------------------
@dataclass
class Result:
    test: str
    status: str
    reason: str = ""
    duration_ms: int = 0
    flags: List[str] = field(default_factory=list)
    stdout: str = ""
    stderr: str = ""


def build_command(
    binary: str,
    flags: Sequence[str],
    preload: Optional[Path],
) -> List[str]:
    cmd = [binary]
    if preload is not None:
        cmd += ["--require", str(preload)]
    cmd += list(flags)
    return cmd


def run_one(
    test: Test,
    *,
    binary: str,
    root: Path,
    config: dict,
    timeout_ms: int,
    preload: Optional[Path],
    wave_env: Optional[dict] = None,
) -> Result:
    flags, envs = parse_directives(test.path)
    mapped = map_flags(flags, config.get("flagMap", {}))
    start = time.monotonic()

    # Environment: defaults <- config defaults <- per-wave env <- per-test // Env: directive.
    env = dict(os.environ)
    env.update({str(k): str(v) for k, v in config.get("defaults", {}).get("env", {}).items()})
    if wave_env:
        for k, v in wave_env.items():
            if v is None:
                env.pop(str(k), None)
            else:
                env[str(k)] = str(v)
    env.update(envs)

    # Isolated temp dir both for TMPDIR (os.tmpdir) and upstream's tmpdir.js.
    # Place under repo build/.tmp-nc when writable (in case /tmp is noexec),
    # falling back to tempfile.gettempdir() when the repo is mounted read-only (e.g. podman CI).
    env_tmp = os.environ.get("CORK_NC_TMPDIR")
    base_tmp = env_tmp if env_tmp else os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "build", ".tmp-nc")
    try:
        os.makedirs(base_tmp, exist_ok=True)
    except OSError:
        base_tmp = os.path.join(tempfile.gettempdir(), "cork-nc-tmp")
        os.makedirs(base_tmp, exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="cork-nc-", dir=base_tmp)
    env["TMPDIR"] = tmp
    env["NODE_TEST_DIR"] = tmp

    cmd = build_command(binary, mapped, preload) + [str(test.path)]
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(root),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout_ms / 1000.0,
        )
        duration = int((time.monotonic() - start) * 1000)
        out = proc.stdout.decode("utf-8", "replace")
        err = proc.stderr.decode("utf-8", "replace")
        reason = ""
        if proc.returncode == 0:
            status = PASS
        else:
            status = FAIL
            if not err.strip():
                reason = f"exit {proc.returncode}"
        # Upstream convention: exit code 4 == skipped by the test itself.
        if proc.returncode == 4:
            status = SKIP
            reason = ""
    except subprocess.TimeoutExpired as exc:
        duration = int((time.monotonic() - start) * 1000)
        out = (exc.stdout or b"").decode("utf-8", "replace") if exc.stdout else ""
        err = (exc.stderr or b"").decode("utf-8", "replace") if exc.stderr else ""
        status = TIMEOUT
        reason = "timeout"
    except (FileNotFoundError, PermissionError) as exc:
        duration = int((time.monotonic() - start) * 1000)
        out, err = "", f"failed to launch '{binary}': {exc}"
        status = ERROR
        reason = str(exc)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    return Result(
        test=test.rel,
        status=status,
        reason=reason,
        duration_ms=duration,
        flags=mapped,
        stdout=_trim(out),
        stderr=_trim(err),
    )


def _trim(text: str, limit: int = 4000) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + "\n...[truncated]"


# ---------------------------------------------------------------------------
# Baseline handling
# ---------------------------------------------------------------------------
def baseline_path(config_path: Path, suite: str) -> Path:
    return config_path.resolve().parent / f"baseline-{suite}.txt"


def load_baseline(path: Path) -> Dict[str, str]:
    """Parse a baseline file: ``<STATUS> <test-path>`` per line (# comments allowed)."""
    result: Dict[str, str] = {}
    if not path.exists():
        return result
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split(None, 1)
            if len(parts) != 2:
                continue
            status, name = parts
            result[name] = status.upper()
    return result


def write_baseline(path: Path, results: Sequence[Result], suite: str, version: str) -> None:
    """Write the baseline, *merging* with any existing entries.

    Entries for tests that were not part of this run (e.g. tests belonging to
    other waves) are preserved verbatim; results from this run overwrite the
    entries for the tests they cover.  This lets `--update-baseline` be run
    per-wave without clobbering the waves that weren't selected.
    """
    merged = load_baseline(path)
    for r in results:
        merged[r.test] = r.status

    lines = [
        f"# Cork node-compat baseline — suite: {suite} — upstream {version}",
        "# Format: <STATUS> <test-path>   (STATUS in PASS/FAIL/SKIP/TIMEOUT/ERROR)",
        "# Regenerate with: tests/node-compat/run.py --suite "
        f"{suite} --update-baseline",
    ]
    for name in sorted(merged):
        lines.append(f"{merged[name]:<7} {name}")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def diff_results(
    baseline: Dict[str, str], results: Sequence[Result]
) -> Tuple[List[dict], List[dict]]:
    """Return (regressions, xpasses) relative to the baseline.

    * regression: previous PASS now FAIL/TIMEOUT/ERROR (or a previously-passing
      test disappeared).
    * xpass: previous non-PASS now PASS.
    """
    regressions: List[dict] = []
    xpasses: List[dict] = []
    seen = set()
    for r in results:
        seen.add(r.test)
        prev = baseline.get(r.test)
        if prev is None:
            continue
        if prev == PASS and r.status in (FAIL, TIMEOUT, ERROR):
            regressions.append({"test": r.test, "was": prev, "now": r.status})
        elif prev in (FAIL, TIMEOUT, ERROR) and r.status == PASS:
            xpasses.append({"test": r.test, "was": prev, "now": r.status})
    for name, prev in baseline.items():
        if name not in seen and prev == PASS:
            regressions.append({"test": name, "was": prev, "now": "MISSING"})
    return regressions, xpasses


# ---------------------------------------------------------------------------
# Orchestration
# ---------------------------------------------------------------------------
def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG, help="path to config.json")
    parser.add_argument("--suite", required=True, help="suite to run (parallel, sequential, es-module, wpt, node-api, js-native-api, or 'all')")
    parser.add_argument("--wave", help="only run tests matching a configured wave (e.g. wave1-primitives)")
    parser.add_argument("--filter", help="only run tests whose path contains this substring")
    parser.add_argument("--binary", help="runtime binary (default: from config, based on --arch-mode)")
    parser.add_argument("--arch-mode", choices=["x86_64", "x32"], default="x86_64", help="selects the default binary and is recorded in the report")
    parser.add_argument("--preload", type=Path, help="path to a --require preload (default: config 'preload', if it exists)")
    parser.add_argument("--no-preload", action="store_true", help="do not pass any --require preload")
    parser.add_argument("--timeout-scale", type=float, help="multiply base timeouts by this factor")
    parser.add_argument("--timeout-ms", type=float, help="override the per-test base timeout (before scaling)")
    parser.add_argument("--jobs", type=int, default=os.cpu_count() or 2, help="parallelism for concurrent suites")
    parser.add_argument("--update-baseline", action="store_true", help="rewrite baseline-<suite>.txt from this run")
    parser.add_argument("--filter-skip", action="store_true", help="also list skip-rule matches in the report")
    parser.add_argument("--dry-run", action="store_true", help="discover & classify only; do not execute")
    parser.add_argument("--no-strict", action="store_true", help="exit 0 even when regressions/xpasses are found")
    parser.add_argument("--report-dir", type=Path, help="where to write report-<suite>.json (default: alongside config)")
    args = parser.parse_args(argv)

    config = load_config(args.config)
    repo_root = resolve_repo_root(args.config)

    root_rel = config.get("defaults", {}).get("cwd", "tests/vendor/node")
    root = (repo_root / root_rel).resolve()
    if not root.is_dir():
        print(f"error: vendored test root not found: {root}\n"
              f"       run scripts/sync-node-tests.sh first", file=sys.stderr)
        return 2

    if args.suite == "all":
        suite_list = ["parallel", "sequential", "es-module", "wpt", "node-api", "js-native-api"]
    else:
        suite_list = [args.suite]

    # --- binary selection ---------------------------------------------------
    if args.binary:
        binary = args.binary
    else:
        bin_cfg = config.get("binary", {})
        binary = bin_cfg.get(args.arch_mode) or bin_cfg.get("default", "./build/cork")

    # --- preload selection --------------------------------------------------
    preload: Optional[Path] = None
    if not args.no_preload:
        if args.preload:
            preload = args.preload.resolve()
        else:
            cfg_preload = config.get("preload")
            if cfg_preload:
                cand = (repo_root / cfg_preload)
                if cand.is_file():
                    preload = cand

    # --- timeouts -----------------------------------------------------------
    defaults = config.get("defaults", {})
    base_timeout = args.timeout_ms if args.timeout_ms is not None else defaults.get("timeoutMs", 30000)
    scale = args.timeout_scale if args.timeout_scale is not None else defaults.get("timeoutScale", 4)
    timeout_ms = base_timeout * scale

    # --- discover -----------------------------------------------------------
    tests = discover(root, suite_list)
    wave = config.get("waves", {}).get(args.wave) if args.wave else None
    if args.wave and wave is None:
        print(f"error: unknown wave '{args.wave}'", file=sys.stderr)
        return 2

    skip_rules = config.get("skip", {})
    unsupported = config.get("unsupportedFlags", [])

    selected: List[Test] = []
    skipped: List[Result] = []
    for t in tests:
        # Restrict to the suite the test truly belongs to when running "all".
        if args.filter and args.filter not in t.rel:
            continue
        if wave is not None and not match_wave(t.rel, wave):
            continue
        flags, _envs = parse_directives(t.path)
        bad = first_unsupported_flag(flags, unsupported)
        if bad is not None:
            skipped.append(Result(test=t.rel, status=SKIP,
                                  reason=f"flag:{bad[1]}", flags=flags))
            continue
        sk = match_skip(t.rel, skip_rules)
        if sk is not None:
            skipped.append(Result(test=t.rel, status=SKIP, reason=f"{sk[0]}", flags=flags))
            continue
        selected.append(t)

    print(f"[{args.suite}] discovered {len(tests)} tests; "
          f"{len(selected)} selected, {len(skipped)} skipped by rules "
          f"(arch-mode={args.arch_mode}, wave={args.wave or '-'})")

    if args.dry_run:
        for t in selected:
            print(f"  RUN  {t.rel}")
        for s in skipped:
            print(f"  SKIP {s.test}  ({s.reason})")
        return 0

    if not Path(binary).exists() and shutil.which(binary) is None:
        print(f"error: runtime binary not found: {binary}", file=sys.stderr)
        return 2

    # --- execute ------------------------------------------------------------
    results: List[Result] = []
    concurrent = args.suite == "all" or args.suite in PARALLEL_SUITES
    # Mixed "all" runs include sequential suites -> force serial when present.
    if args.suite == "all":
        concurrent = False

    workers = args.jobs if concurrent else 1
    start = time.monotonic()
    if workers <= 1:
        for t in selected:
            results.append(run_one(t, binary=binary, root=root, config=config,
                                   timeout_ms=timeout_ms, preload=preload,
                                   wave_env=(wave.get("env") if wave else None)))
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {
                pool.submit(run_one, t, binary=binary, root=root, config=config,
                            timeout_ms=timeout_ms, preload=preload,
                            wave_env=(wave.get("env") if wave else None)): t
                for t in selected
            }
            for fut in as_completed(futures):
                results.append(fut.result())
    elapsed = time.monotonic() - start

    results.extend(skipped)
    results.sort(key=lambda r: r.test)

    # --- baseline comparison ------------------------------------------------
    bpath = baseline_path(args.config, args.suite)
    baseline = load_baseline(bpath)
    regressions, xpasses = diff_results(baseline, results)

    if args.update_baseline:
        write_baseline(bpath, results, args.suite, config.get("upstreamVersion", "unknown"))
        print(f"[{args.suite}] baseline updated -> {bpath}")
        regressions, xpasses = [], []

    # --- report -------------------------------------------------------------
    summary = _summarise(results)
    report = {
        "suite": args.suite,
        "wave": args.wave,
        "archMode": args.arch_mode,
        "binary": binary,
        "upstreamVersion": config.get("upstreamVersion"),
        "timeoutMs": timeout_ms,
        "elapsedSeconds": round(elapsed, 2),
        "summary": summary,
        "regressions": regressions,
        "xpasses": xpasses,
        "results": [r.__dict__ for r in results],
    }
    report_dir = (args.report_dir or args.config.resolve().parent)
    report_dir.mkdir(parents=True, exist_ok=True)
    report_file = report_dir / f"report-{args.suite}.json"
    report_file.write_text(json.dumps(report, indent=2), encoding="utf-8")

    _print_summary(args.suite, summary, elapsed)
    if regressions:
        print(f"\n  REGRESSIONS ({len(regressions)}) — were PASS, now failing:")
        for r in regressions:
            print(f"    {r['test']}  ({r['was']} -> {r['now']})")
    if xpasses:
        print(f"\n  XPASS ({len(xpasses)}) — were failing, now PASS (update baseline):")
        for x in xpasses:
            print(f"    {x['test']}  ({x['was']} -> {x['now']})")
    print(f"\n  report -> {report_file}")

    if args.no_strict:
        return 0
    return 1 if (regressions or xpasses) else 0


def _summarise(results: Sequence[Result]) -> dict:
    counts = {PASS: 0, FAIL: 0, SKIP: 0, TIMEOUT: 0, ERROR: 0}
    for r in results:
        counts[r.status] = counts.get(r.status, 0) + 1
    executed = counts[PASS] + counts[FAIL] + counts[TIMEOUT] + counts[ERROR]
    total = len(results)
    pass_rate = (counts[PASS] / executed * 100.0) if executed else 0.0
    return {
        "total": total,
        "executed": executed,
        "pass": counts[PASS],
        "fail": counts[FAIL],
        "skip": counts[SKIP],
        "timeout": counts[TIMEOUT],
        "error": counts[ERROR],
        "passRate": round(pass_rate, 2),
    }


def _print_summary(suite: str, summary: dict, elapsed: float) -> None:
    bar = "=" * 56
    print(f"\n{bar}\n  suite: {suite}\n{bar}")
    print(f"  total    : {summary['total']}")
    print(f"  executed : {summary['executed']}")
    print(f"  pass     : {summary['pass']}")
    print(f"  fail     : {summary['fail']}")
    print(f"  timeout  : {summary['timeout']}")
    print(f"  error    : {summary['error']}")
    print(f"  skip     : {summary['skip']}")
    print(f"  pass rate: {summary['passRate']}%  (of executed)")
    print(f"  elapsed  : {elapsed:.1f}s")


if __name__ == "__main__":
    # Allow clean Ctrl-C handling in the thread pool path.
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        os.kill(os.getpid(), signal.SIGINT)
        sys.exit(130)
