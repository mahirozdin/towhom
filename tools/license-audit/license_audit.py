#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ToWhom dependency license audit (gate G-10, P3.05; policy: ADR-0014, blueprint §15.1).

Reads every resolved dependency from npm lockfiles (package-lock.json, v1–v3) and Cargo projects
(`cargo metadata --locked`, all targets) and classifies each package's SPDX expression with policy.json:

  allowed     the families the policy names (MIT, Apache-2.0, BSD-2/3-Clause, ISC, Zlib, MPL-2.0)
  permissive  other permissive licenses the policy accepts (listed in the report for NOTICE attribution)
  exception   an unlisted package reviewed by hand: exact ecosystem + name + version + license match
  unlisted    unknown, missing or malformed license: FAIL until reviewed
  denied      GPL / AGPL / LGPL / SSPL with no non-denied alternative: FAIL (an exception cannot rescue it)

OR takes the best alternative, AND the worst; legacy "MIT/Apache-2.0" means OR; `X WITH exception` is judged
by X. Own code (npm root and workspace packages, Cargo workspace members) is skipped. Dev dependencies are
audited too and marked `dev`.

Usage:
  license_audit.py [--root DIR]                    discover lockfiles (git-tracked/unignored, else a walk)
  license_audit.py --npm-lock FILE --cargo-manifest Cargo.toml [--cargo-metadata JSON] ...
  options: --policy FILE  --offline (cargo)  --json
Exit: 0 pass · 1 a denied or unlisted dependency · 2 input/tool error (no lockfile, unsupported lockfile,
unreadable file, cargo failure).
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

