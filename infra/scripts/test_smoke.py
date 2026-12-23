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


def run(root, *args, **extra_env):
    env = dict(os.environ, SMOKE_NO_RESOURCE_MANAGER='1', T3_RESOURCE='/nonexistent', TMPDIR=root, **extra_env)
    return subprocess.run(['bash', os.path.join(root, 'infra', 'scripts', 'smoke.sh'), *args],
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

# P5 review r1: the smoke backend is the database-free stub even when the caller's shell exports a database
# configuration (DATABASE_URL / DATABASE_URL_FILE select the PostgreSQL composition root, which then exits 2 without
# TOWHOM_CURSOR_KEYS_FILE). The real towhom-smoke-api start line of infra/smoke/run.sh runs against a fake binary that
# reports what it inherited.
RUN_SH = os.path.join(HERE, '..', 'smoke', 'run.sh')
lines, start = open(RUN_SH).read().splitlines(), None
for i, line in enumerate(lines):
    if line.startswith('start_server towhom-smoke-api '):
        start = i
        break
check('run.sh starts towhom-smoke-api', start is not None, RUN_SH)
if start is not None:
    cmd = [lines[start]]
    while cmd[-1].rstrip().endswith('\\') or cmd[-1].rstrip().endswith('||'):
        start += 1
        cmd.append(lines[start])
    with tempfile.TemporaryDirectory() as root:
        fake = os.path.join(root, 'towhom-api')
        open(fake, 'w').write('#!/usr/bin/env bash\n'
                              'echo "DATABASE_URL=${DATABASE_URL-unset} DATABASE_URL_FILE=${DATABASE_URL_FILE-unset}"\n'
                              'echo "ARGS=$*"\n')
        os.chmod(fake, 0o755)
        script = ('start_server() { shift; [ "$1" = "--" ] && shift; "$@"; }\n'
                  'smoke_fail() { echo "SMOKE_FAIL $1"; }\n'
                  f'API_BIN={fake}; API_PORT=1\n' + '\n'.join(cmd) + '\n')
        env = dict(os.environ, DATABASE_URL='postgres://u:p@127.0.0.1:1/db', DATABASE_URL_FILE='/nonexistent')
        r = subprocess.run(['bash', '-c', script], capture_output=True, text=True, env=env, timeout=30)
        check('smoke backend ignores an exported database configuration',
              'DATABASE_URL=unset DATABASE_URL_FILE=unset' in r.stdout and '--fake-provider' in r.stdout,
              r.stdout + r.stderr)

# P12.14: `verify:smoke mobile` is a separate, optional mode (ADR-0023): `smoke.sh mobile` sources infra/smoke/mobile.sh
# instead of run.sh, the default run never sources it, an unknown mode fails, and the real mobile flow FAILs with the
# reason when no Android device is ready (a stub adb in a throwaway ANDROID_HOME; nothing else is built or started).
with tempfile.TemporaryDirectory() as root:
    make_repo(root, flow='echo DEFAULT_FLOW\n')
    open(os.path.join(root, 'infra', 'smoke', 'mobile.sh'), 'w').write('echo MOBILE_FLOW\n')
    r = run(root)
    check('default mode runs run.sh only', r.returncode == 0 and 'DEFAULT_FLOW' in r.stdout and 'MOBILE_FLOW' not in r.stdout,
          r.stdout + r.stderr)
    r = run(root, 'mobile')
    check('mobile mode runs mobile.sh only', r.returncode == 0 and 'MOBILE_FLOW' in r.stdout and 'DEFAULT_FLOW' not in r.stdout,
          r.stdout + r.stderr)
    r = run(root, 'desktop')
    check('unknown mode → FAIL', r.returncode == 1 and 'unknown mode' in r.stdout, r.stdout + r.stderr)
with tempfile.TemporaryDirectory() as root:
    make_repo(root, flow='echo DEFAULT_FLOW\n')
    r = run(root, 'mobile')
    check('mobile mode without mobile.sh → FAIL', r.returncode == 1 and 'mobile.sh' in r.stdout, r.stdout + r.stderr)

REPO = os.path.abspath(os.path.join(HERE, '..', '..'))
for listing, want in (('', 'no Android device'), ('R58M\tunauthorized\n', 'unauthorized device R58M'),
                      ('emulator-5554\tdevice\nemulator-5556\tdevice\n', 'ANDROID_SERIAL')):
    with tempfile.TemporaryDirectory() as sdk:
        tools = os.path.join(sdk, 'platform-tools')
        os.makedirs(tools)
        adb = os.path.join(tools, 'adb')
        open(adb, 'w').write('#!/usr/bin/env bash\n[ "$1" = devices ] || { echo "unexpected adb $*" >&2; exit 9; }\n'
                             f'printf "List of devices attached\\n{listing}\\n"\n'.replace('\t', '\\t'))
        os.chmod(adb, 0o755)
        env = {k: v for k, v in os.environ.items() if k != 'ANDROID_SERIAL'}
        env.update(SMOKE_NO_RESOURCE_MANAGER='1', T3_RESOURCE='/nonexistent', TMPDIR=sdk, ANDROID_HOME=sdk)
        r = subprocess.run(['bash', os.path.join(REPO, 'infra', 'scripts', 'smoke.sh'), 'mobile'],
                           capture_output=True, text=True, env=env, timeout=60)
        out = r.stdout + r.stderr
        check(f'smoke mobile without a ready device ({want}) → FAIL with the reason',
              r.returncode == 1 and 'FAIL smoke mobile' in out and want in out and 'PASS smoke' not in out, out)

# P17.26: lanes run side by side, `wait_lane` gives each one's own status, and the exit trap ends every process a lane
# started (also a grandchild) after letting it clean up.
LANES = r'''
slow() { trap 'sleep 0.5; echo cleaned > "$PIDS/cleaned"; exit 0' TERM; bash -c 'echo $$ > "$PIDS/child"; exec sleep 300' & wait; }
meet() { touch "$PIDS/$1"; for _ in $(seq 1 50); do [ -e "$PIDS/$2" ] && return 0; sleep 0.1; done; return 1; }
bad() { echo "why it broke"; return 7; }
start_lane one meet one two
start_lane two meet two one
start_lane bad bad
start_lane slow slow
wait_lane one && wait_lane two && echo "lanes met"
wait_lane bad || echo "bad=$?"
echo "log: $(cat "$(lane_log bad)")"
for _ in $(seq 1 50); do [ -s "$PIDS/child" ] && break; sleep 0.1; done
'''
with tempfile.TemporaryDirectory() as root:
    pids = os.path.join(root, 'pids')
    os.makedirs(pids)
    make_repo(root, flow=f'export PIDS={pids}\n' + LANES)
    r = run(root)
    out = r.stdout + r.stderr
    check('lanes run in parallel', 'lanes met' in r.stdout, out)
    check('a red lane keeps its status and log', 'bad=7' in r.stdout and 'log: why it broke' in r.stdout, out)
    check('the exit trap lets a lane clean up', os.path.exists(os.path.join(pids, 'cleaned')), out)
    check('the exit trap ends the processes of a lane', os.path.exists(os.path.join(pids, 'child'))
          and not alive(os.path.join(pids, 'child')), out)

# P17 review r2: a Playwright lane that goes on after a failed test ends far from the error, so the report of a red lane
# shows every failure block, not only the end of its log. The real finish_lane of infra/smoke/run.sh runs here.
finish = open(RUN_SH).read()
finish = finish[finish.index('finish_lane() {'):]
finish = finish[:finish.index('\n}\n') + 3]
with tempfile.TemporaryDirectory() as root:
    make_repo(root, flow='RED=()\n' + finish + r'''
long() { printf '[3/51] a\n  1) [chromium] › e2e/x.spec.ts:9:3 › planted\n\n    Error: the reason\n'; seq 1 200; return 1; }
start_lane ui long
finish_lane ui "the e2e failed" "all fine"
[ "${RED[*]}" = ui ] && echo "red kept"
''')
    r = run(root)
    check('a red lane shows the error of its failed test', 'Error: the reason' in r.stdout and 'red kept' in r.stdout
          and '\n200\n' in r.stdout and '\n150\n' not in r.stdout, r.stdout + r.stderr)

# P17.30: no failure hides a later one. Twelve failed tests, the first with a 300-line error, each followed by a passing test
# that prints a lot (the layout of Playwright's line reporter): every failure keeps its error, and only the
# very long one is cut.
with tempfile.TemporaryDirectory() as root:
    make_repo(root, flow='RED=()\n' + finish + r'''
many() {
  local i
  for i in $(seq 1 12); do
    printf '[%s/24] [chromium] › e2e/x.spec.ts:%s:1 › planted\n  %s) [chromium] › e2e/x.spec.ts:%s:1 › planted ───\n\n' $((2 * i - 1)) "$i" "$i" "$i"
    printf '    Error: reason %s.\n\n' "$i"
    if [ "$i" = 1 ]; then seq -f '    diff %g' 1 300; else seq -f '    call log %g' 1 30; fi
    printf '\n        at x.spec.ts:%s:7\n\n\n' "$i"
    printf '[%s/24] [chromium] › e2e/y.spec.ts:%s:1 › fine\n[chromium] › e2e/y.spec.ts:%s:1 › fine\n' $((2 * i)) "$i" "$i"
    seq -f 'noise of a passing test %g' 1 50
  done
  printf '  12 failed\n'
  seq -f '    [chromium] › e2e/x.spec.ts:%g:1 › planted ───' 1 12
  printf '  12 passed (1.0s)\n'
  return 1
}
start_lane ui many
finish_lane ui "the e2e failed" "all fine"
''')
    r = run(root)
    blocks = r.stdout.split('── log (last 40 lines) ──')[0]
    check('a red lane shows every failure', all(f'Error: reason {i}.\n' in blocks for i in range(1, 13)), r.stdout + r.stderr)
    check('a red lane shows where every failure happened', all(f'at x.spec.ts:{i}:7\n' in blocks for i in range(2, 13)), blocks)
    check('a very long failure is cut and says so', 'diff 70\n' in blocks and 'diff 300\n' not in blocks
          and '(226 more lines of this failure)' in blocks, blocks)
    check('the failure blocks hold no output of other tests', 'noise of a passing test' not in blocks, blocks)

# P17.34: the same report from coloured output (FORCE_COLOR=1; bytes as Playwright 1.64.1 writes them): colour codes stand
# before the failure header and cursor codes before every progress line, and neither hides a block or its end.
with tempfile.TemporaryDirectory() as root:
    make_repo(root, flow='RED=()\n' + finish + r'''
coloured() {
  local i e=$'\e' up=$'\e[1A\e[2K'
  for i in 1 2; do
    printf '%s\n' "${up}[$((2 * i - 1))/4] [chromium] › e2e/x.spec.ts:$i:1 › planted" \
      "${up}$e[31m  $i) [chromium] › e2e/x.spec.ts:$i:1 › planted $e[2m────$e[22m$e[39m" '' \
      "    Error: $e[2mexpect($e[22m$e[31mreceived$e[39m$e[2m).$e[22mtoBe() $i" '' \
      "    $e[2m    at x.spec.ts:$i:7$e[22m" '' '' \
      "${up}[$((2 * i))/4] [chromium] › e2e/y.spec.ts:$i:1 › fine" "${up}$e[2m[chromium] › e2e/y.spec.ts:$i:1 › fine$e[22m"
    seq -f 'noise of a passing test %g' 1 50
  done
  printf '%s\n' "${up}$e[31m  2 failed$e[39m" "$e[31m    [chromium] › e2e/x.spec.ts:1:1 › planted $e[2m────$e[22m$e[39m" \
    "$e[32m  2 passed$e[39m$e[2m (1.0s)$e[22m"
  return 1
}
start_lane ui coloured
finish_lane ui "the e2e failed" "all fine"
''')
    r = run(root)
    blocks = r.stdout.split('── log (last 40 lines) ──')[0]
    check('coloured output keeps every failure block', all(
        f'  {i}) [chromium] › e2e/x.spec.ts:{i}:1 › planted ────\n\n    Error: expect(received).toBe() {i}\n\n        at x.spec.ts:{i}:7\n'
        in blocks for i in (1, 2)), r.stdout + r.stderr)
    check('coloured blocks end where the failure ends', 'planted ────' in blocks and 'noise of a passing test' not in blocks
          and '2 failed' not in blocks and '› fine' not in blocks, blocks)

# P17.26: `verify:smoke -- --since <sha>` hands the flow the scenarios affected.py names, and only an answer that names
# none skips the run; a broken answer means every scenario.
for answer, want_scope in (("AFF_FULL='0'\nAFF_SMOKE='corpus selfhost'", 'corpus selfhost'),
                           ("AFF_FULL='0'\nAFF_SMOKE=''", None),
                           ('RAISE', 'app corpus surfaces bench selfhost'), ('', 'app corpus surfaces bench selfhost')):
    with tempfile.TemporaryDirectory() as root:
        make_repo(root, flow='echo "scope=[$SMOKE_SCOPE]"\n')
        open(os.path.join(root, 'infra', 'scripts', 'affected.py'), 'w').write(
            'raise SystemExit(3)\n' if answer == 'RAISE' else f'import sys\nassert sys.argv[1:] == ["--since", "abc123"]\nprint({answer!r})\n')
        r = run(root, '--since', 'abc123')
        check(f'--since with {answer!r}', r.returncode == 0 and (f'scope=[{want_scope}]' in r.stdout if want_scope else
              'scope=' not in r.stdout and 'SKIP smoke' in r.stdout and 'PASS smoke' not in r.stdout), r.stdout + r.stderr)
        r = run(root)
        check('without --since every scenario runs', 'scope=[app corpus surfaces bench selfhost]' in r.stdout, r.stdout)
        r = run(root, '--since')
        check('--since without a commit → FAIL', r.returncode == 1 and 'scope=' not in r.stdout, r.stdout)

# P17 review r1: in a fresh checkout the Electron runtime is unpacked on first use. Lanes that start side by side each
# unpacked it into the same directory, and one started the binary while another still wrote it (`spawn ETXTBSY`). The real
# run.sh, bench scope, with stub tools: the runtime is whole before the first lane starts, and a failed install starts none.
# P17 review r2: a ready distribution in ELECTRON_OVERRIDE_DIST_PATH is what the lanes start, and the installer would go to
# the network without looking at it: it is not run then. A distribution without the executable is no reason to skip it.
# P17.36: the electron package folds `..` in the text of the path, the file system follows it through the directory before
# it. 'gone' is ready only for the package (that directory was removed), 'link' only for the file system (it is a symlink).
for broken, override in ((False, None), (True, None), (True, 'ready'), (True, 'empty'), (True, 'gone'), (True, 'link')):
    with tempfile.TemporaryDirectory() as root:
        make_repo(root, flow=open(RUN_SH).read())
        open(os.path.join(root, 'infra', 'scripts', 'affected.py'), 'w').write("print(\"AFF_SMOKE='bench'\")\n")
        events, runtime = os.path.join(root, 'events'), os.path.join(root, 'electron')
        for path, body in (
                ('apps/shell-electron/node_modules/.bin/install-electron',
                 'echo "no network"; exit 1' if broken else f'echo half >{runtime}; sleep 0.5; echo whole >{runtime}'),
                ('apps/shell-electron/node_modules/electron/index.js',  # how the real package reads the override
                 "module.exports = require('path').join(process.env.ELECTRON_OVERRIDE_DIST_PATH, 'electron');"),
                ('apps/client/node_modules/.bin/vite', 'exit 0'),
                ('apps/client/node_modules/.bin/playwright',
                 f'[ "$1" = test ] || exit 0\necho "lane runtime=$(cat {runtime} 2>/dev/null)" >>{events}')):
            path = os.path.join(root, path)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, 'w').write(('' if path.endswith('.js') else '#!/usr/bin/env bash\n') + body + '\n')
            os.chmod(path, 0o755)
        dist = os.path.join(root, 'ready-dist') if override else ''
        if override:
            os.makedirs(dist)
        if override in ('ready', 'gone'):
            shutil.copy('/bin/true', os.path.join(dist, 'electron'))
        if override == 'gone':
            dist = os.path.join(root, 'removed', '..', 'ready-dist')
        if override == 'link':
            os.makedirs(os.path.join(root, 'far', 'dir'))
            os.makedirs(os.path.join(root, 'far', 'ready-dist'))
            shutil.copy('/bin/true', os.path.join(root, 'far', 'ready-dist', 'electron'))
            os.symlink(os.path.join(root, 'far', 'dir'), os.path.join(root, 'link'))
            dist = os.path.join(root, 'link', '..', 'ready-dist')
        r = run(root, '--since', 'abc123', ELECTRON_OVERRIDE_DIST_PATH=dist)
        out = r.stdout + r.stderr
        lanes = open(events).read().splitlines() if os.path.exists(events) else []
        if override in ('ready', 'gone'):
            check(f'a ready Electron distribution needs no install (override: {override})', r.returncode == 0
                  and lanes == ['lane runtime='] * 8, f'{lanes}\n{out}')
        elif broken:
            check(f'a failed Electron install fails the smoke before any lane (override: {override})',
                  r.returncode == 1 and lanes == [] and 'install-electron failed' in out and 'no network' in out, f'{lanes}\n{out}')
        else:
            check('the Electron runtime is unpacked once, before the lanes', r.returncode == 0
                  and lanes == ['lane runtime=whole'] * 8, f'{lanes}\n{out}')

# The real flow runs every scenario affected.py can name, and names no other.
import re  # noqa: E402
import sys  # noqa: E402
sys.path.insert(0, HERE)
import affected  # noqa: E402
check('run.sh handles every scenario of affected.py',
      set(re.findall(r'\bwant (\w+)', open(RUN_SH).read())) == set(affected.SMOKE_ORDER), RUN_SH)

if failures:
    print('FAIL test_smoke.py')
    for f in failures:
        print('  ' + f)
    raise SystemExit(1)
print('PASS test_smoke.py (24 scenarios)')
