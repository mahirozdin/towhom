#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Config schema test (P16.10): `python3 test_config_schema.py` (exit 0 = passed).

Expected behaviour from blueprint §15.2 ("config schema", "no default passwords"; docs/self-hosting/deployment.md
"Config schema"): the production settings have one machine-readable schema, `infra/compose/config.schema.json`,
and `infra/compose/check-config.py` checks them before start:
* the schema covers exactly the settings the compose reads (no unlisted `${TOWHOM_*}`, no dead entry), with the
  compose's own defaults, and lists exactly the secret files the compose mounts and init-secrets.sh writes;
* the shipped `.env.example` with fresh secrets is valid; a complete sign-in configuration is valid;
* refused, exit 2, naming the variable but never echoing its value: an unknown `TOWHOM_*` name (typo), a malformed
  host name, port, pool size, quota, image reference, a private-allow entry the api/worker would refuse at start
  (prefix over 32/128, host bits set, netmask form, IPv4-mapped prefix under /96), non-HTTPS identity-provider URL, a non-boolean flag, a partial
  sign-in or MCP configuration, a malformed env line, a missing or empty secret file, a CORS origin the api would
  refuse (it lowercases ASCII only, so a Kelvin sign is not `k`);
* the process environment overrides the env file (Compose precedence); an empty value is unset;
* a schema keyword the checker does not implement is refused rather than silently ignored (exit 1);
* (P23.12) the guide's section on closing the server applies a changed `TOWHOM_SIGNIN_NEW_USERS` with `up -d api` and the
  env file, which recreates the container: `restart` keeps the environment the container was created with.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
COMPOSE_DIR = os.path.join(ROOT, 'infra', 'compose')
SCHEMA = os.path.join(COMPOSE_DIR, 'config.schema.json')
CHECK = os.path.join(COMPOSE_DIR, 'check-config.py')
MARK = 'zq9VALUEMARKER'

failures = []


def expect(cond, what):
    if not cond:
        failures.append(what)


def run(env_lines, secrets, extra_env=None, schema=None):
    d = tempfile.mkdtemp(prefix='towhom-cfg-', dir=os.environ.get('TMPDIR'))
    try:
        env_file = os.path.join(d, '.env')
        with open(env_file, 'w', encoding='utf-8') as f:
            f.write('\n'.join(env_lines + [f'TOWHOM_SECRETS_DIR={secrets}']) + '\n')
        env = {k: v for k, v in os.environ.items() if not k.startswith('TOWHOM_')}
        env.update(extra_env or {})
        cmd = [sys.executable, CHECK, '--env-file', env_file]
        if schema:
            cmd += ['--schema', schema]
        r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=30)
        return r.returncode, r.stdout + r.stderr
    finally:
        shutil.rmtree(d, ignore_errors=True)


