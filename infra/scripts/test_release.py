#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""release.py regression test (P16.08): `python3 test_release.py` (exit 0 = passed).

Release metadata (blueprint §15.4) on a throwaway repository with two tagged releases:
  pins        a pin below a dependency floor (Vite target, Electron, Capacitor) fails; iOS takes the Safari target
  sbom        CycloneDX purls + lockfile hashes for npm and crates.io, workspace crates left out, deterministic
  changelog   commits grouped by type, breaking changes first, only the range since the previous tag
  migrations  only migrations added since the previous tag; a changed or removed released migration fails
  assemble    refuses without the source tag, with the tag off HEAD or a dirty tree; writes a signed provenance;
              refuses without a passing performance report of the release commit (P17.02: regressions block release)
  verify      a changed artifact, a forged checksum list, a foreign key or an unlisted file fails
Expected values come from the rules (docs/self-hosting/distribution.md#release-contents), not the tool's output.
"""
import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, 'release.py')
sys.path.insert(0, HERE)

import release as rel  # noqa: E402

PLATFORMS = {'schema': 1,
             'web': {'chrome': '111', 'edge': '111', 'firefox': '114', 'safari': '16.4'},
             'desktop': {'macos': '13', 'windows': '10', 'linux': 'x64'},
             'mobile': {'ios': '16.4', 'android': {'api': 26, 'version': '8.0'}}}
VITE = 'const ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET = [\n\t"chrome111",\n\t"edge111",\n\t"firefox114",\n' \
       '\t"safari16.4",\n\t"ios16.4"\n];\n'
ELECTRON = '## Platform support\n\n* macOS (Ventura and up): binaries.\n* Windows (Windows 10 and up): x64.\n'
GRADLE = "        minSdkVersion rootProject.hasProperty('minSdkVersion') ? rootProject.ext.minSdkVersion : 26\n"
SWIFT = '    platforms: [.iOS(.v16)],\n'
INTEGRITY = base64.b64encode(hashlib.sha512(b'react').digest()).decode()
LOCK = f"""lockfileVersion: '9.0'

importers:

  .: {{}}

packages:

  '@scope/tool@2.0.0':
    resolution: {{integrity: sha512-{base64.b64encode(hashlib.sha512(b'tool').digest()).decode()}}}

  react@19.3.1:
    resolution: {{integrity: sha512-{INTEGRITY}}}

  local@file:../x:
    resolution: {{directory: ../x}}

snapshots:

  react@19.3.1: {{}}
"""
CARGO = """version = 4

[[package]]
name = "api"
version = "0.1.0"

[[package]]
name = "serde"
version = "1.0.200"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "%s"
""" % ('ab' * 32)


def sh(cwd, *args, env=None):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True, env=env).stdout


def put(root, rel_path, text):
    path = os.path.join(root, rel_path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix='release-test-')
        self.root = os.path.join(self.tmp, 'repo')
        os.makedirs(self.root)
        self.env = {**os.environ, 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@example.invalid',
                    'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@example.invalid',
                    'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1'}
        r = self.root
        sh(r, 'git', 'init', '-q', '-b', 'main', env=self.env)
        put(r, '.gitignore', 'node_modules/\n')
        put(r, rel.PLATFORMS, json.dumps(PLATFORMS))
        put(r, 'rust-toolchain.toml', '[toolchain]\nchannel = "1.100.1"\n')
        put(r, '.node-version', '24.21.0\n')
        put(r, 'package.json', '{"name":"towhom"}\n')
        put(r, 'pnpm-lock.yaml', LOCK)
        put(r, 'backend/Cargo.lock', CARGO)
        put(r, 'backend/migrations/20260101000000_base.up.sql', '-- SPDX-License-Identifier: AGPL-3.0-only\n'
            '-- P4.05 — base tables.\nCREATE TABLE a ();\n')
        put(r, 'backend/migrations/20260101000000_base.down.sql', 'DROP TABLE a;\n')
        put(r, 'apps/client/vite.config.ts', "export default { build: { outDir: 'dist' } };\n")
        put(r, 'apps/client/node_modules/vite/dist/node/chunks/node.js', VITE)
        put(r, 'apps/shell-electron/node_modules/electron/README.md', ELECTRON)
        put(r, 'apps/shell-capacitor/node_modules/@capacitor/android/capacitor/build.gradle', GRADLE)
        put(r, 'apps/shell-capacitor/node_modules/@capacitor/ios/Package.swift', SWIFT)
        self.commit('chore: initial import (P0.01)', '2026-01-01T00:00:00Z')
        self.tag('v0.1.0')
        put(r, 'backend/migrations/20260201000000_jobs.up.sql', '-- SPDX-License-Identifier: AGPL-3.0-only\n'
            '-- P7.01 — job queue | leasing.\nCREATE TABLE jobs ();\n')
        put(r, 'backend/migrations/20260201000000_jobs.down.sql', 'DROP TABLE jobs;\n')
        self.commit('feat(jobs): job queue (P7.01)', '2026-02-01T00:00:00Z')
        put(r, 'README.md', 'x\n')
        self.commit('fix: typo in readme', '2026-02-02T00:00:00Z')
        put(r, 'README.md', 'y\n')
        self.commit('feat(api)!: drop v0 routes (P7.02)', '2026-02-03T00:00:00Z')
        put(r, 'README.md', 'z\n')
        self.commit('Update readme', '2026-02-04T00:00:00Z')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def commit(self, msg, date):
        sh(self.root, 'git', 'add', '-A', env=self.env)
        sh(self.root, 'git', 'commit', '-q', '-m', msg, env={**self.env, 'GIT_AUTHOR_DATE': date,
                                                          'GIT_COMMITTER_DATE': date})

    def tag(self, name, ref='HEAD'):
        sh(self.root, 'git', 'tag', '-a', name, '-m', name, ref, env=self.env)

    def run_tool(self, *args):
        return subprocess.run([sys.executable, SCRIPT, '--root', self.root, *args], capture_output=True, text=True,
                              env=self.env)


class Pins(Base):
    def test_pins_at_floor_pass(self):
        self.assertEqual(rel.check_pins(self.root), [])

    def test_pin_below_vite_target_fails(self):
        data = json.loads(json.dumps(PLATFORMS))
        data['web']['chrome'] = '108'
        put(self.root, rel.PLATFORMS, json.dumps(data))
        p = self.run_tool('pins')
        self.assertEqual(p.returncode, 1, p.stderr)
        self.assertIn('web.chrome: pin 108 is below the dependency floor 111', p.stderr)

    def test_ios_floor_is_the_safari_target_not_capacitor(self):
        data = json.loads(json.dumps(PLATFORMS))
        data['mobile']['ios'] = '16.0'  # Capacitor's 16 is met, the WebKit target 16.4 is not
        put(self.root, rel.PLATFORMS, json.dumps(data))
        problems = rel.check_pins(self.root)
        self.assertIn('mobile.ios: pin 16.0 is below the dependency floor 16.4', problems)

    def test_dependency_bump_raises_floor(self):
        put(self.root, 'apps/shell-electron/node_modules/electron/README.md',
            ELECTRON.replace('Ventura', 'Sonoma'))
        put(self.root, 'apps/shell-capacitor/node_modules/@capacitor/android/capacitor/build.gradle',
            GRADLE.replace('26', '28'))
        problems = rel.check_pins(self.root)
        self.assertIn('desktop.macos: pin 13 is below the dependency floor 14', problems)
        self.assertIn('mobile.android: pin 26 is below the dependency floor 28', problems)

    def test_missing_dependencies_is_an_error(self):
        shutil.rmtree(os.path.join(self.root, 'apps/shell-capacitor/node_modules'))
        self.assertEqual(self.run_tool('pins').returncode, 2)

    def test_explicit_vite_build_target_is_flagged(self):
        put(self.root, 'apps/client/vite.config.ts', "export default { build: { target: 'es2015' } };\n")
        self.assertEqual(self.run_tool('pins').returncode, 1)


class Sbom(Base):
    def test_components_and_hashes(self):
        bom = rel.sbom(self.root, 'HEAD', '0.2.0')
        self.assertEqual((bom['bomFormat'], bom['specVersion']), ('CycloneDX', '1.6'))
        by_ref = {c['purl']: c for c in bom['components']}
        self.assertEqual(sorted(by_ref), ['pkg:cargo/serde@1.0.200', 'pkg:npm/%40scope/tool@2.0.0',
                                          'pkg:npm/react@19.3.1'])
        self.assertEqual(by_ref['pkg:npm/react@19.3.1']['hashes'],
                         [{'alg': 'SHA-512', 'content': hashlib.sha512(b'react').hexdigest()}])
        self.assertEqual(by_ref['pkg:cargo/serde@1.0.200']['hashes'], [{'alg': 'SHA-256', 'content': 'ab' * 32}])
        self.assertEqual(bom['metadata']['component']['licenses'], [{'license': {'id': 'AGPL-3.0-only'}}])
        self.assertEqual(bom['metadata']['timestamp'], '2026-02-04T00:00:00Z')  # commit time, not wall clock

    def test_deterministic_and_reads_the_ref(self):
        a = rel.dump(rel.sbom(self.root, 'v0.1.0'))
        put(self.root, 'pnpm-lock.yaml', LOCK.replace('react@19.3.1', 'react@19.4.0'))  # untracked edit
        self.assertEqual(a, rel.dump(rel.sbom(self.root, 'v0.1.0')))


class Notes(Base):
    def test_changelog_groups_since_previous_tag(self):
        text = rel.changelog(self.root, 'v0.1.0', 'HEAD', 'ToWhom 0.2.0')
        self.assertNotIn('initial import', text)
        sections = [ln for ln in text.splitlines() if ln.startswith('## ')]
        self.assertEqual(sections, ['## Breaking changes', '## Features', '## Fixes', '## Other'])
        self.assertIn('- **jobs:** job queue (P7.01)', text)
        self.assertIn('- **api:** drop v0 routes (P7.02)', text.split('## Features')[0])
        self.assertIn('- Update readme', text.split('## Other')[1])

    def test_migration_notes_list_only_new(self):
        notes, problems = rel.migrations(self.root, 'v0.1.0', 'HEAD')
        self.assertEqual(problems, [])
        self.assertIn('| `20260201000000_jobs` | P7.01 — job queue \\| leasing. |', notes)
        self.assertNotIn('20260101000000_base', notes)
        self.assertIn('towhom-backup create', notes)

    def test_changed_released_migration_fails(self):
        put(self.root, 'backend/migrations/20260101000000_base.up.sql', '-- changed\n')
        os.remove(os.path.join(self.root, 'backend/migrations/20260101000000_base.down.sql'))
        self.commit('fix: edit released migration', '2026-02-05T00:00:00Z')
        _, problems = rel.migrations(self.root, 'v0.1.0', 'HEAD')
        self.assertEqual(sorted(problems), [
            'backend/migrations/20260101000000_base.down.sql: released migration removed since v0.1.0',
            'backend/migrations/20260101000000_base.up.sql: released migration changed since v0.1.0'])

    def test_no_new_migration(self):
        notes, _ = rel.migrations(self.root, 'HEAD~1', 'HEAD')
        self.assertIn('No database migrations', notes)


class Assemble(Base):
    def setUp(self):
        super().setUp()
        self.keys = os.path.join(self.tmp, 'keys')
        self.assertEqual(self.run_tool('keygen', '--out-dir', self.keys).returncode, 0)
        self.key = os.path.join(self.keys, 'release-signing.key.pem')
        self.pub = os.path.join(self.keys, 'release-signing.pub.pem')
        self.arts = os.path.join(self.tmp, 'arts')
        put(self.arts, 'towhom-web-0.2.0.tar.gz', 'web')
        put(self.arts, 'ToWhom-0.2.0-x86_64.AppImage', 'appimage')
        self.image = 'ghcr.io/x/towhom-backend@sha256:' + 'cd' * 32

    def perf_report(self, verdict='pass', commit=None):
        path = os.path.join(self.tmp, 'perf-report.json')
        head = commit or sh(self.root, 'git', 'rev-parse', 'HEAD').strip()
        put(self.tmp, 'perf-report.json', json.dumps({'kind': 'towhom-perf-report/1', 'verdict': verdict,
                                                      'commit': head, 'metrics': [], 'problems': []}))
        return path

    def assemble(self, out='out', *extra, perf=True):
        args = ['--perf-report', self.perf_report()] if perf else []
        return self.run_tool('assemble', '--version', '0.2.0', '--artifacts', self.arts, '--key', self.key,
                             '--out', os.path.join(self.tmp, out), '--image', self.image, *args, *extra)

    def verify(self, out='out', pub=None):
        return self.run_tool('verify', '--dir', os.path.join(self.tmp, out), '--pubkey', pub or self.pub)

    def test_keygen_never_overwrites_and_key_is_private(self):
        self.assertEqual(os.stat(self.key).st_mode & 0o077, 0)
        self.assertEqual(self.run_tool('keygen', '--out-dir', self.keys).returncode, 2)

    def test_requires_source_tag_at_head_and_clean_tree(self):
        p = self.assemble()
        self.assertEqual(p.returncode, 1)
        self.assertIn('source tag v0.2.0 does not exist', p.stderr)
        self.tag('v0.2.0', 'HEAD~1')
        self.assertIn('names', self.assemble().stderr)
        sh(self.root, 'git', 'tag', '-d', 'v0.2.0', env=self.env)
        self.tag('v0.2.0')
        put(self.root, 'README.md', 'dirty\n')
        p = self.assemble()
        self.assertEqual(p.returncode, 1)
        self.assertIn('uncommitted changes', p.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, 'out')))

    def test_release_directory_signed_and_verified(self):
        self.tag('v0.2.0')
        p = self.assemble()
        self.assertEqual(p.returncode, 0, p.stderr)
        out = os.path.join(self.tmp, 'out')
        self.assertEqual(sorted(os.listdir(out)), sorted([
            'CHANGELOG.md', 'IMAGES', 'MIGRATIONS.md', 'SHA256SUMS', 'ToWhom-0.2.0-x86_64.AppImage', 'perf-report.json',
            'platforms.json', 'provenance.intoto.dsse.json', 'release.json', 'sbom.cdx.json', 'towhom-web-0.2.0.tar.gz']))
        with open(os.path.join(out, 'SHA256SUMS')) as f:
            sums = f.read()
        self.assertIn(f'{hashlib.sha256(b"web").hexdigest()}  towhom-web-0.2.0.tar.gz\n', sums)
        with open(os.path.join(out, 'release.json')) as f:
            meta = json.load(f)
        head = sh(self.root, 'git', 'rev-parse', 'HEAD').strip()
        self.assertEqual((meta['tag'], meta['commit'], meta['previousTag']), ('v0.2.0', head, 'v0.1.0'))
        with open(os.path.join(out, 'CHANGELOG.md')) as f:
            self.assertNotIn('initial import', f.read())
        with open(os.path.join(out, 'provenance.intoto.dsse.json')) as f:
            env = json.load(f)
        st = json.loads(base64.b64decode(env['payload']))
        self.assertEqual(st['predicateType'], 'https://slsa.dev/provenance/v1')
        self.assertIn({'name': 'ghcr.io/x/towhom-backend', 'digest': {'sha256': 'cd' * 32}}, st['subject'])
        self.assertIn({'uri': f'git+git+local@refs/tags/v0.2.0', 'digest': {'gitCommit': head}},
                      st['predicate']['buildDefinition']['resolvedDependencies'])
        self.assertEqual(self.verify().returncode, 0)
        # same tag, same inputs → byte-identical release metadata (Ed25519 signatures are deterministic)
        self.assertEqual(self.assemble('out2').returncode, 0)
        for name in os.listdir(out):
            self.assertEqual(rel.sha256_file(os.path.join(out, name)),
                             rel.sha256_file(os.path.join(self.tmp, 'out2', name)), name)

    def test_performance_regression_blocks_release(self):
        self.tag('v0.2.0')
        p = self.assemble(perf=False)
        self.assertEqual(p.returncode, 1)
        self.assertIn('no performance report', p.stderr)
        p = self.run_tool('assemble', '--version', '0.2.0', '--artifacts', self.arts, '--key', self.key,
                          '--out', os.path.join(self.tmp, 'out'), '--perf-report', self.perf_report('fail'))
        self.assertEqual(p.returncode, 1)
        self.assertIn('performance report verdict fail', p.stderr)
        p = self.run_tool('assemble', '--version', '0.2.0', '--artifacts', self.arts, '--key', self.key,
                          '--out', os.path.join(self.tmp, 'out'), '--perf-report', self.perf_report(commit='ab' * 20))
        self.assertEqual(p.returncode, 1)
        self.assertIn('performance report measured abababababab', p.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, 'out')))
        self.assertEqual(self.assemble().returncode, 0)
        with open(os.path.join(self.tmp, 'out', 'SHA256SUMS')) as f:
            self.assertIn('  perf-report.json\n', f.read())

    def test_tampering_fails_verify(self):
        self.tag('v0.2.0')
        self.assertEqual(self.assemble().returncode, 0)
        out = os.path.join(self.tmp, 'out')
        art = os.path.join(out, 'towhom-web-0.2.0.tar.gz')
        put(out, 'towhom-web-0.2.0.tar.gz', 'evil')
        p = self.verify()
        self.assertEqual(p.returncode, 1)
        self.assertIn('towhom-web-0.2.0.tar.gz: SHA-256 differs', p.stderr)
        # forge the checksum list to match: the signed subjects no longer do
        with open(os.path.join(out, 'SHA256SUMS')) as f:
            sums = f.read().replace(hashlib.sha256(b'web').hexdigest(), rel.sha256_file(art))
        put(out, 'SHA256SUMS', sums)
        self.assertIn('provenance subjects differ', self.verify().stderr)

    def test_foreign_key_and_unlisted_file_fail(self):
        self.tag('v0.2.0')
        self.assertEqual(self.assemble().returncode, 0)
        other = os.path.join(self.tmp, 'other')
        self.run_tool('keygen', '--out-dir', other)
        p = self.verify(pub=os.path.join(other, 'release-signing.pub.pem'))
        self.assertEqual(p.returncode, 1)
        self.assertIn('no valid signature', p.stderr)
        put(os.path.join(self.tmp, 'out'), 'extra.bin', 'x')
        self.assertIn('extra.bin: not listed', self.verify().stderr)

    def test_bad_image_reference_and_pin_violation(self):
        self.tag('v0.2.0')
        self.image = 'ghcr.io/x/towhom-backend:latest'
        self.assertEqual(self.assemble().returncode, 2)
        self.image = 'ghcr.io/x/towhom-backend@sha256:' + 'cd' * 32
        put(self.root, 'apps/shell-electron/node_modules/electron/README.md', ELECTRON.replace('Ventura', 'Sonoma'))
        p = self.assemble()
        self.assertEqual(p.returncode, 1)
        self.assertIn('desktop.macos', p.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, 'out')))


if __name__ == '__main__':
    unittest.main(verbosity=1)
