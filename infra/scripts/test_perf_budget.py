#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""perf_budget.py regression test (P17.02, E19): `python3 test_perf_budget.py` (exit 0 = passed).

  check    the repository's registry (infra/perf/budget.json) covers every §16.1 target of
           docs/benchmarks/performance-budget.md with the same target and scope; a missing or changed row, a
           missing bench file, a pending metric without an open follow-up, a follow-up that is not an open task or
           manual row, and a client budget that drifted from apps/client/e2e/perf-gate.ts each fail
  release  the release gate passes only on complete, regression-free records of the release commit: a client
           regression verdict, a missing surface, a smaller corpus, a record without a recording-rule field, a
           build of another commit or with local changes, a backend p95 over its budget and a missing backend
           suite each fail; the report names every §16.1 metric with its status and open follow-ups and lists
           the pending ones as unmeasured; `--final` (the E19 verdict, P17.10) fails while any metric is pending
  start-up (P17.12) a start-up or memory metric has the gate's STARTUP_BUDGET (MB per measurement for memory) and
           STARTUP_SURFACES; the release needs startup-<surface>.json of every such surface with the gate's cached
           inbox, every recording field, the release commit, a passing verdict of each metric on each of its surfaces
Expected values come from the rules (docs/benchmarks/performance-budget.md), not the tool's output.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
SCRIPT = os.path.join(HERE, 'perf_budget.py')
sys.path.insert(0, HERE)

import perf_budget as pb  # noqa: E402

DOC = """# Performance budget

## Targets

| Metric | Proposed p95 target | Measurement scope |
|---|---:|---|
| Warm local inbox list | ≤ 50 ms | 100k cached metadata rows, first visible rows |
| Backend metadata API | ≤ 150 ms | same region, excludes provider calls |
| Mobile warm start to cached inbox | ≤ 800 ms | mid-tier Android and supported older iPhone |

These are engineering targets.

## Benchmark recording rules

Every benchmark records:

- CPU;
- OS;
- build;
- power mode;
- corpus;
- cold/warm cache;
- network;
- background work.
"""
TODO = """# TODO

- [ ] **P17.11 — Message list at scale.** x
- [x] **P17.01 — Load.** done
| MV-07 | P17.02 | Mobile scroll/start budgets | iOS, Android | OPEN |
| MV-01 | P1.03 | done row | iOS | DONE |
"""
GATE = """export const BUDGET_MS: Record<Metric, number> = {
  list: 50, openCached: 100,
};
"""
FIELDS = ['cpu', 'os', 'build', 'power', 'corpus', 'cache', 'network', 'background']
REGISTRY = {
    'schema': 'towhom.perf-budget/1',
    'recordingFields': FIELDS,
    'client': {'surfaces': ['chromium', 'electron'], 'rows': 100000, 'gate': 'apps/client/e2e/perf-gate.ts'},
    'metrics': [
        {'id': 'list', 'metric': 'Warm local inbox list', 'target': '≤ 50 ms',
         'scope': '100k cached metadata rows, first visible rows', 'budgetMs': 50, 'status': 'gated',
         'bench': ['apps/client/e2e/perf-support.ts'], 'record': {'client': ['list']}, 'open': []},
        {'id': 'metadata-api', 'metric': 'Backend metadata API', 'target': '≤ 150 ms',
         'scope': 'same region, excludes provider calls', 'budgetMs': 150, 'status': 'gated',
         'bench': ['tests/load/api.rs'], 'record': {'load': 'load_api.metadata'},
         'open': [{'id': 'P17.11', 'what': 'scale'}]},
        {'id': 'mobile-warm-start', 'metric': 'Mobile warm start to cached inbox', 'target': '≤ 800 ms',
         'scope': 'mid-tier Android and supported older iPhone', 'budgetMs': 800, 'status': 'pending',
         'bench': [], 'record': None, 'open': [{'id': 'MV-07', 'what': 'device run'}]},
    ],
}


