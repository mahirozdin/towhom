#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""affected.py scope mapping test: `python3 test_affected.py` (exit 0 = passed).

The expected scopes come from the rule "run only what a change touches, never less": every changed path maps to
the gates/crates/client steps that own it, dependents of a changed crate are included, and any path without a
known owner makes the scope full.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import affected  # noqa: E402

DIRS = {'backend/crates/mime': 'mime', 'backend/crates/storage': 'storage', 'backend/crates/service': 'service',
        'backend/bin/api': 'api', 'backend/crates/decision-engine': 'decision-engine',
        'backend/crates/ai-gateway': 'ai-gateway', 'backend/crates/domain': 'domain'}
RDEPS = {'storage': {'service'}, 'service': {'api'}, 'mime': {'service'}, 'ai-gateway': {'service'}}


def scope(*files):
    s = affected.classify(list(files), DIRS)
    if s['rust'] and not s['rust_all']:
        s['rust'] = affected.reverse_closure(s['rust'], RDEPS)
    return s


def test_markdown_only_is_cheap_gates():
    s = scope('TODO.md', 'RUNLOG.md', 'docs/adr/0001-x.md')
    assert not s['full'] and s['gates'] == {'docs:check', 'invariants:check', 'arch:check', 'security:check'}, s
    assert not s['rust'] and not s['rust_all'] and not s['client'], s
    assert affected.classify([], DIRS)['gates'] == set(affected.ALWAYS)  # nothing changed: still the cheap gates


def test_crate_change_pulls_in_its_dependents():
    s = scope('backend/crates/storage/src/lib.rs')
    assert s['rust'] == {'storage', 'service', 'api'} and not s['client'], s
    assert scope('backend/bin/api/src/main.rs')['rust'] == {'api'}
    assert scope('models/registry/x.json')['rust'] == {'decision-engine'}


def test_injection_suite_runs_the_ai_gateway_and_its_dependents():
    # P13.08: the red-team cases are read by ai-gateway's injection_suite test; a case change re-runs it.
    s = scope('tests/injection-suite/cases.json')
    assert not s['full'] and s['rust'] == {'ai-gateway', 'service', 'api'} and not s['client'], s


def test_load_and_chaos_suites_run_their_owner_packages():
    # P17.01: tests/load and tests/chaos are [[test]] targets of api and decision-engine; a change re-runs them.
    s = scope('tests/load/api.rs')
    assert not s['full'] and s['rust'] == {'api', 'decision-engine'} and not s['client'], s
    s = scope('tests/chaos/api.rs')
    assert not s['full'] and s['rust'] == {'api'}, s
    # P17.04: the restore-with-purge drill is a [[test]] of api.
    s = scope('tests/drill/restore_purge.rs')
    assert not s['full'] and s['rust'] == {'api'}, s


def test_security_suite_runs_its_proofs_and_check():
    # P17.05: tests/security holds the suite's registry, runner and proofs (Python): a change runs the proofs in
    # gates:test; security:check (SAST, secret history, registry) is always on; its evidence is the owning crates'.
    s = scope('tests/security/registry.json', 'tests/security/security.py')
    assert not s['full'] and {'gates:test', 'security:check'} <= s['gates'] and not s['rust'] and not s['client'], s
    assert 'security:check' in scope('README.md')['gates']


def test_suite_table_matches_the_real_cargo_declarations():
    # P17.01 drift guard: every [[test]] a backend Cargo.toml declares under tests/load or tests/chaos belongs to a
    # package SUITE_DIRS lists for that directory, and each suite file resolves to its declared target.
    root = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
    found = 0
    for suite, owners in affected.SUITE_DIRS.items():
        for f in sorted(os.listdir(os.path.join(root, suite))):
            if not f.endswith('.rs'):
                continue
            targets = affected.suite_tests(root, suite + f)
            assert targets, f'{suite}{f}: no [[test]] target runs it'
            for d, name in targets:
                found += 1
                assert any(d in o for o in affected.SUITE_DIRS.values()), (f, d)
            exact = [t for t in targets if t[1] == suite.split('/')[1] + '_' + f[:-3]]
            for d, _ in exact:
                assert d in owners, f'{suite}{f} is declared by {d}, which SUITE_DIRS does not list for {suite}'
    assert found, 'no load/chaos suite declared'
    assert ('backend/bin/api', 'drill_restore_purge') in affected.suite_tests(root, 'tests/drill/restore_purge.rs')
    assert affected.suite_tests(root, 'tests/load/unknown.rs'), 'support files run every suite'


def test_workspace_wide_rust_triggers():
    for f in ['backend/Cargo.lock', 'backend/Cargo.toml', 'backend/migrations/0001.sql', 'contracts/openapi.yaml']:
        assert scope(f)['rust_all'], f
    assert {'lockfiles:check', 'vulns:check'} <= scope('backend/Cargo.lock')['gates']
    c = scope('contracts/openapi.yaml')
    assert 'contracts:check' in c['gates'] and c['client_tests'] == 'all' and c['client_build'], c


