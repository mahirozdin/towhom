#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Keep a cargo target directory under a size limit: `prune_target.py [--max-gb N] [--dry-run] [target…]`.

Cargo never deletes stale build units: every feature/flag change leaves another
`<target>/<profile>/build/<pkg>/<hash>/` behind, and incremental caches only grow. Parallel worktrees made one
target reach 70 GB. When a target is larger than the limit (default 20 GB, env TOWHOM_TARGET_MAX_GB), this
removes, per (package, unit kind) — units with the same fingerprint file names — every hash except the newest,
then every `incremental/` directory. Below the limit it does nothing. A target cargo is building in (one of its
lock files is held) is skipped; the locks are held while pruning, so cargo waits instead of racing. A removed
unit is only rebuilt by the next cargo run; nothing outside the target is touched.

Called by verify.sh after every K1/K2 run (target: backend/target). Exit status is 0 unless the arguments are bad.
"""
import argparse
import fcntl
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PROFILES = ('debug', 'release')
LOCKS = ('.cargo-lock', '.cargo-build-lock', '.cargo-artifact-lock')


def disk_bytes(path):
    total = 0
    for root, _, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_blocks * 512
            except OSError:
                pass
    return total


def lock_target(target):
    """Exclusive non-blocking locks on every cargo lock file; None when cargo holds one."""
    held = []
    for profile in PROFILES:
        for name in LOCKS:
            path = os.path.join(target, profile, name)
            if not os.path.exists(path):
                continue
            fd = os.open(path, os.O_RDWR)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                os.close(fd)
                for h in held:
                    os.close(h)
                return None
            held.append(fd)
    return held


def stale_units(target):
    """Every build unit dir that is not the newest of its (package, fingerprint name set) group."""
    stale = []
    for profile in PROFILES:
        build = os.path.join(target, profile, 'build')
        if not os.path.isdir(build):
            continue
        for pkg in sorted(os.listdir(build)):
            groups = {}
            pdir = os.path.join(build, pkg)
            if not os.path.isdir(pdir):
                continue
            for h in os.listdir(pdir):
                fp = os.path.join(pdir, h, 'fingerprint')
                if not os.path.isdir(fp):
                    continue
                names = frozenset(n for n in os.listdir(fp) if n.endswith('.json'))
                if not names:
                    continue
                stamp = os.path.join(fp, 'invoked.timestamp')
                groups.setdefault(names, []).append((os.path.getmtime(stamp if os.path.exists(stamp) else fp), h))
            for items in groups.values():
                items.sort(reverse=True)
                stale += [os.path.join(pdir, h) for _, h in items[1:]]
    return stale


def prune(target, max_bytes, dry=False, out=print):
    if not os.path.isdir(target):
        return 'missing'
    size = disk_bytes(target)
    if size <= max_bytes:
        return 'under'
    held = lock_target(target)
    if held is None:
        out(f'SKIP prune {target} — {size / 1e9:.1f} GB, cargo is using it')
        return 'busy'
    try:
        victims = stale_units(target)
        victims += [p for p in (os.path.join(target, pr, 'incremental') for pr in PROFILES) if os.path.isdir(p)]
        if not dry:
            for p in victims:
                shutil.rmtree(p, ignore_errors=True)
    finally:
        for fd in held:
            os.close(fd)
    after = size if dry else disk_bytes(target)
    verb = 'would remove' if dry else 'removed'
    out(f'PRUNE {target} — {verb} {len(victims)} stale dirs: {size / 1e9:.1f} GB → {after / 1e9:.1f} GB'
        f' (limit {max_bytes / 1e9:.0f} GB)')
    if not dry and after > max_bytes:
        out(f'PRUNE {target} still over the limit — run `cargo clean --manifest-path backend/Cargo.toml`')
    return 'pruned'


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('targets', nargs='*', default=[os.path.join(ROOT, 'backend', 'target')])
    ap.add_argument('--max-gb', type=float, default=float(os.environ.get('TOWHOM_TARGET_MAX_GB') or 20))
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args(argv)
    for t in a.targets:
        prune(t, int(a.max_gb * 1e9), a.dry_run)
    return 0


if __name__ == '__main__':
    sys.exit(main())
