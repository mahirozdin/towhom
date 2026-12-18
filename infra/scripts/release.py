#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""ToWhom release metadata (blueprint §15.4, P16.08). Guide: docs/self-hosting/own-build.md.

  release.py keygen --out-dir DIR            Ed25519 provenance signing key: release-signing.key.pem (keep secret)
                                             and release-signing.pub.pem (publish)
  release.py pins                            infra/release/platforms.json (minimum OS/browser versions) is at or
                                             above every floor the pinned dependencies declare (Vite build target,
                                             Electron platform support, Capacitor iOS/Android minimums)
  release.py sbom --ref REF --out FILE       CycloneDX 1.6 SBOM of the lockfiles at REF (pnpm-lock.yaml, backend/Cargo.lock)
  release.py changelog --to REF [--from REF] Markdown changelog of the commits between two refs, grouped by type
  release.py migrations --to REF [--from REF]
                                             migration notes: the backend migrations added between two refs; a
                                             released migration that was changed or removed fails
  release.py assemble --version X.Y.Z --artifacts DIR --out DIR --key KEY --perf-report FILE
                      [--previous-tag TAG] [--image NAME@sha256:HEX]… [--builder-id URI]
                                             one release directory: the artifacts, SHA256SUMS, sbom.cdx.json,
                                             CHANGELOG.md, MIGRATIONS.md, platforms.json, IMAGES, release.json,
                                             perf-report.json and a signed in-toto/SLSA provenance (DSSE). Refuses
                                             unless the tag vX.Y.Z exists, names HEAD and the tree is clean, and the
                                             performance report (`perf_budget.py release`, P17.02) passed on HEAD
  release.py verify --dir DIR --pubkey PEM   the DSSE signature, the provenance subjects == SHA256SUMS (+ IMAGES)
                                             and every file's SHA-256