TIERS = ('allowed', 'permissive', 'unlisted', 'denied')
RANK = {t: i for i, t in enumerate(TIERS)}
FAILING = {'unlisted', 'denied'}
UNSUPPORTED_LOCKS = ('pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'npm-shrinkwrap.json')
SKIP_DIRS = {'node_modules', 'target', '.git', '.faz'}
DEFAULT_POLICY = Path(__file__).resolve().parent / 'policy.json'


class InputError(Exception):
    """A lockfile, policy or tool problem: the audit cannot give a verdict (exit 2)."""


@dataclass(frozen=True)
class Package:
    ecosystem: str
    name: str
    version: str
    license: str | None
    source: str
    dev: bool = False


# ── policy ───────────────────────────────────────────────────────────────────────────────────────

def load_policy(path: Path) -> dict:
    try:
        policy = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        raise InputError(f'policy {path}: {e}') from e
    for key in ('allowed', 'permissive', 'denied_prefixes', 'exceptions'):
        if not isinstance(policy.get(key), list):
            raise InputError(f'policy {path}: "{key}" must be a list')
    for ex in policy['exceptions']:
        missing = [k for k in ('ecosystem', 'name', 'version', 'license', 'reason') if not ex.get(k)]
        if missing:
            raise InputError(f'policy {path}: exception {ex} lacks {", ".join(missing)}')
    return policy


# ── SPDX expressions ─────────────────────────────────────────────────────────────────────────────

TOKEN_RE = re.compile(r'\(|\)|[A-Za-z0-9.+\-]+|\S')


def leaf_tier(license_id: str, policy: dict) -> str:
    low = license_id.lower()
    if any(low.startswith(p.lower()) for p in policy['denied_prefixes']):
        return 'denied'
    if license_id in policy['allowed']:
        return 'allowed'
    if license_id in policy['permissive']:
        return 'permissive'
    return 'unlisted'


def classify(expr: str | None, policy: dict) -> str:
    """Best tier the SPDX expression can be satisfied with; malformed or empty → unlisted."""
    if not expr or not expr.strip():
        return 'unlisted'
    toks = TOKEN_RE.findall(expr.replace('/', ' OR '))
    pos = 0

    def peek() -> str | None:
        return toks[pos] if pos < len(toks) else None

    def take() -> str:
        nonlocal pos
        if pos >= len(toks):
            raise ValueError('unexpected end')
        pos += 1
        return toks[pos - 1]

    def primary() -> str:
        tok = take()
        if tok == '(':
            v = disjunction()
            if take() != ')':
                raise ValueError('missing )')
            return v
        if tok in (')', 'AND', 'OR', 'WITH') or not re.fullmatch(r'[A-Za-z0-9.+\-]+', tok):
            raise ValueError(f'unexpected {tok}')
        if peek() == 'WITH':
            take()
            exc = take()
            if not re.fullmatch(r'[A-Za-z0-9.+\-]+', exc):
                raise ValueError('bad exception')
        return leaf_tier(tok, policy)  # an exception only adds permissions: judge by the base license

    def conjunction() -> str:
        v = primary()
        while peek() == 'AND':
            take()
            v = max(v, primary(), key=RANK.get)
        return v

    def disjunction() -> str:
        v = conjunction()
        while peek() == 'OR':
            take()
            v = min(v, conjunction(), key=RANK.get)
        return v

    try:
        v = disjunction()
    except ValueError:
        return 'unlisted'
    return v if pos == len(toks) else 'unlisted'


def is_failure(tier: str) -> bool:
    return tier in FAILING


# ── npm ──────────────────────────────────────────────────────────────────────────────────────────

def license_from_manifest(manifest: dict) -> str | None:
    lic = manifest.get('license')
    if isinstance(lic, str) and lic.strip():
        return lic.strip()
    if isinstance(lic, dict) and isinstance(lic.get('type'), str):
        return lic['type']
    lics = manifest.get('licenses')
    if isinstance(lics, list):
        names = [x['type'] if isinstance(x, dict) else x for x in lics]
        names = [n for n in names if isinstance(n, str) and n.strip()]
        if len(names) == 1:
            return names[0]
        if names:
            return '(' + ' OR '.join(names) + ')'
    return None


def installed_license(base: Path, rel: str) -> str | None:
    try:
        return license_from_manifest(json.loads((base / rel / 'package.json').read_text(encoding='utf-8')))
    except (OSError, ValueError):
        return None


def read_npm_lock(path: Path) -> list[Package]:
    path = Path(path)
    try:
        lock = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        raise InputError(f'{path}: {e}') from e
    if not isinstance(lock, dict):
        raise InputError(f'{path}: not an npm lockfile')
    base, src = path.parent, str(path)
    out: list[Package] = []
    packages = lock.get('packages')
    if isinstance(packages, dict):  # lockfile v2/v3
        root = packages.get('', {}) or {}
        ws = root.get('workspaces') or []
        if isinstance(ws, dict):
            ws = ws.get('packages') or []
        for key, meta in packages.items():
            if key == '' or not isinstance(meta, dict) or meta.get('link'):
                continue
            in_modules = 'node_modules/' in f'/{key}'
            if not in_modules and any(fnmatch.fnmatch(key, w.rstrip('/')) for w in ws):
                continue  # own workspace package
            name = meta.get('name') or (key.rsplit('node_modules/', 1)[-1] if in_modules else key)
            lic = meta.get('license')
            lic = lic.strip() if isinstance(lic, str) and lic.strip() else installed_license(base, key)
            out.append(Package('npm', name, str(meta.get('version', '?')), lic, src, bool(meta.get('dev'))))
        return out
    deps = lock.get('dependencies')
    if not isinstance(deps, dict):
        raise InputError(f'{path}: neither "packages" nor "dependencies" found')

    def walk(tree: dict, prefix: str) -> None:  # lockfile v1: nested node_modules
        for name, meta in tree.items():
            if not isinstance(meta, dict):
                continue
            rel = f'{prefix}node_modules/{name}'
            out.append(Package('npm', name, str(meta.get('version', '?')), installed_license(base, rel), src,
                               bool(meta.get('dev'))))
            if isinstance(meta.get('dependencies'), dict):
                walk(meta['dependencies'], f'{rel}/')

    walk(deps, '')
    return out


# ── Cargo ────────────────────────────────────────────────────────────────────────────────────────

def find_cargo() -> str:
    found = shutil.which('cargo')
    home_cargo = Path.home() / '.cargo' / 'bin' / 'cargo'  # rustup --no-modify-path (docs/development/setup.md)
    if not found and home_cargo.exists():
        found = str(home_cargo)
    if not found:
        raise InputError('cargo is not installed; it is needed to read Cargo dependencies')
    return found


def cargo_metadata(manifest: Path, offline: bool) -> dict:
    cmd = [find_cargo(), 'metadata', '--locked', '--format-version', '1', '--manifest-path', str(manifest)]
    if offline:
        cmd.append('--offline')
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise InputError(f'cargo metadata {manifest}: {r.stderr.strip()[-600:]}')
    return json.loads(r.stdout)


def packages_from_cargo_metadata(meta: dict, source: str) -> list[Package]:
    own = set(meta.get('workspace_members') or [])
    return [Package('cargo', p['name'], p['version'], p.get('license'), source)
            for p in meta.get('packages', []) if p.get('id') not in own]


# ── discovery and audit ──────────────────────────────────────────────────────────────────────────

def discover(root: Path) -> tuple[list[Path], list[Path], list[Path]]:
    """(npm lockfiles, Cargo manifests with a Cargo.lock, unsupported lockfiles) under root."""
    root = root.resolve()
    files: list[Path] = []
    r = subprocess.run(['git', '-C', str(root), 'ls-files', '-co', '--exclude-standard'], capture_output=True,
                       text=True)
    top = subprocess.run(['git', '-C', str(root), 'rev-parse', '--show-toplevel'], capture_output=True, text=True)
    if r.returncode == 0 and top.returncode == 0 and Path(top.stdout.strip()).resolve() == root:
        files = [root / f for f in r.stdout.splitlines()]
    else:
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            files.extend(Path(dirpath) / f for f in filenames)
    files = [f for f in files if not SKIP_DIRS.intersection(f.relative_to(root).parts[:-1])]
    npm = sorted(f for f in files if f.name == 'package-lock.json')
    cargo = sorted(f.with_name('Cargo.toml') for f in files if f.name == 'Cargo.lock')
    unsupported = sorted(f for f in files if f.name in UNSUPPORTED_LOCKS)
    return npm, cargo, unsupported


def audit(packages: list[Package], policy: dict) -> dict:
    exceptions = {(e['ecosystem'], e['name'], e['version'], e['license']): e for e in policy['exceptions']}
    used: set[tuple] = set()
    warnings: list[str] = []
    seen: dict[tuple, dict] = {}
    for p in packages:
        key = (p.ecosystem, p.name, p.version, p.license)
        if key in seen:
            seen[key]['sources'] = sorted(set(seen[key]['sources']) | {p.source})
            seen[key]['dev'] = seen[key]['dev'] and p.dev
            continue
        tier = classify(p.license, policy)
        reason = None
        ex = exceptions.get(key)
        if ex:
            used.add(key)
            if tier == 'unlisted':
                tier, reason = 'exception', ex['reason']
            elif tier == 'denied':
                warnings.append(f'exception for {p.name} {p.version} ignored: {p.license} is denied by policy '
                                '(changing that needs an ADR)')
        seen[key] = {'ecosystem': p.ecosystem, 'name': p.name, 'version': p.version, 'license': p.license,
                     'verdict': tier, 'dev': p.dev, 'sources': [p.source], **({'reason': reason} if reason else {})}
    for key in exceptions.keys() - used:
        warnings.append(f'unused exception: {key[0]} {key[1]} {key[2]} ({key[3]})')
    rows = sorted(seen.values(), key=lambda r: (r['ecosystem'], r['name'], r['version']))
    counts = {t: 0 for t in (*TIERS, 'exception')}
    for row in rows:
        counts[row['verdict']] += 1
    return {'ok': not any(is_failure(r['verdict']) for r in rows), 'counts': counts, 'packages': rows,
            'warnings': warnings}


def render(report: dict) -> str:
    c = report['counts']
    lines = [f"license audit: {len(report['packages'])} packages from {len(report['sources'])} source(s) — "
             f"allowed {c['allowed']}, permissive {c['permissive']}, exception {c['exception']}, "
             f"unlisted {c['unlisted']}, denied {c['denied']}"]
    for s in report['sources']:
        lines.append(f'  source: {s}')
    labels = {'permissive': 'permissive', 'exception': 'exception', 'unlisted': 'UNLISTED', 'denied': 'DENIED'}
    for tier in ('permissive', 'exception', 'unlisted', 'denied'):
        for r in report['packages']:
            if r['verdict'] == tier:
                dev = ' [dev]' if r['dev'] else ''
                lines.append(f"  {labels[tier]}: {r['ecosystem']} {r['name']} {r['version']} "
                             f"({r['license'] or 'no license'}){dev} — {', '.join(r['sources'])}")
    lines += [f'  warning: {w}' for w in report['warnings']]
    lines.append('license audit: PASS' if report['ok'] else
                 'license audit: FAIL — denied or unlisted dependencies (policy: docs/self-hosting/licensing.md)')
    return '\n'.join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='ToWhom dependency license audit (ADR-0014)')
    ap.add_argument('--root', type=Path, help='discover lockfiles under this directory (default: the repository)')
    ap.add_argument('--npm-lock', type=Path, action='append', default=[])
    ap.add_argument('--cargo-manifest', type=Path, action='append', default=[])
    ap.add_argument('--cargo-metadata', type=Path, action='append', default=[],
                    help='saved `cargo metadata --format-version 1` output')
    ap.add_argument('--policy', type=Path, default=DEFAULT_POLICY)
    ap.add_argument('--offline', action='store_true', help='pass --offline to cargo metadata')
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args(argv)
    try:
        policy = load_policy(args.policy)
        npm, cargo, metas = list(args.npm_lock), list(args.cargo_manifest), list(args.cargo_metadata)
        if not (npm or cargo or metas):
            root = args.root or Path(__file__).resolve().parent.parent.parent
            npm, cargo, unsupported = discover(root)
            if unsupported:
                raise InputError('unsupported lockfile(s), extend tools/license-audit first: '
                                 + ', '.join(str(u) for u in unsupported))
            if not (npm or cargo):
                raise InputError(f'no lockfile found under {root} (package-lock.json or Cargo.lock)')
        packages: list[Package] = []
        for f in npm:
            packages += read_npm_lock(f)
        for m in cargo:
            if not m.is_file():
                raise InputError(f'{m}: Cargo.toml not found')
            packages += packages_from_cargo_metadata(cargo_metadata(m, args.offline), str(m))
        for j in metas:
            try:
                meta = json.loads(j.read_text(encoding='utf-8'))
            except (OSError, ValueError) as e:
                raise InputError(f'{j}: {e}') from e
            packages += packages_from_cargo_metadata(meta, str(j))
    except InputError as e:
        print(f'license audit: ERROR — {e}', file=sys.stderr)
        return 2
    report = audit(packages, policy)
    report['sources'] = [str(s) for s in (*npm, *cargo, *metas)]
    print(json.dumps(report, indent=2, ensure_ascii=False) if args.json else render(report))
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
