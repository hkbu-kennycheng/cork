#!/usr/bin/env python3
"""
Compile all 71 upstream Node.js N-API test addons (js-native-api + node-api)
against Cork's src/napi/ headers.

Supports:
  - In-place builds (<test_dir>/build/Release/<target>.node)
  - Out-of-tree builds (--out-root <dir>/<suite>/<case>/build/Release/<target>.node)
    used when /cork/tests/vendor is mounted read-only (Combine with
    CORK_NAPI_ADDON_ROOT=<dir> at runtime).
  - Both native x86_64 and Linux x32 (--arch-mode x32 -> passes -mx32).
"""
from __future__ import annotations

import argparse
import ast
import os
import shlex
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def parse_gyp(gyp_path: Path) -> dict:
    lines = [
        line
        for line in gyp_path.read_text(encoding="utf-8").splitlines()
        if not line.strip().startswith("#")
    ]
    return ast.literal_eval("\n".join(lines))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--arch-mode", choices=["x86_64", "x32"], default="x86_64")
    ap.add_argument("--out-root", type=Path, default=None,
                    help="Optional writable output root mirroring test/{js-native-api,node-api}")
    ap.add_argument("--libuv-include", type=Path, default=None)
    ap.add_argument("--cc", default=os.environ.get("CC", "gcc"))
    ap.add_argument("--cxx", default=os.environ.get("CXX", "g++"))
    ap.add_argument("--jobs", type=int, default=os.cpu_count() or 4)
    ap.add_argument("--clean", action="store_true")
    args = ap.parse_args()

    repo = Path(__file__).resolve().parent.parent
    test_root = repo / "tests/vendor/node/test"
    if not (test_root / "js-native-api").is_dir():
        print(f"ERROR: {test_root / 'js-native-api'} not found (run scripts/sync-node-tests.sh)",
              file=sys.stderr)
        return 1

    uv_inc = args.libuv_include
    if uv_inc is None:
        cand = repo / ("build/deps/libuv-x32/include" if args.arch_mode == "x32" else "build/deps/libuv-host/include")
        if cand.is_dir():
            uv_inc = cand

    arch_flags = ["-mx32"] if args.arch_mode == "x32" else []
    inc_flags = [
        f"-I{repo / 'src/napi'}",
        f"-I{test_root / 'js-native-api'}",
        f"-I{test_root / 'node-api'}",
    ]
    if uv_inc and uv_inc.is_dir():
        inc_flags.insert(1, f"-I{uv_inc}")

    gyps = sorted(
        list((test_root / "js-native-api").rglob("binding.gyp"))
        + list((test_root / "node-api").rglob("binding.gyp"))
    )

    tasks = []
    for g in gyps:
        data = parse_gyp(g)
        gdir = g.parent
        rel_case = gdir.relative_to(test_root)
        if args.out_root is not None:
            out_dir = args.out_root.resolve() / rel_case / "build/Release"
        else:
            out_dir = gdir / "build/Release"
        out_dir.mkdir(parents=True, exist_ok=True)

        for t in data.get("targets", []):
            tname = t["target_name"]
            out_file = out_dir / f"{tname}.node"
            srcs = [
                gdir / s
                for s in t.get("sources", [])
                if s.endswith((".c", ".cc", ".cpp"))
            ]
            if not args.clean and out_file.exists():
                newest_src = max(s.stat().st_mtime for s in srcs)
                if out_file.stat().st_mtime >= newest_src:
                    continue
            defs = [f"-D{d}" for d in t.get("defines", [])]
            is_cxx = any(s.suffix in (".cc", ".cpp") for s in srcs)
            compiler = shlex.split(args.cxx if is_cxx else args.cc)
            std_flag = ["-std=c++20"] if is_cxx else ["-std=gnu11"]
            cmd = [
                *compiler,
                *arch_flags,
                *std_flag,
                "-O2",
                "-fPIC",
                "-shared",
                "-Wno-unused-parameter",
                "-Wno-missing-field-initializers",
                f"-I{gdir}",
                *inc_flags,
                *defs,
                *[str(s) for s in srcs],
                "-o",
                str(out_file),
            ]
            tasks.append((f"{rel_case}/{tname}", cmd))

    if not tasks:
        print(f"[napi-addons] all 71 addon targets up to date ({args.arch_mode})")
        return 0

    def compile_one(item):
        label, cmd = item
        p = subprocess.run(cmd, capture_output=True, text=True)
        return label, p.returncode, p.stderr

    with ThreadPoolExecutor(max_workers=args.jobs) as ex:
        results = list(ex.map(compile_one, tasks))

    failed = [r for r in results if r[1] != 0]
    print(f"[napi-addons] compiled {len(results) - len(failed)}/{len(results)} addon targets ({args.arch_mode})")
    if failed:
        for label, rc, err in failed:
            print(f"  FAIL ({rc}) {label}:\n{err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
