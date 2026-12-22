#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""webkit_host.sh regression test (P12 review r2): `python3 test_webkit_host.py` (exit 0 = passed).

The smoke lanes run webkit_host.sh side by side in one workspace. With stub `ldd`, `apt-get` and `dpkg-deb` (a slow
download, a package that is unusable until it is complete) every parallel run must print a launcher, and a truncated
package left behind by a killed run must not break the next one.
"""
import os
import shutil
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = 'root/usr/lib/x86_64-linux-gnu/libevent-2.1.so.7'
STUBS = {
    # libevent is missing until it is unpacked
    'ldd': '[ -e "$CACHE_DIR/%s" ] || echo "libevent-2.1.so.7 => not found"' % LIB,
    # apt-get download: writes the package in two halves
    'apt-get': 'echo run >>"$APT_LOG"; printf half >libevent.deb; sleep 0.5; printf full >>libevent.deb',
    # dpkg-deb -x DEB DIR
    'dpkg-deb': '[ "$(cat "$2")" = halffull ] || { echo "truncated or corrupt" >&2; exit 2; }\n'
                'mkdir -p "$3/usr/lib/x86_64-linux-gnu"; touch "$3/usr/lib/x86_64-linux-gnu/libevent-2.1.so.7"',
}
failures = []


def check(name, ok, detail=''):
    if not ok:
        failures.append(f'{name}: {detail}')


def executable(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        f.write('#!/usr/bin/env bash\n' + text + '\n')
    os.chmod(path, 0o755)


def scenario(leftover, runs):
    with tempfile.TemporaryDirectory() as root:
        script = os.path.join(root, 'infra', 'scripts', 'webkit_host.sh')
        os.makedirs(os.path.dirname(script))
        shutil.copy(os.path.join(HERE, 'webkit_host.sh'), script)
        cache = os.path.join(root, 'apps', 'client', 'node_modules', '.cache', 'webkit-host')
        os.makedirs(os.path.join(cache, 'debs') if leftover else os.path.join(root, 'apps', 'client'))
        if leftover:
            with open(os.path.join(cache, 'debs', 'old.deb'), 'w') as f:
                f.write('half')
        executable(os.path.join(root, 'browsers', 'webkit-1', 'minibrowser-wpe', 'bin', 'MiniBrowser'), 'true')
        for name, text in STUBS.items():
            executable(os.path.join(root, 'stubs', name), text)
        log = os.path.join(root, 'apt.log')
        env = dict(os.environ, PATH=os.path.join(root, 'stubs') + os.pathsep + os.environ['PATH'], CACHE_DIR=cache,
                   APT_LOG=log, PLAYWRIGHT_BROWSERS_PATH=os.path.join(root, 'browsers'), TMPDIR=root)
        procs = [subprocess.Popen(['bash', script], env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                 for _ in range(runs)]
        results = [(*p.communicate(timeout=60), p.returncode) for p in procs]
        launcher = os.path.join(cache, 'minibrowser-wpe.sh')
        with open(log) as f:
            downloads = len(f.readlines())
        return results, launcher, os.access(launcher, os.X_OK), downloads


for name, leftover, runs in (('parallel runs', False, 4), ('a truncated package left behind', True, 1)):
    results, launcher, runnable, downloads = scenario(leftover, runs)
    for out, err, rc in results:
        check(name, rc == 0 and out.strip() == launcher, f'exit {rc}, stdout {out!r}, stderr {err!r}')
    check(f'{name}: the launcher is executable', runnable)
    check(f'{name}: downloaded once', downloads == 1, f'{downloads} downloads')

if failures:
    print('FAIL test_webkit_host.py')
    for f in failures:
        print('  ' + f)
    raise SystemExit(1)
print('PASS test_webkit_host.py (2 scenarios)')
