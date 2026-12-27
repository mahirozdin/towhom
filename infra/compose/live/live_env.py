#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""The only reader of the live account's settings file `.env.live` (P23.01, docs/development/live-mvp/p23-live-acceptance.md).

    live_env.py [--file PATH] check             validate the file (default: .env.live in the repository root)
    live_env.py [--file PATH] exec -- COMMAND…  validate, then run COMMAND with the three names in its environment

The file holds `NAME=value` lines; no shell ever evaluates it. A value is never printed and never put on a command line.
Exit 2 = refused, with the reason (names and line numbers only). Nothing here opens a network connection or calls Docker.
"""
import os
import re
import stat
import subprocess
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..'))
ADDRESS, PASSWORD, PEER = 'TOWHOM_LIVE_GMAIL_ADDRESS', 'TOWHOM_LIVE_GMAIL_APP_PASSWORD', 'TOWHOM_LIVE_PEER_ADDRESS'
NAMES = (ADDRESS, PASSWORD, PEER)
LINE = re.compile(r'([A-Z][A-Z0-9_]*)=(.*)')
ADDRESS_FORM = re.compile(r'[A-Za-z0-9.!#$%&\'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+')
MAX_BYTES = 16 * 1024


class Refused(Exception):
    pass


def git(directory, *args):
    # GIT_DIR and the like would answer for another repository
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    return subprocess.run(['git', '-C', directory, *args], env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode


def read(path):
    """The text of the file, once its place and permissions are right."""
    name = os.path.basename(path)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        raise Refused(f'{name} is missing (copy .env.live.example to it, chmod 600, fill it in)') from None
    except OSError:
        raise Refused(f'{name} is a symbolic link or cannot be read; it must be a plain file') from None
    with os.fdopen(fd, 'rb') as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise Refused(f'{name} is not a plain file')
        if info.st_mode & 0o077:
            raise Refused(f'{name} is open to group or others (chmod 600 {name})')
        directory = os.path.dirname(os.path.abspath(path))
        if git(directory, 'ls-files', '--error-unmatch', '--', name) == 0:
            raise Refused(f'git tracks {name}: take it out of the repository and change the password')
        if git(directory, 'check-ignore', '-q', '--', name) != 0:
            raise Refused(f'git does not ignore {name}')
        raw = f.read(MAX_BYTES + 1)
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        raise Refused(f'{name} is not UTF-8 text') from None
    if len(raw) > MAX_BYTES:
        raise Refused(f'{name} is too long')
    return text


def same_mailbox(a, b):
    """Gmail delivers `a.b+tag@googlemail.com` to `ab@gmail.com`."""
    def key(address):
        local, _, domain = address.lower().rpartition('@')
        if domain in ('gmail.com', 'googlemail.com'):
            return local.split('+')[0].replace('.', ''), 'gmail.com'
        return local, domain
    return key(a) == key(b)


def parse(text):
    values = {}
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        m = LINE.fullmatch(line)
        if not m:
            raise Refused(f'line {number} is not NAME=value')  # the line itself may be a password
        name, value = m.group(1), m.group(2).strip()
        if name not in NAMES:
            raise Refused(f'line {number}: unknown name {name}')
        if name in values:
            raise Refused(f'{name} is there twice')
        # a wrong password must never reach the provider (privacy rule 6): quotes would become a part of it
        if value and (value[0] in '"\'' or value[-1] in '"\'' or not value.isprintable()):
            raise Refused(f'{name}: write the value without quotes')
        values[name] = value
    for name in NAMES:
        if not values.get(name):
            raise Refused(f'{name} is missing or empty')
    for name in (ADDRESS, PEER):
        if not ADDRESS_FORM.fullmatch(values[name]):
            raise Refused(f'{name} is not one plain mail address')
    if same_mailbox(values[ADDRESS], values[PEER]):
        raise Refused(f'{ADDRESS} and {PEER} are the same mailbox')
    return values


def main(argv):
    path = os.path.join(ROOT, '.env.live')
    if argv[:1] == ['--file'] and len(argv) > 1:
        path, argv = argv[1], argv[2:]
    command = argv[2:] if argv[:2] == ['exec', '--'] else []
    if argv != ['check'] and not command:
        print('usage: live_env.py [--file PATH] check | exec -- COMMAND…', file=sys.stderr)
        return 2
    try:
        values = parse(read(path))
    except Refused as e:
        print(f'live_env: .env.live refused: {e}', file=sys.stderr)
        return 2
    if not command:
        return 0
    try:
        os.execvpe(command[0], command, {**os.environ, **values})
    except OSError:
        print('live_env: the command cannot be started', file=sys.stderr)
        return 127


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
