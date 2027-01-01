#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Changed-files → K2 scope for `verify.sh batch --since <sha>` (owner decision 2026-12-06: the phase gate runs
only what a change touches; the full suite runs in the nightly layer).

  python3 infra/scripts/affected.py --since <sha>      # shell assignments for verify.sh (eval)
  python3 infra/scripts/affected.py --since <sha> --json
                                                      # and smoke.sh --since (AFF_SMOKE, P17.26)
  python3 infra/scripts/affected.py --suite tests/load/api.rs   # "<package dir>\t<test name>" (verify.sh task)
  python3 infra/scripts/affected.py --readers contracts         # the tests that run its example files (verify.sh task)

Changed files = `git diff --name-only <sha>...HEAD` + uncommitted + untracked. Every path must map to a known
area; a path that does not (or a git error, or a root-level toolchain file) makes the scope FULL, so an unknown
change never shrinks the gate. Contract: docs/development/verification.md ("Scoped K2").
"""
import json
import os
import re
import subprocess
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))

# Gates that are cheap and global: they always run, whatever changed.
ALWAYS = ['docs:check', 'invariants:check', 'arch:check', 'security:check']
GATE_ORDER = ['docs:check', 'blueprint:check', 'invariants:check', 'arch:check', 'ci:guard', 'gates:test', 'contracts:check',
              'i18n:check', 'lockfiles:check', 'vulns:check', 'license-audit test', 'security:check']
LOCKFILES = {'pnpm-lock.yaml', 'backend/Cargo.lock'}
MANIFESTS = re.compile(r'(^|/)(package\.json|pnpm-workspace\.yaml|Cargo\.toml)$')
# Inputs of `perf_budget.py check` (P17.02): its proof test_perf_budget.py checks the real repository.
PERF_BUDGET_INPUTS = {'infra/perf/budget.json', 'docs/benchmarks/performance-budget.md', 'apps/client/e2e/perf-gate.ts'}
# Inputs of `ops_check.py check` (P17.06): its proof test_ops_check.py checks the real repository; the metric mirror
# is also compared with the Rust catalogue by the domain crate's tests (tests/observability.rs).
OPS_INPUTS = {'infra/observability/metrics.json', 'infra/observability/alerts.json',
              'infra/observability/environments.json', 'docs/operations/runbooks.md'}
FULL_FILES = {'rust-toolchain.toml', '.node-version', 'infra/scripts/verify.sh', 'infra/scripts/affected.py',
              'infra/scripts/toolchain.py', 'package.json'}
CLIENT_TEST_FILE = re.compile(r'(\.test\.[cm]?[jt]sx?$|^apps/client/tests/|^apps/client/e2e/)')
# P17.01: the load and chaos suites (P17.04: and the restore-with-purge drill) are `[[test]]` targets of these
# backend packages (their Cargo.toml declares the path); test_affected.py proves the table matches every declaration.
# P17.13: the provider change → classified bench is the worker's `load_classified`.
SUITE_DIRS = {'tests/load/': ('backend/bin/api', 'backend/crates/decision-engine', 'backend/bin/worker'),
              'tests/chaos/': ('backend/bin/api',), 'tests/drill/': ('backend/bin/api',)}
# P25.02: example files that the server and the client both run. K1 of such a contract runs both tests, so that a changed
# example cannot pass on one side only.
CONTRACT_READERS = {'contracts/folder-schema/': ('apps/client/tests/folder-filter.test.ts',
                                                 'backend/crates/domain/tests/folder_definition.rs')}

# P17.26: the scenarios of verify:smoke (infra/smoke/run.sh), in its order: `app` = the default Playwright run and the
# backend-down proof, `corpus` = reader corpus gate, `surfaces` = UX e2e, `bench` = performance and start-up benches,
# `selfhost` = fresh self-host e2e with its image builds.
SMOKE_ORDER = ['app', 'corpus', 'surfaces', 'bench', 'selfhost']
# First match wins; a path no line matches runs every scenario.
SMOKE_RULES = [(re.compile(p), set(s.split())) for p, s in [
    (r'\.md$|^docs/|^\.github/|^\.claude/|^spikes/|^(\.gitignore|\.gitattributes|\.env\.example|\.env\.live\.example|LICENSE|NOTICE)$', ''),
    (r'^infra/scripts/(smoke\.sh|webkit_host\.sh)$', 'app corpus surfaces bench selfhost'),
    (r'^infra/(scripts|observability|perf|deployment|dev|release)/|^infra/supply-chain\.json$|^infra/smoke/mobile\.sh$', ''),
    (r'^infra/compose/(live|trial)/', ''),  # P23.01, P23.04: the live test kit and the trial, started by a person only
    (r'^infra/(compose|images)/|^models/|^tools/model-fetch/|^\.dockerignore$', 'selfhost'),
    (r'^tools/|^tests/(load|chaos|drill|security|injection-suite)/', ''),
    (r'^backend/(crates|bin)/[^/]+/(tests|fuzz|benches)/', ''),
    (r'^backend/', 'app selfhost'),
    (r'^apps/shell-capacitor/|^apps/client/tests/|^apps/client/src/.*\.test\.[cm]?[jt]sx?$', ''),
    (r'^apps/client/(e2e/.*-android\.spec\.ts|e2e/android-support\.ts|playwright\.mobile\.config\.ts)$', ''),
    (r'^apps/client/(e2e/live(\.spec|-support|-reporter|-local|-run)\.ts|playwright\.live\.config\.ts)$', ''),
    (r'^apps/client/(e2e/selfhost\.spec\.ts|playwright\.selfhost\.config\.ts)$', 'selfhost'),
    (r'^apps/client/(e2e/html-corpus(-electron)?\.spec\.ts|e2e/corpus-support\.ts|playwright\.corpus\.config\.ts)$', 'corpus'),
    (r'^apps/client/(e2e/(perf|startup)(-electron)?\.spec\.ts|e2e/(perf|startup)-(support\.ts|baseline\.json)|e2e/bench-turn\.ts'
     r'|e2e/harness/(perf|startup)\.(tsx|html)|playwright\.(perf|startup)\.config\.ts)$', 'bench'),
    (r'^apps/client/playwright\.surfaces\.config\.ts$', 'surfaces'),
    (r'^apps/client/playwright\.config\.ts$', 'app'),
]]


def smoke_scope(path):
    return next((s for rule, s in SMOKE_RULES if rule.search(path)), set(SMOKE_ORDER))


def new_scope():
    return {'full': False, 'reason': '', 'files': 0, 'gates': set(ALWAYS), 'rust': set(), 'rust_all': False,
            'client': False, 'client_tests': 'none', 'client_build': False, 'license': False, 'shells': set(),
            'tools': set(), 'smoke': set()}


def full(scope, reason):
    if not scope['full']:
        scope['full'], scope['reason'] = True, reason
    return scope


def classify(files, crate_dirs):
    """files: repo-relative paths. crate_dirs: {'backend/crates/mime': 'mime', …} (dir → cargo package)."""
    s = new_scope()
    s['files'] = len(files)
    for f in files:
        s['smoke'] |= smoke_scope(f)
        if f in FULL_FILES:
            full(s, f)
            continue
        if f in PERF_BUDGET_INPUTS:
            s['gates'].add('gates:test')  # perf_budget.py check reads it (P17.02); the path's own owner follows
        if f in OPS_INPUTS:
            s['gates'].add('gates:test')  # ops_check.py check reads it (P17.06); the path's own owner follows
            if f == 'infra/observability/metrics.json' and 'backend/crates/domain' in crate_dirs:
                s['rust'].add(crate_dirs['backend/crates/domain'])
        if f.endswith('.md'):
            s['gates'].add('blueprint:check' if f.startswith('docs/blueprint/') else 'docs:check')
            continue
        if f.startswith('docs/'):
            s['gates'].add('blueprint:check' if f.startswith('docs/blueprint/') else 'docs:check')
            continue
        if f.startswith('.github/'):
            s['gates'].add('ci:guard')
            continue
        if f.startswith('.claude/') or f in {'.gitignore', '.gitattributes', '.dockerignore', '.env.example', '.env.live.example', 'LICENSE', 'NOTICE'}:
            continue  # invariants:check (always on) covers license/SPDX; the rest is agent/editor config
        if f in LOCKFILES or MANIFESTS.search(f):
            s['gates'].update({'lockfiles:check', 'vulns:check'})
            s['license'] = True
            if f.startswith('backend/'):
                s['rust_all'] = True
            else:
                s['client'], s['client_tests'], s['client_build'] = True, 'all', True
            continue
        if f.startswith('infra/scripts/'):
            s['gates'].add('gates:test')
            base = os.path.basename(f)
            if base.startswith('openapi_gen') or base.startswith('test_openapi_gen'):
                s['gates'].add('contracts:check')
            if base.startswith('i18n_check') or base.startswith('test_i18n_check'):
                s['gates'].add('i18n:check')
            if base.startswith('supply_chain') or base.startswith('test_supply_chain'):
                s['gates'].update({'lockfiles:check', 'vulns:check'})
                s['client'], s['client_build'] = True, True  # bundle:check needs a build
            if base.startswith('ci_guard'):
                s['gates'].add('ci:guard')
            if base.startswith('blueprint_check'):
                s['gates'].add('blueprint:check')
            continue
        if f.startswith('infra/'):
            continue  # smoke, compose and runner files: verify:smoke and gates:test own them
        if f.startswith('contracts/'):
            # the contract feeds both generated clients and the server-side generated code
            s['gates'].add('contracts:check')
            s['rust_all'] = True
            s['client'], s['client_tests'], s['client_build'] = True, 'all', True
            continue
        if f.startswith('backend/migrations/'):
            s['rust_all'] = True
            continue
        m = re.match(r'^(backend/(?:crates|bin)/[^/]+)/', f)
        if m:
            pkg = crate_dirs.get(m.group(1))
            if pkg is None:
                full(s, f'unknown crate dir {m.group(1)}')
            else:
                s['rust'].add(pkg)
                if '/src/generated' in f:
                    s['gates'].add('contracts:check')
            continue
        if f.startswith('backend/'):
            full(s, f)
            continue
        if f.startswith('models/'):
            pkg = crate_dirs.get('backend/crates/decision-engine')
            if pkg:
                s['rust'].add(pkg)
            else:
                s['rust_all'] = True
            continue
        if f.startswith('apps/client/'):
            s['client'] = True
            if f.startswith('apps/client/src/i18n/locales/'):
                s['gates'].add('i18n:check')
            if f.startswith('apps/client/src/generated/'):
                s['gates'].add('contracts:check')
            if s['client_tests'] != 'all':
                s['client_tests'] = 'related'
            if not CLIENT_TEST_FILE.search(f):
                s['client_build'] = True
            continue
        m = re.match(r'^apps/(shell-[^/]+)/', f)
        if m:
            s['client'] = True  # install; the shell's own tests run, not the client's
            s['shells'].add(m.group(1))
            continue
        if f.startswith('tools/license-audit/'):
            s['gates'].add('license-audit test')
            s['license'] = True
            s['client'] = True
            continue
        m = re.match(r'^(tools/[^/]+)/', f)
        if m:
            s['tools'].add(m.group(1))
            continue
        if f.startswith('spikes/'):
            continue  # spikes are outside K2 (their own test scripts, run by their tasks)
        if f.startswith('tests/security/'):
            s['gates'].add('gates:test')  # the suite's proofs (P17.05); security:check is always on; its evidence
            continue                      # is the owning crates' tests, re-run when those crates change
        if f.startswith('tests/injection-suite/'):
            pkg = crate_dirs.get('backend/crates/ai-gateway')  # red-team cases of ai-gateway's injection_suite (P13.08)
            if pkg:
                s['rust'].add(pkg)
            else:
                s['rust_all'] = True
            continue
        suite = next((d for d in SUITE_DIRS if f.startswith(d)), None)
        if suite:
            for d in SUITE_DIRS[suite]:
                pkg = crate_dirs.get(d)
                if pkg:
                    s['rust'].add(pkg)
                else:
                    s['rust_all'] = True
            continue
        if f.startswith('tests/html-corpus/'):
            s['client'], s['client_tests'] = True, 'all'  # shared reader corpus: client reader tests + mime crate
            pkg = crate_dirs.get('backend/crates/mime')
            if pkg:
                s['rust'].add(pkg)
            else:
                s['rust_all'] = True
            continue
        full(s, f)
    return s


def reverse_closure(changed, rdeps):
    out, todo = set(changed), list(changed)
    while todo:
        for d in rdeps.get(todo.pop(), ()):
            if d not in out:
                out.add(d)
                todo.append(d)
    return out


def cargo_graph(root):
    """(dir → package, package → {dependents}, package → -p spec) from cargo metadata; ({}, {}, {}) when there
    is no backend, (None, None, None) when cargo metadata fails."""
    manifest = os.path.join(root, 'backend', 'Cargo.toml')
    if not os.path.exists(manifest):
        return {}, {}, {}
    try:
        meta = json.loads(subprocess.run(['cargo', 'metadata', '--no-deps', '--format-version', '1', '--manifest-path', manifest],
                                         capture_output=True, text=True, check=True, cwd=root).stdout)
    except (OSError, subprocess.CalledProcessError, ValueError):
        return None, None, None
    return graph_from_metadata(meta, root)


def graph_from_metadata(meta, root):
    """A workspace member is selected by its path spec (path+file://<dir>), not its name: a member may share its
    name with a registry dependency (crates/mime vs mime@0.3.18) and a bare `-p mime` is then ambiguous."""
    dirs, by_path, rdeps, pkgs = {}, {}, {}, {}
    for p in meta.get('packages', []):
        pdir = os.path.dirname(p['manifest_path'])
        dirs[os.path.relpath(pdir, root)] = p['name']
        by_path[pdir] = p['name']
        pkgs[p['name']] = 'path+file://' + pdir
    for p in meta.get('packages', []):
        for dep in p.get('dependencies', []):
            name = by_path.get(dep.get('path') or '')
            if name:
                rdeps.setdefault(name, set()).add(p['name'])
    return dirs, rdeps, pkgs


def suite_tests(root, path):
    """[(package dir, test name)] of the backend `[[test]]` targets for a `tests/load` or `tests/chaos` file: the one
    that declares `path`, or for an undeclared file (shared support code, included by suites of both directories)
    every target declared under tests/load and tests/chaos."""
    import glob
    import tomllib
    declared = []
    for manifest in sorted(glob.glob(os.path.join(root, 'backend', '*', '*', 'Cargo.toml'))):
        pdir = os.path.dirname(manifest)
        try:
            tests = tomllib.load(open(manifest, 'rb')).get('test', [])
        except (OSError, tomllib.TOMLDecodeError):
            continue
        for t in tests:
            if 'path' in t and 'name' in t:
                rel = os.path.relpath(os.path.normpath(os.path.join(pdir, t['path'])), root)
                declared.append((rel, os.path.relpath(pdir, root), t['name']))
    exact = [(d, n) for rel, d, n in declared if rel == path]
    if exact:
        return exact
    return [(d, n) for rel, d, n in declared if rel.startswith(tuple(SUITE_DIRS))]


def contract_readers(paths):
    """The test files that run the example files of a contract path; a directory stands for what is in it."""
    named = [p.rstrip('/') + '/' for p in paths]
    return sorted({t for d, tests in CONTRACT_READERS.items() for p in named if p.startswith(d) or d.startswith(p) for t in tests})


def changed_files(root, since):
    def git(*a):
        return subprocess.run(['git', *a], capture_output=True, text=True, check=True, cwd=root).stdout.split('\n')
    files = git('diff', '--name-only', f'{since}...HEAD') + git('diff', '--name-only', 'HEAD') + \
        git('ls-files', '--others', '--exclude-standard')
    return sorted({f for f in files if f and not f.startswith('.faz/')})


def compute(root, since):
    try:
        files = changed_files(root, since)
    except (OSError, subprocess.CalledProcessError):
        s = full(new_scope(), f'git diff against {since} failed')
        return s
    dirs, rdeps, pkgs = cargo_graph(root)
    if dirs is None:
        s = classify(files, {})
        return full(s, 'cargo metadata failed') if any(f.startswith('backend/') for f in files) else s
    s = classify(files, dirs)
    s['rust_pkgs'] = pkgs
    if s['rust'] and not s['rust_all']:
        s['rust'] = reverse_closure(s['rust'], rdeps)
    return s


def to_shell(s, since):
    gates = [g for g in GATE_ORDER if g in s['gates']]
    rust = 'all' if (s['full'] or s['rust_all']) else (' '.join(sorted(s['rust'])) or 'none')
    pkgs = s.get('rust_pkgs') or {}
    rust_pkgs = rust if rust in ('all', 'none') else ' '.join(pkgs.get(n, n) for n in sorted(s['rust']))
    vals = {
        'AFF_FULL': '1' if s['full'] else '0', 'AFF_REASON': s['reason'], 'AFF_SINCE': since, 'AFF_FILES': str(s['files']),
        'AFF_GATES': ' '.join(gates), 'AFF_RUST': rust, 'AFF_RUST_PKGS': rust_pkgs, 'AFF_CLIENT': '1' if s['client'] else '0',
        'AFF_CLIENT_TESTS': s['client_tests'], 'AFF_CLIENT_BUILD': '1' if s['client_build'] else '0',
        'AFF_LICENSE': '1' if s['license'] else '0', 'AFF_SHELLS': ' '.join(sorted(s['shells'])),
        'AFF_TOOLS': ' '.join(sorted(s['tools'])),
        'AFF_SMOKE': ' '.join(n for n in SMOKE_ORDER if s['full'] or n in s['smoke']),
    }
    return '\n'.join(f"{k}='{v.replace(chr(39), '')}'" for k, v in vals.items())


def main(argv):
    if len(argv) == 3 and argv[1] == '--suite':  # verify.sh task: the [[test]] targets of a load/chaos file
        found = suite_tests(ROOT, argv[2])
        for d, n in found:
            print(f'{d}\t{n}')
        return 0 if found else 1
    if len(argv) >= 3 and argv[1] == '--readers':
        print('\n'.join(contract_readers(argv[2:])))
        return 0
    if len(argv) < 3 or argv[1] != '--since':
        print('usage: affected.py --since <sha> [--json]', file=sys.stderr)
        return 2
    since = argv[2]
    s = compute(ROOT, since)
    if '--json' in argv:
        print(json.dumps({k: sorted(v) if isinstance(v, set) else v for k, v in s.items()}, indent=1))
    else:
        print(to_shell(s, since))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