def put(root, rel_path, text):
    path = os.path.join(root, rel_path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)


def sh(cwd, *args):
    env = {**os.environ, 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@example.invalid',
           'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@example.invalid',
           'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1'}
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True, env=env).stdout


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='perf-budget-test-')
        self.root = os.path.join(self.tmp, 'repo')
        self.registry = json.loads(json.dumps(REGISTRY))
        put(self.root, pb.DOC, DOC)
        put(self.root, 'TODO.md', TODO)
        put(self.root, 'apps/client/e2e/perf-gate.ts', GATE)
        put(self.root, 'apps/client/e2e/perf-support.ts', '// bench\n')
        put(self.root, 'tests/load/api.rs', '// bench\n')
        self.save()

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def save(self):
        put(self.root, pb.REGISTRY, json.dumps(self.registry, ensure_ascii=False, indent=2))

    def run_tool(self, *args):
        return subprocess.run([sys.executable, SCRIPT, '--root', self.root, *args], capture_output=True, text=True)


class Check(Fixture):
    def test_the_repository_registry_covers_every_target(self):
        problems = pb.check(ROOT)
        self.assertEqual(problems, [])
        with open(os.path.join(ROOT, pb.REGISTRY), encoding='utf-8') as f:
            ids = [m['metric'] for m in json.load(f)['metrics']]
        self.assertEqual(len(ids), 15)  # blueprint §16.1 lists fifteen targets

    def test_complete_fixture_passes(self):
        p = self.run_tool('check')
        self.assertEqual(p.returncode, 0, p.stderr)

    def test_missing_or_changed_target_fails(self):
        put(self.root, pb.DOC, DOC.replace('| Backend metadata API | ≤ 150 ms |', '| Backend metadata API | ≤ 120 ms |')
            .replace('These are', '| UI frame time | ≤ 16.7 ms at 60 Hz | scroll |\n\nThese are'))
        problems = '\n'.join(pb.check(self.root))
        self.assertIn('Backend metadata API', problems)
        self.assertIn('120 ms', problems)
        # the frame row sits after a blank line: not part of the table, so it is not a target
        put(self.root, pb.DOC, DOC.replace('| Mobile warm start', '| UI frame time | ≤ 16.7 ms at 60 Hz | scroll |\n'
                                           '| Mobile warm start'))
        self.assertIn('UI frame time: a §16.1 target without a registry entry', pb.check(self.root))

    def test_registry_entry_without_target_fails(self):
        self.registry['metrics'].append({**self.registry['metrics'][0], 'id': 'x', 'metric': 'Invented metric'})
        self.save()
        self.assertIn('Invented metric: in the registry but not a §16.1 target', pb.check(self.root))

    def test_missing_bench_file_fails(self):
        os.remove(os.path.join(self.root, 'tests/load/api.rs'))
        self.assertIn('Backend metadata API: bench tests/load/api.rs does not exist', pb.check(self.root))

    def test_gated_metric_needs_bench_and_record(self):
        self.registry['metrics'][0]['bench'] = []
        self.registry['metrics'][0]['record'] = None
        self.save()
        problems = pb.check(self.root)
        self.assertIn('Warm local inbox list: status gated needs a bench file', problems)
        self.assertIn('Warm local inbox list: status gated needs a record source', problems)

    def test_pending_metric_needs_open_follow_up(self):
        self.registry['metrics'][2]['open'] = []
        self.save()
        self.assertIn('Mobile warm start to cached inbox: status pending needs an open follow-up',
                      pb.check(self.root))

    def test_follow_up_must_be_an_open_task_or_manual_row(self):
        self.registry['metrics'][1]['open'] = [{'id': 'P17.01', 'what': 'done task'}, {'id': 'P99.99', 'what': 'x'}]
        self.registry['metrics'][2]['open'] = [{'id': 'MV-01', 'what': 'done row'}]
        self.save()
        problems = pb.check(self.root)
        self.assertIn('Backend metadata API: follow-up P17.01 is not an open task or manual row in TODO.md', problems)
        self.assertIn('Backend metadata API: follow-up P99.99 is not an open task or manual row in TODO.md', problems)
        self.assertIn('Mobile warm start to cached inbox: follow-up MV-01 is not an open task or manual row in TODO.md',
                      problems)

    def test_unknown_status_fails(self):
        self.registry['metrics'][2]['status'] = 'measured'
        self.save()
        self.assertIn('Mobile warm start to cached inbox: unknown status measured', pb.check(self.root))

    def test_client_budget_drift_fails(self):
        put(self.root, 'apps/client/e2e/perf-gate.ts', GATE.replace('list: 50', 'list: 80'))
        self.assertIn('Warm local inbox list: perf-gate.ts budget for list is 80 ms, registry 50 ms',
                      pb.check(self.root))

    def test_one_record_source_belongs_to_one_metric(self):
        # P17 review r2: a load suite or client metric claimed by two §16.1 metrics would count one measurement twice
        self.registry['metrics'][2].update(status='gated', bench=['tests/load/api.rs'],
                                           record={'load': 'load_api.metadata', 'client': ['list']})
        self.save()
        problems = pb.check(self.root)
        self.assertIn('Mobile warm start to cached inbox: load suite load_api.metadata is already the record of '
                      'Backend metadata API', problems)
        self.assertIn('Mobile warm start to cached inbox: client metric list is already the record of '
                      'Warm local inbox list', problems)

    def test_recording_fields_follow_the_doc(self):
        self.registry['recordingFields'] = FIELDS[:-1]
        self.save()
        self.assertIn('recordingFields: 7 fields, the recording rules list 8', pb.check(self.root))


