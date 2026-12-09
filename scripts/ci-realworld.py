#!/usr/bin/env python3
"""Run real-world official npm package test suites under Cork in CI.

Usage:
  python3 scripts/ci-realworld.py --binary ./build-jit/cork --cache-dir .realworld-cache
"""

from __future__ import annotations

import argparse
import concurrent.futures
import glob
import json
import os
import platform
import re
import subprocess
import sys
import time
from pathlib import Path

SUITES = [
    {
        "name": "picocolors",
        "repo": "https://github.com/alexeyraspopov/picocolors.git",
        "kind": "node",
        "cmd": ["tests/test.js"],
        "min_file_rate": 100.0,
        "strict": True,
    },
    {
        "name": "express",
        "repo": "https://github.com/expressjs/express.git",
        "kind": "mocha",
        "glob": "test/*.js",
        "min_file_rate": 95.0,
        "strict": True,
    },
    {
        "name": "koa",
        "repo": "https://github.com/koajs/koa.git",
        "kind": "node_test",
        "glob": "tests/**/*.test.js",
        "build_check": "dist/koa.mjs",
        "build_cmd": ["npm", "run", "build"],
        "min_file_rate": 100.0,
        "strict": True,
    },
    {
        "name": "axios",
        "repo": "https://github.com/axios/axios.git",
        "kind": "vitest",
        "project": "unit",
        "min_file_rate": 90.0,
        "strict": False,
    },
    {
        "name": "fastify",
        "repo": "https://github.com/fastify/fastify.git",
        "kind": "node_test",
        "glob": "test/**/*.test.js",
        "timeout_s": 30,
        "min_file_rate": 90.0,
        "strict": False,
    },
    {
        "name": "undici",
        "repo": "https://github.com/nodejs/undici.git",
        "kind": "node_test",
        "glob": "test/*.js",
        "build_check": "node_modules/@metcoder95/https-pem/cert.pem",
        "build_cmd": ["node", "node_modules/@metcoder95/https-pem/install.js"],
        "node_args": ["--expose-gc"],
        "timeout_s": 20,
        "min_file_rate": 72.0,
        "strict": False,
    },
]


