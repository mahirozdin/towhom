#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Repository-wide invariant scan for ToWhom (`npm run invariants:check`).

Scans every file from `git ls-files -co --exclude-standard` (the whole repository, not a narrow
directory; directory walk outside git). Rules — each hit prints `RULE path:line: message`:

  INV-LANG         I-01  no Dart/Flutter; no hand-written Swift/Kotlin/Java/C#/C++/ObjC outside the
                         Capacitor-generated apps/shell-capacitor/{ios,android}/; no Rust under apps/
  INV-SHELL        I-01  apps/shell-electron/** and apps/shell-capacitor/** (outside generated ios/,
                         android/) hold no UI feature code: no *.tsx/*.jsx, no features/screens/components dirs
  INV-CLIENT-AI    I-02  root + apps/** package.json: no client-side inference packages
  INV-PROVIDER     I-04  no Gmail REST / Microsoft Graph SDKs (any package.json, any Cargo.toml) and no
                         source file calling their API hosts
  INV-LICENSE      I-13  the repository is AGPL-3.0-only (owner decision 2026-12-03):
                         L1 root LICENSE starts with the GNU AGPL v3 header (missing = violation)
                         L2 root package.json license == AGPL-3.0-only; any other package.json /
                            Cargo.toml that declares a license declares exactly AGPL-3.0-only
                         L3 SPDX header `AGPL-3.0-only` in the first 5 lines of every source file
                            (exempt: generated, vendored/third_party, node_modules/target/dist/build,
                            Capacitor-generated ios/android, spikes/**)
                         L4 no stale license wording in public-facing files (exempt: lines carrying
                            the marker `license-history-ok`; history docs are never scanned)
  INV-SECRETS      —     private-key blocks, live-token patterns, real-looking values in .env.example
  INV-NO-BODY-COLS I-06  backend/migrations/**/*.sql: no columns that persist bodies, raw MIME,
                         attachment bytes, prompts/completions or embeddings

The rule definitions below would match themselves, so this file and its regression test are
excluded by explicit path where a rule scans text (lesson: control commands produce false
positives on the text of the rule itself).