def client_record(surface, build, *, ok=True, rows=100000, drop=None):
    env = {'cpu': 'x × 4', 'os': 'linux 7', 'runtime': surface, 'build': build, 'power': 'mains',
           'corpus': 'c', 'cache': 'warm', 'network': 'none', 'background': 'load 1'}
    if drop:
        env.pop(drop)
    verdict = {'metric': 'list', 'median': 18.0, 'p95': 20.0, 'budget': 50, 'overBudget': False,
               'baselineMedian': 18.4, 'loadFactor': 1, 'regressionLimit': 41.8, 'ok': ok,
               'reason': 'ok' if ok else 'regression: median 50 ms over baseline 18.4 ms × load 1 × 2 + 5 ms'}
    return {'surface': surface, 'rows': rows, 'env': env, 'metrics': {'list': {'n': 20, 'median': 18.0, 'p95': 20.0}},
            'verdicts': [verdict]}


def load_record(build, *, suite='load_api.metadata', metric='metadata-api'):
    return {'suite': suite, 'metric': metric,
            'setup': {'cpus': 4, 'os': 'linux', 'profile': 'release', 'build': build},
            'budget_p95_ms': 150.0,
            'endpoints': [{'endpoint': 'me', 'p95_ms': 4.7}, {'endpoint': 'page', 'p95_ms': 17.4}]}


class ClientResultsLayout(unittest.TestCase):
    """P17 review r1: the release gate reads one --client-results tree holding both the client benches' perf-*.json
    and the start-up benches' startup-*.json. Playwright clears a run's outputDir when it starts, so the two configs
    must default to disjoint directories under that tree; otherwise the later run deletes the earlier records."""

    RESULTS = 'test-results'

    def output_dir(self, config):
        import re
        with open(os.path.join(ROOT, 'apps', 'client', config), encoding='utf-8') as f:
            m = re.search(r"outputDir:\s*process\.env\.SMOKE_OUTPUT_DIR\s*\?\?\s*'([^']+)'", f.read())
        self.assertIsNotNone(m, f'{config}: no default outputDir')
        return os.path.normpath(m.group(1))

    def test_perf_and_startup_runs_never_clear_each_other(self):
        perf = self.output_dir('playwright.perf.config.ts')
        startup = self.output_dir('playwright.startup.config.ts')
        for d in (perf, startup):
            self.assertTrue(d.startswith(self.RESULTS + os.sep), f'{d} is not under {self.RESULTS}/ (--client-results)')
        inside = lambda a, b: a == b or a.startswith(b + os.sep)  # noqa: E731
        self.assertFalse(inside(perf, startup) or inside(startup, perf),
                         f'perf outputDir {perf} and start-up outputDir {startup} overlap: one run clears the other')