def ensure_repo(cache_dir: Path, suite: dict) -> Path:
    dest = cache_dir / suite["name"]
    if not (dest / ".git").exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["git", "clone", "--depth", "1", suite["repo"], str(dest)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
    if (dest / "package.json").exists() and not (dest / "node_modules").exists():
        subprocess.run(
            ["npm", "install", "--no-audit", "--no-fund", "--ignore-scripts"],
            cwd=str(dest),
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
    if suite.get("build_check") and not (dest / suite["build_check"]).exists():
        subprocess.run(
            suite["build_cmd"],
            cwd=str(dest),
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
    if suite["kind"] == "vitest" and platform.system() == "Linux" and platform.machine() == "x86_64":
        rolldown_binding = dest / "node_modules" / "@rolldown" / "binding-linux-x64-gnu"
        if not rolldown_binding.exists():
            subprocess.run(
                ["npm", "install", "--no-save", "--no-audit", "--no-fund", "@rolldown/binding-linux-x64-gnu"],
                cwd=str(dest),
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
    return dest


def run_vitest_suite(binary: Path, repo_dir: Path, suite: dict, jobs: int, tmp_dir: Path) -> dict:
    t0 = time.monotonic()
    env = os.environ.copy()
    env["TMPDIR"] = str(tmp_dir)
    env["CI"] = "true"
    vitest_bin = str(repo_dir / "node_modules" / "vitest" / "vitest.mjs")

    all_files = sorted(
        os.path.relpath(p, repo_dir)
        for p in glob.glob(str(repo_dir / "tests" / "unit" / "**" / "*.test.js"), recursive=True)
    )
    batches = [all_files[i : i + 4] for i in range(0, len(all_files), 4)]

    passed_files = failed_files_cnt = timed_out_files = 0
    passed_tests = total_tests = 0
    failed_files = []

    for idx, batch in enumerate(batches):
        out_json = tmp_dir / f"vitest-{suite['name']}-{idx}.json"
        if out_json.exists():
            out_json.unlink()
        cmd = [
            str(binary),
            vitest_bin,
            "run",
            "--project",
            suite["project"],
            "--maxWorkers",
            str(min(jobs, 4)),
            "--reporter=json",
            f"--outputFile={out_json}",
            *batch,
        ]
        try:
            subprocess.run(
                cmd,
                cwd=str(repo_dir),
                env=env,
                capture_output=True,
                text=True,
                timeout=suite.get("timeout_s", 150),
            )
        except subprocess.TimeoutExpired:
            timed_out_files += len(batch)
            failed_files.append(f"batch-{idx} ({batch[0]}..{batch[-1]}) (TIMEOUT)")
            continue
        if out_json.exists():
            data = json.loads(out_json.read_text(encoding="utf-8"))
            trs = data.get("testResults", [])
            passed_files += sum(1 for tr in trs if tr.get("status") == "passed")
            failed_files_cnt += sum(1 for tr in trs if tr.get("status") != "passed")
            total_tests += int(data.get("numTotalTests", 0))
            passed_tests += int(data.get("numPassedTests", 0))
            for tr in data.get("testResults", []):
                if tr.get("status") != "passed":
                    failed_files.append(os.path.relpath(tr.get("name", ""), repo_dir))
        else:
            failed_files_cnt += len(batch)
            failed_files.append(f"batch-{idx} (NO JSON)")

    total_files = len(all_files)
    file_rate = (passed_files * 100.0 / total_files) if total_files else 0.0
    test_rate = (passed_tests * 100.0 / total_tests) if total_tests else 0.0
    elapsed = time.monotonic() - t0
    return {
        "name": suite["name"],
        "strict": suite["strict"],
        "min_file_rate": suite["min_file_rate"],
        "files_passed": passed_files,
        "files_total": total_files,
        "files_failed": failed_files_cnt,
        "files_timeout": timed_out_files,
        "file_rate": round(file_rate, 1),
        "tests_passed": passed_tests,
        "tests_total": total_tests,
        "test_rate": round(test_rate, 1),
        "elapsed_s": round(elapsed, 1),
        "failed_files": failed_files[:15],
    }


def run_suite(binary: Path, repo_dir: Path, suite: dict, jobs: int, tmp_dir: Path) -> dict:
    if suite["kind"] == "vitest":
        return run_vitest_suite(binary, repo_dir, suite, jobs, tmp_dir)

    t0 = time.monotonic()
    env = os.environ.copy()
    env["TMPDIR"] = str(tmp_dir)
    env["CI"] = "true"

    kind = suite["kind"]
    if kind == "node":
        files = [str(repo_dir / c) for c in suite["cmd"]]
    else:
        files = sorted(glob.glob(str(repo_dir / suite["glob"]), recursive=True))
        if suite["name"] == "express":
            files = [f for f in files if os.path.isfile(f)]
        elif suite["name"] == "koa":
            files = [f for f in files if "/bench/" not in f.replace("\\", "/")]

    mocha_bin = str(repo_dir / "node_modules" / "mocha" / "bin" / "mocha.js")
    default_timeout = suite.get("timeout_s", 25 if kind == "mocha" else 20)

    node_args = list(suite.get("node_args", []))

    def run_one(filepath: str):
        if kind == "mocha":
            cmd = [str(binary), *node_args, mocha_bin, "--exit", "--timeout", "10000", "--reporter", "spec", filepath]
        else:
            cmd = [str(binary), *node_args, filepath]
        try:
            p = subprocess.run(
                cmd,
                cwd=str(repo_dir),
                env=env,
                capture_output=True,
                text=True,
                timeout=default_timeout,
            )
            ok_c = nok_c = 0
            if kind == "mocha":
                m_p = re.search(r"(\d+)\s+passing", p.stdout)
                m_f = re.search(r"(\d+)\s+failing", p.stdout)
                ok_c = int(m_p.group(1)) if m_p else 0
                nok_c = int(m_f.group(1)) if m_f else 0
            elif kind == "node_test":
                for line in p.stdout.splitlines():
                    if line.startswith("ok "):
                        ok_c += 1
                    elif line.startswith("not ok "):
                        nok_c += 1
            else:
                ok_c = 1 if p.returncode == 0 else 0
                nok_c = 0 if p.returncode == 0 else 1
            return (os.path.relpath(filepath, repo_dir), p.returncode == 0, False, ok_c, nok_c)
        except subprocess.TimeoutExpired:
            return (os.path.relpath(filepath, repo_dir), False, True, 0, 0)

    passed = failed = timed_out = tot_ok = tot_nok = 0
    failed_files = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as ex:
        for rel, ok, to, ok_c, nok_c in ex.map(run_one, files):
            tot_ok += ok_c
            tot_nok += nok_c
            if ok:
                passed += 1
            elif to:
                timed_out += 1
                failed_files.append(f"{rel} (TIMEOUT)")
            else:
                failed += 1
                failed_files.append(rel)

    total_files = len(files)
    file_rate = (passed * 100.0 / total_files) if total_files else 0.0
    total_tests = tot_ok + tot_nok
    test_rate = (tot_ok * 100.0 / total_tests) if total_tests else file_rate
    elapsed = time.monotonic() - t0
    return {
        "name": suite["name"],
        "strict": suite["strict"],
        "min_file_rate": suite["min_file_rate"],
        "files_passed": passed,
        "files_total": total_files,
        "files_failed": failed,
        "files_timeout": timed_out,
        "file_rate": round(file_rate, 1),
        "tests_passed": tot_ok,
        "tests_total": total_tests,
        "test_rate": round(test_rate, 1),
        "elapsed_s": round(elapsed, 1),
        "failed_files": failed_files[:15],
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--binary", required=True)
    ap.add_argument("--cache-dir", default="artifacts/realworld")
    ap.add_argument("--jobs", type=int, default=max(2, (os.cpu_count() or 4)))
    ap.add_argument("--suites", default="", help="Comma-separated subset of suite names")
    ap.add_argument("--json-out", default="")
    args = ap.parse_args()

    binary = Path(args.binary).resolve()
    cache_dir = Path(args.cache_dir).resolve()
    tmp_dir = cache_dir / "_tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)

    wanted = {s.strip() for s in args.suites.split(",") if s.strip()}
    selected = [s for s in SUITES if not wanted or s["name"] in wanted]

    results = []
    gate_failed = False
    for suite in selected:
        print(f"==> Running real-world suite: {suite['name']} ...", flush=True)
        repo_dir = ensure_repo(cache_dir, suite)
        res = run_suite(binary, repo_dir, suite, args.jobs, tmp_dir)
        results.append(res)
        status = "PASS" if res["file_rate"] >= suite["min_file_rate"] else "FAIL"
        print(
            f"    {suite['name']}: {res['files_passed']}/{res['files_total']} files "
            f"({res['file_rate']}%), {res['tests_passed']}/{res['tests_total']} tests "
            f"({res['test_rate']}%), {res['files_timeout']} timeout, {res['elapsed_s']}s [{status}]",
            flush=True,
        )
        if res["file_rate"] < suite["min_file_rate"]:
            gate_failed = True
            for ff in res["failed_files"]:
                print(f"      - {ff}", flush=True)

    lines = [
        "### Real-World Official Suites",
        "",
        "| Package | Files Passing | Tests Passing | Test Pass Rate | Timeouts | Time | Gate |",
        "| :--- | :---: | :---: | :---: | :---: | :---: | :---: |",
    ]
    for r in results:
        ok = r["file_rate"] >= r["min_file_rate"]
        gate = f"{'PASS' if ok else 'FAIL'} (>={r['min_file_rate']:.0f}%)"
        lines.append(
            f"| `{r['name']}` | {r['files_passed']}/{r['files_total']} ({r['file_rate']:.1f}%) "
            f"| {r['tests_passed']}/{r['tests_total']} | {r['test_rate']:.1f}% "
            f"| {r['files_timeout']} | {r['elapsed_s']}s | {gate} |"
        )
    summary = "\n".join(lines) + "\n"
    print("\n" + summary)

    gh_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if gh_summary:
        with open(gh_summary, "a", encoding="utf-8") as fh:
            fh.write("\n" + summary)

    if args.json_out:
        out_path = Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")

    return 1 if gate_failed else 0


if __name__ == "__main__":
    sys.exit(main())
