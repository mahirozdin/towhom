#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""rust_tests.py regression test (P17.26): `python3 test_rust_tests.py` (exit 0 = passed).

Runs the real runner against a stub `cargo` whose test binaries are small scripts, so what matters is proven without
a Rust build: every built test target and the doctests run exactly once with the package directory as cwd, two pool
suites overlap, an EXCLUSIVE suite never overlaps a pool suite, and a failing, crashing, silent or unbuilt suite
fails the run with its output shown.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import rust_tests  # noqa: E402

# A test binary: logs start and end (monotonic ns) with its cwd, optionally sleeps, prints a libtest summary, exits RC.
SUITE = '''#!/usr/bin/env python3
import os, sys, time
t0 = time.monotonic_ns()
time.sleep({sleep})
open({log!r}, 'a').write(f"{name} {{t0}} {{time.monotonic_ns()}} {{os.getcwd()}} {{os.environ.get('CARGO_MANIFEST_DIR')}}\\n")
print({out!r})
sys.exit({rc})
'''
OK = 'test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s'
CARGO = '''#!/usr/bin/env python3
import json, os, sys
d = {root!r}
a = sys.argv[1:]
open(os.path.join(d, 'cargo.log'), 'a').write(' '.join(a) + '\\n')
if a[0] == 'metadata':
    print(open(os.path.join(d, 'metadata.json')).read())
elif '--no-run' in a:
    print(open(os.path.join(d, 'artifacts.json')).read())
    sys.exit(int(open(os.path.join(d, 'build_rc')).read()))
elif '--doc' in a:
    print({ok!r})
    sys.exit(int(open(os.path.join(d, 'doc_rc')).read()))
else:
    sys.exit(9)
'''


def make(d, suites, build_rc=0, doc_rc=0):
    """suites: {name: {sleep, rc, out}}; one package `pkg` with a library."""
    pkg = os.path.join(d, 'backend', 'crates', 'pkg')
    os.makedirs(pkg)
    os.makedirs(os.path.join(d, 'bin'))
    lines = [json.dumps({'reason': 'compiler-artifact', 'executable': None, 'profile': {'test': False},
                         'target': {'name': 'pkg', 'kind': ['lib']}, 'manifest_path': f'{pkg}/Cargo.toml'}),
             # the package's own binary, built for the integration tests: never run as a test
             json.dumps({'reason': 'compiler-artifact', 'executable': '/nonexistent/app', 'profile': {'test': False},
                         'target': {'name': 'app', 'kind': ['bin']}, 'manifest_path': f'{pkg}/Cargo.toml'})]
    for name, o in suites.items():
        exe = os.path.join(d, 'bin', name)
        open(exe, 'w').write(SUITE.format(sleep=o.get('sleep', 0), name=name, log=os.path.join(d, 'runs.log'),
                                          out=o.get('out', OK), rc=o.get('rc', 0)))
        os.chmod(exe, 0o755)
        lines.append(json.dumps({'reason': 'compiler-artifact', 'executable': exe, 'profile': {'test': True},
                                 'target': {'name': name, 'kind': ['test']}, 'manifest_path': f'{pkg}/Cargo.toml'}))
    for f, text in [('artifacts.json', '\n'.join(lines)), ('build_rc', str(build_rc)), ('doc_rc', str(doc_rc)),
                    ('metadata.json', json.dumps({'packages': [
                        {'name': 'pkg', 'manifest_path': f'{pkg}/Cargo.toml',
                         'targets': [{'kind': ['lib'], 'doctest': True}, {'kind': ['test'], 'doctest': False}]},
                        {'name': 'binonly', 'manifest_path': f'{d}/backend/bin/binonly/Cargo.toml',
                         'targets': [{'kind': ['bin'], 'doctest': False}]}]}))]:
        open(os.path.join(d, f), 'w').write(text)
    cargo = os.path.join(d, 'cargo')
    open(cargo, 'w').write(CARGO.format(root=d, ok=OK))
    os.chmod(cargo, 0o755)
    return pkg


def run(d, *args, **env):
    e = dict(os.environ, PATH=d + os.pathsep + os.environ['PATH'], TMPDIR=d)
    e.pop('TOWHOM_TEST_DATABASE_URL', None)  # the caller's shared server would make every case sequential
    e.update(env)
    args = args or ('--locked', '--workspace')
    return subprocess.run([sys.executable, os.path.join(HERE, 'rust_tests.py'), '--manifest-path', 'backend/Cargo.toml', *args],
                          capture_output=True, text=True, env=e, cwd=d, timeout=60)


