#!/usr/bin/env python3
"""invariants_check.py regression test (proof by violation): `python3 test_invariants_check.py`.

Builds a git-initialised fake repo that contains every allowlisted case (Capacitor-generated
Swift/Java, the `terminology-ok` marker, `internal_comments.body_enc`, the checker's own files),
asserts it is clean, then injects one deliberate violation per rule, asserts the gate fails and
names the rule, reverts and asserts clean again.

This file is path-allowlisted in the checker; secret-like fixtures are still assembled by
concatenation so that no literal token ever sits in the repository.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
TERM = 'open' + ' source'
PRIV = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
GH_TOKEN = 'gh' + 'p_' + 'aB3' * 12
AWS_ID = 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP'
GOOGLE_KEY = 'AI' + 'za' + 'Sy' + 'aB3_-' * 6 + 'xyz'
SK_KEY = 's' + 'k-' + 'proj' + 'Ab12Cd34Ef56Gh78Ij90'
GMAIL_HOST = 'gmail.' + 'googleapis.com'
GRAPH_HOST = 'graph.' + 'microsoft.com'

CLEAN_MIGRATION = """-- messages never carry a body column (I-06)
CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  subject_enc bytea,            -- encrypted subject, allowed
  size integer NOT NULL,
  flags text[] NOT NULL DEFAULT '{}',
  CONSTRAINT messages_size CHECK (size >= 0)
);
CREATE TABLE internal_comments (
  id uuid PRIMARY KEY,
  thread_id uuid NOT NULL,
  body_enc bytea NOT NULL,      /* allowed by blueprint §9.4 */
  created_at timestamptz NOT NULL
);
CREATE TABLE ai_usage (id uuid PRIMARY KEY, prompt_tokens integer, completion_tokens integer);
"""

FILES = {
    'README.md': '# ToWhom\n\nToWhom is source-available and self-hostable.\n'
                 f'Never call it "{TERM}". <!-- terminology-ok -->\n',
    'CONTRIBUTING.md': '# Contributing\nA signed CLA is required.\n',
    'SECURITY.md': '# Security\nReport privately.\n',
    'docs/README.md': '# Docs\n',
    'docs/adr/0014-license.md': f'# ADR-0014\nNot {TERM}.\n',
    'docs/reference/decisions.md': f'Rule: never "{TERM}".\n',
    'docs/self-hosting/licensing.md': f'Not OSI-approved {TERM}.\n',
    'docs/blueprint/email-client-blueprint-v2.0.md': f'never "{TERM}" … {GMAIL_HOST} is removed\n',
    'docs/architecture/providers.md': 'Gmail uses imap.gmail.com:993 (IMAP).\n',
    'package.json': json.dumps({'name': 'towhom', 'private': True,
                                'description': 'source-available, self-hostable email client'}, indent=2),
    'apps/client/package.json': json.dumps({'name': 'client', 'dependencies': {'react': '18.3.1'},
                                            'devDependencies': {'vitest': '2.1.0'}}, indent=2),
    'apps/client/src/features/inbox/Inbox.tsx': 'export const Inbox = () => null;\n',
    'apps/client/src/locales/en.json': '{"title": "Inbox"}\n',
    'apps/shell-electron/package.json': json.dumps({'name': 'shell-electron', 'devDependencies': {'electron': '33.0.0'}}),
    'apps/shell-electron/src/main.ts': 'import { app } from "electron";\n',
    'apps/shell-capacitor/capacitor.config.ts': 'export default { appId: "app.towhom" };\n',
    'apps/shell-capacitor/ios/App/App/AppDelegate.swift': 'import UIKit\n',
    'apps/shell-capacitor/android/app/src/main/java/app/towhom/MainActivity.java': 'class MainActivity {}\n',
    'apps/shell-capacitor/android/app/build.gradle.kts': 'plugins {}\n',
    'backend/Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
    'backend/crates/provider-imap/Cargo.toml': '[package]\nname = "provider-imap"\n[dependencies]\ntokio = "1"\n',
    'backend/crates/provider-imap/src/lib.rs': 'const GMAIL_IMAP: &str = "imap.gmail.com";\n',
    'backend/migrations/0001_init.sql': CLEAN_MIGRATION,
    'models/evaluator/run.py': 'import onnxruntime  # backend-side evaluation, not the client\n',
    'infra/compose/.env.example': 'DATABASE_URL=postgres://towhom:changeme@localhost:5432/towhom\n'
                                  'SESSION_SECRET=change-me-to-a-random-value\nENCRYPTION_KEY=\n'
                                  'DATA_DIR=/var/lib/towhom/data/attachments/cache\n',
    'infra/scripts/README.md': 'Gates are source-available tooling.\n',
}


def pkg(path, **sections):
    base = json.loads(FILES[path])
    for k, v in sections.items():
        base.setdefault(k, {}).update(v)
    return {path: json.dumps(base, indent=2)}


def append(path, text):
    return {path: FILES.get(path, '') + text}


VIOLATIONS = [
    # INV-LANG
    ('INV-LANG', 'Dart file', {'apps/client/lib/main.dart': 'void main() {}\n'}),
    ('INV-LANG', 'pubspec.yaml', {'pubspec.yaml': 'name: app\n'}),
    ('INV-LANG', 'hand-written Swift outside generated ios/', {'tools/Helper.swift': 'import Foundation\n'}),
    ('INV-LANG', 'Kotlin in the Capacitor shell but outside android/', {'apps/shell-capacitor/src/Plugin.kt': 'class P\n'}),
    ('INV-LANG', 'C++ addon in the Electron shell', {'apps/shell-electron/native/addon.cpp': 'int x;\n'}),
    ('INV-LANG', 'C# anywhere', {'backend/tools/Gen.cs': 'class G {}\n'}),
    ('INV-LANG', 'Rust on the client (.rs)', {'apps/client/core/lib.rs': 'fn main() {}\n'}),
    ('INV-LANG', 'Rust on the client (Cargo.toml)', {'apps/client/src-tauri/Cargo.toml': '[package]\nname = "x"\n'}),
    # INV-SHELL
    ('INV-SHELL', 'TSX in the Electron shell', {'apps/shell-electron/src/Window.tsx': 'export {}\n'}),
    ('INV-SHELL', 'features/ in the Capacitor shell', {'apps/shell-capacitor/src/features/inbox.ts': 'export {}\n'}),
    ('INV-SHELL', 'screens/ in the Electron shell', {'apps/shell-electron/screens/home.js': 'export {}\n'}),
    ('INV-SHELL', 'components/ in the Capacitor shell', {'apps/shell-capacitor/components/b.ts': 'export {}\n'}),
    # INV-CLIENT-AI
    ('INV-CLIENT-AI', 'onnxruntime-web in apps/client', pkg('apps/client/package.json', dependencies={'onnxruntime-web': '1.20.0'})),
    ('INV-CLIENT-AI', '@tensorflow/tfjs-node in root devDependencies', pkg('package.json', devDependencies={'@tensorflow/tfjs-node': '4.0.0'})),
    ('INV-CLIENT-AI', '@mediapipe/tasks-text as peer dependency', pkg('apps/client/package.json', peerDependencies={'@mediapipe/tasks-text': '0.10.0'})),
    ('INV-CLIENT-AI', '@huggingface/transformers in a shell', pkg('apps/shell-electron/package.json', dependencies={'@huggingface/transformers': '3.0.0'})),
    ('INV-CLIENT-AI', '@wllama/wllama optional dependency', pkg('apps/client/package.json', optionalDependencies={'@wllama/wllama': '2.0.0'})),
    # INV-PROVIDER
    ('INV-PROVIDER', 'googleapis npm package', pkg('apps/client/package.json', dependencies={'googleapis': '144.0.0'})),
    ('INV-PROVIDER', '@azure/msal-node anywhere', {'tools/admin/package.json': json.dumps({'dependencies': {'@azure/msal-node': '2.0.0'}})}),
    ('INV-PROVIDER', 'graph-rs-sdk crate', append('backend/crates/provider-imap/Cargo.toml', 'graph-rs-sdk = "2"\n')),
    ('INV-PROVIDER', 'google-gmail1 crate table', append('backend/crates/provider-imap/Cargo.toml', '[dependencies.google-gmail1]\nversion = "5"\n')),
    ('INV-PROVIDER', 'Gmail REST host in Rust', append('backend/crates/provider-imap/src/lib.rs', f'const U: &str = "https://{GMAIL_HOST}/gmail/v1";\n')),
    ('INV-PROVIDER', 'Graph host in TypeScript', {'apps/client/src/sync/graph.ts': f'fetch("https://{GRAPH_HOST}/v1.0/me")\n'}),
    # INV-TERMS
    ('INV-TERMS', 'README.md without marker', append('README.md', f'ToWhom is {TERM}.\n')),
    ('INV-TERMS', 'package.json description', {'package.json': json.dumps({'name': 'towhom', 'description': 'An open-source client'})}),
    ('INV-TERMS', 'standalone OSS in CONTRIBUTING.md', append('CONTRIBUTING.md', 'Thanks to the OSS community.\n')),
    ('INV-TERMS', 'opensource in SECURITY.md', append('SECURITY.md', 'Opensource disclosure.\n')),
    ('INV-TERMS', 'client locale file', {'apps/client/src/locales/tr.json': f'{{"about": "{TERM} e-posta"}}\n'}),
    ('INV-TERMS', 'infra file', {'infra/compose/README.md': f'Deploy the {TERM} stack.\n'}),
    ('INV-TERMS', 'marketing copy', {'marketing/landing.md': f'The {TERM} inbox.\n'}),
    ('INV-TERMS', 'store copy', {'store/en-US/description.txt': f'{TERM}!\n'}),
    # INV-SECRETS
    ('INV-SECRETS', 'private key block', {'infra/deployment/key.pem': PRIV + '\nMIIE\n'}),
    ('INV-SECRETS', 'GitHub token in source', {'apps/client/src/config.ts': f'const t = "{GH_TOKEN}";\n'}),
    ('INV-SECRETS', 'AWS key id in TOML', {'backend/config/dev.toml': f'key = "{AWS_ID}"\n'}),
    ('INV-SECRETS', 'Google API key in docs', append('docs/architecture/providers.md', f'key={GOOGLE_KEY}\n')),
    ('INV-SECRETS', 'sk- key', append('infra/scripts/README.md', f'export KEY={SK_KEY}\n')),
    ('INV-SECRETS', 'hex secret in .env.example', append('infra/compose/.env.example', 'JWT_SECRET=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822c\n')),
    ('INV-SECRETS', 'base64 secret in .env.example', append('infra/compose/.env.example', 'VAULT_KEY="q8Zx3LmN0pR7sT2vW9yB4cD6fG1hJ5kQ"\n')),
    # INV-NO-BODY-COLS
    ('INV-NO-BODY-COLS', 'body column', {'backend/migrations/0002_bad.sql': 'CREATE TABLE drafts (id uuid, body text);\n'}),
    ('INV-NO-BODY-COLS', 'ALTER TABLE ADD raw_mime', {'backend/migrations/0002_bad.sql': 'ALTER TABLE messages ADD COLUMN raw_mime bytea;\n'}),
    ('INV-NO-BODY-COLS', 'prompt column', {'backend/migrations/0002_bad.sql': 'CREATE TABLE ai_requests (\n  id uuid,\n  "prompt" text\n);\n'}),
    ('INV-NO-BODY-COLS', 'embedding column', {'backend/migrations/0002_bad.sql': 'CREATE TABLE vec (id uuid, embedding vector(384));\n'}),
    ('INV-NO-BODY-COLS', 'encrypted body on messages (body_ prefix)', {'backend/migrations/0002_bad.sql': 'ALTER TABLE public.messages ADD body_enc bytea;\n'}),
    ('INV-NO-BODY-COLS', 'rename to body_html', {'backend/migrations/sub/0003.sql': 'ALTER TABLE messages RENAME COLUMN x TO body_html;\n'}),
    ('INV-NO-BODY-COLS', 'attachment bytes', {'backend/migrations/0002_bad.sql': 'CREATE TABLE att (id uuid, attachment_bytes bytea, CONSTRAINT p PRIMARY KEY (id));\n'}),
]


def gate(root):
    return subprocess.run([sys.executable, os.path.join(HERE, 'invariants_check.py'), '--root', root],
                          capture_output=True, text=True)


def write(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w', encoding='utf-8') as f:
        f.write(text)


def main():
    tmp = tempfile.mkdtemp(prefix='towhom-invariants-')
    try:
        root = os.path.join(tmp, 'repo')
        os.makedirs(root)
        subprocess.run(['git', 'init', '-q', root], check=True)
        for rel, text in FILES.items():
            write(root, rel, text)
        # the checker's own rule text must not trigger it (self-exclusion by path)
        for own in ('invariants_check.py', 'test_invariants_check.py'):
            shutil.copy(os.path.join(HERE, own), os.path.join(root, 'infra', 'scripts', own))
        r = gate(root)
        assert r.returncode == 0, 'clean fixture (with all allowlisted cases) must pass:\n' + r.stdout
        assert '1 migration files scanned' in r.stdout, r.stdout
        rules_seen = set()
        for rule, desc, changes in VIOLATIONS:
            originals = {rel: open(os.path.join(root, rel), encoding='utf-8').read()
                         if os.path.exists(os.path.join(root, rel)) else None for rel in changes}
            for rel, text in changes.items():
                write(root, rel, text)
            r = gate(root)
            assert r.returncode != 0, f'{rule} ({desc}) not caught:\n{r.stdout}'
            assert f'✗ {rule} ' in r.stdout, f'{rule} ({desc}) not reported under its rule ID:\n{r.stdout}'
            rules_seen.add(rule)
            for rel, text in originals.items():
                if text is None:
                    os.remove(os.path.join(root, rel))
                else:
                    write(root, rel, text)
            r = gate(root)
            assert r.returncode == 0, f'not clean again after reverting {rule} ({desc}):\n{r.stdout}'
        # a git-ignored file is outside the scan scope; an untracked, not-ignored one is inside
        write(root, '.gitignore', 'scratch/\n')
        write(root, 'scratch/x.dart', 'void main() {}\n')
        assert gate(root).returncode == 0, 'ignored files must not be scanned'
        # outside git the directory walk still finds violations
        shutil.rmtree(os.path.join(root, '.git'))
        write(root, 'apps/client/lib/main.dart', 'void main() {}\n')
        r = gate(root)
        assert r.returncode != 0 and '✗ INV-LANG ' in r.stdout, r.stdout
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    expected = {'INV-LANG', 'INV-SHELL', 'INV-CLIENT-AI', 'INV-PROVIDER', 'INV-TERMS', 'INV-SECRETS', 'INV-NO-BODY-COLS'}
    assert rules_seen == expected, rules_seen
    print(f'invariants_check.py tests passed ({len(VIOLATIONS)} violations caught across {len(expected)} rules)')


if __name__ == '__main__':
    main()
