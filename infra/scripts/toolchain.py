#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""infra/scripts/toolchain.py — pinned toolchains for ToWhom (P4.01).

Pins (single source each):
  Node  `.node-version`                      exact version, e.g. 24.21.0
  pnpm  `package.json` "packageManager"      pnpm@<exact>, run through Corepack
  Rust  `rust-toolchain.toml` [toolchain]    channel = "<exact>", applied by rustup

Commands:
  pins  [--json]        print the pins (exit 1 if a pin is missing or not an exact version)
  env                   print `export PATH=…` lines that put the pinned toolchains first:
                        <repo>/.tools/bin (Corepack pnpm shim), the Node bin dir whose `node` matches
                        the pin ($TOWHOM_NODE_BIN, then the current PATH, then known user-level
                        install dirs), $CARGO_HOME/bin; plus CARGO_INCREMENTAL=0 (no incremental caches on
                        disk). Use: eval "$(python3 infra/scripts/toolchain.py env)"
  check [--fresh]       compare `node`, `pnpm`, `rustc` on PATH with the pins (exit 1 on any mismatch);
                        --fresh runs the check in a clean login shell (env -i) that only evals `env`
  install               idempotent: rustup (user-level, --no-modify-path) + the pinned Rust toolchain if
                        absent; the Corepack pnpm shim in <repo>/.tools/bin and the pinned pnpm. It never
                        installs Node (one Node install per machine): it fails with a hint instead.