def main():
    schema = json.load(open(SCHEMA))
    props = schema['properties']
    compose = open(os.path.join(COMPOSE_DIR, 'compose.yaml')).read()
    used = dict(re.findall(r'\$\{(TOWHOM_[A-Z_]+):-([^}]*)\}', compose))
    expect(set(re.findall(r'\$\{(TOWHOM_[A-Z_]+)', compose)) == set(used), 'every compose variable has a default')
    expect(set(props) == set(used),
           f'schema ↔ compose settings: missing {sorted(set(used) - set(props))}, dead {sorted(set(props) - set(used))}')
    for name, default in used.items():
        if name in props:
            expect(props[name].get('default') == default,
                   f'{name}: schema default {props[name].get("default")!r} != compose default {default!r}')
    example = open(os.path.join(COMPOSE_DIR, '.env.example')).read()
    for name in re.findall(r'^#?\s*(TOWHOM_[A-Z_]+)=', example, re.M):
        expect(name in props, f'.env.example names {name}, which the schema lacks')
    mounted = set(re.findall(r'^  ([a-z_]+): \{file: "\$\{TOWHOM_SECRETS_DIR', compose, re.M))
    written = set(re.findall(r'^\s*put ([a-z_]+) ', open(os.path.join(COMPOSE_DIR, 'init-secrets.sh')).read(), re.M))
    listed = set(schema['x-towhom-secret-files'])
    expect(listed == mounted == written, f'secret files: schema {sorted(listed)}, compose {sorted(mounted)}, '
                                         f'init-secrets {sorted(written)}')
    guide = open(os.path.join(ROOT, 'docs', 'self-hosting', 'deployment.md')).read()
    closing = re.search(r'^### Closing the server to new users\n(.*?)(?=^#{1,3} )', guide, re.M | re.S)
    closing = closing.group(1) if closing else ''
    expect(re.search(r'^docker compose -f infra/compose/compose\.yaml --env-file infra/compose/\.env up -d api\b', closing, re.M),
           'deployment.md: closing the server to new users recreates api with the env file (`up -d api`)')
    expect(not re.search(r'^docker compose\b.* restart\b|restart the `?api', closing, re.M),
           'deployment.md: closing the server to new users must not tell to restart api (it keeps the old environment)')

    work = tempfile.mkdtemp(prefix='towhom-cfg-secrets-', dir=os.environ.get('TMPDIR'))
    try:
        secrets = os.path.join(work, 'secrets')
        r = subprocess.run(['bash', os.path.join(COMPOSE_DIR, 'init-secrets.sh'), secrets],
                           capture_output=True, text=True, timeout=30)
        expect(r.returncode == 0, f'init-secrets: {r.stderr}')
        example_lines = [l for l in example.splitlines() if l.strip() and not l.startswith('#')]

        code, out = run(example_lines, secrets)
        expect(code == 0, f'.env.example with fresh secrets is valid: {out}')

        sign_in = ['TOWHOM_OIDC_ISSUER=https://id.example.org',
                   'TOWHOM_OIDC_CLIENT_ID=towhom',
                   'TOWHOM_OIDC_AUTHORIZATION_ENDPOINT=https://id.example.org/authorize',
                   'TOWHOM_OIDC_TOKEN_ENDPOINT=https://id.example.org/token',
                   'TOWHOM_OIDC_JWKS_URI=https://id.example.org/jwks',
                   'TOWHOM_OIDC_REDIRECT_URI=https://mail.example.org/api/v1/auth/callback',
                   'TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED=true',
                   'TOWHOM_SIGNIN_REDIRECT_URIS="https://mail.example.org/auth/callback towhom://auth/callback"',
                   'TOWHOM_SIGNIN_DATA_REGION=eu',
                   'TOWHOM_MCP_PUBLIC_ORIGIN=https://mail.example.org',
                   'TOWHOM_MCP_AUTHORIZATION_SERVERS=https://id.example.org',
                   'TOWHOM_QUOTA_USER=600/60',
                   'TOWHOM_HTTPS_PORT=8443',
                   'TOWHOM_BACKEND_IMAGE=registry.example/towhom-backend@sha256:' + 'ab' * 32,
                   'COMPOSE_PROJECT_NAME=towhom',  # not ours: ignored
                   'TOWHOM_INSTANCE_NAME=',  # empty = unset
                   'TOWHOM_EGRESS_PRIVATE_ALLOW="10.0.0.0/8, fd12:3456::/48 172.20.0.5,::ffff:10.0.0.0/104 0.0.0.0/0"',
                   # the desktop app's origin and web origins, as the api parses them (P16 review r1)
                   'TOWHOM_CORS_ORIGINS="app://towhom, https://Mail.Example.org:8443,http://localhost:5173 ,http://[::1]"',
                   ]
        code, out = run(sign_in, secrets)
        expect(code == 0, f'a complete sign-in configuration is valid: {out}')
        # the official iOS app's WebView origin (P16.30) and the Android app's https://localhost
        code, out = run(['TOWHOM_CORS_ORIGINS="capacitor://localhost, CAPACITOR://LOCALHOST,https://localhost,app://towhom"'],
                        secrets)
        expect(code == 0, f'the iOS app origin capacitor://localhost is valid: {out}')
        for value in ('open', 'closed'):  # P23.04
            code, out = run(sign_in + [f'TOWHOM_SIGNIN_NEW_USERS={value}'], secrets)
            expect(code == 0, f'TOWHOM_SIGNIN_NEW_USERS={value} is valid: {out}')
        code, out = run(['TOWHOM_CORS_ORIGINS=none'], secrets)
        expect(code == 0, f'TOWHOM_CORS_ORIGINS=none is valid: {out}')
        code, out = run(sign_in, secrets)
        expect(code == 0, f'a complete sign-in configuration is valid: {out}')

        bad = [
            (['TOWHOM_DOMIAN=mail.example.org'], 'TOWHOM_DOMIAN', 'unknown name (typo)'),
            ([f'TOWHOM_DOMAIN=mail {MARK}.org'], 'TOWHOM_DOMAIN', 'host name with a space'),
            ([f'TOWHOM_HTTPS_PORT=70000{MARK}'], 'TOWHOM_HTTPS_PORT', 'port out of range'),
            (['TOWHOM_HTTP_PORT=0'], 'TOWHOM_HTTP_PORT', 'port 0'),
            (['TOWHOM_DB_MAX_CONNECTIONS=0'], 'TOWHOM_DB_MAX_CONNECTIONS', 'pool size 0'),
            (['TOWHOM_DB_MAX_CONNECTIONS=1001'], 'TOWHOM_DB_MAX_CONNECTIONS', 'pool size 1001'),
            (['TOWHOM_FOLDER_HISTORY_DAYS=0'], 'TOWHOM_FOLDER_HISTORY_DAYS', 'folder history 0'),
            (['TOWHOM_FOLDER_HISTORY_DAYS=3651'], 'TOWHOM_FOLDER_HISTORY_DAYS', 'folder history 3651'),
            (['TOWHOM_QUOTA_USER=600'], 'TOWHOM_QUOTA_USER', 'quota without window'),
            (['TOWHOM_QUOTA_AGENT=10/0'], 'TOWHOM_QUOTA_AGENT', 'quota window 0'),
            ([f'TOWHOM_BACKEND_IMAGE=Registry/{MARK} x'], 'TOWHOM_BACKEND_IMAGE', 'malformed image reference'),
            (['TOWHOM_API_MEMORY=lots'], 'TOWHOM_API_MEMORY', 'memory limit'),
            (['TOWHOM_WORKER_ID=Bad Id'], 'TOWHOM_WORKER_ID', 'worker id'),
            ([l.replace('https://id.example.org/token', f'http://{MARK}/token') for l in sign_in],
             'TOWHOM_OIDC_TOKEN_ENDPOINT', 'plain-HTTP token endpoint'),
            ([l.replace('ISS_PARAMETER_SUPPORTED=true', 'ISS_PARAMETER_SUPPORTED=yes') for l in sign_in],
             'TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED', 'non-boolean flag'),
            ([l for l in sign_in if not l.startswith('TOWHOM_OIDC_CLIENT_ID')], 'TOWHOM_OIDC_CLIENT_ID',
             'issuer without client ID'),
            ([l for l in sign_in if not l.startswith('TOWHOM_SIGNIN_DATA_REGION')], 'TOWHOM_SIGNIN_DATA_REGION',
             'issuer without data region'),
            (['TOWHOM_SIGNIN_LOCALE=tr'], 'TOWHOM_OIDC_ISSUER', 'sign-in value without issuer'),
            (['TOWHOM_SIGNIN_NEW_USERS=closed'], 'TOWHOM_OIDC_ISSUER', 'closed registration without issuer'),
            (sign_in + ['TOWHOM_SIGNIN_NEW_USERS=close'], 'TOWHOM_SIGNIN_NEW_USERS', 'neither open nor closed'),
            (['TOWHOM_MCP_ALLOWED_ORIGINS=https://a.example'], 'TOWHOM_MCP_PUBLIC_ORIGIN', 'MCP origin missing'),
            (['TOWHOM_MCP_PUBLIC_ORIGIN=https://mail.example.org/path'], 'TOWHOM_MCP_PUBLIC_ORIGIN', 'origin with path'),
            (['TOWHOM_SIGNIN_DATA_REGION=' + 'r' * 65] + [l for l in sign_in if 'DATA_REGION' not in l],
             'TOWHOM_SIGNIN_DATA_REGION', 'data region too long'),
            ([f'this is not a setting {MARK}'], 'line 1', 'malformed env line'),
        ] + [
            # Each entry must parse as the api/worker parse it (egress `IpCidr`), or both refuse to start.
            ([f'TOWHOM_EGRESS_PRIVATE_ALLOW="172.16.0.0/12 {cidr}"'], 'TOWHOM_EGRESS_PRIVATE_ALLOW', case)
            for cidr, case in [
                ('10.0.0.0/33', 'IPv4 prefix over 32'),
                ('fd00::/129', 'IPv6 prefix over 128'),
                ('10.0.0.1/8', 'host bits set'),
                ('10.0.0.0/255.0.0.0', 'netmask instead of prefix'),
                ('10.0.0.0/', 'empty prefix'),
                ('10.0.0.0/0008', 'prefix longer than 3 digits'),
                ('10.0.0/8', 'truncated address'),
                ('::ffff:10.0.0.0/8', 'IPv4-mapped prefix under /96'),
                ('10.0.0.0/8/8', 'two prefixes'),
                ('1.2.3.4.5', 'five octets'),
            ]
        ] + [
            # Each origin must parse as the api parses it (server-api `parse_cors_origins`), or the api refuses to start.
            ([f'TOWHOM_CORS_ORIGINS="app://towhom,{origin}"'], 'TOWHOM_CORS_ORIGINS', case)
            for origin, case in [
                (f'http://{MARK}.example.org', 'plain http off loopback'),
                (f'https://{MARK}.example.org/', 'origin with a path'),
                ('*', 'wildcard'),
                (f'app://{MARK}', 'another app:// host'),
                (f'capacitor://{MARK}', 'another capacitor:// host'),
                ('capacitor://localhost/', 'iOS app origin with a path'),
                ('capacitor://localhost:8080', 'iOS app origin with a port'),
                ('capacitor://localhost.evil.net', 'iOS app origin look-alike'),
                ('ionic://localhost', 'another WebView scheme'),
                (f'https://user@{MARK}.org', 'credentials'),
                (f'https://{MARK}.org:0', 'port 0'),
                (f'https://{MARK}.org:65536', 'port over 65535'),
                (f'https://{MARK}.org:', 'empty port'),
                (f'https://-{MARK}.org', 'label starting with a hyphen'),
                (f'https://{MARK}_x.org', 'underscore in a host'),
                ('https://[fd00::1]', 'IPv6 host other than [::1]'),
                (f'ftp://{MARK}.org', 'other scheme'),
                (f'https://{MARK}.org?x', 'query'),
                # The api lowercases ASCII only (`to_ascii_lowercase`): a Kelvin sign (U+212A) is not `k` there.
                (f'https://\u212a{MARK}.example', 'Kelvin sign in a host'),
                (f'https://{MARK}.e\u212aample.org', 'Kelvin sign inside a label'),
            ]
        ] + [
            ([f'TOWHOM_CORS_ORIGINS=" , "'], 'TOWHOM_CORS_ORIGINS', 'only separators'),
        ]
        for lines, needle, case in bad:
            code, out = run(lines, secrets)
            expect(code == 2, f'{case}: exit {code}, expected 2: {out}')
            expect(needle in out, f'{case}: output does not name {needle}: {out}')
            expect(MARK not in out, f'{case}: the value is echoed: {out}')

        # Secret files: missing and empty are refused, naming the file.
        partial = os.path.join(work, 'partial')
        shutil.copytree(secrets, partial)
        os.remove(os.path.join(partial, 'kek'))
        open(os.path.join(partial, 'cursor_keys'), 'w').close()
        code, out = run(example_lines, partial)
        expect(code == 2 and 'secret file kek: missing' in out and 'secret file cursor_keys: empty' in out,
               f'missing/empty secrets: {out}')
        code, out = run(example_lines, os.path.join(work, 'nowhere'))
        expect(code == 2 and out.count('missing') == len(schema['x-towhom-secret-files']),
               f'no secrets directory: {out}')

        # The process environment overrides the file; an empty value is unset.
        code, out = run(example_lines, secrets, {'TOWHOM_DOMAIN': 'bad domain'})
        expect(code == 2 and 'TOWHOM_DOMAIN' in out, f'environment overrides the file: {out}')
        code, out = run(['TOWHOM_DOMAIN=bad domain'], secrets, {'TOWHOM_DOMAIN': 'mail.example.org'})
        expect(code == 0, f'environment fixes the file: {out}')
        code, out = run(['TOWHOM_OIDC_CLIENT_ID='], secrets)
        expect(code == 0, f'an empty value is unset: {out}')

        # A keyword the checker does not implement is refused.
        drift = json.loads(json.dumps(schema))
        drift['properties']['TOWHOM_DOMAIN']['format'] = 'hostname'
        drift_path = os.path.join(work, 'drift.json')
        json.dump(drift, open(drift_path, 'w'))
        code, out = run(example_lines, secrets, schema=drift_path)
        expect(code == 1 and 'unsupported' in out, f'unknown schema keyword: exit {code}: {out}')
        drift = json.loads(json.dumps(schema))
        drift['properties']['TOWHOM_DOMAIN']['x-towhom-format'] = 'hostname'
        json.dump(drift, open(drift_path, 'w'))
        code, out = run(example_lines, secrets, schema=drift_path)
        expect(code == 1 and 'unsupported' in out, f'unknown x-towhom-format: exit {code}: {out}')
    finally:
        shutil.rmtree(work, ignore_errors=True)

    if failures:
        for f in failures:
            print(f'FAIL test_config_schema: {f}')
        return 1
    print('PASS test_config_schema')
    return 0


if __name__ == '__main__':
    sys.exit(main())
