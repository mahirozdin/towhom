#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Run the gates' own regression tests, several files at a time (`npm run gates:test`).

  python3 infra/scripts/gate_tests.py [root]

Every `infra/scripts/test_*.py` and `tests/security/test_*.py` is one process, as before; each works in temporary
directories of its own, so the files do not meet. TOWHOM_GATE_JOBS at a time (default: a third of the CPUs, 2–8).
A file that exits non-zero or dies fails the run; red output is printed last, where verify.sh's tail shows it.
"""
import concurrent.futures
import glob
import os
import subprocess
import sys
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
PATTERNS = ['infra/scripts/test_*.py', 'tests/security/test_*.py']
# The longest files, longest first: started late, one of them would run alone at the end. Order only.
FIRST = ['test_security.py', 'test_client_image_typecheck.py', 'test_selfhost_e2e.py', 'test_smoke.py',
         'test_invariants_check.py']
TAIL_LINES = 60


def default_jobs():
    return max(2, min(8, (os.cpu_count() or 4) // 3))


def test_files(root):
    files = [os.path.relpath(f, root) for p in PATTERNS for f in sorted(glob.glob(os.path.join(root, p)))]
    rank = {n: i for i, n in enumerate(FIRST)}
    return sorted(files, key=lambda f: rank.get(os.path.basename(f), len(FIRST)))


def run_one(root, path):
    t0 = time.monotonic()
    p = subprocess.run([sys.executable, path], cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, text=True, errors='replace')
    return path, p.returncode, p.stdout, time.monotonic() - t0


def main(root):
    t0 = time.monotonic()
    files = test_files(root)
    if not files:
        print('FAILED no gate test was found')
        return 1
    jobs = int(os.environ.get('TOWHOM_GATE_JOBS') or default_jobs())
    red = []
    with concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        for done in concurrent.futures.as_completed([pool.submit(run_one, root, f) for f in files]):
            path, rc, out, seconds = done.result()
            print(f"{'ok' if rc == 0 else 'RED'} {path} ({seconds:.1f}s)", flush=True)
            if rc != 0:
                red.append((path, rc, out))
    for path, rc, out in red:
        print(f'── {path} (exit {rc}, last {TAIL_LINES} lines) ──')
        print('\n'.join(out.splitlines()[-TAIL_LINES:]))
    for path, rc, _ in red:
        print(f'FAILED {path} (exit {rc})')
    print(f'{len(files)} gate test files, {len(red)} failed, {jobs} at a time, {time.monotonic() - t0:.0f}s')
    return 1 if red else 0


if __name__ == '__main__':
    sys.exit(main(os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else ROOT))