def runs(d):
    p = os.path.join(d, 'runs.log')
    rows = [ln.split() for ln in open(p).read().splitlines()] if os.path.exists(p) else []
    return {r[0]: (int(r[1]), int(r[2]), r[3], r[4]) for r in rows}, len(rows)


def overlap(a, b):
    return a[0] < b[1] and b[0] < a[1]


def test_every_suite_runs_once_in_parallel_and_exclusive_ones_alone():
    exclusive = sorted(rust_tests.EXCLUSIVE)[0]
    with tempfile.TemporaryDirectory() as d:
        d = os.path.realpath(d)
        pkg = make(d, {'a': {'sleep': 1}, 'b': {'sleep': 1}, 'c': {}, exclusive: {'sleep': 0.3}})
        r = run(d, TOWHOM_TEST_JOBS='3')
        assert r.returncode == 0, r.stdout + r.stderr
        got, n = runs(d)
        assert n == 4 and set(got) == {'a', 'b', 'c', exclusive}, got
        assert all(v[2] == pkg and v[3] == pkg for v in got.values()), got  # as cargo test runs them
        assert overlap(got['a'], got['b']), 'pool suites ran one after the other'
        assert not any(overlap(got[exclusive], got[s]) for s in 'abc'), 'an exclusive suite ran beside another'
        # four binaries + the doctests, two passed tests each; nothing is dropped from the count
        assert '5 suites, 10 tests passed, 5 ignored' in r.stdout, r.stdout
        log = open(os.path.join(d, 'cargo.log')).read()
        assert 'test --manifest-path backend/Cargo.toml --locked --workspace --no-run' in log, log
        assert 'test --manifest-path backend/Cargo.toml --locked --workspace --doc' in log, log


def test_long_waiting_suite_starts_first_and_does_not_hold_back_the_exclusive_ones():
    long, exclusive = sorted(rust_tests.BACKGROUND)[0], sorted(rust_tests.EXCLUSIVE)[0]
    with tempfile.TemporaryDirectory() as d:
        make(d, {'a': {'sleep': 0.2}, 'b': {}, exclusive: {}, long: {'sleep': 2}})
        r = run(d, TOWHOM_TEST_JOBS='1')
        assert r.returncode == 0, r.stdout + r.stderr
        got, _ = runs(d)
        assert overlap(got[long], got['a']) and overlap(got[long], got[exclusive]), got


def test_suites_on_one_shared_server_run_one_at_a_time():
    # PostgreSQL roles belong to the whole server: two migrations that both find `towhom_app` missing both create it and
    # the second fails. With a server of its own per suite (no TOWHOM_TEST_DATABASE_URL) nothing is shared.
    long, exclusive = sorted(rust_tests.BACKGROUND)[0], sorted(rust_tests.EXCLUSIVE)[0]
    with tempfile.TemporaryDirectory() as d:
        make(d, {'a': {'sleep': 0.3}, 'b': {'sleep': 0.3}, 'c': {'sleep': 0.3}, exclusive: {}, long: {'sleep': 0.6}})
        r = run(d, TOWHOM_TEST_JOBS='3', TOWHOM_TEST_DATABASE_URL='postgres://shared.invalid/postgres')
        assert r.returncode == 0, r.stdout + r.stderr
        got, n = runs(d)
        assert n == 5, got
        order = sorted(got.values())
        assert not any(overlap(x, y) for x, y in zip(order, order[1:])), got
        assert '6 suites, 12 tests passed' in r.stdout and '1 at a time' in r.stdout, r.stdout


def test_the_longest_pool_suites_start_first():
    with tempfile.TemporaryDirectory() as d:
        make(d, {'a': {}, 'b': {}, rust_tests.FIRST[1]: {}, rust_tests.FIRST[0]: {}})
        assert run(d, TOWHOM_TEST_JOBS='1').returncode == 0
        got, _ = runs(d)
        assert sorted(got, key=lambda n: got[n][0])[:2] == rust_tests.FIRST[:2], got


