# SPDX-License-Identifier: AGPL-3.0-only
"""Fetch a decision-model artifact at its pinned revision and keep only files that match their pins (P9.02).

    python3 model_fetch.py <registry entry dir> <destination dir> [--cache <dir>] [--base-url https://huggingface.co]
    python3 model_fetch.py --list <registry entry dir>

Reads `<entry>/manifest.json` (schema `towhom-model-artifact/1`, see models/registry/README.md) and downloads
every pinned file from `<base>/<repo>/resolve/<revision>/<path>` into the destination. A file whose size or
SHA-256 differs from the pin is deleted and the run fails (exit 1); an already present file that matches is kept.
A download that breaks off is continued where it stopped; `--cache` keeps the files (`<sha256>.locked`, checked on
every use) and unfinished downloads (`<sha256>.locked.part`) for the next run; runs that share it take turns per file
(`<sha256>.lock`). Older scripts keep, rename and delete `<sha256>` and `<sha256>.part`: this one changes neither and
only copies a `<sha256>` that matches its pin instead of downloading it. A path that leaves the destination, a missing pin or a non-commit revision is refused before any request (exit 2).
The runtime checks the same pins again at load (`decision_engine::ModelArtifact::load`). Standard library only.
"""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
import re
import shutil
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath

SCHEMA = 'towhom-model-artifact/1'
HEX40 = re.compile(r'^[0-9a-f]{40}$')
HEX64 = re.compile(r'^[0-9a-f]{64}$')
CHUNK = 1 << 20
TRIES = 5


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


def download(url, part, pin, wait):
    """Download `url` into `part`, continuing after what it already holds; None, or the reason it is still not whole.
    A connection that fails or ends early is retried from there (TRIES in all); a refused request is not."""
    reason = None
    for attempt in range(TRIES):
        if attempt:
            time.sleep(attempt * wait)
        have = part.stat().st_size if part.exists() else 0
        if have >= pin['size']:  # leftover of another run: its digest decides
            return None
        headers = {'User-Agent': 'towhom-model-fetch'}
        if have:
            headers['Range'] = f'bytes={have}-'
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=120) as resp:
                # a server that ignores the range answers 200 with the whole file
                with open(part, 'ab' if have and resp.status == 206 else 'wb') as out:
                    for chunk in iter(lambda: resp.read(CHUNK), b''):
                        out.write(chunk)
        except urllib.error.HTTPError as e:
            reason = f'download failed: {e}'
            if e.code < 500:
                break
            continue
        except (OSError, http.client.HTTPException) as e:  # URLError is an OSError
            reason = f'download failed: {e}'
            continue
        got = part.stat().st_size
        if got >= pin['size']:
            return None
        reason = f'size {got} != pinned {pin["size"]}'
    return reason


@contextlib.contextmanager
def file_lock(path):
    """Hold `path` alone among all processes and containers on this host; it ends with the process that holds it."""
    with open(path, 'w') as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        yield


def take_over(old, kept, pin):
    """Copy the finished file `old` of an older script to `kept` when it matches its pin. The copy is checked, not `old`,
    which that script may delete at any moment."""
    if not old.exists():
        return False
    copy = kept.with_name(kept.name + '.copy')
    try:
        shutil.copyfile(old, copy)
        if matches(copy, pin) is None:
            os.replace(copy, kept)
            return True
    except FileNotFoundError:
        pass
    finally:
        copy.unlink(missing_ok=True)
    return False


def place(url, pin, target, cache, wait):
    """Put one pinned file at `target`, through `cache` when there is one; None, or the reason it could not."""
    # `<sha256>` and `<sha256>.part` in the cache belong to the scripts of older checkouts: one that fails its check
    # deletes both, without a lock before f237dae (P17.32, P17.33)
    kept = cache / (pin['sha256'] + '.locked') if cache else target
    part = kept.with_name(kept.name + '.part')
    have = cache and (kept.exists() and matches(kept, pin) is None or take_over(cache / pin['sha256'], kept, pin))
    if not have:
        reason = download(url, part, pin, wait)
        if reason:
            if not cache:
                part.unlink(missing_ok=True)
            return reason
        reason = matches(part, pin)
        if reason:
            part.unlink(missing_ok=True)
            kept.unlink(missing_ok=True)
            return reason
        os.replace(part, kept)
    if cache:
        copy = target.with_name(target.name + '.part')
        shutil.copyfile(kept, copy)
        os.replace(copy, target)
    return None


def fetch(entry, dest, base, cache=None, wait=2.0):
    """Put every pinned file into `dest`. With `cache` the downloads are kept there, one file per SHA-256, and copied
    from it; an unfinished download stays there too, so the next run continues it."""
    m = load_manifest(entry)
    dest = Path(dest)
    if cache:
        cache = Path(cache)
        cache.mkdir(parents=True, exist_ok=True)
    failures = []
    for pin in m['files']:
        rel = pin['path']
        target = dest / safe_rel(rel)
        if target.exists() and matches(target, pin) is None:
            print(f'ok (present) {rel}')
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        # another run on the same cache (a parallel image build) downloads the same files: wait for it, then look
        with file_lock(cache / (pin['sha256'] + '.lock')) if cache else contextlib.nullcontext():
            reason = place(url_of(base, m, rel), pin, target, cache, wait)
        if reason:
            failures.append(f'{rel}: {reason}')
            continue
        print(f'ok {rel} {pin["sha256"]}')
    for f in failures:
        print(f'model-fetch: {f}', file=sys.stderr)
    return 1 if failures else 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--list', action='store_true', help='print url, size and sha256 of every pin and exit')
    ap.add_argument('--base-url', default='https://huggingface.co')
    ap.add_argument('--cache', help='directory that keeps the downloads between runs')
    ap.add_argument('--retry-wait', type=float, default=2.0, metavar='S', help='seconds before the first retry, more before each next one')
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
        return fetch(a.entry, a.dest, a.base_url, a.cache, a.retry_wait)
    except (ManifestError, json.JSONDecodeError, OSError) as e:
        print(f'model-fetch: {e}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
