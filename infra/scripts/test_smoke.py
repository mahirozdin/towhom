#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""smoke.sh regression test (P4.05): `python3 test_smoke.py` (exit 0 = passed).

Runs the real smoke.sh against throwaway repositories with a stub infra/smoke/run.sh, so the harness
contract is proven without the real toolchains: SKIP without an app, FAIL when the app exists but the flow
is not wired, a failing flow fails the gate (sourced with `||`, so errexit does not apply inside it), and
start_server / stop_server / the exit trap really stop the servers. The real flow (backend + Vite +
Playwright, and its backend-down proof) runs in `npm run verify:smoke` itself.
"""
import os
import shutil
import subprocess
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))


def make_repo(root, app=True, flow=None):
    os.makedirs(os.path.join(root, 'infra', 'scripts'))
    shutil.copy(os.path.join(HERE, 'smoke.sh'), os.path.join(root, 'infra', 'scripts', 'smoke.sh'))
    if app:
        os.makedirs(os.path.join(root, 'backend', 'bin', 'api'))
    if flow is not None:
        os.makedirs(os.path.join(root, 'infra', 'smoke'))
        open(os.path.join(root, 'infra', 'smoke', 'run.sh'), 'w').write(flow)


def run(root):
    env = dict(os.environ, SMOKE_NO_RESOURCE_MANAGER='1', T3_RESOURCE='/nonexistent', TMPDIR=root)
    return subprocess.run(['bash', os.path.join(root, 'infra', 'scripts', 'smoke.sh')],
                          capture_output=True, text=True, env=env, timeout=60)


def alive(pidfile):
    try:
        pid = int(open(pidfile).read().strip())
    except (OSError, ValueError):
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    stat = open(f'/proc/{pid}/stat').read() if os.path.exists(f'/proc/{pid}/stat') else ''
    return ' Z ' not in stat


# A "server" that records its pid and sleeps; the flow starts two, stops one, then succeeds or fails.
FLOW = r'''
start_server a -- bash -c 'echo $$ > "$PIDS/a"; exec sleep 300'
start_server b -- bash -c 'echo $$ > "$PIDS/b"; exec sleep 300'
for _ in $(seq 1 50); do [ -s "$PIDS/a" ] && [ -s "$PIDS/b" ] && break; sleep 0.1; done
stop_server a
kill -0 "$(cat "$PIDS/a")" 2>/dev/null && { echo "a still alive after stop_server"; exit 1; }
kill -0 "$(cat "$PIDS/b")" 2>/dev/null || { echo "b died early"; exit 1; }
false   # with errexit this would end the flow; sourced with || it does not, so the flow continues
echo "after false"
OUTCOME
'''

failures = []


def check(name, cond, detail=''):
    if not cond:
        failures.append(f'{name}: {detail}')


with tempfile.TemporaryDirectory() as root:
    make_repo(root, app=False)
    r = run(root)
    check('no app → SKIP', r.returncode == 0 and 'SKIP smoke' in r.stdout, r.stdout + r.stderr)

with tempfile.TemporaryDirectory() as root:
    make_repo(root, app=True)
    r = run(root)
    check('app without run.sh → FAIL', r.returncode == 1 and 'not wired' in r.stdout, r.stdout + r.stderr)

for outcome, want_rc in (('true', 0), ('exit 1', 1), ('return 3', 1)):
    with tempfile.TemporaryDirectory() as root:
        pids = os.path.join(root, 'pids')
        os.makedirs(pids)
        make_repo(root, flow=f'export PIDS={pids}\n' + FLOW.replace('OUTCOME', outcome))
        r = run(root)
        label = f'flow ending in `{outcome}`'
        check(label + f' → exit {want_rc}', r.returncode == want_rc, f'rc={r.returncode}\n{r.stdout}{r.stderr}')
        check(label + ' → stop_server', 'still alive' not in r.stdout and 'died early' not in r.stdout, r.stdout)
        check(label + ' → flow ran past a failing command', 'after false' in r.stdout, r.stdout)
        # `exit` ends smoke.sh directly (the flow prints its own FAIL line); `return` gets the harness's.
        check(label + ' → verdict line', ('PASS smoke' in r.stdout) == (want_rc == 0)
              and (outcome != 'return 3' or 'FAIL smoke' in r.stdout), r.stdout)
        time.sleep(0.2)
        check(label + ' → trap stops every server', not alive(os.path.join(pids, 'b')), 'server b survived')

if failures:
    print('FAIL test_smoke.py')
    for f in failures:
        print('  ' + f)
    raise SystemExit(1)
print('PASS test_smoke.py (5 scenarios)')
