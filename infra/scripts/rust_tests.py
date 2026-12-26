#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Run the backend's tests as `cargo test` does, but several test binaries at a time (P17.26).

  python3 infra/scripts/rust_tests.py --manifest-path backend/Cargo.toml --locked --workspace
  python3 infra/scripts/rust_tests.py --manifest-path backend/Cargo.toml --locked -p <spec> [-p <spec>…]
  python3 infra/scripts/rust_tests.py --each --manifest-path backend/Cargo.toml -p <spec> [-p <spec>…]

`cargo test` runs one binary after the other; most suites wait for their own database or mail server, so 15 of the
Rust lane's 17 minutes were spent on an idle CPU. This runner builds once (`cargo test --no-run`), then runs every
test binary cargo reports, from its package directory as cargo does, plus the doctests:

  BACKGROUND  long suites that mostly wait: started first, beside everything else
  pool        every other suite, TOWHOM_TEST_JOBS at a time (default: a third of the CPUs, 2–8), FIRST ones first
  EXCLUSIVE   suites that assert tight times: one at a time, after the pool has drained

--each builds every package by itself, as one `cargo test -p` per package does: built together, a package would also
get the dependency features the others switch on, and one that does not compile alone would pass. K1 uses it.

With TOWHOM_TEST_DATABASE_URL every database suite uses that one server, and roles belong to the whole server: two
migrations at once would both create `towhom_app` and one would fail. Then every suite runs one at a time, as
`cargo test` does (TOWHOM_TEST_JOBS is ignored); without it each suite starts a server of its own.

