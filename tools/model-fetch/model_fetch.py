# SPDX-License-Identifier: AGPL-3.0-only
"""Fetch a decision-model artifact at its pinned revision and keep only files that match their pins (P9.02).

    python3 model_fetch.py <registry entry dir> <destination dir> [--base-url https://huggingface.co]
    python3 model_fetch.py --list <registry entry dir>

Reads `<entry>/manifest.json` (schema `towhom-model-artifact/1`, see models/registry/README.md) and downloads
every pinned file from `<base>/<repo>/resolve/<revision>/<path>` into the destination. A file whose size or
SHA-256 differs from the pin is deleted and the run fails (exit 1); an already present file that matches is kept.
A path that leaves the destination, a missing pin or a non-commit revision is refused before any request (exit 2).
The runtime checks the same pins again at load (`decision_engine::ModelArtifact::load`). Standard library only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import urllib.request
from pathlib import Path, PurePosixPath

SCHEMA = 'towhom-model-artifact/1'
HEX40 = re.compile(r'^[0-9a-f]{40}$')
HEX64 = re.compile(r'^[0-9a-f]{64}$')
CHUNK = 1 << 20


class ManifestError(Exception):
    pass


def safe_rel(p):
    if not isinstance(p, str) or not p or '\\' in p or '\0' in p:
        raise ManifestError(f'unsafe path {p!r}')
    pp = PurePosixPath(p)
    if pp.is_absolute() or any(part in ('..', '.', '') for part in p.split('/')):
        raise ManifestError(f'unsafe path {p!r}')
    return pp


def load_manifest(entry):
    m = json.loads((Path(entry) / 'manifest.json').read_text(encoding='utf-8'))
    if m.get('schema') != SCHEMA:
        raise ManifestError(f'schema {m.get("schema")!r} is not {SCHEMA}')
    src = m.get('source') or {}
    if src.get('kind') != 'huggingface' or not src.get('repo'):
        raise ManifestError('source must be a huggingface repository')
    if not HEX40.match(src.get('revision') or ''):
        raise ManifestError('source.revision must be a full 40-hex commit hash')
    files = m.get('files') or []
    if not files:
        raise ManifestError('no pinned files')
    for f in files:
        safe_rel(f.get('path'))
        if not HEX64.match(f.get('sha256') or '') or not isinstance(f.get('size'), int):
            raise ManifestError(f'{f.get("path")}: size and lower-case SHA-256 must be pinned')
    return m


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(CHUNK), b''):
            h.update(chunk)
    return h.hexdigest()


def matches(path, pin):
    """None when the file matches its pin, else the reason."""
    size = path.stat().st_size
    if size != pin['size']:
        return f'size {size} != pinned {pin["size"]}'
    got = sha256_file(path)
    if got != pin['sha256']:
        return f'sha256 {got} != pinned {pin["sha256"]}'
    return None


def url_of(base, m, rel):
    return f'{base.rstrip("/")}/{m["source"]["repo"]}/resolve/{m["source"]["revision"]}/{rel}'


def fetch(entry, dest, base):
    m = load_manifest(entry)
    dest = Path(dest)
    failures = []
    for pin in m['files']:
        rel = pin['path']
        target = dest / safe_rel(rel)
        if target.exists() and matches(target, pin) is None:
            print(f'ok (present) {rel}')
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        part = target.with_name(target.name + '.part')
        try:
            req = urllib.request.Request(url_of(base, m, rel), headers={'User-Agent': 'towhom-model-fetch'})
            with urllib.request.urlopen(req, timeout=120) as resp, open(part, 'wb') as out:
                for chunk in iter(lambda: resp.read(CHUNK), b''):
                    out.write(chunk)
        except OSError as e:  # URLError / HTTPError are OSError
            part.unlink(missing_ok=True)
            failures.append(f'{rel}: download failed: {e}')
            continue
        reason = matches(part, pin)
        if reason:
            part.unlink(missing_ok=True)
            target.unlink(missing_ok=True)
            failures.append(f'{rel}: {reason}')
            continue
        os.replace(part, target)
        print(f'ok {rel} {pin["sha256"]}')
    for f in failures:
        print(f'model-fetch: {f}', file=sys.stderr)
    return 1 if failures else 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--list', action='store_true', help='print url, size and sha256 of every pin and exit')
    ap.add_argument('--base-url', default='https://huggingface.co')
    ap.add_argument('entry')
    ap.add_argument('dest', nargs='?')
    a = ap.parse_args(argv)
    try:
        if a.list:
            m = load_manifest(a.entry)
            for pin in m['files']:
                print(url_of(a.base_url, m, pin['path']), pin['size'], pin['sha256'])
            return 0
        if not a.dest:
            ap.error('destination directory required')
        return fetch(a.entry, a.dest, a.base_url)
    except (ManifestError, json.JSONDecodeError, OSError) as e:
        print(f'model-fetch: {e}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
