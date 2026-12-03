#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""blueprint_check.py regression test (proof by violation): `python3 test_blueprint_check.py`.

Clean fixture passes; each violation (edited blueprint, deleted blueprint, unlisted frozen file,
missing/malformed SHA256SUMS) fails with its code; reverting makes it clean again.
"""
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
BP = 'email-client-blueprint-v2.0.md'
TEXT = '# Blueprint\n\n### 1.1 Thesis\nFrozen.\n'


def gate(root):
    return subprocess.run([sys.executable, os.path.join(HERE, 'blueprint_check.py'), '--root', root],
                          capture_output=True, text=True)


def main():
    tmp = tempfile.mkdtemp(prefix='towhom-blueprint-check-')
    try:
        bdir = os.path.join(tmp, 'docs', 'blueprint')
        os.makedirs(bdir)
        bp, sums = os.path.join(bdir, BP), os.path.join(bdir, 'SHA256SUMS')

        def write(p, t):
            with open(p, 'w', encoding='utf-8') as f:
                f.write(t)

        def reset():
            write(bp, TEXT)
            write(sums, f'{hashlib.sha256(TEXT.encode()).hexdigest()}  {BP}\n')
            write(os.path.join(bdir, 'README.md'), '# Frozen sources (not pinned)\n')
            for extra in ('notes.md',):
                if os.path.exists(os.path.join(bdir, extra)):
                    os.remove(os.path.join(bdir, extra))

        reset()
        r = gate(tmp)
        assert r.returncode == 0 and '1 frozen file' in r.stdout, r.stdout
        cases = [
            ('B1', 'one character edited', lambda: write(bp, TEXT.replace('Frozen.', 'Frozen!'))),
            ('B1', 'whitespace-only edit', lambda: write(bp, TEXT + '\n')),
            ('B2', 'blueprint deleted', lambda: os.remove(bp)),
            ('B3', 'new frozen file not pinned', lambda: write(os.path.join(bdir, 'notes.md'), '# n\n')),
            ('B0', 'SHA256SUMS missing', lambda: os.remove(sums)),
            ('B0', 'SHA256SUMS malformed', lambda: write(sums, 'not-a-hash  ' + BP + '\n')),
            ('B0', 'SHA256SUMS empty', lambda: write(sums, '')),
        ]
        for code, desc, inject in cases:
            inject()
            r = gate(tmp)
            assert r.returncode != 0, f'{code} ({desc}) not caught:\n{r.stdout}'
            assert f'✗ {code} ' in r.stdout, f'{code} ({desc}) wrong code:\n{r.stdout}'
            if code in ('B1', 'B2'):
                assert 'frozen blueprint changed — deviations are ADRs (docs/adr/)' in r.stdout, r.stdout
            reset()
            assert gate(tmp).returncode == 0, f'not clean after reverting {code} ({desc})'
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(f'blueprint_check.py tests passed ({len(cases)} violations caught: B0–B3)')


if __name__ == '__main__':
    main()
