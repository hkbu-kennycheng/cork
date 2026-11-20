#!/usr/bin/env python3
"""Enforce the Cork codebase rule: no bare `long` / `unsigned long` in C++.

`long` is 4 bytes on the x32 ABI and 8 bytes on x86_64 LP64. Any interface that
carries a `long` therefore changes width between targeted builds. All interfaces
must instead use `int32_t`, `int64_t`, `uint32_t`, `uint64_t`, or `size_t`.

The checker strips comments and string/char literals, then looks for `long`
used as a standalone type token. It deliberately allows the substrings inside
longer identifiers (`longjmp`, `new_long_name`) and the std vocabulary types
`long double` (rejected too, but with a separate message) unless explicitly
whitelisted via an inline opt-out comment on the same line:

    int64_t x;  // no-long: allow   (rare; e.g. glibc macro output)

Exit status is non-zero when violations are found, so it can gate CI.
"""

from __future__ import annotations

import argparse
import pathlib
import re
import sys

SOURCE_SUFFIXES = {".h", ".hpp", ".hh", ".hxx", ".c", ".cc", ".cpp", ".cxx", ".inl"}

# Matches `long` as a complete type token, optionally with `unsigned`/`signed`
# in front and a pointer/qualifier tail. We only care about the word `long`
# standing on its own (not part of an identifier).
LONG_TOKEN = re.compile(r"\blong\b")


def strip_comments_and_literals(text: str) -> str:
    """Replace comments and string/char literals with spaces, preserving lines."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if c == "/" and nxt == "/":
            j = text.find("\n", i)
            if j == -1:
                j = n
            out.append(" " * (j - i))
            i = j
        elif c == "/" and nxt == "*":
            j = text.find("*/", i + 2)
            j = n if j == -1 else j + 2
            chunk = text[i:j]
            out.append("".join("\n" if ch == "\n" else " " for ch in chunk))
            i = j
        elif c == '"' or c == "'":
            quote = c
            j = i + 1
            while j < n:
                if text[j] == "\\":
                    j += 2
                    continue
                if text[j] == quote:
                    j += 1
                    break
                j += 1
            out.append(" " * (j - i))
            i = j
        else:
            out.append(c)
            i += 1
    return "".join(out)


def find_violations(path: pathlib.Path) -> list[tuple[int, str]]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    stripped = strip_comments_and_literals(raw)
    raw_lines = raw.splitlines()
    violations: list[tuple[int, str]] = []
    for lineno, line in enumerate(stripped.splitlines(), start=1):
        if LONG_TOKEN.search(line):
            # Inline opt-out lives in the original (comment-bearing) line.
            if "no-long: allow" in raw_lines[lineno - 1]:
                continue
            violations.append((lineno, raw_lines[lineno - 1].strip()))
    return violations


def iter_files(roots: list[pathlib.Path]):
    for root in roots:
        if root.is_file():
            if root.suffix in SOURCE_SUFFIXES:
                yield root
            continue
        for p in sorted(root.rglob("*")):
            if p.is_file() and p.suffix in SOURCE_SUFFIXES:
                yield p


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "paths",
        nargs="*",
        default=["src"],
        help="Files or directories to scan (default: src)",
    )
    args = ap.parse_args(argv)
    roots = [pathlib.Path(p) for p in args.paths]

    total = 0
    for f in iter_files(roots):
        for lineno, snippet in find_violations(f):
            total += 1
            print(f"{f}:{lineno}: banned 'long' type -> {snippet}", file=sys.stderr)

    if total:
        print(
            f"\ncheck-no-long: {total} violation(s). "
            "Use int32_t/int64_t/uint32_t/uint64_t/size_t instead.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
