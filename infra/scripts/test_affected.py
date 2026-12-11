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
        'backend/bin/api': 'api', 'backend/crates/decision-engine': 'decision-engine'}
RDEPS = {'storage': {'service'}, 'service': {'api'}, 'mime': {'service'}}


def scope(*files):
    s = affected.classify(list(files), DIRS)
    if s['rust'] and not s['rust_all']:
        s['rust'] = affected.reverse_closure(s['rust'], RDEPS)
    return s


def test_markdown_only_is_cheap_gates():
    s = scope('TODO.md', 'RUNLOG.md', 'docs/adr/0001-x.md')
    assert not s['full'] and s['gates'] == {'docs:check', 'invariants:check', 'arch:check'}, s
    assert not s['rust'] and not s['rust_all'] and not s['client'], s
    assert affected.classify([], DIRS)['gates'] == set(affected.ALWAYS)  # nothing changed: still the cheap gates


def test_crate_change_pulls_in_its_dependents():
    s = scope('backend/crates/storage/src/lib.rs')
    assert s['rust'] == {'storage', 'service', 'api'} and not s['client'], s
    assert scope('backend/bin/api/src/main.rs')['rust'] == {'api'}
    assert scope('models/registry/x.json')['rust'] == {'decision-engine'}


def test_workspace_wide_rust_triggers():
    for f in ['backend/Cargo.lock', 'backend/Cargo.toml', 'backend/migrations/0001.sql', 'contracts/openapi.yaml']:
        assert scope(f)['rust_all'], f
    assert {'lockfiles:check', 'vulns:check'} <= scope('backend/Cargo.lock')['gates']
    c = scope('contracts/openapi.yaml')
    assert 'contracts:check' in c['gates'] and c['client_tests'] == 'all' and c['client_build'], c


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


def test_unknown_or_toolchain_paths_are_full():
    for f in ['mystery/file', 'rust-toolchain.toml', 'package.json', 'infra/scripts/verify.sh', 'backend/README.txt',
              'backend/crates/brand-new/src/lib.rs']:
        assert scope(f)['full'], f
    sh = affected.to_shell(scope('backend/crates/mime/src/a.rs'), 'abc')
    assert "AFF_FULL='0'" in sh and "AFF_RUST='api mime service'" in sh, sh


def main():
    for name, fn in sorted(globals().items()):
        if name.startswith('test_') and callable(fn):
            fn()
    print('affected.py testleri geçti')


if __name__ == '__main__':
    main()