"""
import argparse
import glob
import json
import os
import re
import shlex
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
EXACT = re.compile(r'^\d+\.\d+\.\d+$')
RUSTUP_INIT = 'https://sh.rustup.rs'


class PinError(Exception):
    pass


def read_pins(root):
    pins = {}
    try:
        node = open(os.path.join(root, '.node-version')).read().strip()
    except FileNotFoundError:
        raise PinError('node: .node-version is missing')
    pins['node'] = node[1:] if node.startswith('v') else node
    try:
        pm = json.load(open(os.path.join(root, 'package.json'))).get('packageManager', '')
    except FileNotFoundError:
        raise PinError('pnpm: package.json is missing')
    m = re.match(r'^pnpm@([^+]+)', pm or '')
    if not m:
        raise PinError('pnpm: package.json has no "packageManager": "pnpm@<version>"')
    pins['pnpm'] = m.group(1)
    try:
        toml = open(os.path.join(root, 'rust-toolchain.toml')).read()
    except FileNotFoundError:
        raise PinError('rust: rust-toolchain.toml is missing')
    m = re.search(r'^\s*channel\s*=\s*"([^"]+)"', toml, re.M)
    if not m:
        raise PinError('rust: rust-toolchain.toml has no [toolchain] channel')
    pins['rust'] = m.group(1)
    for tool, ver in pins.items():
        if not EXACT.match(ver):
            raise PinError(f'{tool}: pin "{ver}" is not an exact x.y.z version')
    return pins


def version_of(cmd, cwd, env=None):
    """First x.y.z in `<cmd> --version`, or None when the tool does not run."""
    try:
        r = subprocess.run([cmd, '--version'], capture_output=True, text=True, cwd=cwd, env=env, timeout=120)
    except (OSError, subprocess.TimeoutExpired):
        return None
    m = re.search(r'(\d+\.\d+\.\d+)', r.stdout + r.stderr) if r.returncode == 0 else None
    return m.group(1) if m else None


def node_candidates(home, major):
    if os.environ.get('TOWHOM_NODE_BIN'):
        return [os.environ['TOWHOM_NODE_BIN']]
    cands = [p for p in os.environ.get('PATH', '').split(os.pathsep) if p]
    cands += [os.path.join(home, '.local', 'opt', f'node{major}', 'bin'),
              os.path.join(home, '.cache', f'node{major}', 'bin')]
    cands += sorted(glob.glob(os.path.join(home, '.nvm', 'versions', 'node', 'v*', 'bin')))
    cands += sorted(glob.glob(os.path.join(home, '.local', 'share', 'fnm', 'node-versions', 'v*', 'installation', 'bin')))
    return cands


def find_node_bin(root, want):
    home = os.path.expanduser('~')
    for d in node_candidates(home, want.split('.')[0]):
        exe = os.path.join(d, 'node')
        if os.access(exe, os.X_OK) and version_of(exe, root) == want:
            return d
    return None


def tools_bin(root):
    return os.path.join(root, '.tools', 'bin')


def cargo_bin():
    return os.path.join(os.environ.get('CARGO_HOME') or os.path.expanduser('~/.cargo'), 'bin')


def cmd_pins(args):
    pins = read_pins(args.root)
    print(json.dumps(pins) if args.json else '\n'.join(f'{k} {v}' for k, v in pins.items()))
    return 0


def cmd_env(args):
    pins = read_pins(args.root)
    front = [tools_bin(args.root)]
    node_bin = find_node_bin(args.root, pins['node'])
    if node_bin:
        front.append(node_bin)
    else:
        print(f'toolchain: no Node {pins["node"]} found (set TOWHOM_NODE_BIN to its bin dir)', file=sys.stderr)
    front.append(cargo_bin())
    rest = [p for p in os.environ.get('PATH', '').split(os.pathsep) if p and p not in front]
    print('export PATH=' + shlex.quote(os.pathsep.join(front + rest)))
    print('export COREPACK_ENABLE_DOWNLOAD_PROMPT=0')
    print('export CARGO_INCREMENTAL=0')
    return 0


def cmd_check(args):
    pins = read_pins(args.root)
    if args.fresh:
        me = shlex.quote(os.path.abspath(__file__))
        root = shlex.quote(args.root)
        script = f'eval "$(python3 {me} env --root {root})" && python3 {me} check --root {root}'
        env = {'HOME': os.path.expanduser('~'), 'USER': os.environ.get('USER', ''),
               'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8'}
        if os.environ.get('TOWHOM_NODE_BIN'):
            env['TOWHOM_NODE_BIN'] = os.environ['TOWHOM_NODE_BIN']
        r = subprocess.run(['bash', '-lc', script], env=env, cwd=args.root, stdin=subprocess.DEVNULL)
        return r.returncode
    env = dict(os.environ, COREPACK_ENABLE_DOWNLOAD_PROMPT='0')
    bad = 0
    for tool, cmd in (('node', 'node'), ('pnpm', 'pnpm'), ('rust', 'rustc')):
        got = version_of(cmd, args.root, env)
        if got == pins[tool]:
            print(f'✓ {tool} {got}')
        else:
            bad = 1
            print(f'✗ {tool} {got or "not found"} ≠ pin {pins[tool]} — run: python3 infra/scripts/toolchain.py install')
    return bad


def run(cmd, **kw):
    print('$ ' + ' '.join(shlex.quote(c) for c in cmd), flush=True)
    return subprocess.run(cmd, **kw).returncode == 0


def cmd_install(args):
    pins = read_pins(args.root)
    ok = True
    # Rust: rustup (user-level) + the pinned toolchain with rustfmt and clippy
    rustup = shutil.which('rustup') or os.path.join(cargo_bin(), 'rustup')
    if not os.access(rustup, os.X_OK):
        ok = run(['bash', '-c', f'curl --proto =https --tlsv1.2 -sSf {RUSTUP_INIT} | sh -s -- -y '
                                '--no-modify-path --default-toolchain none --profile minimal']) and ok
        rustup = os.path.join(cargo_bin(), 'rustup')
    if os.access(rustup, os.X_OK):
        listed = subprocess.run([rustup, 'toolchain', 'list'], capture_output=True, text=True).stdout
        if not re.search(rf'^{re.escape(pins["rust"])}-', listed, re.M):
            ok = run([rustup, 'toolchain', 'install', pins['rust'], '--profile', 'minimal',
                      '--component', 'rustfmt', '--component', 'clippy']) and ok
        else:
            print(f'✓ rust {pins["rust"]} already installed')
    else:
        ok = False
    # Node: never installed here — one Node install per machine
    node_bin = find_node_bin(args.root, pins['node'])
    if not node_bin:
        print(f'✗ node {pins["node"]} not found: install it once, user-level, then set TOWHOM_NODE_BIN '
              'if it is not in a standard place', file=sys.stderr)
        return 1
    # pnpm: Corepack shim in <repo>/.tools/bin (no global corepack enable), then fetch the pinned pnpm
    corepack = os.path.join(node_bin, 'corepack')
    env = dict(os.environ, PATH=os.pathsep.join([tools_bin(args.root), node_bin, os.environ.get('PATH', '')]),
               COREPACK_ENABLE_DOWNLOAD_PROMPT='0')
    if not os.access(os.path.join(tools_bin(args.root), 'pnpm'), os.X_OK):
        os.makedirs(tools_bin(args.root), exist_ok=True)
        ok = run([corepack, 'enable', '--install-directory', tools_bin(args.root), 'pnpm'], env=env) and ok
    got = version_of(os.path.join(tools_bin(args.root), 'pnpm'), args.root, env)
    if got == pins['pnpm']:
        print(f'✓ pnpm {got} via Corepack')
    else:
        print(f'✗ pnpm {got or "not found"} ≠ pin {pins["pnpm"]}', file=sys.stderr)
        ok = False
    return 0 if ok else 1


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    for name in ('pins', 'env', 'check', 'install'):
        p = sub.add_parser(name)
        p.add_argument('--root', default=ROOT)
        if name == 'pins':
            p.add_argument('--json', action='store_true')
        if name == 'check':
            p.add_argument('--fresh', action='store_true')
    args = ap.parse_args()
    args.root = os.path.abspath(args.root)
    try:
        return {'pins': cmd_pins, 'env': cmd_env, 'check': cmd_check, 'install': cmd_install}[args.cmd](args)
    except PinError as e:
        print(f'toolchain: {e}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
