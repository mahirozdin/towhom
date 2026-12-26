#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""gate_tests.py regression test: `python3 test_gate_tests.py` (exit 0 = passed).

Runs the real runner over a throwaway repository: every test file runs exactly once from the repository root, two
files overlap, and a failing or killed file fails the run with its output, without hiding the others.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.path.insert(0, HERE)
import gate_tests  # noqa: E402

LOG = "import os\nopen('runs.log', 'a').write(os.path.basename(__file__) + ' ' + os.getcwd() + '\\n')\n"
# Passes only while the other file runs too: one after the other, both would time out.
MEET = LOG + '''import sys, time
open({me!r}, 'w').close()
end = time.monotonic() + 20
while not os.path.exists({other!r}):
    if time.monotonic() > end: sys.exit('the other file never started')
    time.sleep(0.05)
'''


def run(files, **env):
    """(return code, stdout, {file: runs}) of the runner over a repository holding `files`."""
    with tempfile.TemporaryDirectory() as d:
        d = os.path.realpath(d)
        for rel, body in files.items():
            os.makedirs(os.path.dirname(os.path.join(d, rel)), exist_ok=True)
            open(os.path.join(d, rel), 'w').write(body)
        r = subprocess.run([sys.executable, os.path.join(HERE, 'gate_tests.py'), d], capture_output=True, text=True,
                           env=dict(os.environ, **env), timeout=60)
        log = os.path.join(d, 'runs.log')
        rows = [ln.split() for ln in open(log)] if os.path.exists(log) else []
        assert all(cwd == d for _, cwd in rows), rows
        return r.returncode, r.stdout, sorted(name for name, _ in rows)


def test_every_file_runs_once_and_side_by_side():
    rc, out, ran = run({'infra/scripts/test_a.py': MEET.format(me='a', other='b'),
                        'tests/security/test_b.py': MEET.format(me='b', other='a'),
                        'infra/scripts/test_c.py': LOG,
                        'infra/scripts/helper.py': LOG}, TOWHOM_GATE_JOBS='2')
    assert rc == 0 and ran == ['test_a.py', 'test_b.py', 'test_c.py'], (out, ran)
    assert '3 gate test files, 0 failed, 2 at a time' in out, out


def test_a_red_file_fails_the_run_with_its_output():
    for body, code in [("print('planted'); raise SystemExit(1)", '1'),
                       ("print('planted', flush=True); os.kill(os.getpid(), 9)", '-9')]:
        rc, out, ran = run({'infra/scripts/test_bad.py': LOG + body, 'infra/scripts/test_good.py': LOG,
                            'tests/security/test_late.py': LOG})
        assert rc == 1 and ran == ['test_bad.py', 'test_good.py', 'test_late.py'], (out, ran)
        tail = out.split('── infra/scripts/test_bad.py')[1]
        assert 'planted' in tail and f'FAILED infra/scripts/test_bad.py (exit {code})' in tail, out


def test_a_repository_without_gate_tests_is_red():
    assert run({'infra/scripts/helper.py': LOG})[0] == 1


def test_the_real_file_list():
    files = gate_tests.test_files(ROOT)
    found = {os.path.join(d, f) for d in ['infra/scripts', 'tests/security'] for f in os.listdir(os.path.join(ROOT, d))
             if f.startswith('test_') and f.endswith('.py')}
    assert len(files) == len(set(files)) and set(files) == found, found ^ set(files)
    assert set(gate_tests.FIRST) <= {os.path.basename(f) for f in files}, 'FIRST names a file that is gone'
    script = json.load(open(os.path.join(ROOT, 'package.json')))['scripts']['gates:test']
    assert script == 'python3 infra/scripts/gate_tests.py', script


if __name__ == '__main__':
    for name, fn in list(globals().items()):
        if name.startswith('test_'):
            fn()
    print('PASS test_gate_tests.py')
