#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Proofs of the security suite (P17.05): `python3 tests/security/test_security.py` (exit 0 = passed).

Every rule is shown red on a synthetic repository and quiet on the safe form of the same code; the registry check
is shown red for each way a class can lose its evidence; `run` is shown to fail when a named test does not run.
The real repository must pass `check` (registry + scans). Secret fixtures are built by concatenation, so this file
holds no secret-shaped text itself.
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
import security  # noqa: E402

TODO = """# TODO
- [ ] **P9.01 — Open task.** x
- [x] **P9.02 — Done task.** x

| M07 | Manual | x | P9.01 | OPEN |
| M08 | Closed manual | x | P9.01 | DONE |
"""
LIB = '// SPDX-License-Identifier: AGPL-3.0-only\npub fn ok() {}\n'
TESTS = '#[test]\nfn proves_it() {}\n\n#[tokio::test]\nasync fn proves_more() {}\n'


def sh(root, *cmd):
    return subprocess.run(cmd, cwd=root, check=True, capture_output=True, text=True).stdout


def put(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w', encoding='utf-8') as f:
        f.write(text)


def quiet_run(root, final):
    with contextlib.redirect_stdout(io.StringIO()):
        return security.run(root, offline=True, final=final)


def classes(**over):
    out = []
    for cid in security.CLASSES:
        c = {'id': cid, 'status': 'covered', 'evidence': [{'gate': 'invariants:check'}]}
        c.update(over.get(cid, {}))
        out.append(c)
    return out


class Repo(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='security-suite-test-')
        self.addCleanup(shutil.rmtree, self.root, True)
        sh(self.root, 'git', 'init', '-q')
        sh(self.root, 'git', 'config', 'user.email', 't@example.invalid')
        sh(self.root, 'git', 'config', 'user.name', 'test')
        sh(self.root, 'git', 'config', 'commit.gpgsign', 'false')
        os.makedirs(os.path.join(self.root, 'infra', 'scripts'))
        shutil.copy(os.path.join(REPO, 'infra', 'scripts', 'invariants_check.py'),
                    os.path.join(self.root, 'infra', 'scripts', 'invariants_check.py'))
        put(self.root, 'TODO.md', TODO)
        put(self.root, 'package.json', json.dumps({'scripts': {'invariants:check': 'true', 'vulns:check': 'true'}}))
        put(self.root, 'backend/crates/a/Cargo.toml', '[package]\nname = "a"\n\n[[test]]\nname = "suite_x"\npath = "../../../tests/x/suite.rs"\n')
        put(self.root, 'backend/crates/a/src/lib.rs', LIB + '#[cfg(test)]\nmod tests {\n    #[test]\n    fn unit_proof() {}\n}\n')
        put(self.root, 'backend/crates/a/tests/t.rs', TESTS)
        put(self.root, 'tests/x/suite.rs', TESTS)
        self.reg = {'schema': security.SCHEMA, 'classes': classes(), 'sast_allow': []}
        self.save()
        self.commit('init')

    def save(self):
        put(self.root, security.REGISTRY, json.dumps(self.reg))

    def commit(self, msg):
        sh(self.root, 'git', 'add', '-A')
        sh(self.root, 'git', 'commit', '-q', '-m', msg)

    def sast(self, allow=()):
        return security.sast(self.root, security.tracked_files(self.root), list(allow))

    def check(self):
        return security.check(self.root)


class SastRules(Repo):
    RED = [
        ('RS-TLS-OFF', 'backend/crates/a/src/tls.rs', 'let c = b.danger_accept_invalid_certs(true);'),
        ('RS-TLS-OFF', 'backend/crates/a/src/tls2.rs', 'impl rustls::client::danger::ServerCertVerifier for Yes {}'),
        ('RS-RAW-SQL', 'backend/crates/a/src/q.rs', 'sqlx::query(AssertSqlSafe(format!("SELECT * FROM t WHERE n = {name}")))'),
        ('RS-RAW-SOCKET', 'backend/crates/a/src/net.rs', 'let s = tokio::net::TcpStream::connect((host, 443)).await?;'),
        ('RS-RAW-SOCKET', 'backend/bin/w/src/net.rs', 'let addrs = tokio::net::lookup_host(name).await?;'),
        ('RS-SHELL', 'backend/crates/a/src/run.rs', 'std::process::Command::new("sh").arg("-c").arg(cmd);'),
        ('RS-WEAK-HASH', 'backend/crates/a/src/h.rs', 'let d = sha1::Sha1::digest(b);'),
        ('RS-PRINT', 'backend/crates/a/src/p.rs', 'eprintln!("token {t}");'),
        ('TS-EVAL', 'apps/client/src/x.ts', 'const f = new Function("a", body);'),
        ('TS-EVAL', 'apps/client/src/y.ts', 'eval(code);'),
        ('TS-EVAL', 'apps/client/src/z.ts', 'setTimeout("run()", 10);'),
        ('TS-HTML-SINK', 'apps/client/src/a.tsx', '<div dangerouslySetInnerHTML={{ __html: mail }} />'),
        ('TS-HTML-SINK', 'apps/client/src/b.ts', 'el.innerHTML = html;'),
        ('TS-HTML-SINK', 'apps/client/src/c.ts', 'el.insertAdjacentHTML("beforeend", html);'),
        ('TS-ELECTRON-PREFS', 'apps/shell-electron/src/main.cjs', 'webPreferences: { contextIsolation: false }'),
        ('TS-ELECTRON-PREFS', 'apps/shell-electron/src/win.ts', '{ nodeIntegration: true, sandbox: true }'),
        ('TS-POSTMESSAGE-ANY', 'apps/client/src/d.ts', "frame.contentWindow.postMessage(msg, '*');"),
    ]
    SAFE = [
        ('backend/crates/a/src/q.rs', 'sqlx::query("SELECT * FROM t WHERE n = $1").bind(name)'),
        ('backend/crates/a/src/c.rs', '// danger_accept_invalid_certs is never used: TcpStream::connect only in egress'),
        ('apps/client/src/h.ts', "const u = 'https://example.invalid/'; // el.innerHTML = x"),
        ('backend/crates/a/src/bin/tool.rs', 'eprintln!("usage: tool <dir>");'),  # a binary may print
        ('backend/crates/a/src/main.rs', 'println!("ok");'),
        ('backend/crates/a/tests/net.rs', 'let s = std::net::TcpStream::connect(addr);'),  # tests are not product
        ('apps/client/src/e.ts', 'const text = el.textContent; worker.postMessage(msg);'),
        ('apps/client/src/f.test.ts', 'el.innerHTML = fixture;'),
        ('apps/client/src/g.ts', 'const evaluate = (x: string) => x; retrieval(code);'),
        ('apps/shell-electron/src/ok.ts', '{ contextIsolation: true, sandbox: true, nodeIntegration: false }'),
        ('apps/shell-electron/tests/fixture.cjs', '{ contextIsolation: false }'),
    ]

    def test_every_rule_is_red_on_its_unsafe_form(self):
        for rule, path, code in self.RED:
            put(self.root, path, code + '\n')
        found = self.sast()
        for rule, path, _ in self.RED:
            self.assertTrue(any(p.startswith(f'{rule} {path}:1:') for p in found), (rule, path, found))
        self.assertEqual(len(found), len(self.RED), found)
        self.assertEqual({r for r, _, _ in self.RED}, set(security.RULE_IDS), 'every rule needs a red proof')

    def test_safe_forms_comments_tests_and_binaries_are_quiet(self):
        for path, code in self.SAFE:
            put(self.root, path, code + '\n')
        self.assertEqual(self.sast(), [])

    def test_a_reviewed_exception_holds_its_count_and_nothing_more(self):
        put(self.root, 'backend/crates/a/src/q.rs', 'q(AssertSqlSafe(a));\nq(AssertSqlSafe(b));\n')
        why = 'only compile-time constants are spliced here'
        allow = [{'rule': 'RS-RAW-SQL', 'file': 'backend/crates/a/src/q.rs', 'max': 2, 'reason': why}]
        self.assertEqual(self.sast(allow), [])
        put(self.root, 'backend/crates/a/src/q.rs', 'q(AssertSqlSafe(a));\nq(AssertSqlSafe(b));\nq(AssertSqlSafe(c));\n')
        self.assertTrue(any('3 matches, 2 reviewed' in p for p in self.sast(allow)), self.sast(allow))
        # the exception is per file: the same code elsewhere is a finding
        put(self.root, 'backend/crates/a/src/r.rs', 'q(AssertSqlSafe(d));\n')
        self.assertTrue(any(p.startswith('RS-RAW-SQL backend/crates/a/src/r.rs:1') for p in self.sast(allow)))

    def test_exceptions_need_a_known_rule_a_reason_a_count_and_a_match(self):
        put(self.root, 'backend/crates/a/src/q.rs', 'q(AssertSqlSafe(a));\n')
        why = 'only compile-time constants are spliced here'
        bad = [
            ({'rule': 'RS-NOPE', 'file': 'backend/crates/a/src/q.rs', 'max': 1, 'reason': why}, 'unknown rule'),
            ({'rule': 'RS-RAW-SQL', 'file': 'backend/crates/a/src/q.rs', 'max': 1, 'reason': 'ok'}, 'needs its reason'),
            ({'rule': 'RS-RAW-SQL', 'file': 'backend/crates/a/src/q.rs', 'max': 0, 'reason': why}, 'positive count'),
            ({'rule': 'RS-RAW-SQL', 'file': 'backend/crates/a/src/gone.rs', 'max': 1, 'reason': why}, 'stale exception'),
        ]
        for entry, msg in bad:
            self.assertTrue(any(msg in p for p in self.sast([entry])), (entry, self.sast([entry])))


class SecretHistory(Repo):
    def test_a_secret_removed_from_the_tree_is_still_found_in_history(self):
        key = 'AKIA' + 'QWERTYUIOPASDFGH'
        put(self.root, 'config/app.env', f'AWS_KEY={key}\n')
        self.commit('oops')
        os.remove(os.path.join(self.root, 'config/app.env'))
        self.commit('remove it')
        found = security.secrets_history(self.root)
        self.assertEqual(len(found), 1, found)
        self.assertIn('config/app.env: AWS access key id added in history', found[0])
        # the tree scan (INV-SECRETS) no longer sees it: only the history scan does
        self.assertFalse(os.path.exists(os.path.join(self.root, 'config/app.env')))

    def test_private_keys_and_tokens_in_history_and_allowlisted_fixtures(self):
        block = '-----BEGIN ' + 'PRIVATE KEY-----'
        token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
        put(self.root, 'keys/dev.pem', block + '\n')
        put(self.root, 'tools/x.py', f'T = "{token}"\n')
        put(self.root, security.SELF_TEST, f'K = "{token}"\n')  # the suite's own proofs are exempt
        self.commit('more')
        found = security.secrets_history(self.root)
        self.assertEqual(sorted(f.split(': ', 1)[1] for f in found),
                         ['GitHub token added in history', 'private key block added in history'], found)

    def test_a_secret_added_while_resolving_a_merge_is_found(self):
        # P17 review r1: `git log -p` omits merge diffs, so a credential typed into a conflict resolution and
        # removed later would pass both the tree scan and the history scan
        key = 'AKIA' + 'ZXCVBNMASDFGHJKL'
        main = sh(self.root, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').strip()
        put(self.root, 'config/app.env', 'MODE=base\n')
        self.commit('base')
        sh(self.root, 'git', 'checkout', '-q', '-b', 'side')
        put(self.root, 'config/app.env', 'MODE=side\n')
        self.commit('side')
        sh(self.root, 'git', 'checkout', '-q', main)
        put(self.root, 'config/app.env', 'MODE=main\n')
        self.commit('main')
        subprocess.run(['git', 'merge', '-q', 'side'], cwd=self.root, capture_output=True, text=True)
        put(self.root, 'config/app.env', f'MODE=merged\nAWS_KEY={key}\n')
        self.commit('merge side')
        self.assertEqual(len(sh(self.root, 'git', 'rev-list', '--parents', '-n', '1', 'HEAD').split()), 3,
                         'the fixture commit is a merge')
        put(self.root, 'config/app.env', 'MODE=merged\n')
        self.commit('remove it')
        found = security.secrets_history(self.root)
        self.assertEqual(len(found), 1, found)
        self.assertIn('config/app.env: AWS access key id added in history', found[0])

    def test_clean_history_passes(self):
        put(self.root, '.env.example', 'API_KEY=change-me\n')
        self.commit('example')
        self.assertEqual(security.secrets_history(self.root), [])


class RegistryCheck(Repo):
    def test_a_complete_registry_passes(self):
        self.reg['classes'][3]['evidence'] = [
            {'package': 'backend/crates/a', 'target': 't', 'tests': ['proves_it', 'proves_more']},
            {'package': 'backend/crates/a', 'target': 'suite_x', 'tests': ['proves_it']},
            {'package': 'backend/crates/a', 'target': 'lib', 'file': 'backend/crates/a/src/lib.rs',
             'tests': ['tests::unit_proof']},
            {'scan': 'sast'}, {'scan': 'secrets-history'}]
        self.reg['classes'][-1] = {'id': 'pen-test', 'status': 'manual', 'open': ['P9.01', 'M07']}
        self.save()
        self.assertEqual(self.check(), [])

    def red(self, mutate, expect):
        mutate(self.reg)
        self.save()
        found = self.check()
        self.assertTrue(any(expect in p for p in found), (expect, found))

    def test_a_missing_or_doubled_class_is_red(self):
        self.red(lambda r: r['classes'].pop(5), 'ssrf-rebinding: §17.1 security class missing')
        self.setUp()
        self.red(lambda r: r['classes'].append(dict(r['classes'][0])), 'sast: listed twice')
        self.setUp()
        self.red(lambda r: r['classes'].append({'id': 'vibes', 'status': 'covered'}), 'vibes: not a §17.1')

    def test_status_and_follow_ups(self):
        self.red(lambda r: r['classes'][0].update(status='done'), 'status "done"')
        self.setUp()
        self.red(lambda r: r['classes'][0].update(evidence=[]), 'sast: covered without evidence')
        self.setUp()
        self.red(lambda r: r['classes'][10].update(status='pending'), 'names no open TODO task')
        self.setUp()
        self.red(lambda r: r['classes'][10].update(status='pending', open=['P9.02']), 'P9.02 is not an open task')
        self.setUp()
        self.red(lambda r: r['classes'][11].update(status='manual', open=['M08']), 'M08 is not an open task')

    def test_evidence_must_exist(self):
        cases = [
            ({'gate': 'nope:check'}, 'no npm script "nope:check"'),
            ({'scan': 'astrology'}, 'unknown scan'),
            ({'package': 'backend/crates/zz', 'target': 't', 'tests': ['x']}, 'backend/crates/zz/Cargo.toml does not exist'),
            ({'package': 'backend/crates/a', 'target': 'missing', 'tests': ['x']}, 'test file backend/crates/a/tests/missing.rs'),
            ({'package': 'backend/crates/a', 'target': 't', 'tests': ['proves_nothing']}, 'test proves_nothing is not in'),
            ({'package': 'backend/crates/a', 'target': 't', 'tests': []}, 'name the tests'),
            ({'package': 'backend/crates/a', 'target': 'lib', 'tests': ['tests::unit_proof']}, 'a lib test names its source'),
            ({'package': 'backend/crates/a', 'target': 'suite_x', 'tests': ['proves_less']}, 'not in tests/x/suite.rs'),
            ({'what': 1}, 'evidence is a gate, a scan or a cargo test'),
        ]
        for ev, expect in cases:
            self.setUp()
            self.red(lambda r, ev=ev: r['classes'][4].update(evidence=[ev]), expect)


class Run(Repo):
    """`run` with a fake cargo on PATH: libtest output decides the verdict."""

    def fake_cargo(self, output, code=0):
        bin_dir = os.path.join(self.root, '.fakebin')
        os.makedirs(bin_dir, exist_ok=True)
        p = os.path.join(bin_dir, 'cargo')
        with open(p, 'w') as f:
            f.write(f'#!/bin/sh\ncat <<\'EOF\'\n{output}\nEOF\nexit {code}\n')
        os.chmod(p, os.stat(p).st_mode | stat.S_IEXEC)
        old = os.environ['PATH']
        os.environ['PATH'] = bin_dir + os.pathsep + old
        self.addCleanup(os.environ.__setitem__, 'PATH', old)

    EV = {'package': 'backend/crates/a', 'target': 't', 'tests': ['proves_it', 'proves_more']}

    def test_named_tests_that_all_pass(self):
        self.fake_cargo('test result: ok. 2 passed; 0 failed; 0 ignored')
        self.assertEqual(security.run_evidence(self.root, self.EV, False)[0], 'PASS')

    def test_a_name_that_matched_nothing_is_a_failure(self):
        self.fake_cargo('test result: ok. 1 passed; 0 failed; 0 ignored')
        verdict, detail = security.run_evidence(self.root, self.EV, False)
        self.assertEqual(verdict, 'FAIL')
        self.assertIn('1 of 2 named tests ran', detail)

    def test_a_failing_test_fails_the_class_and_the_run(self):
        self.fake_cargo('test proves_it ... FAILED\ntest result: FAILED. 1 passed; 1 failed; 0 ignored', 101)
        self.assertEqual(security.run_evidence(self.root, self.EV, False)[0], 'FAIL')
        self.reg['classes'][4]['evidence'] = [self.EV]
        self.save()
        self.assertEqual(quiet_run(self.root, final=False), 1)

    def test_a_missing_toolchain_is_a_failure_never_a_crash_or_a_pass(self):
        verdict, detail = security.run_evidence(self.root, self.EV, False, {'PATH': os.path.join(self.root, 'none')})
        self.assertEqual(verdict, 'FAIL')
        self.assertIn('cargo cannot run', detail)

    def test_command_selects_exactly_the_named_tests(self):
        cmd = security.cargo_command(self.root, self.EV)
        self.assertEqual(cmd[-4:], ['--', '--exact', 'proves_it', 'proves_more'])
        self.assertIn('path+file://' + os.path.join(self.root, 'backend/crates/a'), cmd)
        lib = security.cargo_command(self.root, {**self.EV, 'target': 'lib'})
        self.assertIn('--lib', lib)

    def test_pending_passes_a_beta_run_but_not_final(self):
        self.fake_cargo('test result: ok. 2 passed; 0 failed; 0 ignored')
        self.reg['classes'][10] = {'id': 'backup-leaks', 'status': 'pending', 'open': ['P9.01'], 'evidence': [self.EV]}
        self.reg['classes'][1]['evidence'] = [{'gate': 'vulns:check', 'network': True}]
        self.save()
        self.assertEqual(quiet_run(self.root, final=False), 0)
        self.assertEqual(quiet_run(self.root, final=True), 1)


class RealRepository(unittest.TestCase):
    def test_the_repository_registry_and_scans_pass(self):
        found = security.check(REPO) + security.scan(REPO)
        self.assertEqual(found, [], '\n'.join(found))

    def test_open_classes_name_real_follow_ups(self):
        reg = security.registry(REPO)
        status = {c['id']: c['status'] for c in reg['classes']}
        self.assertEqual(status['pen-test'], 'manual')  # an external test: never marked covered by this suite


if __name__ == '__main__':
    unittest.main(verbosity=1)
