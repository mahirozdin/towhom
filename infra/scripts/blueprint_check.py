#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Frozen-blueprint gate for ToWhom (I-17, `npm run blueprint:check`).

docs/blueprint/SHA256SUMS (format of `sha256sum`) pins every frozen blueprint file.
  B0  SHA256SUMS missing, empty or malformed
  B1  a listed file's sha256 differs (the frozen blueprint was edited)
  B2  a listed file is missing
  B3  a *.md in docs/blueprint/ (other than README.md) is not listed in SHA256SUMS

Usage: blueprint_check.py [--root DIR]      Exit: 0 clean · 1 violation(s)
"""
import argparse
import hashlib
import os
import re
import sys

MSG = 'frozen blueprint changed — deviations are ADRs (docs/adr/)'
LINE_RE = re.compile(r'^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$')


def default_root():
    return os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 16), b''):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser(description='Frozen blueprint sha256 gate (B0–B3)')
    ap.add_argument('--root', default=default_root())
    a = ap.parse_args()
    bdir = os.path.join(os.path.abspath(a.root), 'docs', 'blueprint')
    sums = os.path.join(bdir, 'SHA256SUMS')
    errors = []
    listed = {}
    if not os.path.isfile(sums):
        errors.append('B0 docs/blueprint/SHA256SUMS: missing')
    else:
        with open(sums, encoding='utf-8') as f:
            for n, line in enumerate(f, 1):
                if not line.strip() or line.lstrip().startswith('#'):
                    continue
                m = LINE_RE.match(line.rstrip('\n'))
                if not m:
                    errors.append(f'B0 docs/blueprint/SHA256SUMS:{n}: malformed line')
                    continue
                listed[m.group(2)] = m.group(1).lower()
        if not listed and not errors:
            errors.append('B0 docs/blueprint/SHA256SUMS: lists no files')
    for name, digest in sorted(listed.items()):
        p = os.path.normpath(os.path.join(bdir, name))
        if not os.path.isfile(p):
            errors.append(f'B2 docs/blueprint/{name}: listed in SHA256SUMS but missing — {MSG}')
        elif sha256(p) != digest:
            errors.append(f'B1 docs/blueprint/{name}: sha256 mismatch — {MSG}')
    if os.path.isdir(bdir):
        for f in sorted(os.listdir(bdir)):
            if f.endswith('.md') and f != 'README.md' and f not in listed:
                errors.append(f'B3 docs/blueprint/{f}: not listed in SHA256SUMS (every frozen file is pinned)')
    if errors:
        for e in errors:
            print(f'✗ {e}')
        print(f'✗ blueprint:check FAILED ({len(errors)} problem(s))')
        return 1
    print(f'✓ blueprint:check: {len(listed)} frozen file(s) match SHA256SUMS')
    return 0


if __name__ == '__main__':
    sys.exit(main())
