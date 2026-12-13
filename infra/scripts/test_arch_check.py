#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""arch_check.py regression test (proof by violation, P4.11): `python3 test_arch_check.py`.

Builds a fake repository with a backend crate graph and client feature files that hold every allowed
case (decision-engine → domain, façades → domain/tenancy/billing, a type-only import of the generated
client, a feature that reads data through src/store, the word "fetch" in comments and strings), asserts
it is clean, then injects one deliberate violation per rule (I-05 direct and transitive, LLM crate,
I-11 façade → storage/provider/database driver, features → fetch/WebSocket/IndexedDB/HTTP package/
sync engine; I-10 storage/vault-open outside connection-manager, provider_secrets SQL outside the vault
module), asserts the gate fails and names the rule, reverts and asserts clean again. It also
runs the gate on the real repository, which must be clean.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, 'arch_check.py')
REPO = os.path.abspath(os.path.join(HERE, '..', '..'))

CRATES = ['domain', 'mime', 'provider-core', 'provider-imap', 'storage', 'tenancy', 'billing',
          'decision-engine', 'ai-gateway', 'server-api', 'agent-api', 'events', 'connection-manager', 'auth']
CLEAN_DEPS = {
    'decision-engine': '[dependencies]\ndomain = { path = "../domain" }\nreqwest = "0.12"\n',
    'server-api': '[dependencies]\ndomain = { path = "../domain" }\ntenancy = { path = "../tenancy" }\n'
                  'serde = "1.0"\n',
    'agent-api': '[dependencies]\ndomain = { path = "../domain" }\nbilling = { path = "../billing" }\n'
                 '# the service layer owns storage; this comment names storage and sqlx harmlessly\n',
    'events': '[dependencies]\nai-gateway = { path = "../ai-gateway" }\nstorage = { path = "../storage" }\n',
    'storage': '[features]\nharness = ["dep:tokio"]\nvault-open = []\n\n[dependencies]\nsqlx = "0.8"\n',
    'connection-manager': '[dependencies]\nstorage = { path = "../storage", features = ["vault-open"] }\n'
                          '[dev-dependencies]\nstorage = { path = "../storage", features = ["harness", "vault-open"] }\n',
    'auth': '[dev-dependencies]\nstorage = { path = "../storage", features = ["harness"] }\n'
            '[dependencies]\ndomain = { path = "../domain" }\n',
}
CLEAN_VAULT = ('// SPDX-License-Identifier: AGPL-3.0-only\n'
               'pub const SQL: &str = "DELETE FROM provider_secrets WHERE mailbox_account_id = $1";\n')
CLEAN_STORAGE_LIB = ('//! `provider_secrets` is reachable only by the vault role; never SELECT from provider_secrets here.\n'
                     'pub const VAULT_TABLES: &[&str] = &["provider_secrets"];\n'
                     'fn f<\'a>(x: &\'a str) -> &\'a str { x }\n')
CLEAN_TEST_FIXTURE = 'const F: &str = "INSERT INTO provider_secrets (id) VALUES (1)";\n'

CLEAN_FEATURE = """// SPDX-License-Identifier: AGPL-3.0-only
// Inbox list: data comes from the query/state layer; never fetch() here.
import { useInbox } from '../../store/inbox';
import type { ErrorBody } from '../../generated/api';
import { useT } from '../../i18n';
/* a WebSocket lives in the sync engine, not here */
export const label = 'fetch(later)';
export function useInboxView(): ErrorBody | null { useT(); useInbox(); return null; }
"""
FEATURE_TEST = "import { fetchMock } from 'x';\nfetch('/api/v1');\n"