def test_contract_examples_are_run_on_both_sides():
    both = ['apps/client/tests/folder-filter.test.ts', 'backend/crates/domain/tests/folder_definition.rs']
    for named in ['contracts', 'contracts/', 'contracts/folder-schema', 'contracts/folder-schema/examples/matches.v1.json']:
        assert affected.contract_readers([named]) == both, named
    for other in ['contracts/openapi.yaml', 'contracts/mcp', 'contracts/folder-schema-x/a.json']:
        assert affected.contract_readers([other]) == [], other
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    for d, tests in affected.CONTRACT_READERS.items():
        assert os.path.isdir(os.path.join(root, d)), d
        for t in tests:
            assert d.split('/')[1] in open(os.path.join(root, t)).read(), f'{t} does not read {d}'


def test_client_paths():
    s = scope('apps/client/src/reader/x.tsx')
    assert s['client'] and s['client_tests'] == 'related' and s['client_build'] and not s['rust'], s
    t = scope('apps/client/src/reader/x.test.tsx')
    assert t['client_tests'] == 'related' and not t['client_build'], t  # a test-only change needs no bundle build
    assert 'i18n:check' in scope('apps/client/src/i18n/locales/tr.json')['gates']
    p = scope('apps/client/package.json')
    assert p['client_tests'] == 'all' and p['license'] and 'lockfiles:check' in p['gates'], p
    assert scope('pnpm-lock.yaml')['client_tests'] == 'all'
    sh = scope('apps/shell-electron/main.cjs')
    assert sh['shells'] == {'shell-electron'} and sh['client_tests'] == 'none', sh


def test_gate_scripts_and_ci():
    assert 'gates:test' in scope('infra/scripts/next_task.py')['gates']
    assert {'gates:test', 'contracts:check'} <= scope('infra/scripts/openapi_gen.py')['gates']
    assert 'ci:guard' in scope('.github/workflows/ci.yml')['gates']
    assert scope('tools/model-fetch/fetch.py')['tools'] == {'tools/model-fetch'}
    assert 'license-audit test' in scope('tools/license-audit/license_audit.py')['gates']


def test_perf_budget_inputs_run_the_gate_tests():
    # P17.02: perf_budget.py check reads the registry, the §16.1 target table and the client gate's budgets; a
    # change to any of them must run its proof (test_perf_budget.py checks the real repository) in gates:test
    for f in ['infra/perf/budget.json', 'docs/benchmarks/performance-budget.md', 'apps/client/e2e/perf-gate.ts']:
        assert 'gates:test' in scope(f)['gates'], f
    assert 'gates:test' not in scope('docs/benchmarks/client-perf.md')['gates']


def test_ops_inputs_run_the_gate_tests():
    # P17.06: ops_check.py check reads the metric mirror, alert rules, environments and runbooks; a change to any
    # of them must run its proof (test_ops_check.py checks the real repository) in gates:test. The metric mirror
    # is also checked against the Rust catalogue by the domain crate's tests.
    for f in ['infra/observability/metrics.json', 'infra/observability/alerts.json',
              'infra/observability/environments.json', 'docs/operations/runbooks.md']:
        assert 'gates:test' in scope(f)['gates'], f
    assert 'domain' in scope('infra/observability/metrics.json')['rust']
    assert 'gates:test' not in scope('docs/operations/observability.md')['gates']


ALL_SMOKE = {'app', 'corpus', 'surfaces', 'bench', 'selfhost'}


