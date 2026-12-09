#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""dev_env.py regression test (P4.12): `python3 test_dev_env.py` (exit 0 = passed).

The local `.env` is rendered once from `.env.example`: `<generate>` becomes a random secret, `${VAR}` expands
to the rendered value, and a second run never rewrites a line the developer already has (idempotent).
"""
import os
import re
import stat
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
EXAMPLE = """# local development stack (comment lines are copied as they are)
TOWHOM_PG_PORT=35432
POSTGRES_USER=towhom
POSTGRES_PASSWORD=<generate>
DATABASE_URL=postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${TOWHOM_PG_PORT}/towhom
ADMIN_PASSWORD=<generate>
"""


def run(root, *args):
    return subprocess.run([sys.executable, os.path.join(HERE, 'dev_env.py'), *args, '--root', root],
                          capture_output=True, text=True, timeout=30)


def parse(path):
    out = {}
    for line in open(path, encoding='utf-8'):
        m = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)=(.*)$', line.rstrip('\n'))
        if m:
            out[m.group(1)] = m.group(2)
    return out


def repo(d, example=EXAMPLE):
    open(os.path.join(d, '.env.example'), 'w').write(example)
    return os.path.join(d, '.env')


def test_fresh_render():
    with tempfile.TemporaryDirectory() as d:
        env = repo(d)
        r = run(d, 'ensure')
        assert r.returncode == 0, r.stdout + r.stderr
        assert 'created .env' in r.stdout, r.stdout
        v = parse(env)
        assert set(v) == {'TOWHOM_PG_PORT', 'POSTGRES_USER', 'POSTGRES_PASSWORD', 'DATABASE_URL', 'ADMIN_PASSWORD'}, v
        assert re.fullmatch(r'[0-9a-f]{32}', v['POSTGRES_PASSWORD']), v
        assert re.fullmatch(r'[0-9a-f]{32}', v['ADMIN_PASSWORD']), v
        assert v['POSTGRES_PASSWORD'] != v['ADMIN_PASSWORD'], 'each <generate> is its own secret'
        assert v['DATABASE_URL'] == f"postgres://towhom:{v['POSTGRES_PASSWORD']}@127.0.0.1:35432/towhom", v
        text = open(env).read()
        assert '<generate>' not in text and '${' not in text, text
        assert text.startswith('# local development stack'), 'comments are kept'
        assert stat.S_IMODE(os.stat(env).st_mode) == 0o600, 'the .env holds secrets: owner-only'


def test_second_run_changes_nothing():
    with tempfile.TemporaryDirectory() as d:
        env = repo(d)
        assert run(d, 'ensure').returncode == 0
        before = open(env).read()
        r = run(d, 'ensure')
        assert r.returncode == 0 and 'up to date' in r.stdout, r.stdout
        assert open(env).read() == before, 'a second run must not regenerate secrets'


def test_developer_edits_are_kept_and_new_keys_appended():
    with tempfile.TemporaryDirectory() as d:
        env = repo(d)
        open(env, 'w').write('TOWHOM_PG_PORT=45432\nPOSTGRES_USER=towhom\nPOSTGRES_PASSWORD=mine\n')
        r = run(d, 'ensure')
        assert r.returncode == 0, r.stdout + r.stderr
        assert 'added DATABASE_URL, ADMIN_PASSWORD' in r.stdout, r.stdout
        v = parse(env)
        assert v['TOWHOM_PG_PORT'] == '45432' and v['POSTGRES_PASSWORD'] == 'mine', v
        # A new key expands against the developer's existing values, not the template defaults.
        assert v['DATABASE_URL'] == 'postgres://towhom:mine@127.0.0.1:45432/towhom', v
        assert open(env).read().startswith('TOWHOM_PG_PORT=45432\nPOSTGRES_USER=towhom\nPOSTGRES_PASSWORD=mine\n')


def test_check_mode_never_writes():
    with tempfile.TemporaryDirectory() as d:
        env = repo(d)
        r = run(d, 'ensure', '--check')
        assert r.returncode == 3 and 'missing' in r.stdout, r.stdout
        assert not os.path.exists(env), 'check mode must not create .env'
        open(env, 'w').write('TOWHOM_PG_PORT=1\n')
        r = run(d, 'ensure', '--check')
        assert r.returncode == 3 and 'POSTGRES_USER' in r.stdout, r.stdout
        assert open(env).read() == 'TOWHOM_PG_PORT=1\n'
        assert run(d, 'ensure').returncode == 0
        r = run(d, 'ensure', '--check')
        assert r.returncode == 0, r.stdout


def test_bad_template_fails():
    with tempfile.TemporaryDirectory() as d:
        r = run(d, 'ensure')
        assert r.returncode == 1 and '.env.example' in (r.stdout + r.stderr), 'no template → error'
        repo(d, 'A=${UNDEFINED}\n')
        r = run(d, 'ensure')
        assert r.returncode == 1 and 'UNDEFINED' in (r.stdout + r.stderr), r.stdout + r.stderr
        assert not os.path.exists(os.path.join(d, '.env')), 'a broken template writes nothing'


def test_real_template_renders():
    # The committed .env.example renders without errors and the compose file's variables all exist.
    root = os.path.abspath(os.path.join(HERE, '..', '..'))
    with tempfile.TemporaryDirectory() as d:
        repo(d, open(os.path.join(root, '.env.example')).read())
        r = run(d, 'ensure')
        assert r.returncode == 0, r.stdout + r.stderr
        v = parse(os.path.join(d, '.env'))
        compose = open(os.path.join(root, 'infra', 'dev', 'compose.yaml')).read()
        used = set(re.findall(r'\$\{([A-Z_][A-Z0-9_]*)', compose))
        assert used and used <= set(v), sorted(used - set(v))
        assert v['DATABASE_URL'].startswith('postgres://'), v


def main():
    test_fresh_render()
    test_second_run_changes_nothing()
    test_developer_edits_are_kept_and_new_keys_appended()
    test_check_mode_never_writes()
    test_bad_template_fails()
    test_real_template_renders()
    print('dev_env.py testleri geçti')


if __name__ == '__main__':
    main()