class Release(Fixture):
    def setUp(self):
        super().setUp()
        sh(self.root, 'git', 'init', '-q', '-b', 'main')
        sh(self.root, 'git', 'add', '-A')
        sh(self.root, 'git', 'commit', '-q', '-m', 'chore: fixture')
        self.head = sh(self.root, 'git', 'rev-parse', 'HEAD').strip()
        self.results = os.path.join(self.tmp, 'results')
        self.log = os.path.join(self.tmp, 'load.log')
        self.out = os.path.join(self.tmp, 'perf-report.json')
        self.write_client('chromium')
        self.write_client('electron')
        self.write_load(self.load_ok())

    def write_client(self, surface, **kw):
        build = kw.pop('build', f'{self.head[:7]} (Vite production build)')
        # Playwright writes each record into its own per-test output directory
        put(self.results, f'perf-{surface}-run/perf-{surface}.json', json.dumps(client_record(surface, build, **kw)))

    def load_ok(self, head=None):
        return load_record(f'{(head or self.head)[:7]} (cargo test, release)')

    def write_load(self, *records):
        put(self.tmp, 'load.log', 'running 1 test\n' + ''.join(f'LOAD_RECORD {json.dumps(r)}\n' for r in records)
            + 'test result: ok\n')

    def release(self, *extra):
        return self.run_tool('release', '--client-results', self.results, '--load-log', self.log, '--out', self.out,
                             *extra)

    def report(self):
        with open(self.out, encoding='utf-8') as f:
            return json.load(f)

    def test_complete_records_pass_and_name_every_metric(self):
        p = self.release()
        self.assertEqual(p.returncode, 0, p.stderr)
        r = self.report()
        self.assertEqual((r['kind'], r['verdict'], r['commit']), ('towhom-perf-report/1', 'pass', self.head))
        self.assertEqual([m['metric'] for m in r['metrics']],
                         ['Warm local inbox list', 'Backend metadata API', 'Mobile warm start to cached inbox'])
        pending = r['metrics'][2]
        self.assertEqual((pending['status'], [o['id'] for o in pending['open']]), ('pending', ['MV-07']))
        listed = r['metrics'][0]['records']
        self.assertEqual(sorted(x['surface'] for x in listed), ['chromium', 'electron'])
        self.assertEqual(listed[0]['setup']['power'], 'mains')

    def test_client_regression_blocks_release(self):
        self.write_client('electron', ok=False)
        p = self.release()
        self.assertEqual(p.returncode, 1)
        self.assertIn('electron list: regression', p.stderr)
        self.assertEqual(self.report()['verdict'], 'fail')

    def test_missing_surface_fails(self):
        shutil.rmtree(os.path.join(self.results, 'perf-electron-run'))
        p = self.release()
        self.assertEqual(p.returncode, 1)
        self.assertIn('client surface electron: no perf-electron.json', p.stderr)

    def test_smaller_corpus_fails(self):
        self.write_client('chromium', rows=5000)
        self.assertIn('chromium: corpus of 5000 rows, the gate needs 100000', self.release().stderr)

    def test_record_without_recording_field_fails(self):
        self.write_client('chromium', drop='power')
        self.assertIn('chromium: recorded setup lacks power', self.release().stderr)

    def test_record_of_another_build_fails(self):
        self.write_client('chromium', build='0123abc (Vite production build)')
        self.assertIn('chromium: measured build 0123abc', self.release().stderr)
        self.write_client('chromium', build=f'{self.head[:7]} + local changes (Vite production build)')
        self.assertIn('chromium: measured build has local changes', self.release().stderr)

    def test_backend_over_budget_fails(self):
        over = self.load_ok()
        over['endpoints'][1]['p95_ms'] = 172.3
        self.write_load(over)
        p = self.release()
        self.assertEqual(p.returncode, 1)
        self.assertIn('load_api.metadata page: p95 172.3 ms over the 150 ms budget', p.stderr)

    def test_missing_backend_suite_fails(self):
        self.write_load({**self.load_ok(), 'suite': 'load_api.live'})
        self.assertIn('backend suite load_api.metadata: no LOAD_RECORD', self.release().stderr)

    def test_report_lists_pending_metrics_as_unmeasured(self):
        # a beta release may ship with pending metrics, but the report must never read as "all measured"
        p = self.release()
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(self.report()['unmeasured'], ['Mobile warm start to cached inbox'])
        self.assertIn('1 unmeasured', p.stdout)

    def test_final_gate_fails_while_a_metric_is_pending(self):
        # E19 needs every §16.1 metric measured with recorded setup: pending is not a pass
        p = self.release('--final')
        self.assertEqual(p.returncode, 1)
        self.assertIn('Mobile warm start to cached inbox: unmeasured (pending: MV-07)', p.stderr)
        self.assertEqual(self.report()['verdict'], 'fail')

    def test_backend_record_of_another_build_fails(self):
        # P17 review r1: a passing load.log of an older commit is no evidence for the release commit
        self.write_load(load_record('0123abc (cargo test, release)'))
        p = self.release()
        self.assertEqual(p.returncode, 1)
        self.assertIn('load_api.metadata: measured build 0123abc', p.stderr)
        self.write_load(load_record(f'{self.head[:7]} + local changes (cargo test, release)'))
        self.assertIn('load_api.metadata: measured build has local changes', self.release().stderr)
        old = self.load_ok()
        del old['setup']['build']
        self.write_load(old)
        self.assertIn('load_api.metadata: measured build ?', self.release().stderr)

    def test_final_gate_fails_on_an_asserted_metric_without_a_release_record(self):
        # P17 review r1: "asserted" means a K2 test checks it, but the release run carries no result of it, so the
        # E19 verdict cannot rest on it; only a gated metric with a record of the release commit counts
        self.registry['metrics'][2].update(status='asserted', bench=['tests/load/api.rs'])
        self.save()
        sh(self.root, 'git', 'commit', '-q', '-am', 'chore: asserted')
        head = sh(self.root, 'git', 'rev-parse', 'HEAD').strip()
        for s in ('chromium', 'electron'):
            self.write_client(s, build=f'{head[:7]} (Vite production build)')
        self.write_load(self.load_ok(head))
        p = self.release('--final')
        self.assertEqual(p.returncode, 1)
        self.assertIn('Mobile warm start to cached inbox: asserted only, no release record of this commit',
                      p.stderr)
        self.assertEqual(self.report()['verdict'], 'fail')
        # a beta release may still ship it: only the E19 verdict needs the record
        self.assertEqual(self.release().returncode, 0)

    def test_final_gate_passes_when_every_metric_is_measured(self):
        # P17 review r2: each metric is gated by a record of its own (the earlier version pointed mobile warm start
        # at the backend metadata record, which is exactly the unrelated evidence the gate must refuse)
        self.registry['metrics'][2].update(status='gated', bench=['tests/load/api.rs'],
                                           record={'load': 'mobile.warm_start'})
        self.save()
        sh(self.root, 'git', 'commit', '-q', '-am', 'chore: measured')
        head = sh(self.root, 'git', 'rev-parse', 'HEAD').strip()
        for s in ('chromium', 'electron'):
            self.write_client(s, build=f'{head[:7]} (Vite production build)')
        self.write_load(self.load_ok(head),
                        load_record(f'{head[:7]} (cargo test, release)', suite='mobile.warm_start',
                                    metric='mobile-warm-start'))
        p = self.release('--final')
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual((self.report()['verdict'], self.report()['unmeasured']), ('pass', []))

    def test_final_gate_refuses_a_record_of_another_metric(self):
        # P17 review r2: mobile warm start pointed at the backend metadata record: no mobile measurement exists, so
        # neither the release nor the E19 verdict may pass on it
        self.registry['metrics'][2].update(status='gated', bench=['tests/load/api.rs'],
                                           record={'load': 'load_api.metadata'})
        self.save()
        sh(self.root, 'git', 'commit', '-q', '-am', 'chore: borrowed record')
        head = sh(self.root, 'git', 'rev-parse', 'HEAD').strip()
        for s in ('chromium', 'electron'):
            self.write_client(s, build=f'{head[:7]} (Vite production build)')
        self.write_load(self.load_ok(head))
        p = self.release('--final')
        self.assertEqual(p.returncode, 1, p.stdout)
        self.assertIn('Mobile warm start to cached inbox: load_api.metadata measures metadata-api, '
                      'not mobile-warm-start', p.stderr)
        self.assertEqual(self.report()['verdict'], 'fail')
        self.assertEqual(self.release().returncode, 1)

    def test_backend_record_without_its_metric_fails(self):
        # a LOAD_RECORD that does not name the §16.1 metric it measures is no evidence for any metric
        rec = self.load_ok()
        del rec['metric']
        self.write_load(rec)
        p = self.release()
        self.assertEqual(p.returncode, 1)
        self.assertIn('Backend metadata API: load_api.metadata measures no metric, not metadata-api', p.stderr)

    def test_dirty_tree_fails(self):
        put(self.root, 'TODO.md', TODO + 'x\n')
        self.assertIn('uncommitted changes', self.release().stderr)