def write(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w') as f:
        f.write(text)


def make_repo(root):
    write(root, 'backend/Cargo.toml', '[workspace]\nmembers = [%s]\n' %
          ', '.join(f'"crates/{c}"' for c in CRATES))
    for c in CRATES:
        write(root, f'backend/crates/{c}/Cargo.toml',
              f'[package]\nname = "{c}"\nversion = "0.0.0"\n\n' + CLEAN_DEPS.get(c, ''))
    write(root, 'backend/crates/storage/src/vault.rs', CLEAN_VAULT)
    write(root, 'backend/crates/storage/src/lib.rs', CLEAN_STORAGE_LIB)
    write(root, 'backend/crates/tenancy/tests/mailbox.rs', CLEAN_TEST_FIXTURE)
    write(root, 'backend/crates/tenancy/src/harness.rs', 'const G: &str = "REVOKE ALL ON provider_secrets FROM x";\n')
    write(root, 'apps/client/src/features/inbox/InboxView.tsx', CLEAN_FEATURE)
    write(root, 'apps/client/src/features/inbox/InboxView.test.tsx', FEATURE_TEST)
    write(root, 'apps/client/src/app/backendStatus.ts', "export const f = () => fetch('/api/health');\n")
    write(root, 'apps/client/src/sync/engine.ts', 'export const ws = new WebSocket("wss://x");\n')


def run(root):
    r = subprocess.run([sys.executable, SCRIPT, '--root', root, '--json'], capture_output=True, text=True)
    data = json.loads(r.stdout)
    return r.returncode, data['hits'], data


def append(root, rel, text):
    with open(os.path.join(root, rel), 'a') as f:
        f.write(text)


def assert_clean(root, ctx):
    code, hits, _ = run(root)
    assert code == 0 and not hits, (ctx, hits)


# (rule, file, text appended to it, expected substring of the message)
VIOLATIONS = [
    ('ARCH-DECISION', 'backend/crates/decision-engine/Cargo.toml',
     'ai-gateway = { path = "../ai-gateway" }\n', 'decision-engine → ai-gateway'),
    ('ARCH-DECISION', 'backend/crates/decision-engine/Cargo.toml',  # transitive through events
     'events = { path = "../events" }\n', 'decision-engine → events → ai-gateway'),
    ('ARCH-DECISION', 'backend/crates/decision-engine/Cargo.toml',  # renamed dependency
     'gw = { package = "ai-gateway", path = "../ai-gateway" }\n', 'ai-gateway'),
    ('ARCH-DECISION', 'backend/crates/decision-engine/Cargo.toml',  # test-only use is still a use
     '\n[dev-dependencies]\nai-gateway = { path = "../ai-gateway" }\n', 'dev-dependencies'),
    ('ARCH-DECISION', 'backend/crates/decision-engine/Cargo.toml',
     '\n[target.\'cfg(unix)\'.dependencies]\nasync-openai = "0.28"\n', 'LLM client crate'),
    ('ARCH-FACADE', 'backend/crates/server-api/Cargo.toml',
     'storage = { path = "../storage" }\n', 'server-api → storage'),
    ('ARCH-FACADE', 'backend/crates/agent-api/Cargo.toml',
     'provider-imap = { path = "../provider-imap" }\n', 'agent-api → provider-imap'),
    ('ARCH-FACADE', 'backend/crates/agent-api/Cargo.toml', 'sqlx = "0.8"\n', 'agent-api → sqlx'),
    ('ARCH-FACADE', 'backend/crates/server-api/Cargo.toml',
     '\n[dependencies.mail]\npackage = "mime"\npath = "../mime"\n', 'server-api → mime'),
    ('ARCH-VAULT', 'backend/crates/auth/Cargo.toml',
     'storage = { path = "../storage", features = ["vault-open"] }\n', 'auth enables storage/vault-open'),
    ('ARCH-VAULT', 'backend/crates/billing/Cargo.toml',  # a dev-dependency still compiles the decrypt path in
     '\n[dev-dependencies]\nstorage = { path = "../storage", features = ["harness", "vault-open"] }\n',
     'dev-dependencies: billing enables storage/vault-open'),
    ('ARCH-VAULT', 'backend/crates/events/Cargo.toml',
     '\n[dependencies.store]\npackage = "storage"\npath = "../storage"\nfeatures = ["vault-open"]\n',
     'events enables storage/vault-open'),
    ('ARCH-VAULT', 'backend/crates/storage/Cargo.toml',  # the test harness must not drag decryption in
     '\n[package.metadata.x]\n', None),
    ('ARCH-VAULT', 'backend/crates/storage/src/lib.rs',
     'pub const Q: &str = "SELECT ciphertext FROM provider_secrets";\n', 'outside backend/crates/storage/src/vault.rs'),
    ('ARCH-VAULT', 'backend/crates/connection-manager/src/lib.rs',
     'const U: &str = "UPDATE provider_secrets SET key_version = 2";\n', 'single reader and writer'),
    ('ARCH-VAULT', 'backend/crates/service/src/lib.rs',  # P13.04: BYOK keys have their own single writer
     'const B: &str = "SELECT ciphertext FROM byok_secrets";\n', 'outside backend/crates/storage/src/vault/byok.rs'),
    ('ARCH-VAULT', 'backend/crates/storage/src/vault.rs',
     'const B: &str = "DELETE FROM byok_secrets";\n', 'SQL on byok_secrets'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',
     "export const load = () => fetch('/api/v1/messages');\n", 'fetch()'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',
     "export const s = new WebSocket('wss://x');\n", 'WebSocket'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',
     "export const db = indexedDB.open('mail');\n", 'IndexedDB'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',
     "export const k = localStorage.getItem('k');\n", 'Web Storage'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',
     "import axios from 'axios';\n", 'imports "axios"'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',
     "import Dexie from 'dexie';\n", 'imports "dexie"'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',
     "import { pull } from '../../sync/engine';\n", 'imports src/sync'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',  # value import of the API client
     "import { HEADERS } from '../../generated/api';\n", 'imports src/generated'),
    ('ARCH-FEATURE', 'apps/client/src/features/inbox/InboxView.tsx',
     "export const lazy = () => import('../../sync/engine');\n", 'imports src/sync'),
]


def test_clean_fixture_and_each_violation():
    with tempfile.TemporaryDirectory() as d:
        make_repo(d)
        assert_clean(d, 'fixture')
        for rule, rel, text, needle in VIOLATIONS:
            path = os.path.join(d, rel)
            original = open(path).read() if os.path.exists(path) else None
            if needle is None:  # storage's harness feature (or default) enables vault-open
                write(d, rel, original.replace('harness = ["dep:tokio"]', 'harness = ["dep:tokio", "vault-open"]'))
                needle = 'storage feature "harness" enables vault-open'
            else:
                write(d, rel, (original or '') + text)
            code, hits, _ = run(d)
            assert code == 1, (rule, rel, text, hits)
            assert any(h['rule'] == rule and needle in h['msg'] and h['path'] == rel for h in hits), \
                (rule, needle, hits)
            if original is None:
                os.remove(path)
            else:
                write(d, rel, original)
            assert_clean(d, f'reverted {rule} {needle}')


def test_new_feature_file_is_scanned():
    with tempfile.TemporaryDirectory() as d:
        make_repo(d)
        write(d, 'apps/client/src/features/settings/api.ts', "export const x = () => fetch('/api/v1/me');\n")
        code, hits, _ = run(d)
        assert code == 1 and hits[0]['path'] == 'apps/client/src/features/settings/api.ts', hits


def test_missing_subject_is_not_a_pass():
    with tempfile.TemporaryDirectory() as d:
        make_repo(d)
        shutil.rmtree(os.path.join(d, 'backend', 'crates', 'decision-engine'))
        code, hits, _ = run(d)
        assert code == 1 and any(h['rule'] == 'ARCH-PARSE' and 'decision-engine' in h['msg'] for h in hits), hits
    with tempfile.TemporaryDirectory() as d:
        code, hits, _ = run(d)
        assert code == 1 and any(h['rule'] == 'ARCH-PARSE' for h in hits), hits


def test_invalid_toml_is_reported():
    with tempfile.TemporaryDirectory() as d:
        make_repo(d)
        append(d, 'backend/crates/server-api/Cargo.toml', 'storage = { path = \n')
        code, hits, _ = run(d)
        assert code == 1 and any(h['rule'] == 'ARCH-PARSE' and 'server-api' in h['path'] for h in hits), hits


def test_real_repository_is_clean():
    code, hits, data = run(REPO)
    assert code == 0 and not hits, hits
    assert data['crates'] >= 17, data


def test_cli_text_output():
    with tempfile.TemporaryDirectory() as d:
        make_repo(d)
        append(d, 'backend/crates/decision-engine/Cargo.toml', 'ai-gateway = { path = "../ai-gateway" }\n')
        r = subprocess.run([sys.executable, SCRIPT, '--root', d], capture_output=True, text=True)
        # The hit points at the offending line: header (3 lines) + blank + [dependencies] + domain + reqwest → 8.
        assert r.returncode == 1 and '✗ ARCH-DECISION backend/crates/decision-engine/Cargo.toml:8:' in r.stdout, r.stdout
        assert 'arch:check FAILED' in r.stdout, r.stdout


def main():
    test_clean_fixture_and_each_violation()
    test_new_feature_file_is_scanned()
    test_missing_subject_is_not_a_pass()
    test_invalid_toml_is_reported()
    test_real_repository_is_clean()
    test_cli_text_output()
    print('arch_check testleri geçti')


if __name__ == '__main__':
    main()
