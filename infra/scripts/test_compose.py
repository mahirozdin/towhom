#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Production compose and image test (P16.01): `python3 test_compose.py` (exit 0 = passed).

Expected behaviour from blueprint §15.2 (docs/self-hosting/deployment.md, "Production compose requirements"):
pinned digests, one-shot migrations before start, health probes, TLS reverse proxy, secret files, resource limits,
non-root containers, network separation, model checksum verification, no default passwords; the API serves the web
client. The compose model is read through `docker compose config --format json` (the same parser the operator
uses), so Docker Compose is required; the live boot of the stack is `infra/compose/boot-test.sh`.
"""

import json
import os
import re
import stat
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
COMPOSE = os.path.join(ROOT, 'infra', 'compose', 'compose.yaml')
INIT = os.path.join(ROOT, 'infra', 'compose', 'init-secrets.sh')
DIGEST = re.compile(r'@sha256:[0-9a-f]{64}$')
OWN_IMAGES = ('TOWHOM_BACKEND_IMAGE', 'TOWHOM_DECISION_MODEL_IMAGE', 'TOWHOM_PROXY_IMAGE')
STUB_DIGEST = 'sha256:' + 'ab' * 32
ROOT_UIDS = {'', '0', 'root', '0:0'}


def compose_env(secrets):
    env = {k: v for k, v in os.environ.items() if not k.startswith('TOWHOM_')}
    env.update({k: f'registry.example/{k.lower()}@{STUB_DIGEST}' for k in OWN_IMAGES})
    env.update({'TOWHOM_DOMAIN': 'mail.example.org', 'TOWHOM_SECRETS_DIR': secrets})
    return env


def config(env, *extra):
    return subprocess.run(['docker', 'compose', '-f', COMPOSE, 'config', *extra], env=env,
                          capture_output=True, text=True, timeout=60)


def model(secrets):
    r = config(compose_env(secrets), '--format', 'json')
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def init_secrets(d):
    r = subprocess.run(['bash', INIT, d], capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stdout + r.stderr
    return r


def dockerfile_stages(path):
    froms, users = [], []
    for line in open(path):
        line = line.strip()
        if line.upper().startswith('FROM '):
            froms.append(line.split()[1])
            users.append(None)
        elif line.upper().startswith('USER ') and users:
            users[-1] = line.split()[1]
    return froms, users


def test_config_validates_bare_and_defaults_to_local_images():
    # The phase verification runs `docker compose -f infra/compose/compose.yaml config -q` with no settings at all.
    env = {k: v for k, v in os.environ.items() if not k.startswith('TOWHOM_')}
    r = config(env, '-q')
    assert r.returncode == 0, r.stderr
    r = config(env, '--format', 'json')
    assert r.returncode == 0, r.stderr
    s = json.loads(r.stdout)['services']
    # Unset → the local build of our own Dockerfiles (never a mutable registry tag); localhost for the domain.
    assert s['api']['image'] == s['migrate']['image'] == s['worker']['image'] == 'towhom-backend:local'
    assert s['proxy']['image'] == 'towhom-proxy:local' and s['decision-model']['image'] == 'towhom-decision-model:local'
    assert s['migrate']['build']['dockerfile'] == 'infra/images/backend.Dockerfile'
    assert s['proxy']['build']['dockerfile'] == 'infra/images/proxy.Dockerfile'
    assert s['decision-model']['build']['dockerfile'] == 'models/image/Dockerfile'
    assert s['proxy']['environment']['TOWHOM_DOMAIN'] == 'localhost'
    with tempfile.TemporaryDirectory() as d:
        init_secrets(d)
        assert config(compose_env(d), '-q').returncode == 0
        # TOWHOM_CORS_ORIGINS reaches the api (the desktop app's app://towhom, P16 review r1); unset stays empty
        # (= the official web origins).
        assert model(d)['services']['api']['environment']['TOWHOM_CORS_ORIGINS'] == ''
        env = compose_env(d)
        env['TOWHOM_CORS_ORIGINS'] = 'app://towhom'
        r = config(env, '--format', 'json')
        assert r.returncode == 0, r.stderr
        assert json.loads(r.stdout)['services']['api']['environment']['TOWHOM_CORS_ORIGINS'] == 'app://towhom'


def test_images_are_pinned_and_containers_hardened():
    with tempfile.TemporaryDirectory() as d:
        init_secrets(d)
        m = model(d)
    services = m['services']
    assert set(services) == {'postgres', 'decision-model', 'migrate', 'api', 'worker', 'proxy'}, sorted(services)
    for name, s in services.items():
        assert DIGEST.search(s['image']), f'{name}: image not pinned by digest: {s["image"]}'
        assert s.get('read_only') is True, f'{name}: root file system must be read-only'
        assert s.get('cap_drop') == ['ALL'], f'{name}: capabilities must be dropped'
        assert 'no-new-privileges:true' in s.get('security_opt', []), f'{name}: no-new-privileges'
        limits = s.get('deploy', {}).get('resources', {}).get('limits', {})
        assert limits.get('cpus') and limits.get('memory') and limits.get('pids'), f'{name}: limits {limits}'
        user = str(s.get('user', ''))
        if user:
            assert user not in ROOT_UIDS and not user.startswith('0:'), f'{name}: runs as root'
        for k, v in (s.get('environment') or {}).items():
            # No default passwords: secrets only as *_FILE paths under /run/secrets.
            if re.search(r'PASSWORD|SECRET|_KEY|DATABASE_URL', k) and not k.endswith('_FILE'):
                raise AssertionError(f'{name}: {k} carries a secret value')
            if k.endswith('_FILE') and v:
                assert v.startswith('/run/secrets/'), f'{name}: {k}={v}'
    # Services built from our Dockerfiles run as uid 65532 (USER of the final stage); postgres via `user:`.
    assert str(services['postgres']['user']) == '999:999'
    for df in ('infra/images/backend.Dockerfile', 'infra/images/proxy.Dockerfile', 'models/image/Dockerfile'):
        froms, users = dockerfile_stages(os.path.join(ROOT, df))
        assert users[-1] == '65532:65532', f'{df}: final stage must run as 65532:65532, got {users[-1]}'
        if df.startswith('infra/'):
            for f in froms:
                assert DIGEST.search(f), f'{df}: base image not pinned by digest: {f}'


def test_order_networks_and_exposure():
    with tempfile.TemporaryDirectory() as d:
        init_secrets(d)
        m = model(d)
    s = m['services']
    # One-shot migrations before start; the worker also waits for the verified model.
    assert s['migrate']['command'] == ['towhom-migrate'] and s['migrate']['restart'] == 'no'
    assert s['migrate']['depends_on']['postgres']['condition'] == 'service_healthy'
    for name in ('api', 'worker'):
        assert s[name]['depends_on']['migrate']['condition'] == 'service_completed_successfully', name
    assert s['worker']['depends_on']['decision-model']['condition'] == 'service_completed_successfully'
    assert s['proxy']['depends_on']['api']['condition'] == 'service_healthy'
    # Health probes on every long-running service with a port.
    for name in ('postgres', 'api', 'proxy'):
        assert s[name].get('healthcheck', {}).get('test'), f'{name}: no health check'
    assert '/health' in ' '.join(s['api']['healthcheck']['test'])
    # Only the TLS proxy publishes ports; PostgreSQL lives on the internal network only.
    for name, svc in s.items():
        if name != 'proxy':
            assert not svc.get('ports'), f'{name} must not publish ports'
    assert sorted(p['target'] for p in s['proxy']['ports']) == [8080, 8443]
    assert m['networks']['data'].get('internal') is True
    assert set(s['postgres']['networks']) == {'data'}
    assert 'data' not in s['proxy']['networks'] and 'egress' not in s['proxy']['networks']
    assert s['decision-model'].get('network_mode') == 'none'
    assert set(s['api']['networks']) == {'edge', 'data', 'egress'}
    assert set(s['worker']['networks']) == {'data', 'egress'}
    # The API runs the real providers; its image serves the web bundle (TOWHOM_WEB_ROOT baked in).
    assert s['api']['command'][:2] == ['towhom-api', '--real-providers']
    backend = open(os.path.join(ROOT, 'infra', 'images', 'backend.Dockerfile')).read()
    assert 'ENV TOWHOM_WEB_ROOT=/srv/towhom/web' in backend and 'apps/client/dist/ /srv/towhom/web/' in backend
    # Logins come from the URL files; only the migrate step sees the owner URL.
    for name, svc in s.items():
        names = {x['source'] for x in svc.get('secrets', [])}
        if name != 'migrate':
            assert 'db_owner_url' not in names, f'{name} must not get the owner URL'
    assert s['migrate']['environment']['TOWHOM_APP_DATABASE_URL_FILE'] == '/run/secrets/db_app_url'


def test_caddyfile_terminates_tls_and_strips_api_prefix():
    caddy = open(os.path.join(ROOT, 'infra', 'compose', 'Caddyfile')).read()
    assert '{$TOWHOM_DOMAIN} {' in caddy and 'https_port 8443' in caddy and 'http_port 8080' in caddy
    assert re.search(r'handle_path /api/\* \{\s*reverse_proxy api:8080', caddy), 'the /api prefix is stripped'
    assert 'redir https://{host}{uri} permanent' in caddy
    assert 'admin off' in caddy


def test_init_secrets_creates_random_files_once():
    with tempfile.TemporaryDirectory() as base:
        d = os.path.join(base, 'secrets')
        init_secrets(d)
        assert stat.S_IMODE(os.stat(d).st_mode) == 0o700
        files = sorted(os.listdir(d))
        assert files == sorted(['postgres_password', 'db_owner_url', 'db_app_url', 'db_vault_url', 'kek',
                                'field_roots', 'cursor_keys', 'stream_keys']), files
        read = {f: open(os.path.join(d, f)).read().strip() for f in files}
        for f in files:
            assert stat.S_IMODE(os.stat(os.path.join(d, f)).st_mode) == 0o644, f
        pw = read['postgres_password']
        assert re.fullmatch(r'[0-9a-f]{48}', pw), 'random 24-byte password'
        assert read['db_owner_url'] == f'postgres://towhom_owner:{pw}@postgres:5432/towhom?sslmode=disable'
        app = re.fullmatch(r'postgres://towhom_app_login:([0-9a-f]{48})@postgres:5432/towhom\?sslmode=disable',
                           read['db_app_url'])
        vault = re.fullmatch(r'postgres://towhom_vault_login:([0-9a-f]{48})@postgres:5432/towhom\?sslmode=disable',
                             read['db_vault_url'])
        assert app and vault and len({pw, app.group(1), vault.group(1)}) == 3, 'three distinct passwords'
        for f in ('kek', 'field_roots'):
            assert re.fullmatch(r'v1 = [0-9a-f]{64}', read[f]), f
        for f in ('cursor_keys', 'stream_keys'):
            assert re.fullmatch(r'1:[0-9a-f]{64}', read[f]), f
        assert len({read['kek'][5:], read['field_roots'][5:], read['cursor_keys'][2:], read['stream_keys'][2:]}) == 4

        # Second run: nothing changes (a new KEK or password would orphan the data).
        r = init_secrets(d)
        assert '0 new file' in r.stdout, r.stdout
        assert {f: open(os.path.join(d, f)).read().strip() for f in files} == read
        # A lost key file is recreated alone; a partial database set is refused, never regenerated.
        os.remove(os.path.join(d, 'stream_keys'))
        init_secrets(d)
        assert open(os.path.join(d, 'kek')).read().strip() == read['kek']
        os.remove(os.path.join(d, 'db_app_url'))
        r = subprocess.run(['bash', INIT, d], capture_output=True, text=True, timeout=30)
        assert r.returncode == 1 and 'refusing' in r.stderr, r.stdout + r.stderr
        assert not os.path.exists(os.path.join(d, 'db_app_url'))

    # Two fresh directories never share a value.
    with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
        init_secrets(a)
        init_secrets(b)
        for f in ('postgres_password', 'kek', 'cursor_keys'):
            assert open(os.path.join(a, f)).read() != open(os.path.join(b, f)).read(), f


def test_secrets_are_gitignored_and_env_example_has_no_secret():
    r = subprocess.run(['git', '-C', ROOT, 'check-ignore', '-q', 'infra/compose/secrets/kek'])
    assert r.returncode == 0, 'infra/compose/secrets/ must be ignored'
    r = subprocess.run(['git', '-C', ROOT, 'check-ignore', '-q', 'infra/compose/.env'])
    assert r.returncode == 0, 'infra/compose/.env must be ignored'
    example = open(os.path.join(ROOT, 'infra', 'compose', '.env.example')).read()
    assert not re.search(r'(?im)^[^#]*(PASSWORD|SECRET|KEK)\s*=', example), 'no secret in .env.example'
    for key in ('TOWHOM_DOMAIN',) + OWN_IMAGES:
        assert re.search(rf'(?m)^{key}=', example), key


def main():
    if subprocess.run(['docker', 'compose', 'version'], capture_output=True).returncode != 0:
        print('FAIL test_compose: Docker Compose is required (docker compose version failed)')
        sys.exit(1)
    test_config_validates_bare_and_defaults_to_local_images()
    test_images_are_pinned_and_containers_hardened()
    test_order_networks_and_exposure()
    test_caddyfile_terminates_tls_and_strips_api_prefix()
    test_init_secrets_creates_random_files_once()
    test_secrets_are_gitignored_and_env_example_has_no_secret()
    print('compose testleri geçti')


if __name__ == '__main__':
    main()
