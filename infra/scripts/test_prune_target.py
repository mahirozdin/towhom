#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""prune_target.py test: `python3 test_prune_target.py` (exit 0 = passed).

Expected behaviour from the rule "a target over the size limit loses its stale build units and incremental caches,
never the newest unit of a package, and never while cargo builds in it": a fake cargo build-dir is laid out with
several hashes per package and unit kind, and the survivors are checked by name.
"""
import fcntl
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import prune_target  # noqa: E402

KB = 1024


def unit(target, pkg, h, kinds, mtime, size=64 * KB):
    fp = os.path.join(target, 'debug', 'build', pkg, h, 'fingerprint')
    os.makedirs(fp)
    for k in kinds:
        open(os.path.join(fp, k + '.json'), 'w').write('{}')
    open(os.path.join(fp, 'invoked.timestamp'), 'w').close()
    os.utime(os.path.join(fp, 'invoked.timestamp'), (mtime, mtime))
    open(os.path.join(fp, '..', 'blob'), 'wb').write(b'x' * size)


def layout(d):
    t = os.path.join(d, 'target')
    unit(t, 'tokio', 'aaa', ['lib-tokio'], 100)
    unit(t, 'tokio', 'bbb', ['lib-tokio'], 300)              # newest lib → kept
    unit(t, 'tokio', 'ccc', ['lib-tokio'], 200)
    unit(t, 'ring', 'b1', ['build-script-build'], 100)        # build script and its run are separate unit kinds
    unit(t, 'ring', 'r1', ['run-build-script-build'], 50)
    unit(t, 'ring', 'r2', ['run-build-script-build'], 90)     # newest run → kept
    unit(t, 'ünïcode-ß', 'only', ['lib-x'], 10)               # single unit, non-ASCII name → kept
    os.makedirs(os.path.join(t, 'debug', 'build', 'empty', 'nofp'))  # no fingerprint → not a unit, left alone
    os.makedirs(os.path.join(t, 'debug', 'incremental', 'api-1'))
    open(os.path.join(t, 'debug', 'incremental', 'api-1', 'q'), 'wb').write(b'x' * 64 * KB)
    open(os.path.join(t, 'debug', '.cargo-lock'), 'w').close()
    return t


def survivors(t):
    b = os.path.join(t, 'debug', 'build')
    return {f'{p}/{h}' for p in os.listdir(b) for h in os.listdir(os.path.join(b, p))}


def test_under_limit_touches_nothing():
    with tempfile.TemporaryDirectory() as d:
        t = layout(d)
        before = survivors(t)
        assert prune_target.prune(t, 10**12, out=lambda m: None) == 'under'
        assert survivors(t) == before and os.path.isdir(os.path.join(t, 'debug', 'incremental'))


def test_over_limit_keeps_newest_unit_per_kind():
    with tempfile.TemporaryDirectory() as d:
        t = layout(d)
        msgs = []
        assert prune_target.prune(t, 1, out=msgs.append) == 'pruned'
        assert survivors(t) == {'tokio/bbb', 'ring/b1', 'ring/r2', 'ünïcode-ß/only', 'empty/nofp'}, survivors(t)
        assert not os.path.exists(os.path.join(t, 'debug', 'incremental'))
        assert msgs[0].startswith(f'PRUNE {t} — removed 4 stale dirs'), msgs  # aaa, ccc, r1, incremental
        assert any('still over the limit' in m for m in msgs), msgs


def test_dry_run_reports_without_deleting():
    with tempfile.TemporaryDirectory() as d:
        t = layout(d)
        before = survivors(t)
        msgs = []
        prune_target.prune(t, 1, dry=True, out=msgs.append)
        assert survivors(t) == before and 'would remove 4 stale dirs' in msgs[0], msgs


def test_busy_target_is_skipped():
    with tempfile.TemporaryDirectory() as d:
        t = layout(d)
        before = survivors(t)
        fd = os.open(os.path.join(t, 'debug', '.cargo-lock'), os.O_RDWR)
        fcntl.flock(fd, fcntl.LOCK_SH)  # what a running cargo holds
        try:
            msgs = []
            assert prune_target.prune(t, 1, out=msgs.append) == 'busy'
            assert survivors(t) == before and 'cargo is using it' in msgs[0], msgs
        finally:
            os.close(fd)


def test_missing_target_is_quiet():
    msgs = []
    assert prune_target.prune('/nonexistent/towhom-target', 1, out=msgs.append) == 'missing' and not msgs


if __name__ == '__main__':
    for name, fn in sorted(globals().items()):
        if name.startswith('test_') and callable(fn):
            fn()
            print('ok', name)