Options: --root DIR (default: the repository). Signing uses the `openssl` CLI (3.x, Ed25519). Output is
deterministic: no wall-clock time, timestamps come from the tagged commit (SOURCE_DATE_EPOCH).
Exit: 0 pass · 1 violation · 2 input/tool error.
"""
from __future__ import annotations

import argparse
import base64
import datetime
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PLATFORMS = 'infra/release/platforms.json'
LOCKS = ('pnpm-lock.yaml', 'backend/Cargo.lock')
MIGRATIONS = 'backend/migrations'
PAYLOAD_TYPE = 'application/vnd.in-toto+json'
STATEMENT_TYPE = 'https://in-toto.io/Statement/v1'
PREDICATE_TYPE = 'https://slsa.dev/provenance/v1'
BUILD_TYPE = 'https://github.com/mahirozdin/towhom/blob/main/docs/self-hosting/own-build.md#release-build-type-v1'
METADATA = ('sbom.cdx.json', 'CHANGELOG.md', 'MIGRATIONS.md', 'platforms.json', 'IMAGES', 'release.json',
            'perf-report.json')
PERF_KIND = 'towhom-perf-report/1'
SUMS, ENVELOPE = 'SHA256SUMS', 'provenance.intoto.dsse.json'
SEMVER = re.compile(r'^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$')
IMAGE = re.compile(r'^([a-z0-9][a-z0-9._/:-]*?)@sha256:([0-9a-f]{64})$')
COMMIT = re.compile(r'^(\w+)(\(([^)]*)\))?(!)?: (.+)$')
SECTIONS = (('feat', 'Features'), ('fix', 'Fixes'), ('perf', 'Performance'), ('refactor', 'Refactoring'),
            ('docs', 'Documentation'), ('test', 'Tests'), ('chore', 'Maintenance'))
MACOS = {'big sur': 11, 'monterey': 12, 'ventura': 13, 'sonoma': 14, 'sequoia': 15, 'tahoe': 26}


class InputError(Exception):
    """The tool cannot give a verdict (exit 2)."""


class Violation(Exception):
    """A release rule is broken (exit 1)."""


# ── helpers ──────────────────────────────────────────────────────────────────────────────────────────

def git(root: str, *args: str, check: bool = True) -> str:
    p = subprocess.run(['git', '-C', root, *args], capture_output=True, text=True)
    if check and p.returncode != 0:
        raise InputError(f'git {" ".join(args)}: {p.stderr.strip()}')
    return p.stdout if p.returncode == 0 else ''


def show(root: str, ref: str, path: str) -> str:
    return git(root, 'show', f'{ref}:{path}')


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def dump(obj) -> str:
    return json.dumps(obj, indent=2, sort_keys=True, ensure_ascii=False) + '\n'


def write(path: str, text: str) -> None:
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)


def repo_url(root: str) -> str:
    """https URL of origin (git@host:o/r.git → https://host/o/r); a local path when there is no remote."""
    url = git(root, 'config', '--get', 'remote.origin.url', check=False).strip()
    m = re.match(r'^(?:git@|ssh://git@)([^:/]+)[:/](.+?)(?:\.git)?$', url)
    if m:
        return f'https://{m.group(1)}/{m.group(2)}'
    return re.sub(r'\.git$', '', url) if url.startswith('https://') else 'git+local'


def commit_of(root: str, ref: str) -> str:
    return git(root, 'rev-parse', '--verify', '--quiet', f'{ref}^{{commit}}', check=False).strip()


def commit_time(root: str, ref: str) -> int:
    return int(git(root, 'log', '-1', '--format=%ct', ref).strip())


def iso(epoch: int) -> str:
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def version_tuple(v) -> tuple[int, ...]:
    return tuple(int(x) for x in re.findall(r'\d+', str(v)))


# ── pins ─────────────────────────────────────────────────────────────────────────────────────────────

def load_platforms(root: str) -> dict:
    try:
        with open(os.path.join(root, PLATFORMS), encoding='utf-8') as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        raise InputError(f'{PLATFORMS}: {e}') from e
    for key in ('web', 'desktop', 'mobile'):
        if not isinstance(data.get(key), dict):
            raise InputError(f'{PLATFORMS}: "{key}" missing')
    return data


def first(paths: list[str], what: str) -> str:
    for p in paths:
        if os.path.isfile(p):
            with open(p, encoding='utf-8', errors='replace') as f:
                return f.read()
    raise InputError(f'{what} not found (run `pnpm install --frozen-lockfile` first): {paths[0]}')


def dependency_floors(root: str) -> dict[str, tuple[int, ...]]:
    """Minimum versions the pinned dependencies declare, read from the installed packages."""
    floors: dict[str, tuple[int, ...]] = {}
    vite_dir = os.path.join(root, 'apps/client/node_modules/vite/dist/node')
    vite = ''
    for p in sorted(glob.glob(os.path.join(vite_dir, '**/*.js'), recursive=True)):
        with open(p, encoding='utf-8', errors='replace') as f:
            vite += f.read()
    m = re.search(r'ESBUILD_BASELINE_WIDELY_AVAILABLE_TARGET\s*=\s*\[([^\]]*)\]', vite)
    if not m:
        raise InputError(f'Vite build target not found (run `pnpm install --frozen-lockfile` first): {vite_dir}')
    for target in re.findall(r'"([a-z]+)([\d.]+)"', m.group(1)):
        floors[f'web.{target[0]}'] = version_tuple(target[1])
    cfg = first([os.path.join(root, 'apps/client/vite.config.ts')], 'apps/client/vite.config.ts')
    if re.search(r'\bbuild\s*:\s*\{[^}]*\btarget\s*:', cfg):
        raise Violation('apps/client/vite.config.ts sets build.target: update `pins` to read it (floors come from '
                        "Vite's default target)")
    electron = first([os.path.join(root, 'apps/shell-electron/node_modules/electron/README.md')], 'Electron README')
    m = re.search(r'macOS \((\w[\w ]*?) and up\)', electron)
    if not m or m.group(1).lower() not in MACOS:
        raise InputError('Electron README: macOS minimum not recognized')
    floors['desktop.macos'] = (MACOS[m.group(1).lower()],)
    m = re.search(r'Windows \(Windows (\d+) and up\)', electron)
    if not m:
        raise InputError('Electron README: Windows minimum not recognized')
    floors['desktop.windows'] = (int(m.group(1)),)
    cap = os.path.join(root, 'apps/shell-capacitor/node_modules/@capacitor')
    gradle = first([os.path.join(cap, 'android/capacitor/build.gradle')], 'Capacitor Android build.gradle')
    m = re.search(r'minSdkVersion\b[^\n]*?:\s*(\d+)', gradle)
    if not m:
        raise InputError('Capacitor Android: minSdkVersion not found')
    floors['mobile.android'] = (int(m.group(1)),)
    swift = first([os.path.join(cap, 'ios/Package.swift')], 'Capacitor iOS Package.swift')
    m = re.search(r'\.iOS\(\.v(\d+)\)', swift)
    if not m:
        raise InputError('Capacitor iOS: platform minimum not found')
    # the iOS web view is the OS's WebKit: the client's Safari/iOS build target is an iOS floor too
    floors['mobile.ios'] = max((int(m.group(1)),), floors.get('web.ios', ()))
    return floors


def check_pins(root: str) -> list[str]:
    data = load_platforms(root)
    pins = {
        **{f'web.{k}': v for k, v in data['web'].items() if not k.startswith('_')},
        'web.ios': data['mobile'].get('ios'),
        'desktop.macos': data['desktop'].get('macos'),
        'desktop.windows': data['desktop'].get('windows'),
        'mobile.android': (data['mobile'].get('android') or {}).get('api'),
        'mobile.ios': data['mobile'].get('ios'),
    }
    problems = []
    for key, floor in sorted(dependency_floors(root).items()):
        pin = pins.get(key)
        if pin is None:
            problems.append(f'{key}: no pin in {PLATFORMS} (dependency floor {".".join(map(str, floor))})')
        elif version_tuple(pin) < floor:
            problems.append(f'{key}: pin {pin} is below the dependency floor {".".join(map(str, floor))}')
    return problems


# ── SBOM ─────────────────────────────────────────────────────────────────────────────────────────────

def unquote(s: str) -> str:
    s = s.strip()
    return s[1:-1] if len(s) >= 2 and s[0] == s[-1] and s[0] in '\'"' else s


def pnpm_components(text: str) -> list[dict]:
    """Registry packages of a pnpm-lock.yaml v9 `packages:` section, with the sha512 integrity as a hash."""
    out, key, inside = {}, None, False
    for ln in text.splitlines():
        if ln and not ln.startswith((' ', '#')):
            inside = ln.split(':', 1)[0] == 'packages'
            key = None
            continue
        if not inside:
            continue
        if re.match(r'^  \S', ln) and ln.rstrip().endswith(':'):
            key = unquote(ln.strip()[:-1])
            at = key.find('@', 1)
            if at > 0 and re.match(r'^\d', key[at + 1:]):  # skip file:, link:, git and tarball URLs
                name, version = key[:at], key[at + 1:]
                purl = f'pkg:npm/{name.replace("@", "%40")}@{version}'
                out[key] = {'type': 'library', 'name': name, 'version': version, 'purl': purl, 'bom-ref': purl}
            else:
                key = None
        elif key and 'integrity: sha512-' in ln:
            b64 = ln.split('integrity: sha512-', 1)[1].split('}', 1)[0].split(',', 1)[0].strip()
            try:
                out[key]['hashes'] = [{'alg': 'SHA-512', 'content': base64.b64decode(b64).hex()}]
            except ValueError:
                raise InputError(f'pnpm-lock.yaml: bad integrity for {key}')
    return list(out.values())


def cargo_components(text: str) -> list[dict]:
    """crates.io packages of a Cargo.lock with their SHA-256 checksum (workspace crates have no source)."""
    out = []
    for block in re.split(r'^\[\[package\]\]\s*$', text, flags=re.M)[1:]:
        f = dict(re.findall(r'^(\w+)\s*=\s*"([^"]*)"', block, flags=re.M))
        src = f.get('source', '')
        if not src.startswith(('registry+https://github.com/rust-lang/crates.io-index', 'sparse+https://index.crates.io')):
            continue
        purl = f'pkg:cargo/{f["name"]}@{f["version"]}'
        c = {'type': 'library', 'name': f['name'], 'version': f['version'], 'purl': purl, 'bom-ref': purl}
        if f.get('checksum'):
            c['hashes'] = [{'alg': 'SHA-256', 'content': f['checksum']}]
        out.append(c)
    return out


def sbom(root: str, ref: str, version: str | None = None) -> dict:
    commit = commit_of(root, ref)
    if not commit:
        raise InputError(f'unknown ref {ref}')
    comps = {}
    texts = {path: show(root, commit, path) for path in LOCKS}
    for c in pnpm_components(texts['pnpm-lock.yaml']) + cargo_components(texts['backend/Cargo.lock']):
        comps[c['bom-ref']] = c
    url = repo_url(root)
    return {
        'bomFormat': 'CycloneDX',
        'specVersion': '1.6',
        'serialNumber': f'urn:uuid:{uuid.uuid5(uuid.NAMESPACE_URL, f"{url}@{commit}")}',
        'version': 1,
        'metadata': {
            'timestamp': iso(commit_time(root, commit)),
            'tools': {'components': [{'type': 'application', 'name': 'towhom-release'}]},
            'component': {
                'type': 'application', 'name': 'towhom', 'version': version or commit[:12], 'bom-ref': 'towhom',
                'licenses': [{'license': {'id': 'AGPL-3.0-only'}}],
                'externalReferences': [{'type': 'vcs', 'url': f'{url}@{commit}'}],
            },
        },
        'components': [comps[k] for k in sorted(comps)],
    }


# ── changelog and migration notes ────────────────────────────────────────────────────────────────────

def range_spec(root: str, frm: str | None, to: str) -> str:
    if not commit_of(root, to):
        raise InputError(f'unknown ref {to}')
    if frm and not commit_of(root, frm):
        raise InputError(f'unknown ref {frm}')
    return f'{frm}..{to}' if frm else to


def changelog(root: str, frm: str | None, to: str, title: str) -> str:
    log = git(root, 'log', '--no-merges', '--reverse', '--format=%H%x1f%s%x1f%b%x1e', range_spec(root, frm, to))
    groups: dict[str, list[str]] = {}
    breaking = []
    for rec in log.split('\x1e'):
        rec = rec.strip('\n')
        if not rec:
            continue
        sha, subject, body = (rec.split('\x1f') + ['', ''])[:3]
        m = COMMIT.match(subject)
        kind, scope, bang, summary = (m.group(1), m.group(3), m.group(4), m.group(5)) if m else ('', None, None, subject)
        line = f'- {f"**{scope}:** " if scope else ""}{summary} ({sha[:7]})'
        if bang or re.search(r'^BREAKING[ -]CHANGE:', body, flags=re.M):
            breaking.append(line)
        key = kind if kind in dict(SECTIONS) else 'other'
        groups.setdefault(key, []).append(line)
    out = [f'# {title}', '', f'Changes {"since " + frm if frm else "up to the first release"}.', '']
    if breaking:
        out += ['## Breaking changes', '', *breaking, '']
    for key, heading in (*SECTIONS, ('other', 'Other')):
        if groups.get(key):
            out += [f'## {heading}', '', *groups[key], '']
    if not groups:
        out += ['No changes.', '']
    return '\n'.join(out)


def migration_title(sql: str) -> str:
    for ln in sql.splitlines():
        ln = ln.strip()
        if ln.startswith('--') and 'SPDX-License-Identifier' not in ln:
            return ln.lstrip('-').strip()
    return '(no description)'


def migrations(root: str, frm: str | None, to: str) -> tuple[str, list[str]]:
    """(notes, problems). A migration released at `frm` must be unchanged at `to` (SQLx refuses a changed one)."""
    range_spec(root, frm, to)
    problems = []
    if frm:
        diff = git(root, 'diff', '--name-status', '--no-renames', frm, to, '--', MIGRATIONS)
        added = []
        for ln in diff.splitlines():
            status, path = ln.split('\t', 1)
            if status == 'A':
                added.append(path)
            else:
                problems.append(f'{path}: released migration {"removed" if status == "D" else "changed"} since {frm}')
    else:
        added = git(root, 'ls-tree', '-r', '--name-only', to, '--', MIGRATIONS).splitlines()
    ups = sorted(p for p in added if p.endswith('.up.sql'))
    out = ['# Migration notes', '']
    if not ups:
        out += [f'No database migrations {"since " + frm if frm else "in this release"}: the upgrade replaces the '
                'images only.', '']
    else:
        out += [f'{len(ups)} database migration(s) {"since " + frm if frm else "in this release"}. The one-shot '
                '`migrate` service applies them before `api` and `worker` start (deployment: One-shot migration).',
                '', 'Before upgrading: `towhom-backup create` (a restore migrates a fresh database to the '
                'backup\'s schema version, so the backup is the rollback path; down migrations are for development).',
                '', '| Migration | Description |', '|---|---|']
        for p in ups:
            name = os.path.basename(p)[:-len('.up.sql')]
            desc = migration_title(show(root, to, p)).replace('|', '\\|')
            out.append(f'| `{name}` | {desc} |')
        out.append('')
    return '\n'.join(out), problems


def previous_tag(root: str, tag: str) -> str | None:
    if not commit_of(root, f'{tag}^'):
        return None
    out = git(root, 'describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', f'{tag}^', check=False).strip()
    return out or None


# ── signing (DSSE + Ed25519 via openssl) ─────────────────────────────────────────────────────────────

def openssl(*args: str, data: bytes | None = None) -> bytes:
    exe = shutil.which('openssl')
    if not exe:
        raise InputError('openssl not found (OpenSSL 3.x is required for Ed25519)')
    p = subprocess.run([exe, *args], input=data, capture_output=True)
    if p.returncode != 0:
        raise InputError(f'openssl {args[0]}: {p.stderr.decode(errors="replace").strip()}')
    return p.stdout


def pae(payload_type: str, payload: bytes) -> bytes:
    """DSSE v1 pre-authentication encoding."""
    t = payload_type.encode()
    return b'DSSEv1 %d %s %d %s' % (len(t), t, len(payload), payload)


def key_id(pub_pem: str) -> str:
    der = openssl('pkey', '-pubin', '-in', pub_pem, '-outform', 'DER')
    return hashlib.sha256(der).hexdigest()


def sign_envelope(statement: bytes, key_pem: str) -> dict:
    with tempfile.TemporaryDirectory() as tmp:
        msg, pub = os.path.join(tmp, 'pae'), os.path.join(tmp, 'pub.pem')
        with open(msg, 'wb') as f:
            f.write(pae(PAYLOAD_TYPE, statement))
        if b'ED25519' not in openssl('pkey', '-in', key_pem, '-noout', '-text').upper():
            raise InputError(f'{key_pem}: not an Ed25519 private key')
        openssl('pkey', '-in', key_pem, '-pubout', '-out', pub)
        sig = openssl('pkeyutl', '-sign', '-inkey', key_pem, '-rawin', '-in', msg)
        return {'payloadType': PAYLOAD_TYPE, 'payload': base64.b64encode(statement).decode(),
                'signatures': [{'keyid': key_id(pub), 'sig': base64.b64encode(sig).decode()}]}


def verify_envelope(env: dict, pub_pem: str) -> bytes:
    if env.get('payloadType') != PAYLOAD_TYPE:
        raise Violation(f'{ENVELOPE}: payloadType is not {PAYLOAD_TYPE}')
    try:
        payload = base64.b64decode(env['payload'], validate=True)
    except (KeyError, ValueError) as e:
        raise Violation(f'{ENVELOPE}: bad payload') from e
    kid = key_id(pub_pem)
    with tempfile.TemporaryDirectory() as tmp:
        msg, sigf = os.path.join(tmp, 'pae'), os.path.join(tmp, 'sig')
        with open(msg, 'wb') as f:
            f.write(pae(PAYLOAD_TYPE, payload))
        for s in env.get('signatures') or []:
            if s.get('keyid') != kid:
                continue
            try:
                raw = base64.b64decode(s.get('sig', ''), validate=True)
            except ValueError:
                continue
            with open(sigf, 'wb') as f:
                f.write(raw)
            p = subprocess.run([shutil.which('openssl') or 'openssl', 'pkeyutl', '-verify', '-pubin', '-inkey', pub_pem,
                                '-rawin', '-in', msg, '-sigfile', sigf], capture_output=True)
            if p.returncode == 0:
                return payload
    raise Violation(f'{ENVELOPE}: no valid signature from key {kid[:16]}')


# ── assemble / verify ────────────────────────────────────────────────────────────────────────────────

def parse_sums(text: str) -> dict[str, str]:
    out = {}
    for ln in text.splitlines():
        m = re.match(r'^([0-9a-f]{64})  (\S+)$', ln)
        if not m:
            raise Violation(f'{SUMS}: malformed line {ln!r}')
        out[m.group(2)] = m.group(1)
    return out


def perf_report(path: str | None, head: str) -> None:
    """Regressions block release (blueprint §16.1, P17.02): the `perf_budget.py release` report of this commit passed."""
    if not path:
        raise Violation('no performance report: run `perf_budget.py release` on the release commit (--perf-report)')
    try:
        with open(path, encoding='utf-8') as f:
            report = json.load(f)
    except (OSError, ValueError) as e:
        raise InputError(f'--perf-report {path}: {e}') from e
    if not isinstance(report, dict) or report.get('kind') != PERF_KIND:
        raise InputError(f'--perf-report {path}: not a {PERF_KIND} report')
    if report.get('verdict') != 'pass':
        raise Violation(f'performance report verdict {report.get("verdict")}: {"; ".join(report.get("problems") or [])}')
    if report.get('commit') != head:
        raise Violation(f'performance report measured {str(report.get("commit"))[:12]}, HEAD is {head[:12]}')


def assemble(root: str, a) -> list[str]:
    if not SEMVER.match(a.version):
        raise InputError(f'--version {a.version}: not X.Y.Z')
    tag = f'v{a.version}'
    head, tagged = commit_of(root, 'HEAD'), commit_of(root, f'refs/tags/{tag}')
    if not tagged:
        raise Violation(f'source tag {tag} does not exist (tag the release commit first)')
    if tagged != head:
        raise Violation(f'source tag {tag} names {tagged[:12]}, HEAD is {head[:12]}')
    if git(root, 'status', '--porcelain', '--untracked-files=no').strip():
        raise Violation('the working tree has uncommitted changes: a release is built from the tag only')
    perf_report(a.perf_report, head)
    images = []
    for ref in a.image or []:
        m = IMAGE.match(ref)
        if not m:
            raise InputError(f'--image {ref}: expected NAME@sha256:<64 hex>')
        images.append((m.group(1), m.group(2)))
    if not os.path.isdir(a.artifacts):
        raise InputError(f'--artifacts {a.artifacts}: not a directory')
    arts = sorted(os.listdir(a.artifacts))
    reserved = set(METADATA) | {SUMS, ENVELOPE}
    for name in arts:
        if not os.path.isfile(os.path.join(a.artifacts, name)) or os.path.islink(os.path.join(a.artifacts, name)):
            raise InputError(f'artifact {name}: only regular files (no directories or links)')
        if name in reserved or not re.match(r'^[A-Za-z0-9._+-]+$', name):
            raise InputError(f'artifact {name}: reserved or unsafe file name')
    if not arts:
        raise InputError(f'--artifacts {a.artifacts}: no artifacts')
    problems = check_pins(root)
    prev = a.previous_tag if a.previous_tag is not None else previous_tag(root, tag)
    notes, mig_problems = migrations(root, prev or None, tag)
    problems += mig_problems
    if problems:
        return problems
    out = a.out
    if os.path.exists(out) and os.listdir(out):
        raise InputError(f'--out {out}: must be empty')
    os.makedirs(out, exist_ok=True)
    for name in arts:
        shutil.copyfile(os.path.join(a.artifacts, name), os.path.join(out, name))
    epoch = commit_time(root, tag)
    write(os.path.join(out, 'sbom.cdx.json'), dump(sbom(root, tag, a.version)))
    write(os.path.join(out, 'CHANGELOG.md'), changelog(root, prev or None, tag, f'ToWhom {a.version}'))
    write(os.path.join(out, 'MIGRATIONS.md'), notes)
    shutil.copyfile(os.path.join(root, PLATFORMS), os.path.join(out, 'platforms.json'))
    shutil.copyfile(a.perf_report, os.path.join(out, 'perf-report.json'))
    write(os.path.join(out, 'IMAGES'), ''.join(f'{n}@sha256:{d}\n' for n, d in images))
    url = repo_url(root)
    write(os.path.join(out, 'release.json'), dump({
        'version': a.version, 'tag': tag, 'commit': head, 'previousTag': prev or None, 'repository': url,
        'sourceDateEpoch': epoch}))
    files = sorted(arts + list(METADATA))
    digests = {n: sha256_file(os.path.join(out, n)) for n in files}
    write(os.path.join(out, SUMS), ''.join(f'{digests[n]}  {n}\n' for n in files))
    deps = [{'uri': f'git+{url}@refs/tags/{tag}', 'digest': {'gitCommit': head}}]
    for path in ('rust-toolchain.toml', '.node-version', 'package.json', *LOCKS):
        deps.append({'name': path, 'digest': {'sha256': hashlib.sha256(show(root, tag, path).encode()).hexdigest()}})
    statement = {
        '_type': STATEMENT_TYPE,
        'subject': [{'name': n, 'digest': {'sha256': digests[n]}} for n in files]
        + [{'name': n, 'digest': {'sha256': d}} for n, d in images],
        'predicateType': PREDICATE_TYPE,
        'predicate': {
            'buildDefinition': {
                'buildType': BUILD_TYPE,
                'externalParameters': {'version': a.version, 'tag': tag, 'previousTag': prev or None},
                'resolvedDependencies': deps,
            },
            'runDetails': {'builder': {'id': a.builder_id}, 'metadata': {'finishedOn': iso(epoch)}},
        },
    }
    env = sign_envelope(json.dumps(statement, sort_keys=True, separators=(',', ':')).encode(), a.key)
    write(os.path.join(out, ENVELOPE), dump(env))
    return []


def verify(root: str, d: str, pub: str) -> list[str]:
    try:
        with open(os.path.join(d, ENVELOPE), encoding='utf-8') as f:
            env = json.load(f)
        with open(os.path.join(d, SUMS), encoding='utf-8') as f:
            sums = parse_sums(f.read())
        with open(os.path.join(d, 'IMAGES'), encoding='utf-8') as f:
            images = {}
            for ln in f.read().splitlines():
                m = IMAGE.match(ln)
                if not m:
                    raise Violation(f'IMAGES: malformed line {ln!r}')
                images[m.group(1)] = m.group(2)
    except (OSError, ValueError) as e:
        raise Violation(f'{d}: {e}') from e
    statement = json.loads(verify_envelope(env, pub))
    problems = []
    if statement.get('_type') != STATEMENT_TYPE or statement.get('predicateType') != PREDICATE_TYPE:
        problems.append('provenance: not an in-toto v1 statement with a SLSA v1 predicate')
    subjects = {s.get('name'): (s.get('digest') or {}).get('sha256') for s in statement.get('subject') or []}
    if subjects != {**sums, **images}:
        problems.append(f'provenance subjects differ from {SUMS} + IMAGES')
    for name, digest in sorted(sums.items()):
        path = os.path.join(d, name)
        if os.path.basename(name) != name or not os.path.isfile(path):
            problems.append(f'{name}: listed in {SUMS} but missing')
        elif sha256_file(path) != digest:
            problems.append(f'{name}: SHA-256 differs from {SUMS}')
    extra = set(os.listdir(d)) - set(sums) - {SUMS, ENVELOPE}
    problems += [f'{name}: not listed in {SUMS}' for name in sorted(extra)]
    return problems


def keygen(out_dir: str) -> None:
    os.makedirs(out_dir, exist_ok=True)
    key, pub = os.path.join(out_dir, 'release-signing.key.pem'), os.path.join(out_dir, 'release-signing.pub.pem')
    if os.path.exists(key):
        raise InputError(f'{key} exists: never overwrite a signing key')
    old = os.umask(0o077)
    try:
        openssl('genpkey', '-algorithm', 'ED25519', '-out', key)
    finally:
        os.umask(old)
    openssl('pkey', '-in', key, '-pubout', '-out', pub)
    print(f'private key {key} (keep secret)\npublic key  {pub} (publish; key id {key_id(pub)})')


# ── CLI ──────────────────────────────────────────────────────────────────────────────────────────────

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--root', default=ROOT)
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('keygen').add_argument('--out-dir', required=True)
    sub.add_parser('pins')
    p = sub.add_parser('sbom')
    p.add_argument('--ref', default='HEAD')
    p.add_argument('--out', required=True)
    for name in ('changelog', 'migrations'):
        p = sub.add_parser(name)
        p.add_argument('--from', dest='frm')
        p.add_argument('--to', default='HEAD')
    p = sub.add_parser('assemble')
    p.add_argument('--version', required=True)
    p.add_argument('--artifacts', required=True)
    p.add_argument('--out', required=True)
    p.add_argument('--key', required=True)
    p.add_argument('--perf-report')
    p.add_argument('--previous-tag')
    p.add_argument('--image', action='append')
    p.add_argument('--builder-id', default='urn:towhom:builder:local')
    p = sub.add_parser('verify')
    p.add_argument('--dir', required=True)
    p.add_argument('--pubkey', required=True)
    a = ap.parse_args(argv)
    root = os.path.abspath(a.root)
    try:
        problems: list[str] = []
        if a.cmd == 'keygen':
            keygen(a.out_dir)
        elif a.cmd == 'pins':
            problems = check_pins(root)
        elif a.cmd == 'sbom':
            write(a.out, dump(sbom(root, a.ref)))
        elif a.cmd == 'changelog':
            sys.stdout.write(changelog(root, a.frm, a.to, 'Changelog'))
        elif a.cmd == 'migrations':
            notes, problems = migrations(root, a.frm, a.to)
            sys.stdout.write(notes)
        elif a.cmd == 'assemble':
            problems = assemble(root, a)
        elif a.cmd == 'verify':
            problems = verify(root, a.dir, a.pubkey)
    except InputError as e:
        print(f'release: error: {e}', file=sys.stderr)
        return 2
    except Violation as e:
        problems = [str(e)]
    for p in problems:
        print(f'release: FAIL {p}', file=sys.stderr)
    if not problems and a.cmd in ('pins', 'assemble', 'verify'):
        print(f'release: {a.cmd} PASS')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