It drops nothing: a binary that fails, dies or prints no libtest summary fails the run, and so does a build without
test binaries. Prints the output of red suites last, then the totals and the slowest suites.
"""
import concurrent.futures
import json
import os
import re
import subprocess
import sys
import time

# Tight time budgets (p95 in ms, time per case): another suite's load would be measured with them.
EXCLUSIVE = {'load_api', 'load_inference', 'preprocess', 'fuzz_smoke', 'serving'}
# Provider change → classified: 3.5 minutes of waiting for change notices and the 30 s poll; its budget is 5 s and
# it measures below 1 s.
BACKGROUND = {'load_classified'}
# The longest pool suites, longest first: started late, one of them would run alone at the end.
FIRST = ['migrations', 'stalwart_contract', 'drafts', 'send', 'migrate', 'chaos']
SUMMARY = re.compile(r'^test result: (\w+)\. (\d+) passed; (\d+) failed; (\d+) ignored', re.M)
TAIL_LINES = 60


def default_jobs():
    return max(2, min(8, (os.cpu_count() or 4) // 3))


def build(args):
    """[(package dir, target name, executable)] of every test binary; None when the build failed."""
    p = subprocess.run(['cargo', 'test', *args, '--no-run', '--message-format=json-render-diagnostics'],
                       stdout=subprocess.PIPE, text=True)
    if p.returncode != 0:
        return None
    out = {}
    for line in p.stdout.splitlines():
        if not line.startswith('{'):
            continue
        m = json.loads(line)
        if m.get('reason') == 'compiler-artifact' and m.get('executable') and m['profile']['test']:
            out[m['executable']] = (os.path.dirname(m['manifest_path']), m['target']['name'])
    return [(pkg, name, exe) for exe, (pkg, name) in out.items()]


def doctest_args(args):
    """The arguments of the doctest run, or None when no selected package has doctests (`cargo test --doc` fails for
    a package without a library)."""
    selected = [args[i + 1] for i, a in enumerate(args) if a == '-p']
    if not selected:
        return args
    manifest = args[args.index('--manifest-path') + 1]
    meta = json.loads(subprocess.run(['cargo', 'metadata', '--no-deps', '--format-version', '1', '--manifest-path', manifest],
                                     stdout=subprocess.PIPE, text=True, check=True).stdout)
    with_docs = set()
    for p in meta['packages']:
        if any(t.get('doctest') for t in p['targets']):
            with_docs |= {p['name'], 'path+file://' + os.path.dirname(p['manifest_path'])}
    keep = [s for s in selected if s in with_docs]
    if not keep:
        return None
    rest, skip = [], False
    for a in args:
        if skip:
            skip = False
        elif a == '-p':
            skip = True
        else:
            rest.append(a)
    return rest + [x for s in keep for x in ('-p', s)]


def split_packages(args):
    """One argument list per `-p` of args (--each)."""
    rest, specs, it = [], [], iter(args)
    for a in it:
        if a == '-p':
            specs.append(next(it))
        else:
            rest.append(a)
    return [rest + ['-p', s] for s in dict.fromkeys(specs)]


def run_one(label, cmd, cwd=None, env=None):
    t0 = time.monotonic()
    p = subprocess.run(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, text=True, errors='replace')
    results = SUMMARY.findall(p.stdout)
    ok = p.returncode == 0 and bool(results) and all(r[0] == 'ok' for r in results)
    return {'label': label, 'ok': ok, 'rc': p.returncode, 'out': p.stdout, 'seconds': time.monotonic() - t0,
            'passed': sum(int(r[1]) for r in results), 'ignored': sum(int(r[3]) for r in results)}


def main(args):
    t0 = time.monotonic()
    builds = [args]
    if args[:1] == ['--each']:
        builds = split_packages(args[1:])
    suites = []
    for b in builds:
        built = build(b)
        if built is None:
            print(f"FAILED build (cargo test {' '.join(b)} --no-run)")
            return 1
        suites += built
    if not suites:
        print('FAILED no test binary was built')
        return 1
    print(f'built {len(suites)} test binaries in {time.monotonic() - t0:.0f}s', flush=True)

    def suite(s):
        pkg, name, exe = s
        env = dict(os.environ, CARGO_MANIFEST_DIR=pkg)
        return run_one(f'{os.path.basename(pkg)} {name}', [exe], cwd=pkg, env=env)

    shared_server = bool(os.environ.get('TOWHOM_TEST_DATABASE_URL'))
    side = set() if shared_server else BACKGROUND
    background = [s for s in suites if s[1] in side]
    exclusive = [s for s in suites if s[1] in EXCLUSIVE]
    pool = sorted((s for s in suites if s[1] not in side | EXCLUSIVE),
                  key=lambda s: FIRST.index(s[1]) if s[1] in FIRST else len(FIRST))
    jobs = 1 if shared_server else int(os.environ.get('TOWHOM_TEST_JOBS') or default_jobs())
    results = []
    with concurrent.futures.ThreadPoolExecutor(max(1, len(background))) as back, \
            concurrent.futures.ThreadPoolExecutor(jobs) as front:
        waiting = [back.submit(suite, s) for s in background]
        running = [front.submit(suite, s) for s in pool]
        for docs in map(doctest_args, builds):
            if docs is not None:
                running.append(front.submit(run_one, 'doctests', ['cargo', 'test', *docs, '--doc']))
        results += [f.result() for f in running]
        results += [suite(s) for s in exclusive]
        results += [f.result() for f in waiting]

    slow = sorted(results, key=lambda r: -r['seconds'])[:8]
    print('slowest: ' + ', '.join(f"{r['label']} {r['seconds']:.0f}s" for r in slow))
    red = [r for r in results if not r['ok']]
    for r in red:
        print(f"── {r['label']} (exit {r['rc']}, last {TAIL_LINES} lines) ──")
        print('\n'.join(r['out'].splitlines()[-TAIL_LINES:]))
    for r in red:
        print(f"FAILED {r['label']} (exit {r['rc']}{'' if SUMMARY.search(r['out']) else ', no test summary'})")
    print(f"{len(results)} suites, {sum(r['passed'] for r in results)} tests passed, {sum(r['ignored'] for r in results)} ignored, "
          f"{len(red)} suites failed, {jobs} at a time, {time.monotonic() - t0:.0f}s")
    return 1 if red else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