def test_smoke_runs_only_the_touched_surfaces():
    # P17.26: verify:smoke -- --since <sha> runs the scenarios whose inputs changed; the product code of the client
    # reaches all of them, the backend's only the app start and the self-host stack.
    def smoke(*files):
        s = scope(*files)
        return ALL_SMOKE if s['full'] else s['smoke']

    for f in ['TODO.md', 'docs/adr/x.svg', '.github/workflows/ci.yml', 'spikes/g01/a.ts', 'infra/scripts/next_task.py',
              'infra/observability/alerts.json', 'infra/deployment/backup_drill.sh', 'tests/drill/restore_purge.rs',
              'tests/security/security.py', 'tests/load/api.rs', 'tests/injection-suite/cases.json',
              'backend/crates/storage/tests/vault.rs', 'apps/client/tests/composer.test.tsx',
              'apps/client/src/reader/x.test.tsx', 'apps/shell-capacitor/src/a.ts', 'tools/license-audit/a.py',
              'apps/client/e2e/journeys-android.spec.ts', 'infra/smoke/mobile.sh',
              # P23.01: the live test kit is started by a person only
              'infra/compose/trial/trial.sh', 'infra/compose/trial/idp.mjs',  # P23.04: so is the trial
              'infra/compose/live/live.sh', 'infra/compose/live/compose.live.yaml', '.env.live.example',
              'apps/client/e2e/live.spec.ts', 'apps/client/e2e/live-support.ts', 'apps/client/e2e/live-reporter.ts',
              'apps/client/e2e/live-local.ts', 'apps/client/e2e/live-run.ts', 'infra/compose/live/compose.local.yaml',
              'apps/client/playwright.live.config.ts']:
        assert not scope(f)['full'] and smoke(f) == set(), (f, smoke(f))
    for f in ['backend/crates/storage/src/lib.rs', 'backend/bin/api/src/main.rs', 'backend/migrations/0001.sql',
              'backend/Cargo.lock']:
        assert smoke(f) == {'app', 'selfhost'}, (f, smoke(f))
    for f in ['infra/compose/compose.yaml', 'infra/images/proxy.Dockerfile', 'models/image/Dockerfile', '.dockerignore',
              'tools/model-fetch/model_fetch.py', 'apps/client/e2e/selfhost.spec.ts', 'apps/client/playwright.selfhost.config.ts']:
        assert smoke(f) == {'selfhost'}, (f, smoke(f))
    for f in ['apps/client/e2e/perf-electron.spec.ts', 'apps/client/e2e/startup-support.ts', 'apps/client/e2e/perf-baseline.json',
              'apps/client/e2e/harness/startup.tsx', 'apps/client/playwright.perf.config.ts', 'apps/client/e2e/bench-turn.ts']:
        assert smoke(f) == {'bench'}, (f, smoke(f))
    assert smoke('apps/client/e2e/corpus-support.ts') == {'corpus'}
    assert smoke('apps/client/playwright.surfaces.config.ts') == {'surfaces'}
    # shipped code, shared test support, the contract, the smoke itself and anything unknown: every scenario
    for f in ['apps/client/src/reader/x.tsx', 'apps/client/index.html', 'apps/client/vite.config.ts', 'apps/client/package.json',
              'apps/client/e2e/electron-support.ts', 'apps/client/e2e/perf-gate.ts', 'apps/client/e2e/inbox.spec.ts',
              'apps/shell-electron/src/shell.cjs', 'contracts/openapi.yaml', 'pnpm-lock.yaml', 'tests/html-corpus/corpus.ts',
              'infra/smoke/run.sh', 'infra/scripts/smoke.sh', 'infra/scripts/webkit_host.sh', 'infra/new-thing/x',
              'infra/scripts/affected.py', 'mystery/file']:
        assert smoke(f) == ALL_SMOKE, (f, smoke(f))
    assert smoke('TODO.md', 'models/image/Dockerfile', 'apps/client/e2e/perf.spec.ts') == {'selfhost', 'bench'}
    assert "AFF_SMOKE='app selfhost'" in affected.to_shell(scope('backend/crates/mime/src/a.rs'), 'abc')
    assert "AFF_SMOKE='app corpus surfaces bench selfhost'" in affected.to_shell(scope('mystery/file'), 'abc')


def test_unknown_or_toolchain_paths_are_full():
    for f in ['mystery/file', 'rust-toolchain.toml', 'package.json', 'infra/scripts/verify.sh', 'backend/README.txt',
              'backend/crates/brand-new/src/lib.rs']:
        assert scope(f)['full'], f
    sh = affected.to_shell(scope('backend/crates/mime/src/a.rs'), 'abc')
    assert "AFF_FULL='0'" in sh and "AFF_RUST='api mime service'" in sh, sh


def test_cargo_package_selection_is_unambiguous():
    # P7 review r2: the workspace crate `mime` shares its name with the registry crate mime@0.3.18, so a bare
    # `cargo test -p mime` fails with "specification `mime` is ambiguous". cargo selects a workspace member by
    # its path spec (path+file://<dir>), which no dependency can share.
    root = '/w'
    meta = {'packages': [
        {'name': 'mime', 'manifest_path': '/w/backend/crates/mime/Cargo.toml', 'dependencies': []},
        {'name': 'service', 'manifest_path': '/w/backend/crates/service/Cargo.toml',
         'dependencies': [{'name': 'mime', 'path': '/w/backend/crates/mime'},
                          {'name': 'serde', 'source': 'registry+https://github.com/rust-lang/crates.io-index'}]},
    ]}
    dirs, rdeps, pkgs = affected.graph_from_metadata(meta, root)
    assert dirs == {'backend/crates/mime': 'mime', 'backend/crates/service': 'service'}, dirs
    assert rdeps == {'mime': {'service'}}, rdeps
    assert pkgs == {'mime': 'path+file:///w/backend/crates/mime',
                    'service': 'path+file:///w/backend/crates/service'}, pkgs
    s = affected.classify(['backend/crates/mime/src/css.rs'], dirs)
    s['rust'] = affected.reverse_closure(s['rust'], rdeps)
    s['rust_pkgs'] = pkgs
    sh = affected.to_shell(s, 'abc')
    assert "AFF_RUST='mime service'" in sh, sh  # names stay for the SCOPE line
    assert "AFF_RUST_PKGS='path+file:///w/backend/crates/mime path+file:///w/backend/crates/service'" in sh, sh
    # whole-workspace and untouched scopes keep their keywords
    assert "AFF_RUST_PKGS='all'" in affected.to_shell(scope('backend/Cargo.lock'), 'abc')
    assert "AFF_RUST_PKGS='none'" in affected.to_shell(scope('docs/a.md'), 'abc')


def main():
    for name, fn in sorted(globals().items()):
        if name.startswith('test_') and callable(fn):
            fn()
    print('affected.py testleri geçti')


if __name__ == '__main__':
    main()
