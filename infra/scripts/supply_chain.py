#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ToWhom supply-chain gates (I-13, P4.10). Settings: infra/supply-chain.json.

  supply_chain.py lockfiles   frozen lockfiles: pnpm-lock.yaml exists, is git-tracked and its importers equal
                              every workspace manifest's dependency specifiers; no npm/yarn lockfile inside the
                              pnpm workspace; every Cargo workspace has a tracked Cargo.lock that
                              `cargo metadata --locked --offline` accepts
  supply_chain.py vulns       every locked registry package (pnpm-lock.yaml, Cargo.lock) is checked against the
                              OSV advisory database (npm + RustSec/GHSA); any advisory fails unless a reviewed
                              ignore entry (id, reason, until YYYY-MM-DD) covers it and has not expired
  supply_chain.py bundle      entry bundle budget (blueprint §16.1): gzip size of what index.html loads up front
                              (module script, modulepreload, stylesheet) ≤ bundle.maxEntryGzipBytes

Options: --root DIR (default: the repository). TOWHOM_OSV_URL overrides the OSV querybatch endpoint (tests).
Exit: 0 pass · 1 violation · 2 input/tool error (missing config, build or lockfile; OSV unreachable).
"""
from __future__ import annotations

import argparse
import datetime
import fnmatch
import gzip
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from html.parser import HTMLParser

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CONFIG = 'infra/supply-chain.json'
OSV_URL = 'https://api.osv.dev/v1/querybatch'
DEP_SECTIONS = ('dependencies', 'devDependencies', 'optionalDependencies')
FOREIGN_LOCKS = ('package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb')
OSV_BATCH = 500


class InputError(Exception):
    """The gate cannot give a verdict (exit 2)."""


def read(path: str) -> str:
    try:
        with open(path, encoding='utf-8') as f:
            return f.read()
    except OSError as e:
        raise InputError(f'{path}: {e}') from e


def load_config(root: str) -> dict:
    try:
        cfg = json.loads(read(os.path.join(root, CONFIG)))
    except ValueError as e:
        raise InputError(f'{CONFIG}: {e}') from e
    if not isinstance(cfg, dict):
        raise InputError(f'{CONFIG}: not a JSON object')
    return cfg


def unquote(s: str) -> str:
    s = s.strip()
    return s[1:-1] if len(s) >= 2 and s[0] == s[-1] and s[0] in '\'"' else s


# ── lockfiles ────────────────────────────────────────────────────────────────────────────────────────

def top_section(text: str, name: str) -> list[str]:
    """Lines of one top-level YAML mapping section (pnpm-lock.yaml is block-style YAML)."""
    out, inside = [], False
    for ln in text.splitlines():
        if ln and not ln.startswith((' ', '#')):
            inside = ln.split(':', 1)[0] == name
            continue
        if inside:
            out.append(ln)
    return out


def pnpm_importers(text: str) -> dict[str, dict[str, str]]:
    """importer path → {dependency name: specifier} from a pnpm-lock.yaml v9."""
    importers: dict[str, dict[str, str]] = {}
    cur = dep = None
    for ln in top_section(text, 'importers'):
        if not ln.strip():
            continue
        indent = len(ln) - len(ln.lstrip(' '))
        key, _, val = ln.strip().partition(':')
        if indent == 2:
            cur, dep = unquote(key), None
            importers[cur] = {}
        elif indent == 6 and cur is not None:
            dep = unquote(key)
        elif indent == 8 and cur is not None and dep and key == 'specifier':
            importers[cur][dep] = unquote(val)
    return importers


def workspace_globs(root: str) -> list[str]:
    globs, inside = [], False
    for ln in read(os.path.join(root, 'pnpm-workspace.yaml')).splitlines():
        if ln and not ln.startswith((' ', '#', '-')):
            inside = ln.split(':', 1)[0] == 'packages'
            continue
        m = re.match(r'^\s*-\s*(.+?)\s*$', ln)
        if inside and m:
            globs.append(unquote(m.group(1)).rstrip('/'))
    return globs


def workspace_packages(root: str) -> list[str]:
    """'.' plus every directory matching a pnpm-workspace.yaml glob that holds a package.json."""
    found = ['.']
    for g in workspace_globs(root):
        if g.startswith('!'):
            continue
        parent = os.path.dirname(g) or '.'
        pdir = os.path.join(root, parent)
        if not os.path.isdir(pdir):
            continue
        for name in sorted(os.listdir(pdir)):
            rel = os.path.normpath(os.path.join(parent, name))
            if fnmatch.fnmatch(rel, g) and os.path.isfile(os.path.join(root, rel, 'package.json')):
                found.append(rel)
    return found


def git_tracked(root: str, rel: str) -> bool | None:
    """True/False when root is a git work tree, None otherwise."""
    if subprocess.run(['git', '-C', root, 'rev-parse', '--is-inside-work-tree'], capture_output=True).returncode:
        return None
    return subprocess.run(['git', '-C', root, 'ls-files', '--error-unmatch', rel],
                          capture_output=True).returncode == 0


def find_cargo() -> str | None:
    home = os.path.expanduser('~/.cargo/bin/cargo')
    return shutil.which('cargo') or (home if os.path.exists(home) else None)


def check_lockfiles(root: str, cfg: dict) -> list[str]:
    errors: list[str] = []
    if os.path.isfile(os.path.join(root, 'pnpm-workspace.yaml')):
        lock = os.path.join(root, 'pnpm-lock.yaml')
        packages = workspace_packages(root)
        if not os.path.isfile(lock):
            errors.append('pnpm-lock.yaml missing — run `pnpm install` and commit the lockfile')
        else:
            if git_tracked(root, 'pnpm-lock.yaml') is False:
                errors.append('pnpm-lock.yaml is not tracked by git — commit it (frozen installs need it)')
            importers = pnpm_importers(read(lock))
            for rel in packages:
                try:
                    manifest = json.loads(read(os.path.join(root, rel, 'package.json')))
                except ValueError as e:
                    raise InputError(f'{rel}/package.json: {e}') from e
                want: dict[str, str] = {}
                for sec in DEP_SECTIONS:
                    want.update(manifest.get(sec) or {})
                if rel not in importers:
                    if want:
                        errors.append(f'{rel}: workspace package missing from pnpm-lock.yaml importers — '
                                      'run `pnpm install` and commit the lockfile')
                    continue
                have = importers[rel]
                for name in sorted(want.keys() | have.keys()):
                    if want.get(name) != have.get(name):
                        errors.append(f'{rel}: {name} is "{want.get(name, "(absent)")}" in package.json but '
                                      f'"{have.get(name, "(absent)")}" in pnpm-lock.yaml — lockfile out of date')
            for extra in sorted(importers.keys() - set(packages)):
                if importers[extra]:
                    errors.append(f'{extra}: importer in pnpm-lock.yaml without a workspace package.json')
        for rel in packages:
            for name in FOREIGN_LOCKS:
                path = os.path.normpath(os.path.join(rel, name))
                if os.path.exists(os.path.join(root, path)):
                    errors.append(f'{path}: foreign lockfile inside the pnpm workspace — pnpm-lock.yaml is the '
                                  'only lockfile here')
    for ws in cfg.get('cargoWorkspaces') or []:
        manifest, lock = os.path.join(ws, 'Cargo.toml'), os.path.join(ws, 'Cargo.lock')
        if not os.path.isfile(os.path.join(root, manifest)):
            raise InputError(f'{manifest}: listed in {CONFIG} cargoWorkspaces but missing')
        if not os.path.isfile(os.path.join(root, lock)):
            errors.append(f'{lock} missing — run `cargo generate-lockfile` and commit it')
            continue
        if git_tracked(root, lock) is False:
            errors.append(f'{lock} is not tracked by git — commit it')
        cargo = find_cargo()
        if not cargo:
            raise InputError('cargo is not installed; it is needed to check Cargo.lock')
        r = subprocess.run([cargo, 'metadata', '--locked', '--offline', '--format-version', '1',
                            '--manifest-path', os.path.join(root, manifest)], capture_output=True, text=True)
        if r.returncode:
            detail = r.stderr.strip().splitlines()[-1][:300] if r.stderr.strip() else 'no detail'
            errors.append(f'{lock} does not match {manifest} (`cargo metadata --locked` refused it): {detail}')
    return errors


# ── vulnerabilities ──────────────────────────────────────────────────────────────────────────────────

def pnpm_lock_packages(text: str) -> set[tuple[str, str, str]]:
    """Registry packages of a pnpm-lock.yaml v9 `packages:` section as (ecosystem, name, version)."""
    out = set()
    for ln in top_section(text, 'packages'):
        if re.match(r'^  \S', ln) and ln.rstrip().endswith(':'):
            key = unquote(ln.strip()[:-1])
            at = key.find('@', 1)
            if at > 0 and re.match(r'^\d', key[at + 1:]):  # skip file:, link:, git and tarball URLs
                out.add(('npm', key[:at], key[at + 1:]))
    return out


def cargo_lock_packages(text: str) -> set[tuple[str, str, str]]:
    """crates.io packages of a Cargo.lock (own workspace crates have no `source`)."""
    out = set()
    for block in re.split(r'^\[\[package\]\]\s*$', text, flags=re.M)[1:]:
        fields = dict(re.findall(r'^(\w+)\s*=\s*"([^"]*)"', block, flags=re.M))
        if fields.get('source', '').startswith('registry+https://github.com/rust-lang/crates.io-index') or \
                fields.get('source', '').startswith('sparse+https://index.crates.io'):
            out.add(('crates.io', fields['name'], fields['version']))
    return out


def osv_query(pkgs: list[tuple[str, str, str]], url: str) -> dict[tuple[str, str, str], list[str]]:
    found: dict[tuple[str, str, str], list[str]] = {}
    for i in range(0, len(pkgs), OSV_BATCH):
        chunk = pkgs[i:i + OSV_BATCH]
        body = json.dumps({'queries': [{'package': {'ecosystem': e, 'name': n}, 'version': v}
                                       for e, n, v in chunk]}).encode()
        req = urllib.request.Request(url, data=body, method='POST',
                                     headers={'Content-Type': 'application/json', 'User-Agent': 'supply-chain'})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                results = json.loads(r.read().decode('utf-8')).get('results')
        except (OSError, ValueError, urllib.error.URLError) as e:
            raise InputError(f'OSV advisory service unreachable ({url}): {e}') from e
        if not isinstance(results, list) or len(results) != len(chunk):
            raise InputError(f'OSV advisory service ({url}) returned an unexpected answer')
        for pkg, res in zip(chunk, results):
            ids = [v['id'] for v in (res or {}).get('vulns') or [] if isinstance(v, dict) and v.get('id')]
            if ids:
                found[pkg] = ids
    return found


def check_vulns(root: str, cfg: dict) -> tuple[list[str], list[str]]:
    vcfg = cfg.get('vulnerabilities') or {}
    locks = vcfg.get('lockfiles') or []
    if not locks:
        raise InputError(f'{CONFIG}: vulnerabilities.lockfiles is empty')
    today = datetime.date.today().isoformat()
    ignore: dict[str, dict] = {}
    for e in vcfg.get('ignore') or []:
        if not all(isinstance(e.get(k), str) and e[k].strip() for k in ('id', 'reason', 'until')) or \
                not re.fullmatch(r'\d{4}-\d{2}-\d{2}', e['until']):
            raise InputError(f'{CONFIG}: ignore entry {e} needs id, reason and until (YYYY-MM-DD)')
        ignore[e['id']] = e
    pkgs: set[tuple[str, str, str]] = set()
    for rel in locks:
        text = read(os.path.join(root, rel))
        pkgs |= cargo_lock_packages(text) if rel.endswith('Cargo.lock') else pnpm_lock_packages(text)
    found = osv_query(sorted(pkgs), os.environ.get('TOWHOM_OSV_URL') or OSV_URL)
    errors, notes = [], [f'{len(pkgs)} locked packages checked against OSV ({", ".join(locks)})']
    for (eco, name, ver), ids in sorted(found.items()):
        for vid in ids:
            e = ignore.get(vid)
            if e and e['until'] >= today:
                notes.append(f'ignored {vid} in {eco} {name} {ver} until {e["until"]}: {e["reason"]}')
            elif e:
                errors.append(f'{eco} {name} {ver}: {vid} — ignore entry expired on {e["until"]}; review again')
            else:
                errors.append(f'{eco} {name} {ver}: {vid} (https://osv.dev/vulnerability/{vid}) — upgrade, or '
                              f'record a reviewed ignore entry in {CONFIG}')
    return errors, notes


# ── bundle budget ────────────────────────────────────────────────────────────────────────────────────

class EntryAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.files: list[str] = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'script' and a.get('src'):
            self.files.append(a['src'])
        elif tag == 'link' and a.get('href') and (a.get('rel') or '').lower() in ('modulepreload', 'stylesheet'):
            self.files.append(a['href'])


def entry_size(dist: str) -> tuple[list[str], int]:
    index = os.path.join(dist, 'index.html')
    if not os.path.isfile(index):
        raise InputError(f'{index} missing — build the client first (`pnpm -r run build`)')
    parser = EntryAssets()
    parser.feed(read(index))
    files, total = [], 0
    for ref in parser.files:
        if re.match(r'^[a-z]+:|^//', ref):
            continue  # external URL: not part of the bundle
        rel = ref.split('?', 1)[0].split('#', 1)[0].lstrip('/')
        path = os.path.join(dist, rel)
        try:
            with open(path, 'rb') as f:
                total += len(gzip.compress(f.read(), 9))
        except OSError as e:
            raise InputError(f'{index} references {ref}, which is missing: {e}') from e
        files.append(rel)
    if not files:
        raise InputError(f'{index} loads no script or stylesheet — not a client build')
    return files, total


def check_bundle(root: str, cfg: dict) -> tuple[list[str], list[str]]:
    b = cfg.get('bundle') or {}
    limit = b.get('maxEntryGzipBytes')
    if not isinstance(limit, int) or limit <= 0 or not b.get('dist'):
        raise InputError(f'{CONFIG}: bundle needs dist and a positive maxEntryGzipBytes')
    files, total = entry_size(os.path.join(root, b['dist']))
    note = f'entry {total} bytes gzip of budget {limit} ({", ".join(files)})'
    if total > limit:
        return [f'{note} — over budget by {total - limit} bytes: code-split or drop weight'], []
    return [], [note]


# ── CLI ──────────────────────────────────────────────────────────────────────────────────────────────

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='ToWhom supply-chain gates (I-13)')
    sub = ap.add_subparsers(dest='gate', required=True)
    for name in ('lockfiles', 'vulns', 'bundle'):
        sub.add_parser(name).add_argument('--root', default=ROOT)
    args = ap.parse_args(argv)
    root = os.path.abspath(args.root)
    try:
        cfg = load_config(root)
        if args.gate == 'lockfiles':
            errors, notes = check_lockfiles(root, cfg), []
        elif args.gate == 'vulns':
            errors, notes = check_vulns(root, cfg)
        else:
            errors, notes = check_bundle(root, cfg)
    except InputError as e:
        print(f'{args.gate}: ERROR — {e}', file=sys.stderr)
        return 2
    for n in notes:
        print(f'  {n}')
    for e in errors:
        print(f'  FAIL {e}')
    print(f'{args.gate}: PASS' if not errors else f'{args.gate}: FAIL — {len(errors)} problem(s)')
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main())