Usage: invariants_check.py [--root DIR] [--json]      Exit: 0 clean · 1 violation(s)
Stdlib only.
"""
import argparse
import json
import math
import os
import re
import subprocess
import sys

SELF = 'infra/scripts/invariants_check.py'
SELF_TEST = 'infra/scripts/test_invariants_check.py'
SELF_FILES = {SELF, SELF_TEST}
WALK_SKIP_DIRS = {'.git', 'node_modules', '.setup', '.faz', 'target', 'dist', 'build'}
MAX_TEXT_BYTES = 2 * 1024 * 1024

# ── INV-LANG / INV-SHELL ─────────────────────────────────────────────────────────────────
CAP_GENERATED = ('apps/shell-capacitor/ios/', 'apps/shell-capacitor/android/')
SHELLS = ('apps/shell-electron/', 'apps/shell-capacitor/')
NATIVE_EXT = ('.swift', '.kt', '.kts', '.java', '.cs', '.cpp', '.cc', '.mm', '.m')
UI_DIRS = {'features', 'screens', 'components'}

# ── INV-CLIENT-AI / INV-PROVIDER ─────────────────────────────────────────────────────────
DEP_SECTIONS = ('dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies',
                'bundleDependencies', 'bundledDependencies', 'overrides', 'resolutions')
CLIENT_AI_DENY = [
    ('onnxruntime-web', False), ('onnxruntime-node', False), ('@xenova/transformers', False),
    ('@huggingface/transformers', False), ('@tensorflow/tfjs', True), ('@mlc-ai/web-llm', False),
    ('@mediapipe/tasks-', True), ('ml5', False), ('brain.js', False), ('wllama', False),
    ('@wllama/', True),
]  # (name, prefix-match)
PROVIDER_NPM_DENY = [
    ('googleapis', False), ('@googleapis/gmail', False), ('@microsoft/microsoft-graph-client', False),
    ('@azure/msal-', True),
]
PROVIDER_CRATES = ('google-gmail1', 'graph-rs-sdk')
PROVIDER_HOSTS = re.compile(r'gmail\.googleapis\.com|graph\.microsoft\.com', re.I)
SOURCE_EXT = ('.rs', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.py')

# ── INV-LICENSE ──────────────────────────────────────────────────────────────────────────
LICENSE_ID = 'AGPL-3.0-only'
LICENSE_HEADER = ('GNU AFFERO GENERAL PUBLIC LICENSE', 'Version 3, 19 November 2007')
LICENSE_HEAD_LINES = 3          # L1: the header must sit in the first non-empty lines
SPDX_RE = re.compile(r'SPDX-License-Identifier:\s*([^\s*/>-][^\s*/>]*)')
SPDX_HEAD_LINES = 5             # L3
SPDX_EXT = ('.py', '.sh', '.rs', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.sql')
SPDX_WORKFLOW_RE = re.compile(r'^\.github/workflows/[^/]+\.ya?ml$')
EXEMPT_SEGMENTS = {'generated', 'node_modules', 'target', 'dist', 'build', 'vendor', 'third_party'}
SPDX_EXEMPT_PREFIX = CAP_GENERATED + ('spikes/',)
STALE_RE = re.compile(r'source[\s-]+available|fair[\s-]+code|all\s+rights\s+reserved', re.I)
STALE_MARKER = 'license-history-ok'
STALE_ROOT_FILES = {'README.md', 'package.json', 'CONTRIBUTING.md', 'SECURITY.md', 'NOTICE', 'docs/README.md'}
STALE_NEVER = ('docs/blueprint/', 'docs/adr/', 'docs/reference/')
STALE_NEVER_FILES = {'docs/self-hosting/licensing.md'} | SELF_FILES

# ── INV-SECRETS ──────────────────────────────────────────────────────────────────────────
SECRET_PATTERNS = [
    ('private key block', re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----')),
    ('GitHub token', re.compile(r'\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b')),
    ('GitHub fine-grained token', re.compile(r'\bgithub_pat_[A-Za-z0-9_]{50,}')),
    ('API secret key (sk-…)', re.compile(r'\bsk-[A-Za-z0-9_-]{20,}')),
    ('Stripe live key', re.compile(r'\b(?:sk|rk)_live_[A-Za-z0-9]{20,}')),
    ('AWS access key id', re.compile(r'\bAKIA[0-9A-Z]{16}\b')),
    ('Google API key', re.compile(r'\bAIza[0-9A-Za-z_-]{35}')),
    ('Slack token', re.compile(r'\bxox[baprs]-[A-Za-z0-9-]{10,}')),
]
SECRETS_ALLOW = {SELF_TEST}  # fixtures of the regression test (built by concatenation anyway)
PLACEHOLDER_RE = re.compile(r'change.?me|example|placeholder|your|dummy|test|sample|xxx|<|\$\{|todo', re.I)

# ── INV-NO-BODY-COLS ─────────────────────────────────────────────────────────────────────
FORBIDDEN_COLS = {'body', 'body_text', 'body_html', 'raw_mime', 'mime_raw', 'attachment_bytes',
                  'prompt', 'prompt_text', 'completion_text', 'embedding'}
FORBIDDEN_COL_PREFIX = 'body_'   # an encrypted body is still a body (I-06) …
COL_ALLOW = {'internal_comments.body_enc'}  # … except the blueprint's internal comments (§9.4)
SQL_NON_COLUMN = {'constraint', 'primary', 'foreign', 'unique', 'check', 'exclude', 'like'}


def default_root():
    return os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))


def list_files(root):
    try:
        top = subprocess.run(['git', '-C', root, 'rev-parse', '--show-toplevel'], capture_output=True, text=True)
        r = subprocess.run(['git', '-C', root, 'ls-files', '-co', '--exclude-standard', '-z'],
                           capture_output=True, text=True)
        if top.returncode == 0 and r.returncode == 0 and \
                os.path.realpath(top.stdout.strip()) == os.path.realpath(root):
            return sorted({f for f in r.stdout.split('\0') if f and os.path.isfile(os.path.join(root, f))})
    except OSError:
        pass
    out = []
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in WALK_SKIP_DIRS]
        out += [os.path.relpath(os.path.join(d, f), root).replace(os.sep, '/') for f in files]
    return sorted(out)


def read_text(root, rel):
    p = os.path.join(root, rel)
    try:
        if os.path.getsize(p) > MAX_TEXT_BYTES:
            return None
        with open(p, 'rb') as f:
            data = f.read()
    except OSError:
        return None
    if b'\0' in data[:8192]:
        return None
    return data.decode('utf-8', errors='replace')


def line_of(text, needle):
    for n, l in enumerate(text.splitlines(), 1):
        if needle in l:
            return n
    return 1


class Hits:
    def __init__(self):
        self.items = []

    def add(self, rule, path, line, msg):
        self.items.append(dict(rule=rule, path=path, line=line, msg=msg))


def check_lang_shell(files, hits):
    for f in files:
        low = f.lower()
        base = os.path.basename(low)
        if low.endswith('.dart') or base == 'pubspec.yaml':
            hits.add('INV-LANG', f, 1, 'Flutter/Dart is removed from the product (I-01)')
        if low.endswith(NATIVE_EXT) and not f.startswith(CAP_GENERATED):
            hits.add('INV-LANG', f, 1, 'hand-written native code outside the Capacitor-generated '
                                       'ios/ android/ projects needs an owner-approved ADR (I-01)')
        if f.startswith('apps/') and (low.endswith('.rs') or base == 'cargo.toml'):
            hits.add('INV-LANG', f, 1, 'no Rust on the client (I-01)')
        if f.startswith(SHELLS) and not f.startswith(CAP_GENERATED):
            if low.endswith(('.tsx', '.jsx')):
                hits.add('INV-SHELL', f, 1, 'UI code in a shell; feature code belongs in apps/client (I-01)')
            dirs = set(f.split('/')[2:-1])
            bad = sorted(dirs & UI_DIRS)
            if bad:
                hits.add('INV-SHELL', f, 1, f'"{bad[0]}/" directory in a shell; feature code belongs in apps/client (I-01)')


def denied(name, denylist):
    for d, prefix in denylist:
        if (prefix and name.startswith(d)) or name == d:
            return True
    return False


def dep_names(pkg):
    for sec in DEP_SECTIONS:
        v = pkg.get(sec)
        if isinstance(v, dict):
            for k in v:
                yield sec, k
        elif isinstance(v, list):
            for k in v:
                if isinstance(k, str):
                    yield sec, k


def check_manifests(root, files, hits):
    for f in files:
        base = os.path.basename(f)
        if base == 'package.json':
            text = read_text(root, f) or ''
            try:
                pkg = json.loads(text)
            except ValueError as e:
                hits.add('INV-PARSE', f, 1, f'invalid JSON: {e}')
                continue
            if not isinstance(pkg, dict):
                continue
            client_scope = f == 'package.json' or f.startswith('apps/')
            for sec, name in dep_names(pkg):
                if client_scope and denied(name, CLIENT_AI_DENY):
                    hits.add('INV-CLIENT-AI', f, line_of(text, f'"{name}"'),
                             f'{sec}: "{name}" — no model inference on the client (I-02)')
                if denied(name, PROVIDER_NPM_DENY):
                    hits.add('INV-PROVIDER', f, line_of(text, f'"{name}"'),
                             f'{sec}: "{name}" — providers are IMAP/SMTP and JMAP only (I-04)')
        elif base == 'Cargo.toml':
            text = read_text(root, f) or ''
            for n, line in enumerate(text.splitlines(), 1):
                code = line.split('#', 1)[0]
                for c in PROVIDER_CRATES:
                    if re.match(rf'^\s*["\']?{re.escape(c)}["\']?\s*=', code) or \
                            re.match(rf'^\s*\[[^\]]*dependencies\.["\']?{re.escape(c)}["\']?\]', code) or \
                            re.search(rf'\bpackage\s*=\s*["\']{re.escape(c)}["\']', code):
                        hits.add('INV-PROVIDER', f, n, f'crate "{c}" — providers are IMAP/SMTP and JMAP only (I-04)')


def check_provider_hosts(root, files, hits):
    for f in files:
        if f in SELF_FILES or not f.lower().endswith(SOURCE_EXT):
            continue
        text = read_text(root, f)
        if text is None:
            continue
        for n, line in enumerate(text.splitlines(), 1):
            m = PROVIDER_HOSTS.search(line)
            if m:
                hits.add('INV-PROVIDER', f, n, f'API host "{m.group(0)}" — no Gmail REST / Microsoft Graph (I-04)')


def read_head(root, rel, n):
    """First n lines of a file regardless of its size (L1/L3 headers)."""
    try:
        with open(os.path.join(root, rel), 'rb') as f:
            data = f.read(8192)
    except OSError:
        return None
    if b'\0' in data:
        return None
    return data.decode('utf-8', errors='replace').splitlines()[:n]


def generated_or_vendored(f):
    return bool(set(f.split('/')[:-1]) & EXEMPT_SEGMENTS) or f.startswith(CAP_GENERATED)


def check_license_file(root, files, hits):
    """L1: the root LICENSE is the GNU AGPL v3 text (a missing required input is a failure)."""
    if 'LICENSE' not in files:
        hits.add('INV-LICENSE', 'LICENSE', 1, f'L1 license file missing — the repository is {LICENSE_ID} (I-13)')
        return
    text = read_text(root, 'LICENSE') or ''
    head = [(n, l) for n, l in enumerate(text.splitlines(), 1) if l.strip()][:LICENSE_HEAD_LINES]
    joined = ' '.join(' '.join(l.split()) for _, l in head)
    missing = [h for h in LICENSE_HEADER if h not in joined]
    if missing:
        hits.add('INV-LICENSE', 'LICENSE', head[0][0] if head else 1,
                 f'L1 license file does not start with the GNU AGPL v3 header (missing "{missing[0]}") (I-13)')


def cargo_licenses(text):
    """(line, key, value) for license declarations in [package] / [workspace.package]."""
    table = ''
    for n, line in enumerate(text.splitlines(), 1):
        code = line.split('#', 1)[0].strip()
        m = re.match(r'^\[\s*([^\]]+?)\s*\]$', code)
        if m:
            table = m.group(1).replace('"', '').replace("'", '')
            continue
        if table not in ('package', 'workspace.package'):
            continue
        m = re.match(r'^(license(?:-file)?)(\.workspace)?\s*=\s*(.*)$', code)
        if not m:
            continue
        key, ws, val = m.group(1), m.group(2), m.group(3).strip()
        if ws or re.fullmatch(r'\{\s*workspace\s*=\s*true\s*\}', val):
            continue  # inherits the workspace license, which is checked where it is declared
        yield n, key, val.strip('"\'')


def check_license_manifests(root, files, hits):
    """L2: manifests declare AGPL-3.0-only (root package.json must; others only if they declare)."""
    if 'package.json' not in files:
        hits.add('INV-LICENSE', 'package.json', 1, f'L2 root package.json missing — it must declare "license": "{LICENSE_ID}" (I-13)')
    for f in files:
        base = os.path.basename(f)
        if base not in ('package.json', 'Cargo.toml') or generated_or_vendored(f):
            continue
        text = read_text(root, f) or ''
        if base == 'package.json':
            try:
                pkg = json.loads(text)
            except ValueError:
                continue  # reported as INV-PARSE by check_manifests
            if not isinstance(pkg, dict):
                continue
            if 'licenses' in pkg:
                hits.add('INV-LICENSE', f, line_of(text, '"licenses"'),
                         f'L2 deprecated "licenses" field — declare "license": "{LICENSE_ID}" (I-13)')
            if f == 'package.json' and pkg.get('license') != LICENSE_ID:
                hits.add('INV-LICENSE', f, line_of(text, '"license"'),
                         f'L2 root manifest license is {json.dumps(pkg.get("license"))}, expected "{LICENSE_ID}" (I-13)')
            elif f != 'package.json' and 'license' in pkg and pkg['license'] != LICENSE_ID:
                hits.add('INV-LICENSE', f, line_of(text, '"license"'),
                         f'L2 manifest license is {json.dumps(pkg["license"])}, expected "{LICENSE_ID}" (I-13)')
        else:
            for n, key, val in cargo_licenses(text):
                if key == 'license-file' or val != LICENSE_ID:
                    hits.add('INV-LICENSE', f, n, f'L2 crate {key} = "{val}", expected license = "{LICENSE_ID}" (I-13)')


def spdx_scope(f):
    if not (f.lower().endswith(SPDX_EXT) or SPDX_WORKFLOW_RE.match(f)):
        return False
    return not (generated_or_vendored(f) or f.startswith(SPDX_EXEMPT_PREFIX))


def check_spdx(root, files, hits):
    """L3: every hand-written source file carries the SPDX header in its first lines."""
    for f in files:
        if not spdx_scope(f):
            continue
        head = read_head(root, f, SPDX_HEAD_LINES) or []
        ids = [(n, m.group(1)) for n, l in enumerate(head, 1) for m in [SPDX_RE.search(l)] if m]
        if not ids:
            hits.add('INV-LICENSE', f, 1, f'L3 no "SPDX-License-Identifier: {LICENSE_ID}" in the first '
                                          f'{SPDX_HEAD_LINES} lines (I-13)')
        elif all(i != LICENSE_ID for _, i in ids):
            hits.add('INV-LICENSE', f, ids[0][0], f'L3 SPDX identifier "{ids[0][1]}", expected "{LICENSE_ID}" (I-13)')


def stale_scope(f):
    if f in STALE_NEVER_FILES or f.startswith(STALE_NEVER):
        return False
    if f in STALE_ROOT_FILES:
        return True
    if f.startswith('apps/') and not generated_or_vendored(f):
        return True
    parts = f.split('/')[:-1]
    return 'marketing' in parts or 'store' in parts


def check_stale_wording(root, files, hits):
    """L4: no pre-AGPL license wording in public-facing copy."""
    for f in files:
        if not stale_scope(f):
            continue
        text = read_text(root, f)
        if text is None:
            continue
        for n, line in enumerate(text.splitlines(), 1):
            if STALE_MARKER in line:
                continue
            m = STALE_RE.search(line)
            if m:
                hits.add('INV-LICENSE', f, n, f'L4 stale license wording "{m.group(0)}" — ToWhom is open source '
                                              f'under {LICENSE_ID} (I-13; history: mark the line `{STALE_MARKER}`)')


def entropy(s):
    counts = {}
    for ch in s:
        counts[ch] = counts.get(ch, 0) + 1
    return -sum(c / len(s) * math.log2(c / len(s)) for c in counts.values())


def looks_secret(value):
    v = value.strip().strip('"\'')
    if len(v) < 24 or PLACEHOLDER_RE.search(v):
        return False
    if re.fullmatch(r'[0-9a-fA-F]+', v):
        return bool(re.search(r'\d', v) and re.search(r'[a-fA-F]', v)) and entropy(v) >= 3.0
    if re.fullmatch(r'[A-Za-z0-9+/_=-]+', v):
        classes = sum(bool(re.search(p, v)) for p in (r'[a-z]', r'[A-Z]', r'\d'))
        return classes == 3 and entropy(v) >= 3.5
    return False


def check_secrets(root, files, hits):
    for f in files:
        if f in SECRETS_ALLOW:
            continue
        text = read_text(root, f)
        if text is None:
            continue
        for n, line in enumerate(text.splitlines(), 1):
            for label, rx in SECRET_PATTERNS:
                if rx.search(line):
                    hits.add('INV-SECRETS', f, n, f'{label} in a repository file — no secrets in the repository')
        base = os.path.basename(f)
        if base == '.env.example' or base.endswith('.env.example'):
            for n, line in enumerate(text.splitlines(), 1):
                m = re.match(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$', line)
                if m and not line.lstrip().startswith('#') and looks_secret(m.group(2).split(' #')[0]):
                    hits.add('INV-SECRETS', f, n, f'{m.group(1)} looks like a real secret — .env.example holds placeholders only')


def strip_sql_comments(sql):
    sql = re.sub(r'/\*.*?\*/', lambda m: '\n' * m.group(0).count('\n'), sql, flags=re.S)
    return re.sub(r'--[^\n]*', '', sql)


def ident(tok):
    return tok.strip().strip('"`[]').lower()


def flag_column(f, line, table, col, hits):
    col, table = ident(col), ident(table).split('.')[-1]
    if f'{table}.{col}' in COL_ALLOW:
        return
    if col in FORBIDDEN_COLS or col.startswith(FORBIDDEN_COL_PREFIX):
        hits.add('INV-NO-BODY-COLS', f, line, f'column "{table}.{col}" — the backend never persists bodies, '
                                              f'raw MIME, attachments, prompts/responses or embeddings (I-06)')


def check_migrations(root, files, hits):
    migs = [f for f in files if f.startswith('backend/migrations/') and f.lower().endswith('.sql')]
    for f in migs:
        sql = strip_sql_comments(read_text(root, f) or '')
        lineno = lambda pos: sql.count('\n', 0, pos) + 1  # noqa: E731
        for m in re.finditer(r'\bcreate\s+(?:(?:global|local)\s+)?(?:temp(?:orary)?\s+|unlogged\s+)?table\s+'
                             r'(?:if\s+not\s+exists\s+)?([\w."]+)\s*\(', sql, re.I):
            depth, i, start = 1, m.end(), m.end()
            parts = []
            while i < len(sql) and depth:
                ch = sql[i]
                if ch == '(':
                    depth += 1
                elif ch == ')':
                    depth -= 1
                    if depth == 0:
                        parts.append((start, i))
                elif ch == ',' and depth == 1:
                    parts.append((start, i))
                    start = i + 1
                i += 1
            for s, e in parts:
                chunk = sql[s:e]
                tm = re.match(r'\s*("[^"]+"|[\w]+)', chunk)
                if not tm or tm.group(1).lower() in SQL_NON_COLUMN:
                    continue
                flag_column(f, lineno(s + tm.start(1)), m.group(1), tm.group(1), hits)
        for m in re.finditer(r'\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([\w."]+)\s+(.*?);', sql, re.I | re.S):
            table, body = m.group(1), m.group(2)
            for cm in re.finditer(r'\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?("[^"]+"|\w+)', body, re.I):
                if cm.group(1).lower() not in SQL_NON_COLUMN:
                    flag_column(f, lineno(m.start(2) + cm.start(1)), table, cm.group(1), hits)
            for cm in re.finditer(r'\brename\s+(?:column\s+)?[\w"]+\s+to\s+("[^"]+"|\w+)', body, re.I):
                flag_column(f, lineno(m.start(2) + cm.start(1)), table, cm.group(1), hits)
    return len(migs)


def main():
    ap = argparse.ArgumentParser(description='ToWhom repository-wide invariant scan')
    ap.add_argument('--root', default=default_root())
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    root = os.path.abspath(a.root)
    files = list_files(root)
    if not files:
        print(f'✗ invariants:check: no files found under {root} — nothing scanned is not a pass')
        return 1
    hits = Hits()
    check_lang_shell(files, hits)
    check_manifests(root, files, hits)
    check_provider_hosts(root, files, hits)
    check_license_file(root, files, hits)
    check_license_manifests(root, files, hits)
    check_spdx(root, files, hits)
    check_stale_wording(root, files, hits)
    check_secrets(root, files, hits)
    n_mig = check_migrations(root, files, hits)
    if a.json:
        print(json.dumps(dict(files=len(files), migrations=n_mig, hits=hits.items), ensure_ascii=False))
        return 1 if hits.items else 0
    rules = ['INV-LANG', 'INV-SHELL', 'INV-CLIENT-AI', 'INV-PROVIDER', 'INV-LICENSE', 'INV-SECRETS',
             'INV-NO-BODY-COLS', 'INV-PARSE']
    for r in rules:
        rh = [h for h in hits.items if h['rule'] == r]
        if rh:
            print(f'✗ {r}: {len(rh)} hit(s)')
            for h in rh:
                print(f"    ✗ {r} {h['path']}:{h['line']}: {h['msg']}")
        elif r != 'INV-PARSE':
            extra = f' ({n_mig} migration files scanned)' if r == 'INV-NO-BODY-COLS' else ''
            print(f'✓ {r}{extra}')
    if hits.items:
        print(f'✗ invariants:check FAILED: {len(hits.items)} hit(s) in {len(files)} files')
        return 1
    print(f'✓ invariants:check: {len(files)} files scanned, 0 hits')
    return 0


if __name__ == '__main__':
    sys.exit(main())
