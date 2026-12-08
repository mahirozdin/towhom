#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""G-05 crate audit: license check of the §5.4 mail-protocol candidates and their whole dependency graph.

Resolves audit/Cargo.toml with `cargo metadata --locked` (all targets, so Windows/macOS-only crates count
too) and classifies every package's SPDX expression against the dependency policy (ADR-0014):

  allowed  — satisfiable with the named families: MIT, Apache-2.0, BSD-2/3-Clause, ISC, Zlib, MPL-2.0
  review   — satisfiable only with other permissive licenses (e.g. Unicode-3.0, CDLA-Permissive-2.0);
             not forbidden, but the policy does not name them yet (decided by the P3.05 audit tool)
  denied   — needs GPL/LGPL/AGPL/SSPL or an unknown license: exit 1

Exit 0 when nothing is denied. `--markdown` prints the per-candidate table used in the G-05 report.
Spike-level check only; the product gate is tools/license-audit (P3.05).
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ALLOWED = {
    "MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "Zlib", "MPL-2.0",
    "Apache-2.0 WITH LLVM-exception",
}
REVIEW = {
    "Unicode-3.0", "Unicode-DFS-2016", "CDLA-Permissive-2.0", "0BSD", "MIT-0", "CC0-1.0", "Unlicense",
    "BSL-1.0", "OpenSSL",
}
CANDIDATES = [
    "imap-next", "imap-codec", "imap-types", "async-imap", "mail-parser", "mail-builder", "mail-send",
    "lettre", "jmap-client",
]
RANK = {"allowed": 0, "review": 1, "denied": 2}


def tokenize(expr: str) -> list[str]:
    # Legacy crates.io syntax: "MIT/Apache-2.0" means OR.
    expr = expr.replace("/", " OR ")
    return re.findall(r"\(|\)|[A-Za-z0-9.+\-]+", expr)


def classify(expr: str | None) -> str:
    """Best tier an SPDX expression can be satisfied with (OR = best of, AND = worst of)."""
    if not expr:
        return "denied"
    toks = tokenize(expr)
    pos = 0

    def leaf(name: str) -> str:
        if name in ALLOWED:
            return "allowed"
        if name in REVIEW:
            return "review"
        return "denied"

    def primary() -> str:
        nonlocal pos
        if toks[pos] == "(":
            pos += 1
            v = disjunction()
            if toks[pos] != ")":
                raise IndexError
            pos += 1
            return v
        name = toks[pos]
        pos += 1
        if pos < len(toks) and toks[pos] == "WITH":
            name = f"{name} WITH {toks[pos + 1]}"
            pos += 2
            # An exception only adds permissions; judge by the exact pair, else by the base license.
            return leaf(name) if name in ALLOWED | REVIEW else leaf(name.split(" WITH ")[0])
        return leaf(name)

    def conjunction() -> str:
        nonlocal pos
        v = primary()
        while pos < len(toks) and toks[pos] == "AND":
            pos += 1
            w = primary()
            v = max(v, w, key=RANK.get)
        return v

    def disjunction() -> str:
        nonlocal pos
        v = conjunction()
        while pos < len(toks) and toks[pos] == "OR":
            pos += 1
            w = conjunction()
            v = min(v, w, key=RANK.get)
        return v

    try:
        v = disjunction()
    except IndexError:
        return "denied"
    return v if pos == len(toks) else "denied"


def metadata(manifest: Path) -> dict:
    out = subprocess.run(
        ["cargo", "metadata", "--locked", "--format-version", "1", "--manifest-path", str(manifest)],
        check=True, capture_output=True, text=True,
    )
    return json.loads(out.stdout)


def self_test() -> None:
    cases = {
        "MIT OR Apache-2.0": "allowed",
        "MIT/Apache-2.0": "allowed",
        "Apache-2.0 OR GPL-2.0-only": "allowed",
        "MIT OR Apache-2.0 OR LGPL-2.1-or-later": "allowed",
        "GPL-3.0-only": "denied",
        "AGPL-3.0-only": "denied",
        "SSPL-1.0": "denied",
        "(MIT OR Apache-2.0) AND Unicode-3.0": "review",
        "Apache-2.0 AND ISC": "allowed",
        "MIT AND GPL-2.0-only": "denied",
        "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT": "allowed",
        "CDLA-Permissive-2.0": "review",
        "Totally-Custom": "denied",
        "": "denied",
        "(MIT": "denied",
        "MIT Apache-2.0": "denied",
    }
    for expr, want in cases.items():
        got = classify(expr)
        assert got == want, f"classify({expr!r}) = {got}, want {want}"


def main() -> int:
    self_test()
    here = Path(__file__).resolve().parent.parent
    meta = metadata(here / "audit" / "Cargo.toml")
    root = meta["resolve"]["root"]
    ids = {n["id"] for n in meta["resolve"]["nodes"]} - {root}
    pkgs = [p for p in meta["packages"] if p["id"] in ids]
    tiers: dict[str, list[str]] = {"allowed": [], "review": [], "denied": []}
    for p in pkgs:
        tiers[classify(p.get("license"))].append(f"{p['name']} {p['version']} ({p.get('license')})")

    if "--markdown" in sys.argv:
        by_name = {p["name"]: p for p in pkgs}
        print("| Crate | Version | License | Tier |")
        print("|---|---|---|---|")
        for name in CANDIDATES:
            p = by_name.get(name)
            if p:
                print(f"| `{name}` | {p['version']} | {p['license']} | {classify(p['license'])} |")
        print()
    print(f"crate audit: {len(pkgs)} packages — allowed {len(tiers['allowed'])}, "
          f"review {len(tiers['review'])}, denied {len(tiers['denied'])}")
    for line in sorted(tiers["review"]):
        print(f"  review: {line}")
    for line in sorted(tiers["denied"]):
        print(f"  DENIED: {line}")
    return 1 if tiers["denied"] else 0


if __name__ == "__main__":
    sys.exit(main())