# ── P17.12: start-up and desktop memory records ──────────────────────────────────────────────────────────────────

STARTUP_DOC = DOC.replace('| Mobile warm start to cached inbox |', '| Web/desktop warm start to cached inbox | ≤ 1 s | '
                          'service worker / packaged app |\n| Desktop idle / active memory | ≤ 300 MB / ≤ 500 MB | '
                          'Electron process tree, realistic thread + composer |\n| Mobile warm start to cached inbox |')
STARTUP_GATE = GATE + """
export const STARTUP_BUDGET: Record<StartupMetric, number> = {
  coldLoad: 2500, warmStart: 1000, memoryIdle: 300, memoryActive: 500,
};
export const STARTUP_SURFACES: Record<StartupMetric, readonly string[]> = {
  coldLoad: ['chromium'],
  warmStart: ['chromium', 'electron'],
  memoryIdle: ['electron'],
  memoryActive: ['electron'],
};
"""
STARTUP_METRICS = [
    {'id': 'web-desktop-warm-start', 'metric': 'Web/desktop warm start to cached inbox', 'target': '≤ 1 s',
     'scope': 'service worker / packaged app', 'budgetMs': 1000, 'status': 'gated',
     'bench': ['apps/client/e2e/startup-support.ts'], 'record': {'startup': ['warmStart']}, 'open': []},
    {'id': 'desktop-memory', 'metric': 'Desktop idle / active memory', 'target': '≤ 300 MB / ≤ 500 MB',
     'scope': 'Electron process tree, realistic thread + composer', 'budgetMs': None,
     'budgets': {'memoryIdle': 300, 'memoryActive': 500}, 'unit': 'MB', 'status': 'gated',
     'bench': ['apps/client/e2e/startup-support.ts'], 'record': {'startup': ['memoryIdle', 'memoryActive']}, 'open': []},
]


