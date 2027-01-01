#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""verify.sh batch regression test (P4.04): `python3 test_verify.py` (exit 0 = passed).

Runs the real verify.sh against a throwaway repository whose `npm`, `cargo` and `pnpm` are stubs,
so the orchestration (every step present, a failing step fails the batch, lanes run in parallel,
time budget reported) is proven without running the real, slow toolchains. The real lint config
is proven to reject a planted error by apps/client/tests/lint-gate.test.ts.
"""
import os
import shutil
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REAL_TOOLS = ['bash', 'python3', 'mktemp', 'tail', 'sed', 'sort', 'cat', 'grep', 'rm', 'mkdir',
              'sleep', 'touch', 'env', 'dirname', 'head', 'wc', 'tr', 'date', 'ls', 'test', 'true', 'false']

# One stub serves npm, cargo and pnpm: it logs "<tool> <args>" and exits 1 when that line matches
# STUB_FAIL. With STUB_RENDEZVOUS=<dir>, the first Rust step and the first client step each wait for
# the other to start: if verify.sh ran them one after the other, both would time out and FAIL.
STUB = r'''#!/usr/bin/env bash
tool=$(basename "$0")
line="$tool $*"
printf '%s\n' "$line" >> "$STUB_LOG"
if [ -n "${STUB_RENDEZVOUS:-}" ]; then
  me=""; other=""
  case "$line" in
    "cargo fmt"*) me=rust; other=client ;;
    "pnpm install"*) me=client; other=rust ;;
  esac
  if [ -n "$me" ]; then
    touch "$STUB_RENDEZVOUS/$me"
    for _ in $(seq 1 100); do [ -e "$STUB_RENDEZVOUS/$other" ] && break; sleep 0.1; done
    [ -e "$STUB_RENDEZVOUS/$other" ] || { echo "rendezvous timeout: $other never started"; exit 1; }
  fi
fi
if [ -n "${STUB_FAIL:-}" ] && [[ "$line" == *"$STUB_FAIL"* ]]; then
  echo "src/planted.ts  1:10  error  Unexpected any  @typescript-eslint/no-explicit-any"
  exit 1
fi
# the Rust test runner (P17.26) asks for the built test binaries as JSON, then runs them; the doctests come from cargo
case "$line" in
  "cargo test"*--no-run*) echo "{\"reason\":\"compiler-artifact\",\"executable\":\"$HOME/suite\",\"profile\":{\"test\":true},\"target\":{\"name\":\"suite\"},\"manifest_path\":\"$HOME/backend/Cargo.toml\"}" ;;
  "cargo metadata"*) echo '{"packages":[]}' ;;
  "cargo test"*--doc*) echo "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s" ;;
esac
exit 0
'''

# The one test binary the stub cargo "builds".
SUITE = '''#!/usr/bin/env bash
echo 'ran suite' >> "$STUB_LOG"
echo "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"
'''

EXPECTED_STEPS = ['docs:check', 'blueprint:check', 'invariants:check', 'arch:check', 'ci:guard', 'gates:test', 'contracts:check',
                  'i18n:check', 'lockfiles:check', 'vulns:check',
                  'license-audit test', 'security:check',
                  'cargo fmt --check', 'cargo clippy', 'cargo test', 'pnpm install', 'license:audit',
                  'pnpm lint', 'pnpm typecheck', 'pnpm test', 'pnpm build', 'bundle:check']


def make_repo(root, tools=('npm', 'cargo', 'pnpm')):
    os.makedirs(os.path.join(root, 'infra', 'scripts'))
    shutil.copy(os.path.join(HERE, 'verify.sh'), os.path.join(root, 'infra', 'scripts', 'verify.sh'))
    shutil.copy(os.path.join(HERE, 'rust_tests.py'), os.path.join(root, 'infra', 'scripts', 'rust_tests.py'))
    open(os.path.join(root, 'suite'), 'w').write(SUITE)
    os.chmod(os.path.join(root, 'suite'), 0o755)
    os.makedirs(os.path.join(root, 'backend'))
    open(os.path.join(root, 'backend', 'Cargo.toml'), 'w').write('[workspace]\n')
    os.makedirs(os.path.join(root, 'apps', 'client'))
    open(os.path.join(root, 'pnpm-workspace.yaml'), 'w').write('packages:\n  - apps/*\n')
    open(os.path.join(root, 'apps', 'client', 'package.json'), 'w').write(
        '{"scripts": {"lint": "x", "typecheck": "x", "test": "x", "build": "x"}}')
    bindir = os.path.join(root, 'bin')
    os.makedirs(bindir)
    for t in REAL_TOOLS + ['seq', 'basename']:
        p = shutil.which(t)
        if p:
            os.symlink(p, os.path.join(bindir, t))
    for t in tools:
        p = os.path.join(bindir, t)
        open(p, 'w').write(STUB)
        os.chmod(p, 0o755)
    return bindir


def run(root, bindir, *lanes, **env_extra):
    env = {'PATH': bindir, 'HOME': root, 'TMPDIR': root, 'STUB_LOG': os.path.join(root, 'calls.log')}
    env.update(env_extra)
    return subprocess.run(['bash', os.path.join(root, 'infra', 'scripts', 'verify.sh'), 'batch', *lanes],
                          capture_output=True, text=True, env=env, cwd=root, timeout=120)


def lines_for(out, status):
    return [ln for ln in out.splitlines() if ln.startswith(status + ' ')]


def test_all_green():
    with tempfile.TemporaryDirectory() as d:
        r = run(d, make_repo(d))
        assert r.returncode == 0, r.stdout + r.stderr
        passed = ' | '.join(lines_for(r.stdout, 'PASS'))
        for step in EXPECTED_STEPS:
            assert f'PASS {step} (' in passed, (step, r.stdout)
        assert not lines_for(r.stdout, 'FAIL') and not lines_for(r.stdout, 'SKIP'), r.stdout
        assert any(ln.startswith('TOTAL ') for ln in r.stdout.splitlines()), r.stdout
        calls = open(os.path.join(d, 'calls.log')).read()
        assert 'pnpm install --frozen-lockfile' in calls, calls
        # P4.10: frozen lockfiles — cargo refuses a stale Cargo.lock in every K2 (I-13 supply chain).
        assert 'cargo clippy --manifest-path backend/Cargo.toml --locked --workspace --all-targets -- -D warnings' in calls, calls
        assert 'cargo test --manifest-path backend/Cargo.toml --locked --workspace --no-run' in calls, calls
        # P17.26: cargo only builds the test binaries; rust_tests.py runs each of them, several at a time.
        assert calls.count('ran suite') == 1, calls
        # The license audit reads node_modules, so it runs after the install; the bundle budget after the build.
        order = [ln for ln in calls.splitlines() if ln.startswith(('pnpm install', 'npm run -s license:audit',
                                                                    'pnpm -r run build', 'npm run -s bundle:check'))]
        assert order == ['pnpm install --frozen-lockfile --prefer-offline', 'npm run -s license:audit',
                         'pnpm -r run build', 'npm run -s bundle:check'], order


def test_planted_lint_error_fails_batch():
    with tempfile.TemporaryDirectory() as d:
        r = run(d, make_repo(d), STUB_FAIL='pnpm -r run lint')
        assert r.returncode == 1, r.stdout
        assert any(ln.startswith('FAIL pnpm lint') for ln in r.stdout.splitlines()), r.stdout
        assert 'no-explicit-any' in r.stdout, 'the failing step tail is shown: ' + r.stdout
        # The other steps still ran and were reported (one red step does not hide the rest).
        for step in ['cargo test', 'pnpm test', 'gates:test']:
            assert f'PASS {step} (' in r.stdout, (step, r.stdout)
        assert 'logs: ' in r.stdout, r.stdout


def test_each_step_can_fail_the_batch():
    for needle, step in [('npm run -s invariants:check', 'invariants:check'),
                         ('npm run -s arch:check', 'arch:check'),  # P4.11: I-05/I-11 architecture gates
                         ('npm run -s contracts:check', 'contracts:check'),  # P4.07: I-16 drift is a K2 gate
                         ('npm run -s i18n:check', 'i18n:check'),  # P4.08: I-14 EN/TR parity is a K2 gate
                         # P4.10: I-13 license and supply-chain gates
                         ('npm run -s license:audit', 'license:audit'),
                         ('npm run -s lockfiles:check', 'lockfiles:check'),
                         ('npm run -s vulns:check', 'vulns:check'),
                         ('npm run -s bundle:check', 'bundle:check'),
                         ('npm run -s security:check', 'security:check'),  # P17.05: SAST + secret history
                         ('cargo clippy', 'cargo clippy'), ('cargo test', 'cargo test'),
                         ('pnpm -r run typecheck', 'pnpm typecheck'), ('pnpm -r run build', 'pnpm build')]:
        with tempfile.TemporaryDirectory() as d:
            r = run(d, make_repo(d), STUB_FAIL=needle)
            assert r.returncode == 1 and f'FAIL {step}' in r.stdout, (needle, r.stdout)


def test_rust_and_client_lanes_run_in_parallel():
    with tempfile.TemporaryDirectory() as d:
        rv = os.path.join(d, 'rv')
        os.makedirs(rv)
        r = run(d, make_repo(d), STUB_RENDEZVOUS=rv)
        assert r.returncode == 0, 'lanes ran sequentially: ' + r.stdout


def test_time_budget_overrun_is_reported():
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        r = run(d, bindir, VERIFY_BUDGET_S='-1')
        assert any(ln.startswith('OVER BUDGET') for ln in r.stdout.splitlines()), r.stdout
        r = run(d, bindir)
        assert not any(ln.startswith('OVER BUDGET') for ln in r.stdout.splitlines()), r.stdout


def test_missing_tool_is_fail_not_skip():
    with tempfile.TemporaryDirectory() as d:
        r = run(d, make_repo(d, tools=('npm', 'cargo')))
        assert r.returncode == 1 and 'FAIL pnpm lint — pnpm-workspace.yaml exists but pnpm is not installed' in r.stdout, r.stdout


def test_batch_runs_only_the_named_lanes():
    # P4.12: CI splits K2 into one job per lane (`verify.sh batch rust`); no name = all three lanes.
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        r = run(d, bindir, 'rust')
        assert r.returncode == 0, r.stdout + r.stderr
        steps = [ln.split(' (')[0] for ln in lines_for(r.stdout, 'PASS')]
        assert steps == ['PASS cargo fmt --check', 'PASS cargo clippy', 'PASS cargo test'], r.stdout
        r = run(d, bindir, '--', 'gates', 'client')
        assert r.returncode == 0 and 'PASS ci:guard (' in r.stdout and 'PASS pnpm build (' in r.stdout, r.stdout
        assert 'cargo' not in r.stdout, r.stdout
        r = run(d, bindir, 'rust', STUB_FAIL='cargo test')
        assert r.returncode == 1 and 'FAIL cargo test' in r.stdout, r.stdout
        r = run(d, bindir, 'lint')
        assert r.returncode == 2 and 'unknown lane: lint' in r.stderr, r.stdout + r.stderr


def test_task_mode_runs_the_bin_crate_tests():
    # P4.05: K1 for a backend process binary (backend/bin/<name>/…) runs that package's tests.
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        env = {'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log')}
        r = subprocess.run(['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', '--',
                            'backend/bin/api/tests/health.rs'],
                           capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 0 and 'PASS cargo test -p api (' in r.stdout, r.stdout + r.stderr
        assert 'PASS arch:check (' in r.stdout, 'K1 always runs the architecture gates (P4.11): ' + r.stdout
        calls = open(os.path.join(d, 'calls.log')).read()
        # P7 review r2: select the member by its path spec, never the bare name (`mime` is also a registry crate,
        # so `-p mime` is ambiguous and cargo refuses to run).
        assert f'cargo test --manifest-path backend/Cargo.toml -p path+file://{d}/backend/bin/api' in calls, calls


def test_task_mode_runs_every_named_crate_once():
    # Three files of two crates: each crate is built by itself (its own features) and tested once, and a red crate fails
    # K1 under a step that names both.
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        env = {'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log')}
        cmd = ['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', '--', 'backend/crates/mime/src/a.rs',
               'backend/crates/mime/tests/b.rs', 'README.md', 'backend/bin/api/src/main.rs']
        r = subprocess.run(cmd, capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 0 and 'PASS cargo test -p mime api (' in r.stdout, r.stdout + r.stderr
        calls = open(os.path.join(d, 'calls.log')).read().splitlines()
        built = [c.split(' -p ', 1)[1] for c in calls if '--no-run' in c]
        assert [b.split()[0] for b in built] == [f'path+file://{d}/backend/crates/mime', f'path+file://{d}/backend/bin/api'], calls
        assert not any(' -p ' in b for b in built), 'crates built together share features: ' + str(built)
        assert calls.count('ran suite') == 2, calls
        for red in ['backend/bin/api --no-run', 'cargo test']:
            r = subprocess.run(cmd, capture_output=True, text=True, env=dict(env, STUB_FAIL=red), cwd=d, timeout=60)
            assert r.returncode == 1 and 'FAIL cargo test -p mime api' in r.stdout, r.stdout


def test_task_mode_runs_a_load_or_chaos_suite_target():
    # P17.01: K1 for tests/load or tests/chaos runs the [[test]] target of the backend package declaring the file
    # (a shared support file runs every suite target); an undeclared suite with no target at all is a FAIL.
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        shutil.copy(os.path.join(HERE, 'affected.py'), os.path.join(d, 'infra', 'scripts', 'affected.py'))
        write(d, 'backend/bin/api/Cargo.toml',
              '[package]\nname = "api"\n\n[[test]]\nname = "chaos_api"\npath = "../../../tests/chaos/api.rs"\n')
        write(d, 'tests/chaos/api.rs', '')
        env = {'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log')}
        cmd = ['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', '--']
        r = subprocess.run(cmd + ['tests/chaos/api.rs', 'tests/chaos/support.rs'],
                           capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 0 and 'PASS cargo test -p api --test chaos_api (' in r.stdout, r.stdout + r.stderr
        calls = open(os.path.join(d, 'calls.log')).read()
        assert calls.count(f'-p path+file://{d}/backend/bin/api --test chaos_api') == 1, calls
        os.remove(os.path.join(d, 'backend', 'bin', 'api', 'Cargo.toml'))
        r = subprocess.run(cmd + ['tests/chaos/api.rs'], capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 1 and 'FAIL suite tests/chaos/api.rs' in r.stdout, r.stdout


def test_task_mode_runs_the_security_suite():
    # P17.05: K1 for tests/security runs the suite (its proofs, then every class's evidence) once, however many of
    # its files are named; a source change in backend or apps runs security:check, a docs-only change does not.
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        # not a git repository (nor inside the caller's): only the named paths count as changed
        env = {'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log'),
               'GIT_CEILING_DIRECTORIES': os.path.dirname(d)}
        cmd = ['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', '--']
        r = subprocess.run(cmd + ['tests/security/registry.json', 'tests/security/security.py'],
                           capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 0 and 'PASS security:suite (' in r.stdout, r.stdout + r.stderr
        calls = open(os.path.join(d, 'calls.log')).read()
        assert calls.count('npm run -s security:suite') == 1 and 'npm run -s security:check' in calls, calls
        os.remove(os.path.join(d, 'calls.log'))
        r = subprocess.run(cmd + ['docs/x.md'], capture_output=True, text=True, env=env, cwd=d, timeout=60)
        calls = open(os.path.join(d, 'calls.log')).read()
        assert 'security:check' not in calls and 'security:suite' not in calls, calls
        r = subprocess.run(cmd + ['backend/crates/a/src/lib.rs'], capture_output=True, text=True, env=env, cwd=d,
                           timeout=60)
        assert 'npm run -s security:check' in open(os.path.join(d, 'calls.log')).read(), r.stdout
        # the documented K1 command names the directory itself (`verify:task -- tests/security`, with or without
        # a trailing slash): it must run security:check and the suite, not print PASS for the cheap gates alone
        for arg in ['tests/security', 'tests/security/']:
            os.remove(os.path.join(d, 'calls.log'))
            r = subprocess.run(cmd + [arg], capture_output=True, text=True, env=env, cwd=d, timeout=60)
            assert r.returncode == 0 and 'PASS security:suite (' in r.stdout, arg + '\n' + r.stdout + r.stderr
            calls = open(os.path.join(d, 'calls.log')).read()
            assert calls.count('npm run -s security:suite') == 1 and 'npm run -s security:check' in calls, calls


def test_task_mode_runs_the_ops_check_proof():
    # P17.06: K1 for the observability config (metric mirror, alerts, environments) or the runbooks runs gates:test,
    # whose test_ops_check.py checks the real repository; the observability guide alone does not.
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        env = {'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log'),
               'GIT_CEILING_DIRECTORIES': os.path.dirname(d)}
        cmd = ['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', '--']
        for arg in ['infra/observability/alerts.json', 'docs/operations/runbooks.md']:
            if os.path.exists(os.path.join(d, 'calls.log')):
                os.remove(os.path.join(d, 'calls.log'))
            r = subprocess.run(cmd + [arg], capture_output=True, text=True, env=env, cwd=d, timeout=60)
            assert 'npm run -s gates:test' in open(os.path.join(d, 'calls.log')).read(), arg + '\n' + r.stdout
        os.remove(os.path.join(d, 'calls.log'))
        subprocess.run(cmd + ['docs/operations/observability.md'], capture_output=True, text=True, env=env, cwd=d,
                       timeout=60)
        assert 'gates:test' not in open(os.path.join(d, 'calls.log')).read()


def test_task_mode_runs_the_client_tests_once():
    # P17.37: `pnpm test -- <path>` ignored the path and ran the whole client suite, once for every changed file. All client
    # paths go to one vitest run, which selects the test files that import one of them (and a named test file itself).
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        env = {'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log')}
        cmd = ['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', '--',
               'apps/client/src/a.ts', 'apps/client/tests/b.test.tsx', 'README.md', 'apps/client/src/c.ts']
        r = subprocess.run(cmd, capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 0 and 'PASS client tests (3 paths) (' in r.stdout, r.stdout + r.stderr
        calls = [c for c in open(os.path.join(d, 'calls.log')).read().splitlines() if c.startswith('pnpm ')]
        assert calls == ['pnpm --filter client exec vitest related --run --passWithNoTests src/a.ts tests/b.test.tsx src/c.ts'], calls
        r = subprocess.run(cmd, capture_output=True, text=True, env=dict(env, STUB_FAIL='vitest related'), cwd=d, timeout=60)
        assert r.returncode == 1 and 'FAIL client tests (3 paths)' in r.stdout, r.stdout


def test_task_mode_runs_contract_examples_on_both_sides():
    # P25.02: K1 for a contract whose example files both sides run runs both tests, once; another contract runs neither.
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        shutil.copy(os.path.join(HERE, 'affected.py'), os.path.join(d, 'infra', 'scripts', 'affected.py'))
        env = {'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log'),
               'GIT_CEILING_DIRECTORIES': os.path.dirname(d)}
        cmd = ['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', '--']
        r = subprocess.run(cmd + ['contracts', 'backend/crates/domain'], capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 0 and 'PASS cargo test -p domain (' in r.stdout, r.stdout + r.stderr
        assert 'PASS client tests (1 paths) (' in r.stdout, r.stdout
        calls = open(os.path.join(d, 'calls.log')).read()
        assert 'vitest related --run --passWithNoTests tests/folder-filter.test.ts' in calls, calls
        assert calls.count('--no-run') == 1, calls
        r = subprocess.run(cmd + ['contracts/openapi.yaml'], capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 0 and 'cargo test' not in r.stdout and 'client tests' not in r.stdout, r.stdout + r.stderr


def test_task_mode_runs_the_shell_package_tests():
    # P6.08: K1 for a shell path (apps/shell-electron/…) runs that package's own test script, not the client's.
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        os.makedirs(os.path.join(d, 'apps', 'shell-electron'))
        open(os.path.join(d, 'apps', 'shell-electron', 'package.json'), 'w').write('{"scripts": {"test": "x"}}')
        env = {'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log')}
        cmd = ['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', '--']
        r = subprocess.run(cmd + ['apps/shell-electron/tests/ipc.test.cjs'],
                           capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 0 and 'PASS shell test shell-electron (' in r.stdout, r.stdout + r.stderr
        calls = open(os.path.join(d, 'calls.log')).read()
        assert 'pnpm --filter shell-electron run test' in calls and 'pnpm --filter client' not in calls, calls
        r = subprocess.run(cmd + ['apps/shell-capacitor/x.ts'], capture_output=True, text=True, env=env, cwd=d, timeout=60)
        assert r.returncode == 1 and 'FAIL shell test shell-capacitor' in r.stdout, r.stdout


def git_repo(d, bindir):
    """Turn the stub repo into a git repo with one commit; returns a runner for `git` in it."""
    real_git = shutil.which('git')
    os.symlink(real_git, os.path.join(bindir, 'git'))
    shutil.copy(os.path.join(HERE, 'affected.py'), os.path.join(d, 'infra', 'scripts', 'affected.py'))
    env = {'PATH': bindir, 'HOME': d, 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@t', 'GIT_COMMITTER_NAME': 't',
           'GIT_COMMITTER_EMAIL': 't@t'}

    def g(*a):
        return subprocess.run(['git', *a], cwd=d, env=env, check=True, capture_output=True, text=True).stdout.strip()
    open(os.path.join(d, '.gitignore'), 'w').write('bin/\ncalls.log\ntowhom-verify.*/\n')
    g('init', '-q')
    g('add', '-A')
    g('commit', '-qm', 'base')
    return g


def write(d, rel, text='x\n'):
    os.makedirs(os.path.dirname(os.path.join(d, rel)), exist_ok=True)
    open(os.path.join(d, rel), 'w').write(text)


def test_target_pruner_runs_after_every_mode():
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        open(os.path.join(d, 'infra', 'scripts', 'prune_target.py'), 'w').write("print('PRUNE stub')\n")
        r = run(d, bindir)
        assert r.stdout.rstrip().endswith('PRUNE stub') and r.returncode == 0, r.stdout
        r = subprocess.run(['bash', os.path.join(d, 'infra', 'scripts', 'verify.sh'), 'task', 'README.md'],
                           capture_output=True, text=True, cwd=d, timeout=120,
                           env={'PATH': bindir, 'HOME': d, 'TMPDIR': d, 'STUB_LOG': os.path.join(d, 'calls.log')})
        assert 'PRUNE stub' in r.stdout, r.stdout
        # a failing pruner never changes the verdict
        open(os.path.join(d, 'infra', 'scripts', 'prune_target.py'), 'w').write('raise SystemExit(3)\n')
        assert run(d, bindir).returncode == 0


def test_since_runs_only_the_touched_scope():
    # Owner decision 2026-12-06: the phase K2 runs only what changed since the phase base (--since <sha>).
    with tempfile.TemporaryDirectory() as d:
        bindir = make_repo(d)
        g = git_repo(d, bindir)
        base = g('rev-parse', 'HEAD')
        # 1. Markdown only → the always-on cheap gates run; cargo and the client lane are SKIP "untouched".
        write(d, 'docs/note.md')
        g('add', '-A')
        g('commit', '-qm', 'docs')
        r = run(d, bindir, '--since', base)
        assert r.returncode == 0, r.stdout + r.stderr
        assert r.stdout.startswith('SCOPE since '), r.stdout
        for step in ['docs:check', 'invariants:check', 'arch:check', 'security:check']:
            assert f'PASS {step} (' in r.stdout, (step, r.stdout)
        for step in ['cargo test', 'pnpm test', 'pnpm install', 'gates:test', 'vulns:check']:
            assert f'SKIP {step} — untouched since' in r.stdout, (step, r.stdout)
        calls = open(os.path.join(d, 'calls.log')).read()
        assert 'cargo test' not in calls and 'pnpm' not in calls, calls
        # 2. A client source file → install, lint, typecheck, related tests only (vitest --changed), build.
        os.remove(os.path.join(d, 'calls.log'))
        write(d, 'apps/client/src/a.ts')
        r = run(d, bindir, '--since', base)
        assert r.returncode == 0, r.stdout + r.stderr
        calls = open(os.path.join(d, 'calls.log')).read()
        assert f'pnpm --filter client exec vitest run --changed {base} --passWithNoTests' in calls, calls
        assert 'pnpm -r run test' not in calls and 'pnpm -r run build' in calls and 'cargo test' not in calls, calls
        assert 'PASS pnpm test (' in r.stdout and 'SKIP cargo test — untouched since' in r.stdout, r.stdout
        # 3. A path with no known mapping → the full batch (an unknown change never shrinks the gate).
        os.remove(os.path.join(d, 'calls.log'))
        write(d, 'mystery/thing.bin')
        r = run(d, bindir, '--since', base)
        assert r.returncode == 0 and r.stdout.startswith('SCOPE full'), r.stdout
        for step in EXPECTED_STEPS:
            assert f'PASS {step} (' in r.stdout, (step, r.stdout)
        # 4. A bad base sha → full, never a silent pass.
        r = run(d, bindir, '--since', 'deadbeef')
        assert r.stdout.startswith('SCOPE full') and 'PASS cargo test (' in r.stdout, r.stdout
        # 5. Lanes still combine with --since; a failing scoped step still fails the batch.
        os.remove(os.path.join(d, 'mystery', 'thing.bin'))
        r = run(d, bindir, '--since', base, 'client', STUB_FAIL='vitest run --changed')
        assert r.returncode == 1 and 'FAIL pnpm test' in r.stdout and 'PASS docs:check' not in r.stdout, r.stdout


def main():
    test_all_green()
    test_since_runs_only_the_touched_scope()
    test_task_mode_runs_the_bin_crate_tests()
    test_task_mode_runs_every_named_crate_once()
    test_task_mode_runs_the_client_tests_once()
    test_task_mode_runs_contract_examples_on_both_sides()
    test_task_mode_runs_the_shell_package_tests()
    test_task_mode_runs_a_load_or_chaos_suite_target()
    test_task_mode_runs_the_security_suite()
    test_task_mode_runs_the_ops_check_proof()
    test_planted_lint_error_fails_batch()
    test_each_step_can_fail_the_batch()
    test_rust_and_client_lanes_run_in_parallel()
    test_time_budget_overrun_is_reported()
    test_batch_runs_only_the_named_lanes()
    test_missing_tool_is_fail_not_skip()
    print('verify.sh batch testleri geçti')


if __name__ == '__main__':
    main()
