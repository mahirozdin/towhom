#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""smoke.sh regression test (P4.05): `python3 test_smoke.py` (exit 0 = passed).

Runs the real smoke.sh against throwaway repositories with a stub infra/smoke/run.sh, so the harness
contract is proven without the real toolchains: SKIP without an app, FAIL when the app exists but the flow
is not wired, a failing flow fails the gate (sourced with `||`, so errexit does not apply inside it), and
start_server / stop_server / the exit trap really stop the servers. No run leaves a process behind, a hung, stopped or
killed one neither. The real flow (backend + Vite +
Playwright, and its backend-down proof) runs in `npm run verify:smoke` itself.
"""
import os
import shutil
import signal
import subprocess
import tempfile
import threading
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


def session_pids(sid):
    """Every process of the session `sid`: smoke.sh gives its lanes process groups of their own, but not sessions."""
    found = []
    for pid in map(int, subprocess.run(['ps', '-A', '-o', 'pid='], capture_output=True, text=True, check=True).stdout.split()):
        try:
            if os.getsid(pid) == sid:
                found.append(pid)
        except OSError:  # ended meanwhile
            pass
    return found


def run_bash(argv, env, timeout, grace=10):
    """bash ARGV in a session of its own, and nothing of that session is left afterwards (P22.26).

    At the timeout, or when this test is stopped, the script gets SIGTERM first, so its exit trap can clean up; what is
    still there after `grace` seconds is killed. When this test is killed itself, the watchdog does that. A timeout is a
    red result with the output so far. A run that ends by itself must leave no process: the trap of smoke.sh is what is
    tested here.
    """
    # the session names itself to the watchdog before it runs anything, and keeps no hold on the pipe
    entry = f'echo "+$$" >&{WATCH}; exec {WATCH}>&-; exec bash "$@"'
    proc = subprocess.Popen(['bash', '-c', entry, 'bash', *argv], pass_fds=[WATCH], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, start_new_session=True)
    ended = False
    try:
        try:
            out, err = proc.communicate(timeout=timeout)
            ended = True
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                out, err = proc.communicate(timeout=grace)
            except subprocess.TimeoutExpired:
                kill_session(proc.pid)
                out, err = proc.communicate()
            err += f'\ntimed out after {timeout} s'
        if ended:
            for _ in range(20):  # a killed process may need a moment to go
                left = session_pids(proc.pid)
                if not left:
                    break
                time.sleep(0.1)
            check(f'{" ".join(argv)[-80:]!r} leaves no process behind', not left, f'{left}\n{out}{err}')
        return subprocess.CompletedProcess(proc.args, proc.returncode if ended else proc.returncode or 1, out, err)
    finally:
        if proc.poll() is None:  # this test is being stopped
            proc.terminate()
            try:
                proc.communicate(timeout=grace)
            except subprocess.TimeoutExpired:
                pass
        kill_session(proc.pid)
        os.write(WATCH, f'-{proc.pid}\n'.encode())  # the number may be used again


def kill_session(sid):
    for _ in range(50):
        pids = session_pids(sid)
        if not pids:
            return
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(0.05)


def start_watchdog():
    """A process that kills the sessions still open when this test is gone, also after a SIGKILL (P22 review r1).

    It has a session of its own, so a signal to the process group of the test misses it. The returned pipe takes "+SID"
    and "-SID" lines; only this test holds it, so its end is the end of the test.
    """
    read, write = os.pipe()
    if os.fork():
        os.close(read)
        return write
    try:
        os.setsid()
        os.close(write)
        sids = set()
        with open(read) as lines:
            for line in lines:
                (sids.add if line[0] == '+' else sids.discard)(int(line[1:]))
        for sid in sids:
            kill_session(sid)
    finally:
        os._exit(0)


WATCH = start_watchdog()


def on_sigterm(*_):  # as an exception, so run_bash cleans up and the temporary directories go
    raise SystemExit(143)


signal.signal(signal.SIGTERM, on_sigterm)


def run(root, *args, timeout=60, grace=10, **extra_env):
    env = dict(os.environ, SMOKE_NO_RESOURCE_MANAGER='1', T3_RESOURCE='/nonexistent', TMPDIR=root, **extra_env)
    return run_bash([os.path.join(root, 'infra', 'scripts', 'smoke.sh'), *args], env, timeout, grace)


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
        r = run_bash(['-c', script], env, timeout=30)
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
        r = run_bash([os.path.join(REPO, 'infra', 'scripts', 'smoke.sh'), 'mobile'], env, timeout=60)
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

# P22.26: a run that hangs, or a test that is stopped, leaves no process behind. A lane has its own process group, and
# killing smoke.sh alone (what subprocess.run does at its timeout) skips the exit trap that ends the lanes and servers.
HUNG = r'''
start_server api -- bash -c 'echo $$ > "$PIDS/api"; exec sleep 300'
bench() { trap 'echo cleaned > "$PIDS/cleaned"; exit 0' TERM; (bash -c 'echo $$ > "$PIDS/bench"; exec sleep 300'); }
stubborn() { trap '' TERM; bash -c 'echo $$ > "$PIDS/stubborn"; exec sleep 300'; }
start_lane bench bench
[ -z "$STUBBORN" ] || start_lane stubborn stubborn
for _ in $(seq 1 100); do [ -s "$PIDS/api" ] && [ -s "$PIDS/bench" ] && { [ -z "$STUBBORN" ] || [ -s "$PIDS/stubborn" ]; } && break; sleep 0.1; done
echo "all started"
touch "$PIDS/ready"
wait_lane bench
'''
# P22 review r1: SIGKILL to the process group of the test, as when a gate run is killed: no handler and no `finally` runs.
for stubborn in ('', '1'):
    with tempfile.TemporaryDirectory() as root:
        pids = os.path.join(root, 'pids')
        os.makedirs(pids)
        make_repo(root, flow=f'export PIDS={pids}\n' + HUNG)
        test = os.fork()
        if test == 0:  # a test process with a group of its own
            try:
                os.setpgid(0, 0)
                WATCH = start_watchdog()
                run(root, STUBBORN=stubborn)
            finally:
                os._exit(1)
        deadline = time.monotonic() + 30
        while not os.path.exists(os.path.join(pids, 'ready')) and time.monotonic() < deadline:
            time.sleep(0.05)
        os.killpg(test, signal.SIGKILL)
        os.waitpid(test, 0)
        names = ['api', 'bench'] + (['stubborn'] if stubborn else [])
        check(f'killed, stubborn {stubborn!r}: every process had started', all(os.path.exists(os.path.join(pids, n)) for n in names))
        deadline = time.monotonic() + 10
        while (left := [n for n in names if alive(os.path.join(pids, n))]) and time.monotonic() < deadline:
            time.sleep(0.05)
        check(f'killed, stubborn {stubborn!r}: no process is left', not left, left)
        for sid in {os.getsid(int(open(os.path.join(pids, n)).read())) for n in left}:  # a red result leaves none either
            kill_session(sid)

for how, stubborn in (('timeout', ''), ('timeout', '1'), ('stopped', '')):
    with tempfile.TemporaryDirectory() as root:
        pids = os.path.join(root, 'pids')
        os.makedirs(pids)
        make_repo(root, flow=f'export PIDS={pids}\n' + HUNG)
        out, ended = '', threading.Event()
        if how == 'stopped':  # SIGTERM to this process once the flow hangs, as when the gate run is stopped
            def stop():
                while not os.path.exists(os.path.join(pids, 'ready')) and not ended.wait(0.05):
                    pass
                if not ended.is_set():
                    os.kill(os.getpid(), signal.SIGTERM)
            threading.Thread(target=stop, daemon=True).start()
        try:
            r = run(root, timeout=30 if how == 'stopped' else 5, grace=1, STUBBORN=stubborn)
            out = r.stdout + r.stderr
            check(f'a hung run is red and keeps its output (stubborn: {stubborn!r})', how == 'timeout' and r.returncode != 0
                  and 'all started' in out and 'timed out after 5 s' in out, f'rc={r.returncode}\n{out}')
        except (SystemExit, subprocess.TimeoutExpired) as e:
            check(f'{how} ends the run as expected', how == 'stopped' and isinstance(e, SystemExit) and e.code == 143, repr(e))
        ended.set()
        names = ['api', 'bench'] + (['stubborn'] if stubborn else [])
        check(f'{how}, stubborn {stubborn!r}: every process had started', all(os.path.exists(os.path.join(pids, n)) for n in names), out)
        left = [n for n in names if alive(os.path.join(pids, n))]
        check(f'{how}, stubborn {stubborn!r}: no process is left', not left, f'{left}\n{out}')
        if not stubborn:
            check(f'{how}: the exit trap let the lane clean up', os.path.exists(os.path.join(pids, 'cleaned')), out)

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

# P17.26: the ≤ 50 ms action feedback is a time, so it is measured like the benches, not beside the other lanes (an idle
# host answers within 9 ms, five lanes and an image build beside it took 50 ms and 91 ms of unchanged code). The real
# run.sh with stub tools: the UX lanes leave the @timing scenarios out, one run measures them on every surface once the
# lanes, the seeding and the image builds are over and before the first bench, with the web client still up.
SERVER = """#!/usr/bin/env python3
import http.server, sys
args = sys.argv[1:]
port = int(args[args.index('--port') + 1] if '--port' in args else args[args.index('--listen') + 1].split(':')[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers()
        self.wfile.write(b'{"status":"ok"}' if self.path.endswith('/health') else b'<div id="root">')
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
"""
PLAYWRIGHT = r"""#!/usr/bin/env bash
[ "$1" = test ] || exit 0
name=${SMOKE_OUTPUT_DIR##*/pw-}
say() { echo "$1 $name" >>"$EVENTS"; }
case "$name" in
  perf-* | startup-*)
    if [ "$name" = "$RED_LANE" ]; then ln -s /nonexistent/mark "$BENCH_TURN_DIR/done-$name"; exit 1; fi  # and no mark of it
    sleep 1; say seeded; touch "$BENCH_TURN_DIR/ready-$name"
    until [ -e "$BENCH_TURN_DIR/open" ]; do sleep 0.05; done
    say "progress $(cd "$BENCH_TURN_DIR" && grep -l . progress-* 2>/dev/null | xargs)"
    say measured ;;
  *)
    echo "[1/1] a test of $name"
    echo "args $name $*" >>"$EVENTS"
    if [ "$name" = feedback ]; then python3 -c 'import sys, urllib.request; urllib.request.urlopen(sys.argv[1], timeout=5)' "$SMOKE_WEB_URL" || exit 1; fi
    sleep 0.3; say ended
    [ "$name" != "$RED_LANE" ] ;;
esac
"""
# P22 review r2: a developer's dev server may be running in this checkout, and Vite then refuses a second one unless it is
# told to go on (its process lock). The smoke has its own port and backend, so it must start all the same.
# P22.11: and with a dependency cache of its own, in the run's temporary directory: the option changes the hash of Vite's
# config, so in the shared cache each of the two servers threw away what the other had written (504 for its open pages).
VITE = SERVER.replace("args = sys.argv[1:]\n", """args = sys.argv[1:]
if '--bypass-lock' not in args: sys.exit('Error: Found another Vite dev process for this project')
import os
cache = os.environ.get('TOWHOM_VITE_CACHE_DIR', '')
if not os.path.dirname(cache).startswith(os.environ['TMPDIR'] + '/towhom-smoke.'): sys.exit(f'Error: not a cache of this run: {cache!r}')
""")
for scenarios, red in (('surfaces bench selfhost', ''), ('surfaces', ''), ('surfaces bench', 'feedback'), ('surfaces bench selfhost', 'surfaces-2'),
                       ('surfaces bench', 'perf-webkit')):
    with tempfile.TemporaryDirectory() as root:
        make_repo(root, flow=open(RUN_SH).read())
        open(os.path.join(root, 'infra', 'scripts', 'affected.py'), 'w').write(f'print("AFF_SMOKE=\'{scenarios}\'")\n')
        events, stubs = os.path.join(root, 'events'), os.path.join(root, 'stubs')
        api = os.path.join(root, 'target', 'debug', 'towhom-api')
        for path, body in (
                (os.path.join(stubs, 'cargo'), f'#!/usr/bin/env bash\n[ "$1" != metadata ] || echo \'{{"target_directory":"{root}/target"}}\'\n'),
                (api, SERVER),
                (os.path.join(root, 'apps/client/node_modules/.bin/vite'), VITE),
                (os.path.join(root, 'apps/client/node_modules/.bin/playwright'), PLAYWRIGHT),
                (os.path.join(root, 'apps/shell-electron/node_modules/.bin/install-electron'), '#!/bin/sh\n'),
                (os.path.join(root, 'infra/compose/e2e/run.sh'),
                 # after a red lane the timed scenarios do not wait for this build: it ends only once they have started, so
                 # a slow host cannot turn the order around (a flow that does wait gets it after 20 s, and fails below)
                 '#!/usr/bin/env bash\nif [ "$RED_LANE" = surfaces-2 ]; then\n'
                 '  for _ in $(seq 200); do grep -q "^args feedback" "$EVENTS" && break; sleep 0.1; done\nelse sleep 2; fi\n'
                 'echo "selfhost-e2e: built"; echo "lock wait ${SELFHOST_LOCK_WAIT:-0}" >>"$EVENTS"; echo "built selfhost" >>"$EVENTS"; touch "$SELFHOST_BUILT_MARK"\n')):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, 'w').write(body)
            os.chmod(path, 0o755)
        r = run(root, '--since', 'abc123', EVENTS=events, RED_LANE=red, ELECTRON_OVERRIDE_DIST_PATH='',
                PATH=f'{stubs}:{os.environ["PATH"]}')
        out = r.stdout + r.stderr
        seen = open(events).read().splitlines() if os.path.exists(events) else []
        label = f'scope {scenarios!r}, red lane {red!r}'
        detail = '\n'.join(seen) + '\n' + out
        lanes = [e for e in seen if e.startswith('args surfaces-')]
        turn = [i for i, e in enumerate(seen) if e.startswith('args feedback')]
        check(f'the UX lanes leave the timed scenarios out ({label})',
              len(lanes) == 2 and all('-c playwright.surfaces.config.ts --grep-invert @timing' in e for e in lanes), detail)
        check(f'one run measures the timed scenarios on every surface ({label})', len(turn) == 1
              and '-c playwright.surfaces.config.ts --grep @timing' in seen[turn[0]] and '--project' not in seen[turn[0]], detail)
        if red == 'surfaces-2':  # their own failure must show too; the run is red anyway, so it does not wait for a quiet host
            check(f'a red lane does not hide the timed scenarios, no bench runs ({label})', r.returncode == 1
                  and 'red: surfaces-2' in out and 'built selfhost' not in seen[:(turn or [0])[0]]
                  and not any(e.startswith('measured') for e in seen), detail)
            continue
        if 'selfhost' in scenarios:  # P22 review r2: another live run of the stack holds its name for some minutes
            check(f'the self-host lane waits for a live run of its stack ({label})', 'lock wait 1200' in seen, detail)
        before = seen[:turn[0]] if turn else []
        if red == 'perf-webkit':  # crashed while seeding, and its mark could not be written (a full disk): no endless wait
            check(f'a bench that ended without a mark does not hold the run ({label})', r.returncode == 1
                  and 'red: perf-webkit' in out, detail)
            continue
        quiet = ['ended surfaces-1', 'ended surfaces-2']
        if 'bench' in scenarios:
            quiet += [f'seeded {k}-{s}' for k in ('perf', 'startup') for s in ('chromium', 'firefox', 'webkit', 'electron')]
        if 'selfhost' in scenarios:
            quiet.append('built selfhost')
        check(f'they are measured after the lanes, the seeding and the image builds ({label})', set(quiet) <= set(before), detail)
        check(f'they are measured before the benches ({label})', not any(e.startswith('measured') for e in before), detail)
        if 'bench' in scenarios and not red:  # P20 review r2: the app lane alone outlasted the time limit of the bench turns
            want = ' '.join(f'progress-{n}' for n in (['selfhost'] if 'selfhost' in scenarios else []) + ['surfaces-1', 'surfaces-2'])
            check(f'the benches see what the functional lanes report ({label})',
                  sum(e.startswith(f'progress {want} ') for e in seen) == 8, detail)
        if red:
            check(f'a red measurement fails the smoke, no bench runs ({label})', r.returncode == 1 and 'FAIL smoke feedback' in out
                  and not any(e.startswith('measured') for e in seen), detail)
        else:
            check(f'the smoke passes ({label})', r.returncode == 0 and 'PASS smoke' in out
                  and sum(e.startswith('measured') for e in seen) == (8 if 'bench' in scenarios else 0), detail)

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
print('PASS test_smoke.py (32 scenarios)')