def startup_record(surface, build, *, messages=10000, verdicts=None, drop=None):
    env = {'cpu': 'x × 4', 'os': 'linux 7', 'runtime': surface, 'build': build, 'power': 'mains',
           'corpus': 'c', 'cache': 'warm', 'network': 'broadband', 'background': 'load 1'}
    if drop:
        env.pop(drop)
    if verdicts is None:
        verdicts = [('warmStart', 'ms', 420.0, True)] + ([('memoryIdle', 'MB', 240.0, True), ('memoryActive', 'MB', 330.0, True)]
                                                         if surface == 'electron' else [])
    return {'surface': surface, 'messages': messages, 'env': env,
            'verdicts': [{'metric': m, 'unit': u, 'median': med, 'p95': med + 5, 'ok': ok,
                          'reason': 'ok' if ok else f'memory regression: median {med} {u} over baseline'}
                         for m, u, med, ok in verdicts]}


class StartupFixture(Fixture):
    def setUp(self):
        super().setUp()
        put(self.root, pb.DOC, STARTUP_DOC)
        put(self.root, 'apps/client/e2e/perf-gate.ts', STARTUP_GATE)
        put(self.root, 'apps/client/e2e/startup-support.ts', '// bench\n')
        self.registry['startup'] = {'surfaces': {'warmStart': ['chromium', 'electron'], 'memoryIdle': ['electron'],
                                                 'memoryActive': ['electron']}, 'messages': 10000}
        self.registry['metrics'][2:2] = json.loads(json.dumps(STARTUP_METRICS))
        self.save()


