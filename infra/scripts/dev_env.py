#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Render the local `.env` from `.env.example` (P4.12; called by bootstrap.sh).

  ensure            create `.env` if missing; append keys the template has and `.env` lacks; never change a
                    line that already exists (idempotent: a second run is a no-op).
  ensure --check    read-only: exit 3 when `.env` is missing or lacks keys, 0 when complete.

Template values: `<generate>` becomes a fresh random secret (32 hex chars) per key; `${VAR}` expands to the
value of an earlier key (the developer's own value when `.env` already has it). Comment and blank lines are
copied as they are on creation. `.env` is written owner-only (0600) — it holds local secrets and is git-ignored.

Usage: dev_env.py ensure [--check] [--root DIR]   Exit: 0 ok · 3 action needed (--check) · 1 error
Stdlib only.
"""
import argparse
import os
import re
import secrets
import sys

LINE_RE = re.compile(r'^([A-Za-z_][A-Za-z0-9_]*)=(.*)$')
REF_RE = re.compile(r'\$\{([A-Za-z_][A-Za-z0-9_]*)\}')
GENERATE = '<generate>'


def parse(text):
    """[(key|None, raw line)] in file order."""
    out = []
    for line in text.splitlines():
        m = LINE_RE.match(line.strip())
        out.append((m.group(1) if m else None, line))
    return out


def values(entries):
    return {k: LINE_RE.match(line.strip()).group(2) for k, line in entries if k}


def render(template_value, known, key):
    if template_value.strip() == GENERATE:
        return secrets.token_hex(16)

    def sub(m):
        if m.group(1) not in known:
            raise ValueError(f'{key}: ${{{m.group(1)}}} refers to a key that is not defined above it')
        return known[m.group(1)]
    return REF_RE.sub(sub, template_value)


def write(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(text)
    os.chmod(path, 0o600)


def ensure(root, check):
    tpl_path, env_path = os.path.join(root, '.env.example'), os.path.join(root, '.env')
    if not os.path.isfile(tpl_path):
        print(f'dev_env: {tpl_path} not found (the template is committed at the repository root)', file=sys.stderr)
        return 1
    template = parse(open(tpl_path, encoding='utf-8').read())
    exists = os.path.isfile(env_path)
    current = values(parse(open(env_path, encoding='utf-8').read())) if exists else {}
    missing = [k for k, _ in template if k and k not in current]

    if check:
        if not exists:
            print('missing .env — run: bash infra/scripts/bootstrap.sh')
            return 3
        if missing:
            print(f'.env lacks {", ".join(missing)} — run: bash infra/scripts/bootstrap.sh')
            return 3
        print('.env complete')
        return 0

    known, new_lines = dict(current), []
    try:
        for k, line in template:
            if k is None:
                if not exists:
                    new_lines.append(line)
                continue
            if k in current:
                continue
            known[k] = render(values([(k, line)])[k], known, k)
            new_lines.append(f'{k}={known[k]}')
    except ValueError as e:
        print(f'dev_env: .env.example: {e}', file=sys.stderr)
        return 1

    if not exists:
        write(env_path, '\n'.join(new_lines) + '\n')
        print('created .env')
    elif missing:
        text = open(env_path, encoding='utf-8').read()
        if text and not text.endswith('\n'):
            text += '\n'
        write(env_path, text + '\n'.join(new_lines) + '\n')
        print(f'added {", ".join(missing)}')
    else:
        print('up to date')
    return 0


def main():
    ap = argparse.ArgumentParser(description='Render the local .env from .env.example')
    ap.add_argument('command', choices=['ensure'])
    ap.add_argument('--check', action='store_true')
    ap.add_argument('--root', default=os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))
    a = ap.parse_args()
    return ensure(a.root, a.check)


if __name__ == '__main__':
    sys.exit(main())
