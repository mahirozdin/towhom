# SPDX-License-Identifier: AGPL-3.0-only
"""Acceptance tests for tools/license-audit (P3.05, gate G-10 dependency audit).

Expected verdicts come from the dependency policy (ADR-0014, blueprint §15.1), not from the tool's output:
MIT/Apache-2.0/BSD/ISC/Zlib/MPL-2.0 pass, GPL/AGPL/LGPL/SSPL fail, anything unreviewed fails. The
deliberate-GPL proofs build real npm and Cargo projects whose dependency declares GPL-3.0-only.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE.parent
REPO = TOOL.parent.parent
sys.path.insert(0, str(TOOL))

import license_audit as la  # noqa: E402

POLICY = la.load_policy(TOOL / 'policy.json')
SCRIPT = TOOL / 'license_audit.py'
CARGO_HOME_BIN = Path.home() / '.cargo' / 'bin'


def tmpdir() -> Path:
    return Path(tempfile.mkdtemp(prefix='towhom-license-audit-'))


def run_cli(*args: str, cwd: Path | None = None) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(SCRIPT), *args], cwd=cwd, capture_output=True, text=True,
                          timeout=300)


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')


def cargo() -> str:
    found = shutil.which('cargo') or (str(CARGO_HOME_BIN / 'cargo') if (CARGO_HOME_BIN / 'cargo').exists() else None)
    if not found:
        raise AssertionError('cargo is required for the Cargo proofs (docs/development/setup.md)')
    return found


class ClassifyTest(unittest.TestCase):
    def check(self, cases: dict[str, str]) -> None:
        for expr, want in cases.items():
            with self.subTest(expr=expr):
                self.assertEqual(la.classify(expr, POLICY), want)

    def test_named_families_pass(self):
        self.check({
            'MIT': 'allowed', 'Apache-2.0': 'allowed', 'BSD-2-Clause': 'allowed', 'BSD-3-Clause': 'allowed',
            'ISC': 'allowed', 'Zlib': 'allowed', 'MPL-2.0': 'allowed',
            'MIT OR Apache-2.0': 'allowed', '(MPL-2.0 OR Apache-2.0)': 'allowed', 'Apache-2.0 AND ISC': 'allowed',
            'Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT': 'allowed',
            'Apache-2.0 WITH LLVM-exception': 'allowed',
        })

    def test_legacy_slash_syntax_means_or(self):
        self.check({'MIT/Apache-2.0': 'allowed', 'Apache-2.0 / MIT': 'allowed', 'Unlicense/MIT': 'allowed'})

    def test_gpl_family_and_sspl_fail(self):
        self.check({
            'GPL-3.0-only': 'denied', 'GPL-2.0': 'denied', 'GPL-2.0+': 'denied', 'GPL-3.0-or-later': 'denied',
            'AGPL-3.0-only': 'denied', 'AGPL-3.0': 'denied', 'LGPL-2.1-or-later': 'denied', 'SSPL-1.0': 'denied',
            'gpl-3.0-only': 'denied',
            'MIT AND GPL-2.0-only': 'denied',
            'GPL-2.0-only WITH Classpath-exception-2.0': 'denied',
        })

    def test_or_picks_the_best_alternative(self):
        self.check({
            'Apache-2.0 OR GPL-2.0-only': 'allowed',
            'MIT OR Apache-2.0 OR LGPL-2.1-or-later': 'allowed',
            'GPL-3.0-only OR Totally-Custom': 'unlisted',
        })

    def test_other_permissive_licenses_are_accepted_but_reported(self):
        self.check({
            'Unicode-3.0': 'permissive', '(MIT OR Apache-2.0) AND Unicode-3.0': 'permissive',
            'BlueOak-1.0.0': 'permissive', '0BSD': 'permissive', 'CDLA-Permissive-2.0': 'permissive',
            'CC0-1.0 OR MIT-0 OR Apache-2.0': 'allowed',
        })

    def test_unknown_missing_and_malformed_fail(self):
        self.check({
            '': 'unlisted', 'UNLICENSED': 'unlisted', 'SEE LICENSE IN LICENSE.txt': 'unlisted',
            'Totally-Custom': 'unlisted', '(MIT': 'unlisted', 'MIT Apache-2.0': 'unlisted', 'MIT OR': 'unlisted',
            'EPL-2.0': 'unlisted', 'CC-BY-NC-4.0': 'unlisted', 'Lizenz-Ü': 'unlisted',
        })
        self.assertEqual(la.classify(None, POLICY), 'unlisted')

    def test_failing_tiers(self):
        self.assertFalse(la.is_failure('allowed'))
        self.assertFalse(la.is_failure('permissive'))
        self.assertTrue(la.is_failure('unlisted'))
        self.assertTrue(la.is_failure('denied'))


class NpmLockTest(unittest.TestCase):
    def setUp(self):
        self.d = tmpdir()
        self.addCleanup(shutil.rmtree, self.d, True)

    def test_v3_lockfile_reads_every_package_skips_own_root_workspaces_and_link_stubs(self):
        lock = {
            'name': 'app', 'lockfileVersion': 3, 'packages': {
                '': {'name': 'app', 'license': 'AGPL-3.0-only', 'workspaces': ['packages/*']},
                'packages/ui': {'name': '@towhom/ui', 'version': '0.0.0', 'license': 'AGPL-3.0-only'},
                'node_modules/@towhom/ui': {'resolved': 'packages/ui', 'link': True},
                'node_modules/left-pad': {'version': '1.3.0', 'license': 'WTFPL'},
                'node_modules/@scope/pkg': {'version': '2.0.0', 'license': 'MIT', 'dev': True},
                'node_modules/a/node_modules/b': {'version': '0.1.0', 'license': 'GPL-3.0-only'},
                'vendor/local': {'name': 'local-dep', 'version': '1.0.0', 'license': 'ISC'},
                'node_modules/no-license': {'version': '9.9.9'},
            }}
        write(self.d / 'package-lock.json', json.dumps(lock))
        pkgs = {(p.name, p.version): p for p in la.read_npm_lock(self.d / 'package-lock.json')}
        self.assertEqual(set(pkgs), {('left-pad', '1.3.0'), ('@scope/pkg', '2.0.0'), ('b', '0.1.0'),
                                     ('local-dep', '1.0.0'), ('no-license', '9.9.9')})
        self.assertTrue(pkgs[('@scope/pkg', '2.0.0')].dev)
        self.assertEqual(pkgs[('b', '0.1.0')].license, 'GPL-3.0-only')
        self.assertIsNone(pkgs[('no-license', '9.9.9')].license)
        self.assertEqual(pkgs[('b', '0.1.0')].ecosystem, 'npm')

    def test_missing_license_falls_back_to_installed_package_json_incl_legacy_shapes(self):
        lock = {'lockfileVersion': 1, 'dependencies': {
            'old-a': {'version': '1.0.0'},
            'old-b': {'version': '2.0.0', 'dependencies': {'old-c': {'version': '3.0.0'}}},
        }}
        write(self.d / 'package-lock.json', json.dumps(lock))
        write(self.d / 'node_modules/old-a/package.json', json.dumps({'license': {'type': 'MIT'}}))
        write(self.d / 'node_modules/old-b/package.json',
              json.dumps({'licenses': [{'type': 'MIT'}, {'type': 'Apache-2.0'}]}))
        pkgs = {p.name: p for p in la.read_npm_lock(self.d / 'package-lock.json')}
        self.assertEqual(pkgs['old-a'].license, 'MIT')
        self.assertEqual(pkgs['old-b'].license, '(MIT OR Apache-2.0)')
        self.assertIsNone(pkgs['old-c'].license)  # nothing installed: unknown, never guessed

    def test_corrupt_lockfile_is_an_input_error(self):
        write(self.d / 'package-lock.json', '{"lockfileVersion": 3, "packages": ')
        with self.assertRaises(la.InputError):
            la.read_npm_lock(self.d / 'package-lock.json')


PNPM_LOCK = """lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .: {}

  apps/client:
    dependencies:
      react:
        specifier: 19.3.1
        version: 19.3.1
    devDependencies:
      '@scope/tool':
        specifier: 2.0.0
        version: 2.0.0(react@19.3.1)