class StartupCheck(StartupFixture):
    def test_complete_startup_fixture_passes(self):
        self.assertEqual(pb.check(self.root), [])

    def test_memory_budget_drift_fails(self):
        # the MB budgets are per measurement (`budgets`), the gate's STARTUP_BUDGET must say the same
        put(self.root, 'apps/client/e2e/perf-gate.ts', STARTUP_GATE.replace('memoryIdle: 300', 'memoryIdle: 350'))
        self.assertIn('Desktop idle / active memory: perf-gate.ts STARTUP_BUDGET for memoryIdle is 350, registry 300',
                      pb.check(self.root))
        put(self.root, 'apps/client/e2e/perf-gate.ts', STARTUP_GATE.replace('warmStart: 1000', 'warmStart: 1500'))
        self.assertIn('Web/desktop warm start to cached inbox: perf-gate.ts STARTUP_BUDGET for warmStart is 1500, '
                      'registry 1000', pb.check(self.root))

    def test_surfaces_must_match_the_gate(self):
        put(self.root, 'apps/client/e2e/perf-gate.ts',
            STARTUP_GATE.replace("warmStart: ['chromium', 'electron']", "warmStart: ['chromium']"))
        self.assertIn("Web/desktop warm start to cached inbox: start-up metric warmStart is measured on ['chromium'] "
                      "in perf-gate.ts, the registry says ['chromium', 'electron']", pb.check(self.root))
        del self.registry['startup']['surfaces']['memoryActive']
        self.save()
        self.assertIn('Desktop idle / active memory: start-up metric memoryActive has no surfaces in the registry '
                      'startup.surfaces', pb.check(self.root))

    def test_unknown_startup_metric_and_shared_record_fail(self):
        self.registry['metrics'][3]['record'] = {'startup': ['memoryIdle', 'memoryPeak']}
        self.registry['metrics'][2]['record'] = {'startup': ['warmStart', 'memoryIdle']}
        self.save()
        problems = pb.check(self.root)
        self.assertIn('Desktop idle / active memory: start-up metric memoryPeak is not in apps/client/e2e/perf-gate.ts '
                      'STARTUP_BUDGET', problems)
        self.assertIn('Desktop idle / active memory: start-up metric memoryIdle is already the record of '
                      'Web/desktop warm start to cached inbox', problems)


