#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""bootstrap.sh regression test (P4.12, P4.13): `python3 test_bootstrap.py` (exit 0 = passed).

Runs the real bootstrap.sh and dev_env.py against a throwaway repository whose npm, pnpm, cargo, docker,
node and git are stubs (they log "<tool> <args>"), so the setup flow is proven without installing anything
or starting containers: dependencies installed from the lockfiles, `.env` rendered once from `.env.example`,
the development stack (Postgres + Stalwart) started, every gate run, a second run changes nothing,
`--check` stays read-only, each failing step makes the run exit 1, and a missing or broken required tool
blocks the run.
"""
import os
import shutil
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REAL_TOOLS = ['bash', 'python3', 'sed', 'cat', 'grep', 'head', 'tail', 'paste', 'dirname', 'printf', 'env',
              'basename', 'rm', 'mkdir', 'tr', 'sort', 'wc', 'true', 'false']
STUBS = ['npm', 'pnpm', 'cargo', 'docker', 'node', 'git']
STUB = r'''#!/usr/bin/env bash
tool=$(basename "$0")
line="$tool $*"
printf '%s\n' "$line" >> "$STUB_LOG"
if [ -n "${STUB_FAIL:-}" ] && [[ "$line" == *"$STUB_FAIL"* ]]; then echo "✗ planted failure in: $line"; exit 1; fi
if [ -n "${STUB_VERBOSE:-}" ] && [[ "$line" == *"$STUB_VERBOSE"* ]]; then
  echo "$tool stub 1.0"; for ((i = 0; i < 20000; i++)); do echo "build detail line $i"; done; exit 0
fi
case "$line" in
  *" ps "*) printf '%b' "${STUB_PS:-}" ;;
  "git rev-parse --is-inside-work-tree") echo true ;;
  "git rev-parse --abbrev-ref HEAD") echo main ;;
  *) echo "$tool stub 1.0" ;;
esac
'''
TOOLCHAIN_STUB = '''import sys
if sys.argv[1:2] == ['check']:
    print('✓ node 24.21.0 (pin 24.21.0)')
'''
GATES = ['docs:check', 'blueprint:check', 'invariants:check', 'ci:guard', 'gates:test']
UP = 'docker compose -f infra/dev/compose.yaml --env-file .env up -d --wait --wait-timeout 180'


def make_repo(root, stubs=STUBS):
    scripts = os.path.join(root, 'infra', 'scripts')
    os.makedirs(scripts)
    for f in ('bootstrap.sh', 'dev_env.py'):
        shutil.copy(os.path.join(HERE, f), os.path.join(scripts, f))
    open(os.path.join(scripts, 'toolchain.py'), 'w').write(TOOLCHAIN_STUB)
    os.makedirs(os.path.join(root, 'infra', 'dev'))
    open(os.path.join(root, 'infra', 'dev', 'compose.yaml'), 'w').write('services: {}\n')
    open(os.path.join(root, '.env.example'), 'w').write('PG_PORT=35432\nPG_PASSWORD=<generate>\n')
    open(os.path.join(root, 'package.json'), 'w').write('{}\n')
    open(os.path.join(root, 'pnpm-workspace.yaml'), 'w').write('packages:\n  - apps/*\n')
    os.makedirs(os.path.join(root, 'backend'))
    open(os.path.join(root, 'backend', 'Cargo.toml'), 'w').write('[workspace]\n')
    bindir = os.path.join(root, '_bin')
    os.makedirs(bindir)
    for t in REAL_TOOLS:
        p = shutil.which(t)
        if p:
            os.symlink(p, os.path.join(bindir, t))
    for t in stubs:
        p = os.path.join(bindir, t)
        open(p, 'w').write(STUB)
        os.chmod(p, 0o755)
    return bindir


def run(root, bindir, *args, **env_extra):
    log = os.path.join(root, 'calls.log')
    open(log, 'w').close()
    env = {'PATH': bindir, 'HOME': root, 'TMPDIR': root, 'STUB_LOG': log}
    env.update(env_extra)
    r = subprocess.run([shutil.which('bash'), os.path.join(root, 'infra', 'scripts', 'bootstrap.sh'), *args],
                       capture_output=True, text=True, env=env, cwd=root, timeout=60)
    return r, open(log).read().splitlines()


def test_fresh_checkout_full_setup():
    with tempfile.TemporaryDirectory() as d:
        r, calls = run(d, make_repo(d))
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert 'pnpm install --frozen-lockfile --prefer-offline' in calls, calls
        assert 'cargo fetch --locked --manifest-path backend/Cargo.toml' in calls, calls
        assert UP in calls, calls
        for g in GATES:
            assert f'npm run -s {g}' in calls, (g, calls)
        # Order: dependencies → .env → services → gates (the compose file reads .env).
        idx = {c: i for i, c in enumerate(calls)}
        assert idx['pnpm install --frozen-lockfile --prefer-offline'] < idx[UP] < idx['npm run -s docs:check'], calls
        env = open(os.path.join(d, '.env')).read()
        assert 'PG_PORT=35432' in env and '<generate>' not in env, env
        assert '✓ .env: created .env' in out, out
        assert '✓ bootstrap: ready' in out, out


def test_second_run_is_idempotent():
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        assert run(d, bindir)[0].returncode == 0
        before = open(os.path.join(d, '.env')).read()
        r, calls = run(d, bindir)
        assert r.returncode == 0, r.stdout
        assert open(os.path.join(d, '.env')).read() == before, 'a second bootstrap must not rewrite .env'
        assert '✓ .env: up to date' in r.stdout, r.stdout
        assert calls.count(UP) == 1, 'compose up -d is a no-op on a running stack and is safe to repeat'


def test_check_mode_is_read_only():
    with tempfile.TemporaryDirectory() as d:
        r, calls = run(d, make_repo(d), '--check')
        assert r.returncode == 0, r.stdout
        assert not any(c.startswith(('pnpm install', 'cargo fetch')) or ' up ' in c for c in calls), calls
        assert not os.path.exists(os.path.join(d, '.env')), 'check mode must not create .env'
        assert '! .env' in r.stdout and '! client dependencies' in r.stdout, r.stdout
        for g in GATES:
            assert f'npm run -s {g}' in calls, (g, calls)


def test_check_mode_reports_the_running_stack():
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        assert run(d, bindir)[0].returncode == 0
        r, _ = run(d, bindir, '--check', STUB_PS='postgres\\nstalwart\\n')
        assert '✓ dev services running: postgres, stalwart' in r.stdout, r.stdout
        r, _ = run(d, bindir, '--check', STUB_PS='postgres\\n')
        assert r.returncode == 0 and '! dev services: stalwart not running' in r.stdout, r.stdout


def test_no_services_flag_and_missing_docker():
    with tempfile.TemporaryDirectory() as d:
        r, calls = run(d, make_repo(d), '--no-services')
        assert r.returncode == 0 and not any(c.startswith('docker') for c in calls), calls
    with tempfile.TemporaryDirectory() as d:
        r, calls = run(d, make_repo(d, stubs=[s for s in STUBS if s != 'docker']))
        assert r.returncode == 0, r.stdout
        assert '! docker: not installed' in r.stdout, r.stdout


def test_each_step_can_fail_the_run():
    for needle in ['pnpm install', 'cargo fetch', ' up -d', 'npm run -s ci:guard', 'npm run -s invariants:check']:
        with tempfile.TemporaryDirectory() as d:
            r, _ = run(d, make_repo(d), STUB_FAIL=needle)
            assert r.returncode == 1, (needle, r.stdout)
            assert '✗ bootstrap: blocking problems above' in r.stdout, (needle, r.stdout)
            assert 'planted failure' in r.stdout, ('the failing output is shown', needle, r.stdout)


def test_missing_or_broken_required_tool_blocks():
    # P4.13: a missing cargo/pnpm used to print "✓ cargo: bash: cargo: command not found" (head's exit status
    # was taken and the shell's own error text captured), so required=1 never failed the run.
    for missing in ('cargo', 'pnpm'):
        with tempfile.TemporaryDirectory() as d:
            r, calls = run(d, make_repo(d, stubs=[s for s in STUBS if s != missing]))
            out = r.stdout + r.stderr
            assert r.returncode == 1, (missing, out)
            assert f'✓ {missing}' not in out and 'command not found' not in out, (missing, out)
            assert f'✗ {missing} — run: npm run toolchain:install' in out, (missing, out)
            assert '✗ bootstrap: blocking problems above' in out, (missing, out)
    # A tool that exists but whose version command fails is not "installed" either.
    with tempfile.TemporaryDirectory() as d:
        r, _ = run(d, make_repo(d), STUB_FAIL='cargo --version')
        assert r.returncode == 1 and '✗ cargo — ' in r.stdout and '✓ cargo' not in r.stdout, r.stdout
    # The verdict is the tool's own exit status: a long version banner (more than a pipe buffer) must not turn
    # into a failure because the reader stopped after the first line (SIGPIPE under pipefail).
    with tempfile.TemporaryDirectory() as d:
        r, _ = run(d, make_repo(d), STUB_VERBOSE='cargo --version')
        assert r.returncode == 0 and '✓ cargo: cargo stub 1.0' in r.stdout, r.stdout


def test_unknown_flag_is_rejected():
    with tempfile.TemporaryDirectory() as d:
        r, calls = run(d, make_repo(d), '--frobnicate')
        assert r.returncode == 2 and 'usage' in r.stderr, r.stderr
        assert calls == [], calls


def main():
    test_fresh_checkout_full_setup()
    test_second_run_is_idempotent()
    test_check_mode_is_read_only()
    test_check_mode_reports_the_running_stack()
    test_no_services_flag_and_missing_docker()
    test_each_step_can_fail_the_run()
    test_missing_or_broken_required_tool_blocks()
    test_unknown_flag_is_rejected()
    print('bootstrap.sh testleri geçti')


if __name__ == '__main__':
    main()
