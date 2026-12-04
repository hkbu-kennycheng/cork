#!/usr/bin/env python3
"""Render Cork node-compat & benchmark reports as a GitHub Actions Job Summary."""
import glob
import json
import os
import sys


def main() -> int:
    if len(sys.argv) < 3:
        print(f"Usage: {sys.argv[0]} <title> <report_dir>", file=sys.stderr)
        return 1

    title = sys.argv[1]
    report_dir = sys.argv[2]

    lines = [f"## {title}", ""]

    report_files = sorted(
        glob.glob(os.path.join(report_dir, "**", "report-*.json"), recursive=True)
    )
    if report_files:
        lines.append(
            "| Report | Pass | Fail | Timeout/Err | Skip | Pass Rate | Regressions |"
        )
        lines.append("| :--- | :---: | :---: | :---: | :---: | :---: | :---: |")
        tot_pass = tot_exec = tot_fail = tot_err = tot_skip = tot_reg = 0
        for path in report_files:
            rel = os.path.relpath(path, report_dir)
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            s = data.get("summary") or {}
            p = int(s.get("pass", 0))
            ex = int(s.get("executed", 0))
            f = int(s.get("fail", 0))
            te = int(s.get("timeout", 0)) + int(s.get("error", 0))
            sk = int(s.get("skip", 0))
            rate = (p / ex * 100.0) if ex else 100.0
            regs = [
                r["test"]
                for r in data.get("regressions", [])
                if r.get("now") != "MISSING"
            ]
            tot_pass += p
            tot_exec += ex
            tot_fail += f
            tot_err += te
            tot_skip += sk
            tot_reg += len(regs)
            lines.append(
                f"| `{rel}` | {p}/{ex} | {f} | {te} | {sk} | {rate:.1f}% | {len(regs)} |"
            )
        tot_rate = (tot_pass / tot_exec * 100.0) if tot_exec else 100.0
        lines.append(
            f"| **Total** | **{tot_pass}/{tot_exec}** | **{tot_fail}** | **{tot_err}** | **{tot_skip}** | **{tot_rate:.1f}%** | **{tot_reg}** |"
        )
        lines.append("")
    else:
        lines.append("_No node-compat JSON reports found._\n")

    bench_path = os.path.join(report_dir, "bench.json")
    if os.path.isfile(bench_path):
        with open(bench_path, "r", encoding="utf-8") as fh:
            b = json.load(fh)
        lines.append("### Benchmarks")
        lines.append("")
        lines.append("| Metric | Value |")
        lines.append("| :--- | :---: |")
        for label, key, unit in [
            ("JSC Mode", "jscMode", ""),
            ("RSS", "rssMiB", " MiB"),
            ("Heap Used", "heapUsedMiB", " MiB"),
            ("Startup (median)", "startupMedianMs", " ms"),
            ("HTTP req/s", "httpReqPerSec", ""),
            ("JSON ops/s", "jsonOpsPerSec", ""),
            ("SHA-256", "sha256MiBPerSec", " MiB/s"),
            ("zlib gzip", "zlibGzipMiBPerSec", " MiB/s"),
            ("Wasm calls/s", "wasmCallsPerSec", ""),
        ]:
            if key in b:
                lines.append(f"| {label} | `{b[key]}{unit}` |")
        lines.append("")

    md = "\n".join(lines) + "\n"
    print(md)

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as out:
            out.write(md)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