def test_a_red_suite_fails_the_run_with_its_output():
    for case in [{'rc': 101, 'out': 'panicked at planted\ntest result: FAILED. 1 passed; 1 failed; 0 ignored'},
                 {'rc': 0, 'out': 'no summary at all'},           # a binary that ran no harness proves nothing
                 {'rc': 139, 'out': OK}]:                         # died after its summary
        with tempfile.TemporaryDirectory() as d:
            make(d, {'good': {}, 'bad': case})
            r = run(d)
            assert r.returncode == 1, (case, r.stdout)
            assert 'FAILED pkg bad' in r.stdout and case['out'].splitlines()[0] in r.stdout, r.stdout
            assert 'good' in runs(d)[0], 'one red suite must not hide the others'


def test_build_doctest_and_empty_runs_fail():
    with tempfile.TemporaryDirectory() as d:
        make(d, {'a': {}}, build_rc=101)
        r = run(d)
        assert r.returncode == 1 and not runs(d)[1], r.stdout
    with tempfile.TemporaryDirectory() as d:
        make(d, {'a': {}}, doc_rc=101)
        r = run(d)
        assert r.returncode == 1 and 'FAILED doctests' in r.stdout, r.stdout
    with tempfile.TemporaryDirectory() as d:
        make(d, {})
        r = run(d)
        assert r.returncode == 1 and 'no test binary' in r.stdout, r.stdout


def test_packages_without_a_library_have_no_doctest_run():
    # `cargo test --doc -p <bin-only package>` is an error, not an empty run
    with tempfile.TemporaryDirectory() as d:
        make(d, {'a': {}})
        only = f'path+file://{d}/backend/bin/binonly'
        r = run(d, '--locked', '-p', only)
        assert r.returncode == 0, r.stdout + r.stderr
        assert '--doc' not in open(os.path.join(d, 'cargo.log')).read()
        r = run(d, '--locked', '-p', only, '-p', f'path+file://{d}/backend/crates/pkg')
        assert r.returncode == 0, r.stdout + r.stderr
        doc = [ln for ln in open(os.path.join(d, 'cargo.log')).read().splitlines() if '--doc' in ln]
        assert len(doc) == 1 and 'crates/pkg' in doc[0] and 'binonly' not in doc[0], doc


def test_each_builds_every_package_by_itself():
    # built together, a package would get the features of the others: one that does not compile alone would pass
    with tempfile.TemporaryDirectory() as d:
        make(d, {'a': {}})
        pkg, only = f'path+file://{d}/backend/crates/pkg', f'path+file://{d}/backend/bin/binonly'
        cmd = ['rust_tests.py', '--each', '--manifest-path', 'backend/Cargo.toml', '-p', pkg, '-p', only, '-p', pkg]
        e = dict(os.environ, PATH=d + os.pathsep + os.environ['PATH'], TMPDIR=d)
        e.pop('TOWHOM_TEST_DATABASE_URL', None)
        r = subprocess.run([sys.executable, os.path.join(HERE, cmd[0]), *cmd[1:]], capture_output=True, text=True, env=e,
                           cwd=d, timeout=60)
        assert r.returncode == 0, r.stdout + r.stderr
        log = open(os.path.join(d, 'cargo.log')).read().splitlines()
        assert [ln.split(' -p ')[1:] for ln in log if '--no-run' in ln] == \
            [[f'{s} --no-run --message-format=json-render-diagnostics'] for s in (pkg, only)], log
        assert sum('--doc' in ln for ln in log) == 1, log  # the package with a library; the other has no doctests
        assert '3 suites, 6 tests passed' in r.stdout, r.stdout


def test_the_named_suites_exist():
    # drift guard: a renamed timing suite would silently move into the parallel pool
    root = os.path.abspath(os.path.join(HERE, '..', '..', 'backend'))
    import glob
    import re
    names = set()
    for manifest in glob.glob(os.path.join(root, '*', '*', 'Cargo.toml')):
        pkg = os.path.dirname(manifest)
        text = open(manifest).read()
        crate = re.search(r'^name = "([^"]+)"', text, re.M).group(1)
        names |= {(crate, os.path.basename(f)[:-3]) for f in glob.glob(os.path.join(pkg, 'tests', '*.rs'))}
        names |= {(crate, n) for n in re.findall(r'\[\[test\]\]\s*name = "([^"]+)"', text)}
    listed = {n for _, n in names}
    missing = (rust_tests.EXCLUSIVE | rust_tests.BACKGROUND | set(rust_tests.FIRST)) - listed
    assert not missing, f'no such test target: {missing}'


if __name__ == '__main__':
    for name, fn in list(globals().items()):
        if name.startswith('test_'):
            fn()
    print('PASS test_rust_tests.py')