class StartupRelease(StartupFixture):
    def setUp(self):
        super().setUp()
        sh(self.root, 'git', 'init', '-q', '-b', 'main')
        sh(self.root, 'git', 'add', '-A')
        sh(self.root, 'git', 'commit', '-q', '-m', 'chore: fixture')
        self.head = sh(self.root, 'git', 'rev-parse', 'HEAD').strip()
        self.results = os.path.join(self.tmp, 'results')
        self.out = os.path.join(self.tmp, 'perf-report.json')
        for s in ('chromium', 'electron'):
            put(self.results, f'perf-{s}-run/perf-{s}.json',
                json.dumps(client_record(s, f'{self.head[:7]} (Vite production build)')))
            self.write_startup(s)
        put(self.tmp, 'load.log', 'LOAD_RECORD ' + json.dumps(load_record(f'{self.head[:7]} (cargo test, release)')) + '\n')

    def write_startup(self, surface, **kw):
        build = kw.pop('build', f'{self.head[:7]} (Vite production build)')
        put(self.results, f'startup-{surface}-run/startup-{surface}.json', json.dumps(startup_record(surface, build, **kw)))

    def release(self):
        return self.run_tool('release', '--client-results', self.results, '--load-log', os.path.join(self.tmp, 'load.log'),
                             '--out', self.out)

    def report(self):
        with open(self.out, encoding='utf-8') as f:
            return json.load(f)

    def test_complete_startup_records_pass(self):
        p = self.release()
        self.assertEqual(p.returncode, 0, p.stderr)
        by = {m['metric']: m for m in self.report()['metrics']}
        warm = by['Web/desktop warm start to cached inbox']['records']
        self.assertEqual(sorted(r['surface'] for r in warm), ['chromium', 'electron'])
        memory = by['Desktop idle / active memory']['records']
        self.assertEqual([(r['surface'], r['metric'], r['unit'], r['median']) for r in memory],
                         [('electron', 'memoryIdle', 'MB', 240.0), ('electron', 'memoryActive', 'MB', 330.0)])
        self.assertEqual(self.report()['unmeasured'], ['Mobile warm start to cached inbox'])

    def test_missing_startup_surface_fails(self):
        shutil.rmtree(os.path.join(self.results, 'startup-electron-run'))
        p = self.release()
        self.assertEqual(p.returncode, 1)
        self.assertIn('start-up surface electron: no startup-electron.json', p.stderr)

    def test_memory_regression_blocks_release(self):
        self.write_startup('electron', verdicts=[('warmStart', 'ms', 420.0, True), ('memoryIdle', 'MB', 240.0, True),
                                                 ('memoryActive', 'MB', 700.0, False)])
        p = self.release()
        self.assertEqual(p.returncode, 1)
        self.assertIn('electron memoryActive: memory regression: median 700.0 MB over baseline', p.stderr)

    def test_missing_verdict_of_a_metric_on_its_surface_fails(self):
        self.write_startup('electron', verdicts=[('warmStart', 'ms', 420.0, True), ('memoryIdle', 'MB', 240.0, True)])
        self.assertIn('electron memoryActive: no verdict in startup-electron.json', self.release().stderr)

    def test_smaller_cache_missing_field_or_other_build_fails(self):
        self.write_startup('chromium', messages=500)
        self.assertIn('chromium start-up: cached inbox of 500 messages, the gate needs 10000', self.release().stderr)
        self.write_startup('chromium', drop='network')
        self.assertIn('chromium start-up: recorded setup lacks network', self.release().stderr)
        self.write_startup('chromium', build='0123abc (Vite production build)')
        self.assertIn('chromium start-up: measured build 0123abc', self.release().stderr)


if __name__ == '__main__':
    unittest.main(verbosity=1)
