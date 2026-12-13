#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""toolchain.py regression test: `python3 test_toolchain.py` (exit 0 = passed).

Unit part: pins are read from .node-version / package.json packageManager / rust-toolchain.toml,
`check` goes red on a wrong or missing tool, `env` finds the Node install that matches the pin.
Proof part (P4.01): on this checkout, `install` (idempotent) then `check --fresh` — a clean
login shell that only evals `toolchain.py env` — reports Node, pnpm and Rust at their pins.
"""
import json
import os
import stat
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
TOOL = os.path.join(HERE, 'toolchain.py')


def write(path, body, exe=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as fh:
        fh.write(body)
    if exe:
        os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)


def fake(bindir, name, out):
    write(os.path.join(bindir, name), f'#!/bin/sh\necho "{out}"\n', exe=True)


def make_root(d, node='24.21.0', pnpm='11.9.0', rust='1.100.1'):
    write(os.path.join(d, '.node-version'), node + '\n')
    write(os.path.join(d, 'package.json'), json.dumps({'name': 'x', 'packageManager': f'pnpm@{pnpm}'}))
    write(os.path.join(d, 'rust-toolchain.toml'), f'[toolchain]\nchannel = "{rust}"\nprofile = "minimal"\n')


def run(args, env=None, cwd=None):
    return subprocess.run([sys.executable, TOOL, *args], capture_output=True, text=True, env=env, cwd=cwd)


def base_env(path, home):
    return {'PATH': path, 'HOME': home}


def test_pins():
    with tempfile.TemporaryDirectory() as d:
        make_root(d)
        r = run(['pins', '--root', d, '--json'])
        assert r.returncode == 0, r.stderr
        assert json.loads(r.stdout) == {'node': '24.21.0', 'pnpm': '11.9.0', 'rust': '1.100.1'}, r.stdout
        # a `v` prefix in .node-version and a hash suffix in packageManager are normalised
        write(os.path.join(d, '.node-version'), 'v24.21.0\n')
        write(os.path.join(d, 'package.json'), json.dumps({'packageManager': 'pnpm@11.9.0+sha512.abc'}))
        assert json.loads(run(['pins', '--root', d, '--json']).stdout)['pnpm'] == '11.9.0'
        assert json.loads(run(['pins', '--root', d, '--json']).stdout)['node'] == '24.21.0'
        # a missing or non-exact pin is an error, never silently "any version"
        write(os.path.join(d, 'rust-toolchain.toml'), '[toolchain]\nchannel = "stable"\n')
        r = run(['pins', '--root', d, '--json'])
        assert r.returncode != 0 and 'rust' in r.stderr, (r.stdout, r.stderr)
        os.remove(os.path.join(d, '.node-version'))
        r = run(['pins', '--root', d, '--json'])
        assert r.returncode != 0 and 'node' in r.stderr, (r.stdout, r.stderr)


def test_check():
    with tempfile.TemporaryDirectory() as d:
        root, bindir = os.path.join(d, 'repo'), os.path.join(d, 'bin')
        make_root(root)
        fake(bindir, 'node', 'v24.21.0')
        fake(bindir, 'pnpm', '11.9.0')
        fake(bindir, 'rustc', 'rustc 1.100.1 (0123abcd 2026-11-20)')
        path = bindir + ':/usr/bin:/bin'
        r = run(['check', '--root', root], env=base_env(path, d))
        assert r.returncode == 0, r.stdout + r.stderr
        # wrong Node → red, naming node and both versions
        fake(bindir, 'node', 'v22.22.1')
        r = run(['check', '--root', root], env=base_env(path, d))
        assert r.returncode == 1 and 'node' in r.stdout and '22.22.1' in r.stdout and '24.21.0' in r.stdout, r.stdout
        fake(bindir, 'node', 'v24.21.0')
        # wrong Rust → red
        fake(bindir, 'rustc', 'rustc 1.99.0 (feedbeef 2026-10-01)')
        r = run(['check', '--root', root], env=base_env(path, d))
        assert r.returncode == 1 and 'rust' in r.stdout and '1.99.0' in r.stdout, r.stdout
        fake(bindir, 'rustc', 'rustc 1.100.1 (0123abcd 2026-11-20)')
        # missing pnpm → red
        os.remove(os.path.join(bindir, 'pnpm'))
        r = run(['check', '--root', root], env=base_env(bindir + ':/nonexistent', d))
        assert r.returncode == 1 and 'pnpm' in r.stdout, r.stdout


def test_env_finds_pinned_node():
    with tempfile.TemporaryDirectory() as d:
        root, home = os.path.join(d, 'repo'), os.path.join(d, 'home')
        make_root(root)
        wrong = os.path.join(d, 'sysbin')
        fake(wrong, 'node', 'v22.22.1')
        good = os.path.join(home, '.local', 'opt', 'node24', 'bin')
        fake(good, 'node', 'v24.21.0')
        os.makedirs(os.path.join(home, '.cargo', 'bin'))
        r = run(['env', '--root', root], env=base_env(wrong + ':/usr/bin:/bin', home))
        assert r.returncode == 0, r.stderr
        out = r.stdout
        assert out.startswith('export PATH='), out
        assert 'export CARGO_INCREMENTAL=0' in out.splitlines(), out
        path = out.split('export PATH=', 1)[1].splitlines()[0].strip("'\"")
        parts = path.split(':')
        assert good in parts and os.path.join(home, '.cargo', 'bin') in parts, parts
        assert os.path.join(root, '.tools', 'bin') in parts, parts
        assert parts.index(good) < parts.index(wrong), parts  # the pinned Node wins over the system one
        # an explicit override wins over the search
        other = os.path.join(d, 'custom')
        fake(other, 'node', 'v24.21.0')
        env = base_env(wrong + ':/usr/bin:/bin', home)
        env['TOWHOM_NODE_BIN'] = other
        parts = run(['env', '--root', root], env=env).stdout.split('export PATH=', 1)[1].splitlines()[0].strip("'\"").split(':')
        assert other in parts and good not in parts, parts
        # no Node install at the pin anywhere → env still prints a PATH, check then reports node red
        env['TOWHOM_NODE_BIN'] = wrong
        os.remove(os.path.join(good, 'node'))
        r = run(['env', '--root', root], env=env)
        assert r.returncode == 0 and 'no Node 24.21.0' in r.stderr, (r.stdout, r.stderr)


def test_real_checkout_fresh_shell():
    r = subprocess.run([sys.executable, TOOL, 'install'], capture_output=True, text=True, cwd=ROOT)
    assert r.returncode == 0, r.stdout + r.stderr
    r = subprocess.run([sys.executable, TOOL, 'check', '--fresh'], capture_output=True, text=True, cwd=ROOT)
    assert r.returncode == 0, r.stdout + r.stderr
    pins = json.loads(subprocess.run([sys.executable, TOOL, 'pins', '--json'], capture_output=True,
                                     text=True, cwd=ROOT).stdout)
    for tool in ('node', 'pnpm', 'rust'):
        assert f'{tool} {pins[tool]}' in r.stdout, (tool, r.stdout)
    print(r.stdout.strip())


def main():
    test_pins()
    test_check()
    test_env_finds_pinned_node()
    test_real_checkout_fresh_shell()
    print('toolchain.py tests passed')


if __name__ == '__main__':
    main()
