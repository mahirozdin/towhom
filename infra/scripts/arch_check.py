#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Architecture gates for ToWhom (`npm run arch:check`, P4.11).

Reads the backend crate graph (every `Cargo.toml` under `backend/`, parsed with `tomllib`) and the
client feature sources. Rules — each hit prints `RULE path:line: message`:

  ARCH-DECISION  I-05  `decision-engine` never reaches `ai-gateway`: neither directly nor through
                       another workspace crate, in any dependency section (normal, dev, build,
                       target-specific); and no LLM client crate anywhere in that closure
  ARCH-FACADE    I-11  the REST/MCP façades (`server-api`, `agent-api`) reach mail and data only through
                       the shared service layer: no direct dependency on a provider, sync, MIME or
                       storage crate, and no database driver or mail-protocol crate of their own
  ARCH-FEATURE   I-11  client feature code (`apps/client/src/features/**`) never touches the network or a
                       database: no fetch/XMLHttpRequest/WebSocket/EventSource/sendBeacon, no
                       IndexedDB/Web Storage/Cache Storage/OPFS, no HTTP/socket/DB package, no value
                       import of the sync engine or the generated API client (type-only imports allowed);
                       it goes through the query/state layer (`src/store`) instead
  ARCH-VAULT     I-10  credentials are decrypted only in connection-manager: only that crate enables the
                       `storage` feature `vault-open` (no other crate, no other storage feature or default
                       enables it); every SQL statement on `provider_secrets` in backend sources lives in
                       `backend/crates/storage/src/vault.rs`, and on `byok_secrets` (BYOK keys, P13.04) in
                       `backend/crates/storage/src/vault/byok.rs` (single writer; tests/ fixtures excluded)
  ARCH-PARSE     —     an unreadable Cargo.toml, or the backend workspace without the crates the rules
                       name (a gate that cannot find its subject is not a pass)

Layering source: docs/architecture/overview.md (backend module boundaries) and docs/architecture/client.md
(UI → query/state layer → sync engine / LocalStore). `bin/api` and `bin/worker` are composition roots:
they wire the layers together and hold no request handlers of their own.