packages:

  '@scope/tool@2.0.0':
    resolution: {integrity: sha512-x}
    peerDependencies:
      react: '*'

  react@19.3.1:
    resolution: {integrity: sha512-y}
    engines: {node: '>=0.10.0'}

  gpl-dep@1.0.0:
    resolution: {integrity: sha512-z}

  fsevents@2.3.3:
    resolution: {integrity: sha512-w}
    os: [darwin]

  local-thing@file:vendor/local-thing:
    resolution: {directory: vendor/local-thing, type: directory}

snapshots:

  '@scope/tool@2.0.0(react@19.3.1)':
    dependencies:
      react: 19.3.1

  react@19.3.1: {}
"""


class PnpmLockTest(unittest.TestCase):
    """pnpm-lock.yaml v9 (P4.10): packages from the `packages:` section, licenses from the installed
    package.json in node_modules/.pnpm, else the registry (a package for another OS is never installed here)."""

    def setUp(self):
        self.d = tmpdir()
        self.addCleanup(shutil.rmtree, self.d, True)
        write(self.d / 'pnpm-lock.yaml', PNPM_LOCK)
        for dirname, name, version, lic in [
                ('@scope+tool@2.0.0_react@19.3.1', '@scope/tool', '2.0.0', 'MIT'),
                ('react@19.3.1', 'react', '19.3.1', 'MIT'),
                ('gpl-dep@1.0.0', 'gpl-dep', '1.0.0', 'GPL-3.0-only')]:
            write(self.d / 'node_modules/.pnpm' / dirname / 'node_modules' / name / 'package.json',
                  json.dumps({'name': name, 'version': version, 'license': lic}))
        write(self.d / 'vendor/local-thing/package.json', json.dumps({'name': 'local-thing', 'license': 'ISC'}))
        self.asked: list[tuple[str, str]] = []

    def fetch(self, name, version):
        self.asked.append((name, version))
        return {'fsevents': 'MIT'}.get(name)

    def test_reads_every_locked_package_with_installed_or_registry_license(self):
        pkgs = {(p.name, p.version): p for p in la.read_pnpm_lock(self.d / 'pnpm-lock.yaml', fetch=self.fetch)}
        self.assertEqual(set(pkgs), {('@scope/tool', '2.0.0'), ('react', '19.3.1'), ('gpl-dep', '1.0.0'),
                                     ('fsevents', '2.3.3'), ('local-thing', 'file:vendor/local-thing')})
        self.assertEqual(pkgs[('@scope/tool', '2.0.0')].license, 'MIT')  # peer-suffixed store dir
        self.assertEqual(pkgs[('gpl-dep', '1.0.0')].license, 'GPL-3.0-only')
        self.assertEqual(pkgs[('fsevents', '2.3.3')].license, 'MIT')  # not installed: from the registry
        self.assertEqual(pkgs[('local-thing', 'file:vendor/local-thing')].license, 'ISC')
        self.assertEqual(self.asked, [('fsevents', '2.3.3')])  # only what is not installed is fetched
        self.assertTrue(all(p.ecosystem == 'npm' for p in pkgs.values()))

    def test_unknown_license_stays_unknown_without_registry(self):
        pkgs = {p.name: p for p in la.read_pnpm_lock(self.d / 'pnpm-lock.yaml', fetch=None)}
        self.assertIsNone(pkgs['fsevents'].license)
        self.assertEqual(la.classify(pkgs['fsevents'].license, POLICY), 'unlisted')

    def test_lockfile_without_packages_section_is_an_input_error(self):
        write(self.d / 'pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .: {}\n")
        self.assertEqual(la.read_pnpm_lock(self.d / 'pnpm-lock.yaml', fetch=None), [])
        write(self.d / 'pnpm-lock.yaml', 'not: [a lockfile\n')
        with self.assertRaises(la.InputError):
            la.read_pnpm_lock(self.d / 'pnpm-lock.yaml', fetch=None)

    def test_old_lockfile_version_is_an_input_error(self):
        write(self.d / 'pnpm-lock.yaml', "lockfileVersion: 5.4\npackages:\n  /react/18.0.0:\n    resolution: {}\n")
        with self.assertRaises(la.InputError):
            la.read_pnpm_lock(self.d / 'pnpm-lock.yaml', fetch=None)

    def test_deliberate_gpl_dependency_fails_the_cli_and_is_named(self):
        r = run_cli('--pnpm-lock', str(self.d / 'pnpm-lock.yaml'), '--no-registry')
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('DENIED: npm gpl-dep 1.0.0 (GPL-3.0-only)', r.stdout)
        self.assertIn('UNLISTED: npm fsevents 2.3.3 (no license)', r.stdout)

    def test_discovery_reads_pnpm_lock_and_passes_once_relicensed(self):
        write(self.d / 'node_modules/.pnpm/gpl-dep@1.0.0/node_modules/gpl-dep/package.json',
              json.dumps({'name': 'gpl-dep', 'version': '1.0.0', 'license': 'Apache-2.0'}))
        write(self.d / 'node_modules/.pnpm/fsevents@2.3.3/node_modules/fsevents/package.json',
              json.dumps({'name': 'fsevents', 'version': '2.3.3', 'license': 'MIT'}))
        r = run_cli('--root', str(self.d), '--no-registry')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('pnpm-lock.yaml', r.stdout)


class CargoMetadataTest(unittest.TestCase):
    def test_reads_packages_and_skips_workspace_members_only(self):
        meta = {
            'workspace_members': ['path+file:///w#towhom-x@0.1.0'],
            'packages': [
                {'id': 'path+file:///w#towhom-x@0.1.0', 'name': 'towhom-x', 'version': '0.1.0',
                 'license': 'AGPL-3.0-only'},
                {'id': 'registry+https://github.com/rust-lang/crates.io-index#serde@1.0.0', 'name': 'serde',
                 'version': '1.0.0', 'license': 'MIT OR Apache-2.0'},
                {'id': 'path+file:///w/gpl#gpl-crate@0.1.0', 'name': 'gpl-crate', 'version': '0.1.0',
                 'license': 'GPL-3.0-only'},
                {'id': 'registry+x#odd@0.2.0', 'name': 'odd', 'version': '0.2.0', 'license': None,
                 'license_file': 'LICENSE'},
            ]}
        pkgs = {p.name: p for p in la.packages_from_cargo_metadata(meta, 'fixture')}
        self.assertEqual(set(pkgs), {'serde', 'gpl-crate', 'odd'})
        self.assertEqual(pkgs['gpl-crate'].ecosystem, 'cargo')
        self.assertIsNone(pkgs['odd'].license)


class AuditTest(unittest.TestCase):
    def pkg(self, name, lic, eco='npm', version='1.0.0'):
        return la.Package(eco, name, version, lic, 'fixture')

    def test_exception_accepts_an_exact_unlisted_package_but_never_a_denied_one(self):
        policy = dict(POLICY, exceptions=[
            {'ecosystem': 'npm', 'name': 'custom', 'version': '1.0.0', 'license': 'Custom-1',
             'reason': 'reviewed: permissive custom text'},
            {'ecosystem': 'npm', 'name': 'gpl-dep', 'version': '1.0.0', 'license': 'GPL-3.0-only',
             'reason': 'should never work'},
            {'ecosystem': 'npm', 'name': 'stale', 'version': '0.0.1', 'license': 'X', 'reason': 'unused'},
        ])
        report = la.audit([self.pkg('custom', 'Custom-1'), self.pkg('custom', 'Custom-1', version='1.0.1'),
                           self.pkg('gpl-dep', 'GPL-3.0-only'), self.pkg('ok', 'MIT')], policy)
        verdicts = {(r['name'], r['version']): r['verdict'] for r in report['packages']}
        self.assertEqual(verdicts[('custom', '1.0.0')], 'exception')
        self.assertEqual(verdicts[('custom', '1.0.1')], 'unlisted')  # a new version is reviewed again
        self.assertEqual(verdicts[('gpl-dep', '1.0.0')], 'denied')
        self.assertEqual(verdicts[('ok', '1.0.0')], 'allowed')
        self.assertFalse(report['ok'])
        self.assertTrue(any('stale' in w for w in report['warnings']))
        self.assertTrue(any('gpl-dep' in w and 'denied' in w for w in report['warnings']))

    def test_duplicates_are_counted_once(self):
        report = la.audit([self.pkg('a', 'MIT'), self.pkg('a', 'MIT')], POLICY)
        self.assertEqual(len(report['packages']), 1)
        self.assertTrue(report['ok'])

    def test_policy_file_must_be_well_formed(self):
        d = tmpdir()
        self.addCleanup(shutil.rmtree, d, True)
        write(d / 'p.json', json.dumps({'allowed': ['MIT']}))
        with self.assertRaises(la.InputError):
            la.load_policy(d / 'p.json')
        write(d / 'p.json', json.dumps({'allowed': ['MIT'], 'permissive': [], 'denied_prefixes': ['GPL-'],
                                       'exceptions': [{'ecosystem': 'npm', 'name': 'x'}]}))
        with self.assertRaises(la.InputError):
            la.load_policy(d / 'p.json')


class DeliberateGplNpmTest(unittest.TestCase):
    """A real npm project with a local dependency that declares GPL-3.0-only: the audit must fail on it."""

    def setUp(self):
        self.d = tmpdir()
        self.addCleanup(shutil.rmtree, self.d, True)
        if not shutil.which('npm'):
            raise AssertionError('npm is required for the npm proof')

    def make(self, dep_license: str) -> Path:
        proj = self.d / dep_license.replace(' ', '_')
        write(proj / 'gpl-dep/package.json',
              json.dumps({'name': 'deliberate-gpl-dep', 'version': '1.0.0', 'license': dep_license}))
        write(proj / 'package.json', json.dumps({
            'name': 'audit-fixture', 'version': '0.0.0', 'private': True, 'license': 'AGPL-3.0-only',
            'dependencies': {'deliberate-gpl-dep': 'file:./gpl-dep'}}))
        env = dict(os.environ, npm_config_cache=str(self.d / '.npm-cache'))
        r = subprocess.run(['npm', 'install', '--package-lock-only', '--ignore-scripts', '--offline', '--no-audit',
                            '--no-fund'], cwd=proj, capture_output=True, text=True, env=env, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        return proj

    def test_gpl_dependency_fails_and_is_named(self):
        proj = self.make('GPL-3.0-only')
        r = run_cli('--npm-lock', str(proj / 'package-lock.json'))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('DENIED', r.stdout)
        self.assertIn('deliberate-gpl-dep 1.0.0', r.stdout)
        self.assertIn('GPL-3.0-only', r.stdout)

    def test_same_dependency_relicensed_mit_passes(self):
        proj = self.make('MIT')
        r = run_cli('--npm-lock', str(proj / 'package-lock.json'))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_discovery_finds_the_lockfile_and_json_report_names_it(self):
        proj = self.make('GPL-3.0-only')
        r = run_cli('--root', str(proj), '--json')
        self.assertEqual(r.returncode, 1, r.stderr)
        report = json.loads(r.stdout)
        self.assertFalse(report['ok'])
        bad = [p for p in report['packages'] if p['verdict'] == 'denied']
        self.assertEqual([(p['ecosystem'], p['name'], p['license']) for p in bad],
                         [('npm', 'deliberate-gpl-dep', 'GPL-3.0-only')])


class DeliberateGplCargoTest(unittest.TestCase):
    """A real Cargo workspace with a path dependency that declares GPL-3.0-only (cargo metadata, offline)."""

    def setUp(self):
        self.d = tmpdir()
        self.addCleanup(shutil.rmtree, self.d, True)
        self.cargo = cargo()

    def make(self, dep_license: str) -> Path:
        ws = self.d / 'ws'
        write(ws / 'Cargo.toml', '[package]\nname = "audit-fixture"\nversion = "0.0.0"\nedition = "2021"\n'
              'license = "AGPL-3.0-only"\npublish = false\n\n[workspace]\n\n'
              '[dependencies]\ndeliberate-gpl-crate = { path = "../gpl" }\n')
        write(ws / 'src/lib.rs', '')
        write(self.d / 'gpl/Cargo.toml', '[package]\nname = "deliberate-gpl-crate"\nversion = "0.1.0"\n'
              f'edition = "2021"\nlicense = "{dep_license}"\n')
        write(self.d / 'gpl/src/lib.rs', '')
        env = dict(os.environ, PATH=f'{CARGO_HOME_BIN}{os.pathsep}{os.environ.get("PATH", "")}',
                   CARGO_TARGET_DIR=str(self.d / 'target'))
        r = subprocess.run([self.cargo, 'generate-lockfile', '--offline'], cwd=ws, capture_output=True, text=True,
                           env=env, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        return ws

    def test_gpl_crate_fails_and_is_named(self):
        ws = self.make('GPL-3.0-only')
        r = run_cli('--cargo-manifest', str(ws / 'Cargo.toml'), '--offline')
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn('DENIED', r.stdout)
        self.assertIn('deliberate-gpl-crate 0.1.0', r.stdout)
        self.assertNotIn('audit-fixture', r.stdout.split('DENIED', 1)[1])  # own workspace member is not audited

    def test_dual_licensed_gpl_or_mit_crate_passes(self):
        ws = self.make('GPL-3.0-only OR MIT')
        r = run_cli('--cargo-manifest', str(ws / 'Cargo.toml'), '--offline')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


class CliTest(unittest.TestCase):
    def test_empty_root_is_an_error_not_a_pass(self):
        d = tmpdir()
        self.addCleanup(shutil.rmtree, d, True)
        r = run_cli('--root', str(d))
        self.assertEqual(r.returncode, 2)
        self.assertIn('no lockfile', r.stderr)

    def test_unsupported_lockfile_is_an_error(self):
        d = tmpdir()
        self.addCleanup(shutil.rmtree, d, True)
        write(d / 'yarn.lock', '# yarn lockfile v1\n')
        r = run_cli('--root', str(d))
        self.assertEqual(r.returncode, 2)
        self.assertIn('yarn.lock', r.stderr)

    def test_missing_input_file_is_an_error(self):
        r = run_cli('--npm-lock', '/nonexistent/package-lock.json')
        self.assertEqual(r.returncode, 2)

    def test_repository_lockfiles_have_no_gpl_linkage(self):
        """The real run for gate G-10: every tracked npm and Cargo lockfile in this repository."""
        env_path = f'{CARGO_HOME_BIN}{os.pathsep}{os.environ.get("PATH", "")}'
        r = subprocess.run([sys.executable, str(SCRIPT), '--root', str(REPO), '--offline', '--json'],
                           capture_output=True, text=True, timeout=300, env=dict(os.environ, PATH=env_path))
        self.assertEqual(r.returncode, 0, r.stdout[-2000:] + r.stderr)
        report = json.loads(r.stdout)
        self.assertTrue(report['ok'])
        self.assertGreaterEqual(len(report['sources']), 5)
        self.assertTrue(any(s.endswith('pnpm-lock.yaml') for s in report['sources']), report['sources'])
        self.assertIn(('npm', 'react'), {(p['ecosystem'], p['name']) for p in report['packages']})
        self.assertEqual([p for p in report['packages'] if p['verdict'] in ('denied', 'unlisted')], [])


if __name__ == '__main__':
    unittest.main()