Usage: arch_check.py [--root DIR] [--json]      Exit: 0 clean · 1 violation(s)
Stdlib only (Python ≥ 3.11 for tomllib).
"""
import argparse
import json
import os
import re
import sys
import tomllib

DECISION = 'decision-engine'
AI_GATEWAY = 'ai-gateway'
LLM_CRATES = {
    'async-openai', 'openai', 'openai-api-rs', 'openai_dive', 'anthropic', 'anthropic-sdk', 'misanthropy',
    'clust', 'ollama-rs', 'genai', 'llm', 'llm-chain', 'rig-core', 'langchain-rust', 'mistralai-client',
    'google-generative-ai-rs', 'llama-cpp-2', 'llama_cpp', 'candle-transformers', 'mistralrs', 'kalosm',
}
FACADES = ('server-api', 'agent-api')
FACADE_DENY_WORKSPACE = {
    'provider-core', 'provider-imap', 'provider-jmap', 'provider-presets', 'provider-sync',
    'connection-manager', 'storage', 'mime',
}
FACADE_DENY_EXTERNAL = {
    'sqlx', 'tokio-postgres', 'postgres', 'deadpool-postgres', 'bb8-postgres', 'diesel', 'diesel-async',
    'sea-orm', 'sea-query', 'rusqlite', 'redis', 'deadpool-redis',
    'async-imap', 'imap', 'imap-codec', 'imap-next', 'imap-client', 'mail-send', 'lettre', 'jmap-client',
    'mail-parser', 'mailparse',
}

FEATURES = 'apps/client/src/features/'
FEATURE_EXT = ('.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs')
FEATURE_TEST = re.compile(r'\.(?:test|spec)\.[cm]?[jt]sx?$')
NET_DB_GLOBALS = [
    (re.compile(r'\bfetch\s*\('), 'fetch()'),
    (re.compile(r'\bXMLHttpRequest\b'), 'XMLHttpRequest'),
    (re.compile(r'\bWebSocket\b'), 'WebSocket'),
    (re.compile(r'\bEventSource\b'), 'EventSource'),
    (re.compile(r'\bsendBeacon\b'), 'navigator.sendBeacon'),
    (re.compile(r'\b(?:indexedDB|IDBFactory|IDBDatabase)\b'), 'IndexedDB'),
    (re.compile(r'\b(?:localStorage|sessionStorage)\b'), 'Web Storage'),
    (re.compile(r'\bopenDatabase\s*\('), 'WebSQL'),
    (re.compile(r'\bcaches\s*\.'), 'Cache Storage'),
    (re.compile(r'\bnavigator\s*\.\s*storage\b'), 'OPFS (navigator.storage)'),
]
NET_DB_PACKAGES = {
    'axios', 'ky', 'ofetch', 'undici', 'node-fetch', 'cross-fetch', 'isomorphic-fetch', 'superagent',
    'got', 'ws', 'socket.io-client', 'graphql-request', '@capacitor/http', '@capacitor-community/http',
    'dexie', 'idb', 'idb-keyval', 'localforage', 'sql.js', 'wa-sqlite', '@sqlite.org/sqlite-wasm',
    '@capacitor-community/sqlite', 'better-sqlite3', 'pouchdb', 'rxdb',
}
CLIENT_LAYER_DENY = ('sync', 'generated')  # src/<layer>: network and local-store side of the client
SPEC_RE = re.compile(
    r'''(?P<kw>\bimport\s+type\b[^'";]*?\bfrom\s*|\bexport\s+type\b[^'";]*?\bfrom\s*|\bimport\s*\(\s*|'''
    r'''\brequire\s*\(\s*|\bimport\s+[^'";]*?\bfrom\s*|\bexport\s+[^'";]*?\bfrom\s*|\bimport\s*)'''
    r'''(?P<q>['"])(?P<spec>[^'"]+)(?P=q)''', re.S)
DEP_KEYS = ('dependencies', 'dev-dependencies', 'build-dependencies')
VAULT_FEATURE = 'vault-open'
VAULT_DECRYPTOR = 'connection-manager'
VAULT_MODULE = 'backend/crates/storage/src/vault.rs'
VAULT_SQL = re.compile(r'\b(?:insert\s+into|update|delete\s+from|from|join|truncate(?:\s+table)?|copy)\s+'
                       r'(?:public\.)?"?provider_secrets\b', re.I)
BYOK_MODULE = 'backend/crates/storage/src/vault/byok.rs'
BYOK_SQL = re.compile(r'\b(?:insert\s+into|update|delete\s+from|from|join|truncate(?:\s+table)?|copy)\s+'
                      r'(?:public\.)?"?byok_secrets\b', re.I)


def default_root():
    return os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))


class Hits:
    def __init__(self):
        self.items = []

    def add(self, rule, path, line, msg):
        self.items.append(dict(rule=rule, path=path, line=line, msg=msg))


def line_of(text, needle):
    for n, line in enumerate(text.splitlines(), 1):
        if needle in line:
            return n
    return 1


def dep_line(text, key):
    """Line of a dependency entry `key = …` or table `[….dependencies.key]` (1 if not found)."""
    k = re.escape(key)
    rx = re.compile(rf'^\s*(?:["\']?{k}["\']?\s*=|\[[^\]]*dependencies\.["\']?{k}["\']?\s*\])')
    for n, line in enumerate(text.splitlines(), 1):
        if rx.match(line):
            return n
    return line_of(text, key)


def cargo_files(root):
    out = []
    base = os.path.join(root, 'backend')
    for d, dirs, files in os.walk(base):
        dirs[:] = sorted(x for x in dirs if x not in {'target', 'node_modules', '.git'})
        if 'Cargo.toml' in files:
            out.append(os.path.relpath(os.path.join(d, 'Cargo.toml'), root).replace(os.sep, '/'))
    return sorted(out)


def dep_tables(doc):
    """(section, table) for every dependency table, target-specific ones included."""
    tables = [(k, doc.get(k)) for k in DEP_KEYS]
    for target, spec in (doc.get('target') or {}).items():
        if isinstance(spec, dict):
            tables += [(f'target.{target}.{k}', spec.get(k)) for k in DEP_KEYS]
    return [(s, t) for s, t in tables if isinstance(t, dict)]


def deps_of(doc):
    """(section, dependency name as the crate graph sees it) for every dependency table."""
    tables = [(k, doc.get(k)) for k in DEP_KEYS]
    for target, spec in (doc.get('target') or {}).items():
        if isinstance(spec, dict):
            tables += [(f'target.{target}.{k}', spec.get(k)) for k in DEP_KEYS]
    for section, table in tables:
        if not isinstance(table, dict):
            continue
        for key, val in table.items():
            name = val.get('package', key) if isinstance(val, dict) else key
            yield section, key, name


def load_crates(root, hits):
    """package name → dict(path, text, deps=[(section, key, name)])."""
    crates = {}
    for f in cargo_files(root):
        with open(os.path.join(root, f), encoding='utf-8', errors='replace') as fh:
            text = fh.read()
        try:
            doc = tomllib.loads(text)
        except tomllib.TOMLDecodeError as e:
            hits.add('ARCH-PARSE', f, 1, f'invalid TOML: {e}')
            continue
        pkg = doc.get('package')
        if isinstance(pkg, dict) and isinstance(pkg.get('name'), str):
            crates[pkg['name']] = dict(path=f, text=text, doc=doc, deps=list(deps_of(doc)))
    return crates


def check_decision(crates, hits):
    if DECISION not in crates:
        hits.add('ARCH-PARSE', 'backend/Cargo.toml', 1, f'workspace crate "{DECISION}" not found — ARCH-DECISION has no subject')
        return
    # Every hit is reported on decision-engine's own manifest, at the first edge of the offending chain.
    root = crates[DECISION]
    seen, stack = {DECISION: ([DECISION], None)}, [DECISION]
    while stack:
        cur = stack.pop()
        chain0, first = seen[cur]
        for section, key, name in crates[cur]['deps']:
            via, edge = chain0 + [name], first or (section, key)
            chain = ' → '.join(via)
            line = dep_line(root['text'], edge[1])
            if name == AI_GATEWAY:
                hits.add('ARCH-DECISION', root['path'], line,
                         f'{edge[0]}: {chain} — classification never reaches the AI gateway (I-05)')
            elif name in LLM_CRATES:
                hits.add('ARCH-DECISION', root['path'], line,
                         f'{edge[0]}: {chain} — LLM client crate in the decision path (I-05)')
            elif name in crates and name not in seen:
                seen[name] = (via, edge)
                stack.append(name)


def check_facades(crates, hits):
    for facade in FACADES:
        c = crates.get(facade)
        if c is None:
            hits.add('ARCH-PARSE', 'backend/Cargo.toml', 1, f'workspace crate "{facade}" not found — ARCH-FACADE has no subject')
            continue
        for section, key, name in c['deps']:
            if name in FACADE_DENY_WORKSPACE:
                hits.add('ARCH-FACADE', c['path'], dep_line(c['text'], key),
                         f'{section}: {facade} → {name} — REST/MCP reach mail and data only through the shared '
                         f'service layer (I-11)')
            elif name in FACADE_DENY_EXTERNAL:
                hits.add('ARCH-FACADE', c['path'], dep_line(c['text'], key),
                         f'{section}: {facade} → {name} — a façade holds no database or mail-protocol access of '
                         f'its own (I-11)')


def check_vault(root, crates, hits):
    if 'storage' not in crates:
        hits.add('ARCH-PARSE', 'backend/Cargo.toml', 1, 'workspace crate "storage" not found — ARCH-VAULT has no subject')
        return
    for name, c in sorted(crates.items()):
        for section, table in dep_tables(c['doc']):
            for key, val in table.items():
                if not isinstance(val, dict) or val.get('package', key) != 'storage':
                    continue
                if VAULT_FEATURE in (val.get('features') or []) and name != VAULT_DECRYPTOR:
                    hits.add('ARCH-VAULT', c['path'], dep_line(c['text'], key),
                             f'{section}: {name} enables storage/{VAULT_FEATURE} — credentials are decrypted only '
                             f'in {VAULT_DECRYPTOR} (I-10)')
    st = crates['storage']
    for feat, enables in sorted(((st['doc'].get('features') or {}).items())):
        if feat != VAULT_FEATURE and isinstance(enables, list) and VAULT_FEATURE in enables:
            hits.add('ARCH-VAULT', st['path'], line_of(st['text'], f'{feat} ='),
                     f'storage feature "{feat}" enables {VAULT_FEATURE} — decryption is opt-in for '
                     f'{VAULT_DECRYPTOR} only (I-10)')
    base = os.path.join(root, 'backend')
    for d, dirs, files in os.walk(base):
        dirs[:] = sorted(x for x in dirs if x not in {'target', 'node_modules', '.git', 'tests'})
        for fname in files:
            rel = os.path.relpath(os.path.join(d, fname), root).replace(os.sep, '/')
            if not fname.endswith('.rs'):
                continue
            with open(os.path.join(root, rel), encoding='utf-8', errors='replace') as fh:
                # Rust comments (lifetimes like 'a rule out the JS-style string-aware stripper).
                src = re.sub(r'/\*.*?\*/', lambda b: re.sub(r'[^\n]', ' ', b.group(0)), fh.read(), flags=re.S)
                code = re.sub(r'//[^\n]*', '', src)
            for table, rx, module in (('provider_secrets', VAULT_SQL, VAULT_MODULE),
                                      ('byok_secrets', BYOK_SQL, BYOK_MODULE)):
                if rel == module:
                    continue
                for m in rx.finditer(code):
                    hits.add('ARCH-VAULT', rel, code.count('\n', 0, m.start()) + 1,
                             f'SQL on {table} outside {module} — the vault is the single reader and '
                             f'writer of credentials (I-10)')


def strip_comments(src):
    """Blank out // and /* */ comments, keeping strings and line numbers intact."""
    out, i, n, quote = [], 0, len(src), None
    while i < n:
        ch = src[i]
        if quote:
            out.append(ch)
            if ch == '\\' and i + 1 < n:
                out.append(src[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in '\'"`':
            quote = ch
            out.append(ch)
        elif src.startswith('//', i):
            j = src.find('\n', i)
            j = n if j < 0 else j
            i = j
            continue
        elif src.startswith('/*', i):
            j = src.find('*/', i + 2)
            j = n if j < 0 else j + 2
            out.append(re.sub(r'[^\n]', ' ', src[i:j]))
            i = j
            continue
        else:
            out.append(ch)
        i += 1
    return ''.join(out)


def resolve_layer(f, spec):
    """For a relative or alias import, the src/<layer> it points to (None for packages)."""
    if spec.startswith('.'):
        target = os.path.normpath(os.path.join(os.path.dirname(f), spec)).replace(os.sep, '/')
    elif spec.startswith(('@/', '~/', 'src/')):
        target = 'apps/client/src/' + spec.split('/', 1)[1]
    else:
        return None
    if not target.startswith('apps/client/src/'):
        return None
    return target[len('apps/client/src/'):].split('/', 1)[0]


def package_of(spec):
    parts = spec.split('/')
    return '/'.join(parts[:2]) if spec.startswith('@') else parts[0]


def feature_files(root):
    base = os.path.join(root, FEATURES)
    out = []
    for d, dirs, files in os.walk(base):
        dirs[:] = sorted(x for x in dirs if x != 'node_modules')
        for name in files:
            rel = os.path.relpath(os.path.join(d, name), root).replace(os.sep, '/')
            if rel.endswith(FEATURE_EXT) and not FEATURE_TEST.search(rel):
                out.append(rel)
    return sorted(out)


def check_features(root, hits):
    files = feature_files(root)
    for f in files:
        with open(os.path.join(root, f), encoding='utf-8', errors='replace') as fh:
            code = strip_comments(fh.read())
        lineno = lambda pos: code.count('\n', 0, pos) + 1  # noqa: E731
        for m in SPEC_RE.finditer(code):
            spec, kw = m.group('spec'), m.group('kw')
            type_only = kw.lstrip().startswith(('import type', 'export type'))
            pkg, layer = package_of(spec), resolve_layer(f, spec)
            if pkg in NET_DB_PACKAGES:
                hits.add('ARCH-FEATURE', f, lineno(m.start('spec')),
                         f'imports "{spec}" — feature code never touches the network or a database; use the '
                         f'query/state layer (src/store) (I-11)')
            elif layer in CLIENT_LAYER_DENY and not type_only:
                hits.add('ARCH-FEATURE', f, lineno(m.start('spec')),
                         f'imports src/{layer} ("{spec}") — features reach data only through the query/state layer '
                         f'(src/store); type-only imports are allowed (I-11)')
        no_strings = re.sub(r'''(['"])(?:\\.|(?!\1).)*\1''', lambda s: re.sub(r'[^\n]', ' ', s.group(0)), code)
        for rx, label in NET_DB_GLOBALS:
            for m in rx.finditer(no_strings):
                hits.add('ARCH-FEATURE', f, lineno(m.start()),
                         f'{label} in feature code — network and storage live behind the query/state layer, the '
                         f'sync engine and LocalStore (I-11)')
    return len(files)


def main():
    ap = argparse.ArgumentParser(description='ToWhom architecture gates (I-05, I-10, I-11)')
    ap.add_argument('--root', default=default_root())
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    root = os.path.abspath(a.root)
    hits = Hits()
    crates = load_crates(root, hits) if os.path.isfile(os.path.join(root, 'backend', 'Cargo.toml')) else None
    if crates is None:
        hits.add('ARCH-PARSE', 'backend/Cargo.toml', 1, 'backend workspace missing — nothing scanned is not a pass')
    else:
        check_decision(crates, hits)
        check_facades(crates, hits)
        check_vault(root, crates, hits)
    n_feat = check_features(root, hits)
    if a.json:
        print(json.dumps(dict(crates=len(crates or {}), feature_files=n_feat, hits=hits.items), ensure_ascii=False))
        return 1 if hits.items else 0
    for r in ('ARCH-DECISION', 'ARCH-FACADE', 'ARCH-VAULT', 'ARCH-FEATURE', 'ARCH-PARSE'):
        rh = [h for h in hits.items if h['rule'] == r]
        if rh:
            print(f'✗ {r}: {len(rh)} hit(s)')
            for h in rh:
                print(f"    ✗ {r} {h['path']}:{h['line']}: {h['msg']}")
        elif r != 'ARCH-PARSE':
            extra = f' ({n_feat} feature files scanned)' if r == 'ARCH-FEATURE' else ''
            print(f'✓ {r}{extra}')
    if hits.items:
        print(f'✗ arch:check FAILED: {len(hits.items)} hit(s)')
        return 1
    print(f'✓ arch:check: {len(crates)} crates, {n_feat} feature files, 0 hits')
    return 0


if __name__ == '__main__':
    sys.exit(main())
