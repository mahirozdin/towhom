#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Fresh self-host e2e wiring test (P16.04): `python3 test_selfhost_e2e.py` (exit 0 = passed).

The live run is `infra/compose/e2e/run.sh` (step 6 of verify:smoke). This test checks, without starting the stack:

* the overlay (`infra/compose/e2e/compose.e2e.yaml`) layered over the production compose is valid and configures the
  production services only through their documented settings (docs/self-hosting/deployment.md): sign-in against the
  test identity provider over HTTPS (token endpoint and JWKS inside the egress network, the authorization endpoint
  on loopback for the browser), its CA in TOWHOM_OIDC_CA_FILE and TOWHOM_MAIL_CA_FILE (P16.17), the egress subnet and
  nothing wider on TOWHOM_EGRESS_PRIVATE_ALLOW (P16.16), the web and desktop redirect URIs, `app://towhom` on the CORS
  allowlist; the test doubles live on the egress network only, publish only on loopback and are pinned by digest;
* the test identity provider (`idp.mjs`, run here with Node) behaves as an OpenID Connect provider the backend accepts:
  a wrong client or redirect URI is refused without a redirect; the code is single-use and bound to the PKCE S256
  verifier; the ID token is ES256 over the JWKS key with iss, aud, nonce, sub, exp and iat;
* verify:smoke runs the e2e (infra/smoke/run.sh calls e2e/run.sh) and the default Playwright run leaves its spec out;
* the teardown never reaches an existing deployment (P16.23): run.sh, driven here with a recording fake `docker`,
  refuses a SELFHOST_PROJECT that is not the smoke's own name (e.g. `towhom`) and a project that already has
  containers, volumes or networks, both before it starts anything and without running `down`; its own fresh
  project is still torn down with `down -v`;
* a concurrent run never tears down another run's project (P16.29): while one run holds the project, a second run on
  the same name is refused before any docker call (it never probes, starts or takes anything down), and the first
  run's teardown is its own single `down -v`; the reservation is the fixed /tmp/<project>.lock, so runs that ask for
  different lock directories still share it (P16 review r1); with SELFHOST_LOCK_WAIT, which the smoke sets, the second run
  waits for the first one's end instead, still without a docker call (P22 review r2), and says so again and again, far
  more often than the time a waiting bench allows without progress (P22.24);
* the overlay pins TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED to `false` (P16.24): the test identity provider's callback
  carries no RFC 9207 `iss`, so an operator's inherited `true` must not reach the api and fail the sign-in;
* a red Playwright run reaches the smoke lane whole (P17.30): run.sh, driven to that step with fakes, and the real
  finish_lane of infra/smoke/run.sh report both failed tests, however long the output of the second one is (the
  self-host config has no projects, so its failure headers carry no `[project]`);
* the host's Docker idle stop cannot hit a run (P17.31): run.sh opens one labelled `--rm` container before it builds
  anything, removes it last, tries again when dockerd stops under its start, and does not build without it.
"""

import base64
import contextlib
import fcntl
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
COMPOSE = os.path.join(ROOT, 'infra', 'compose', 'compose.yaml')
E2E = os.path.join(ROOT, 'infra', 'compose', 'e2e')
OVERLAY = os.path.join(E2E, 'compose.e2e.yaml')
DIGEST = re.compile(r'@sha256:[0-9a-f]{64}$')
SUBNET = '10.231.77.0/24'


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


def overlay_model(pki, secrets, extra=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith('TOWHOM_')}
    env.update(extra or {})
    env.update({'TOWHOM_SECRETS_DIR': secrets, 'TOWHOM_E2E_DIR': pki, 'TOWHOM_E2E_EGRESS_SUBNET': SUBNET,
                'TOWHOM_HTTPS_PORT': '18443', 'TOWHOM_E2E_IDP_PORT': '19443', 'TOWHOM_E2E_STALWART_ADMIN': 'admin:x'})
    r = subprocess.run(['docker', 'compose', '-f', COMPOSE, '-f', OVERLAY, 'config', '--format', 'json'], env=env,
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def test_overlay_configures_the_production_services():
    with tempfile.TemporaryDirectory() as pki, tempfile.TemporaryDirectory() as secrets:
        open(os.path.join(pki, 'ca.pem'), 'w').close()
        m = overlay_model(pki, secrets, {'TOWHOM_CORS_ORIGINS': 'app://towhom'})
        # The desktop origin reaches the api only through the production setting an operator uses (P16 review r1):
        # without TOWHOM_CORS_ORIGINS in the environment the overlay adds nothing to the allowlist.
        bare = overlay_model(pki, secrets)['services']['api']['environment']
    assert bare.get('TOWHOM_CORS_ORIGINS', '') == '', 'the overlay must not set TOWHOM_CORS_ORIGINS itself'
    s = m['services']
    assert set(s) == {'postgres', 'decision-model', 'migrate', 'api', 'worker', 'proxy', 'idp', 'stalwart'}, sorted(s)
    api = s['api']['environment']
    assert api['TOWHOM_OIDC_ISSUER'] == 'https://idp.towhom.test:8443'
    assert api['TOWHOM_OIDC_TOKEN_ENDPOINT'] == 'https://idp.towhom.test:8443/token'
    assert api['TOWHOM_OIDC_JWKS_URI'] == 'https://idp.towhom.test:8443/jwks'
    assert api['TOWHOM_OIDC_AUTHORIZATION_ENDPOINT'] == 'https://localhost:19443/authorize'
    assert api['TOWHOM_OIDC_REDIRECT_URI'] == 'https://localhost:18443/v1/auth/callback'
    assert s['idp']['environment']['IDP_REDIRECT_URI'] == api['TOWHOM_OIDC_REDIRECT_URI']
    assert s['idp']['environment']['IDP_CLIENT_ID'] == api['TOWHOM_OIDC_CLIENT_ID']
    assert s['idp']['environment']['IDP_ISSUER'] == api['TOWHOM_OIDC_ISSUER']
    assert set(re.split(r'[\s,]+', api['TOWHOM_SIGNIN_REDIRECT_URIS'].strip())) == {
        'https://localhost:18443/auth/callback', 'towhom://auth/callback'}
    assert api['TOWHOM_CORS_ORIGINS'] == 'app://towhom'
    for name in ('api', 'worker'):
        env = s[name]['environment']
        # only the egress subnet the overlay pins, never a whole private range
        assert env['TOWHOM_EGRESS_PRIVATE_ALLOW'] == SUBNET, name
        assert env['TOWHOM_MAIL_CA_FILE'] == '/run/towhom-e2e/ca.pem', name
        # the rest of the production settings are untouched (the overlay only adds)
        assert env['TOWHOM_EGRESS'] == 'self_hosted' and env['TOWHOM_KEK_FILE'] == '/run/secrets/kek', name
        assert s[name].get('read_only') is True and s[name].get('cap_drop') == ['ALL'], name
        mounts = [(v['target'], v.get('read_only')) for v in s[name].get('volumes', [])]
        assert mounts == [('/run/towhom-e2e/ca.pem', True)], (name, mounts)
    assert api['TOWHOM_OIDC_CA_FILE'] == '/run/towhom-e2e/ca.pem'
    assert [c['subnet'] for c in m['networks']['egress']['ipam']['config']] == [SUBNET]
    for name in ('idp', 'stalwart'):
        assert DIGEST.search(s[name]['image']), f'{name}: image not pinned by digest'
        assert set(s[name]['networks']) == {'egress'}, name
        for p in s[name].get('ports', []):
            assert p.get('host_ip') == '127.0.0.1', f'{name} publishes {p} beyond loopback'
    assert 'mail.towhom.test' in s['stalwart']['networks']['egress']['aliases']
    assert s['idp']['read_only'] is True and str(s['idp']['user']) == '1000:1000'
    # the product services still publish nothing but the proxy
    for name in ('postgres', 'migrate', 'api', 'worker', 'decision-model'):
        assert not s[name].get('ports'), f'{name} must not publish ports'


def test_overlay_pins_the_iss_parameter_flag():
    # P16.24: the fixture callback has no `iss`; an inherited `true` would make every e2e sign-in fail.
    with tempfile.TemporaryDirectory() as pki, tempfile.TemporaryDirectory() as secrets:
        open(os.path.join(pki, 'ca.pem'), 'w').close()
        for inherited in (None, 'true', 'false', ''):
            extra = {} if inherited is None else {'TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED': inherited}
            api = overlay_model(pki, secrets, extra)['services']['api']['environment']
            assert api.get('TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED') == 'false', (inherited, api.get(
                'TOWHOM_OIDC_ISS_PARAMETER_SUPPORTED'))
    idp = open(os.path.join(E2E, 'idp.mjs')).read()
    assert not re.search(r'searchParams\.set\(\s*[\'"]iss[\'"]', idp), 'idp.mjs now sends iss: revisit the pinned flag'


def idp_env(tmp, port):
    pki = os.path.join(tmp, 'pki')
    os.mkdir(pki)
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
                    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
                    '-keyout', os.path.join(pki, 'idp.key'), '-out', os.path.join(pki, 'idp.pem')],
                   check=True, capture_output=True, timeout=30)
    env = dict(os.environ)
    env.update({'IDP_ISSUER': 'https://idp.towhom.test:8443', 'IDP_CLIENT_ID': 'client-1',
                'IDP_REDIRECT_URI': 'https://localhost:18443/v1/auth/callback', 'IDP_PORT': str(port),
                'IDP_CERT_FILE': os.path.join(pki, 'idp.pem'), 'IDP_KEY_FILE': os.path.join(pki, 'idp.key')})
    return env, os.path.join(pki, 'idp.pem')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()


def unb64(s):
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


def test_identity_provider_issues_verifiable_tokens():
    port = free_port()
    with tempfile.TemporaryDirectory() as tmp:
        env, cert = idp_env(tmp, port)
        proc = subprocess.Popen(['node', os.path.join(E2E, 'idp.mjs')], env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True)
        try:
            ctx = ssl.create_default_context(cafile=cert)
            opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=ctx))
            base = f'https://localhost:{port}'

            def call(path, data=None):
                try:
                    with opener.open(urllib.request.Request(base + path, data=data), timeout=5) as r:
                        return r.status, dict(r.headers), r.read()
                except urllib.error.HTTPError as e:
                    return e.code, dict(e.headers), e.read()

            end = time.monotonic() + 20
            while True:
                try:
                    if call('/health')[0] == 200:
                        break
                except (urllib.error.URLError, OSError):
                    pass
                assert time.monotonic() < end, 'idp did not start: ' + (proc.poll() is not None and proc.stdout.read() or '')
                time.sleep(0.2)

            verifier = b64url(os.urandom(32))
            challenge = b64url(hashlib.sha256(verifier.encode()).digest())
            good = {'response_type': 'code', 'client_id': 'client-1', 'redirect_uri': env['IDP_REDIRECT_URI'],
                    'state': 'st-1', 'nonce': 'n-1', 'code_challenge': challenge, 'code_challenge_method': 'S256'}
            q = lambda **o: '/authorize?' + urllib.parse.urlencode({**good, **o})  # noqa: E731
            # wrong client or redirect URI: an error page, never a redirect to the given URI
            for bad in (q(client_id='other'), q(redirect_uri='https://evil.example/cb')):
                status, headers, _ = call(bad)
                assert status == 400 and 'Location' not in headers, (bad, status)
            # a request without PKCE: back to the client with error=invalid_request and the state
            status, headers, _ = call(q(code_challenge_method='plain'))
            back = urllib.parse.urlparse(headers['Location'])
            assert status == 302 and urllib.parse.parse_qs(back.query) == {'state': ['st-1'], 'error': ['invalid_request']}

            status, headers, _ = call(q())
            assert status == 302, status
            loc = urllib.parse.urlparse(headers['Location'])
            assert f'{loc.scheme}://{loc.netloc}{loc.path}' == env['IDP_REDIRECT_URI']
            params = urllib.parse.parse_qs(loc.query)
            assert params['state'] == ['st-1'] and len(params['code'][0]) >= 32
            code = params['code'][0]

            def token(c, v):
                form = urllib.parse.urlencode({'grant_type': 'authorization_code', 'code': c, 'client_id': 'client-1',
                                               'redirect_uri': env['IDP_REDIRECT_URI'], 'code_verifier': v}).encode()
                return call('/token', form)

            # a wrong verifier burns the code
            status, _, _ = token(code, verifier[::-1])
            assert status == 400
            status, _, _ = token(code, verifier)
            assert status == 400, 'a code is single-use'
            code = urllib.parse.parse_qs(urllib.parse.urlparse(call(q(nonce='n-2'))[1]['Location']).query)['code'][0]
            status, _, body = token(code, verifier)
            assert status == 200, body
            id_token = json.loads(body)['id_token']
            assert token(code, verifier)[0] == 400, 'redeemed twice'

            head, claims, sig = id_token.split('.')
            header = json.loads(unb64(head))
            c = json.loads(unb64(claims))
            assert header['alg'] == 'ES256'
            assert c['iss'] == 'https://idp.towhom.test:8443' and c['aud'] == 'client-1' and c['nonce'] == 'n-2'
            assert c['sub'] and c['iat'] <= time.time() + 5 < c['exp']
            status, _, body = call('/jwks')
            keys = json.loads(body)['keys']
            assert [k['kid'] for k in keys] == [header['kid']] and keys[0]['kty'] == 'EC' and keys[0]['crv'] == 'P-256'
            assert 'd' not in keys[0], 'the JWKS must not carry the private key'
            # the signature verifies with the published key (checked by Node's own verifier)
            check = ("const {createPublicKey,verify}=require('crypto');const [h,c,s]=process.argv[1].split('.');"
                     "const k=createPublicKey({key:JSON.parse(process.argv[2]),format:'jwk'});"
                     "process.exit(verify('sha256',Buffer.from(h+'.'+c),{key:k,dsaEncoding:'ieee-p1363'},"
                     "Buffer.from(s,'base64url'))?0:1)")
            r = subprocess.run(['node', '-e', check, id_token, json.dumps(keys[0])], timeout=30)
            assert r.returncode == 0, 'ID token signature does not verify with the JWKS key'
        finally:
            proc.terminate()
            proc.wait(timeout=10)


def test_smoke_runs_the_e2e_and_the_default_run_skips_it():
    smoke = open(os.path.join(ROOT, 'infra', 'smoke', 'run.sh')).read()
    assert 'infra/compose/e2e/run.sh' in smoke, 'verify:smoke must run the fresh self-host e2e'
    default = open(os.path.join(ROOT, 'apps', 'client', 'playwright.config.ts')).read()
    assert 'selfhost' in default, 'the default Playwright run must leave the self-host spec out'
    run = open(os.path.join(E2E, 'run.sh')).read()
    for needle in ('TOWHOM_BOOTSTRAP_CODE', 'down -v', 'playwright.selfhost.config.ts', 'provision.py'):
        assert needle in run, needle
    # the desktop origin is set as the operator sets it, before check-config.py validates the settings
    export = run.find('export TOWHOM_CORS_ORIGINS=app://towhom')
    assert 0 <= export < run.find('python3 "$COMPOSE_DIR/check-config.py"'), 'run.sh must export TOWHOM_CORS_ORIGINS before check-config.py'


FAKE_DOCKER = r"""#!/usr/bin/env bash
# records every call; answers the ownership probes (`--filter label=com.docker.compose.project=…`) from FAKE_EXISTING;
# `compose … up` waits while FAKE_HOLD names an existing file (keeps a run "live" for the concurrency test);
# `run` fails once per line of the file FAKE_RUN_FAILS
echo "$*" >>"$FAKE_DOCKER_LOG"
case " $* " in
  *" --filter "*) [ -n "${FAKE_EXISTING:-}" ] && echo "$FAKE_EXISTING" ;;
  *" logs --no-color migrate "*) echo "${FAKE_CODE:-}" ;;
  " run "*) if [ -s "${FAKE_RUN_FAILS:-}" ]; then sed -i 1d "$FAKE_RUN_FAILS"; echo "error reading from server: EOF" >&2; exit 1; fi ;;
  *" up "*) while [ -n "${FAKE_HOLD:-}" ] && [ -e "$FAKE_HOLD" ]; do sleep 0.1; done ;;
esac
exit 0
"""


def own_project():
    # a fresh smoke project name per test run: the reservation lives in the fixed machine-wide /tmp, so a test never
    # contends with (or blocks) a real smoke run on the default name
    return 'towhom-selfhost-e2e-t' + os.urandom(6).hex()


def drop_reservation(project):
    try:
        os.remove(os.path.join('/tmp', project + '.lock'))
    except FileNotFoundError:
        pass


def fake_docker_env(tmp, project, existing='', name='docker', hold=None):
    bindir = os.path.join(tmp, 'bin')
    os.makedirs(bindir, exist_ok=True)
    fake = os.path.join(bindir, 'docker')
    with open(fake, 'w') as f:
        f.write(FAKE_DOCKER)
    os.chmod(fake, 0o755)
    log = os.path.join(tmp, name + '.log')
    open(log, 'w').close()
    scratch = os.path.join(tmp, name + '-tmp')
    os.makedirs(scratch, exist_ok=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith(('TOWHOM_', 'SELFHOST_'))}
    env.update({'PATH': bindir + os.pathsep + env.get('PATH', ''), 'FAKE_DOCKER_LOG': log, 'FAKE_EXISTING': existing,
                'SELFHOST_SKIP_BUILD': '1', 'TMPDIR': scratch, 'FAKE_HOLD': hold or ''})
    # P16 review r1: each run names its own lock directory (the removed SELFHOST_LOCK_DIR); the reservation must not
    # follow it, or two runs on one project lock different files and the second one's teardown hits the live one
    env['SELFHOST_LOCK_DIR'] = os.path.join(tmp, name + '-locks')
    os.makedirs(env['SELFHOST_LOCK_DIR'], exist_ok=True)
    if project is not None:
        env['SELFHOST_PROJECT'] = project
    return env, log, scratch


def run_with_fake_docker(tmp, project, existing=''):
    env, log, scratch = fake_docker_env(tmp, project, existing)
    r = subprocess.run(['bash', os.path.join(E2E, 'run.sh')], env=env, capture_output=True, text=True, timeout=180)
    calls = open(log).read().splitlines()
    assert os.listdir(scratch) == [], os.listdir(scratch)  # its scratch directory is removed
    return r, calls


def downs(calls):
    return [c for c in calls if re.search(r'(^| )down( |$)', c)]


def test_teardown_never_deletes_an_existing_deployment():
    # a live deployment's project name: refused before any docker call, and nothing is taken down
    for name in ('towhom', 'prod', 'towhom-selfhost-e2e-../x', 'towhom-selfhost-e2e-X'):
        with tempfile.TemporaryDirectory() as tmp:
            r, calls = run_with_fake_docker(tmp, name)
            out = r.stdout + r.stderr
            assert r.returncode != 0, (name, out)
            assert 'SELFHOST_PROJECT' in out, (name, out)
            assert calls == [], (name, calls)
    # the smoke's own name, but the project already exists (a leftover or a concurrent run): refused, no down
    project = own_project()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            r, calls = run_with_fake_docker(tmp, project, existing='0123456789ab')
            out = r.stdout + r.stderr
            assert r.returncode != 0, out
            assert 'already exists' in out, out
            assert downs(calls) == [], calls
            assert not [c for c in calls if ' up ' in f' {c} '], calls
        # a fresh project of its own: the run (failing here at the fake bootstrap code) still tears it down with down -v
        with tempfile.TemporaryDirectory() as tmp:
            r, calls = run_with_fake_docker(tmp, project)
            out = r.stdout + r.stderr
            assert r.returncode != 0, out
            d = downs(calls)
            assert len(d) == 1 and f'-p {project} ' in f'{d[0]} ' and ' down -v' in d[0], calls
    finally:
        drop_reservation(project)
    # the default project is the smoke's own name (not run here: its reservation is the real smoke's)
    run = open(os.path.join(E2E, 'run.sh')).read()
    assert 'PROJECT=${SELFHOST_PROJECT:-towhom-selfhost-e2e}' in run, 'run.sh default project name changed'


def test_concurrent_run_never_tears_down_the_live_one():
    # P16.29: run A owns the default project and is inside `compose up`; its containers do not exist yet as far as
    # the probes can see, so only the reservation stops run B. B must refuse without any docker call (no down -v that
    # would delete A's containers and Postgres volume); A's teardown stays its own single down -v. A and B ask for
    # different lock directories (P16 review r1): the reservation is still the same one.
    project = own_project()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            hold = os.path.join(tmp, 'hold')
            open(hold, 'w').close()
            env_a, log_a, _ = fake_docker_env(tmp, project, name='a', hold=hold)
            a = subprocess.Popen(['bash', os.path.join(E2E, 'run.sh')], env=env_a, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, text=True)
            try:
                end = time.monotonic() + 120
                while not [c for c in open(log_a).read().splitlines() if ' up ' in f' {c} ']:
                    assert a.poll() is None, 'run A ended before compose up: ' + a.stdout.read()
                    assert time.monotonic() < end, 'run A never reached compose up'
                    time.sleep(0.1)
                env_b, log_b, scratch_b = fake_docker_env(tmp, project, name='b')
                b = subprocess.run(['bash', os.path.join(E2E, 'run.sh')], env=env_b, capture_output=True, text=True,
                                   timeout=180)
                out = b.stdout + b.stderr
                calls_b = open(log_b).read().splitlines()
                assert b.returncode == 2, (b.returncode, out)
                assert 'in use by another run' in out, out
                assert calls_b == [], calls_b
                assert os.listdir(scratch_b) == [], os.listdir(scratch_b)
                assert downs(open(log_a).read().splitlines()) == [], 'run A was taken down while live'
            finally:
                os.remove(hold)
                out_a = a.communicate(timeout=180)[0]
            d = downs(open(log_a).read().splitlines())
            assert a.returncode == 1, out_a  # fails at the fake bootstrap code, after up
            assert len(d) == 1 and ' down -v' in d[0], d
        # the reservation is released with the run: a later run on the same name proceeds to its own teardown
        with tempfile.TemporaryDirectory() as tmp:
            r1, c1 = run_with_fake_docker(tmp, project)
            r2, c2 = run_with_fake_docker(tmp, project)
            assert r1.returncode == r2.returncode == 1, (r1.stdout + r1.stderr, r2.stdout + r2.stderr)
            assert len(downs(c1)) == 1 and len(downs(c2)) == 1, (c1, c2)
    finally:
        drop_reservation(project)


def test_a_run_that_may_wait_starts_when_the_live_one_ends():
    # P22 review r2: the smoke met a run of its own project (an earlier smoke whose lanes were still alive) and its lane was
    # red without having run. With SELFHOST_LOCK_WAIT a run waits for the reservation, without any docker call; it goes on
    # only once the live run has let go, and refuses as before when that takes longer than it may wait.
    project = own_project()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            lock = open(os.path.join('/tmp', project + '.lock'), 'w')
            fcntl.flock(lock, fcntl.LOCK_EX)
            env, log, _ = fake_docker_env(tmp, project)
            r = subprocess.run(['bash', os.path.join(E2E, 'run.sh')], env=dict(env, SELFHOST_LOCK_WAIT='1'),
                               capture_output=True, text=True, timeout=180)
            assert r.returncode == 2 and 'in use by another run' in r.stderr, (r.returncode, r.stdout + r.stderr)
            assert open(log).read() == '', open(log).read()
            b = subprocess.Popen(['bash', os.path.join(E2E, 'run.sh')], env=dict(env, SELFHOST_LOCK_WAIT='120'),
                                 stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            try:
                first = b.stdout.readline()
                assert 'waiting' in first and project in first, first + b.stdout.read()
                time.sleep(0.5)
                assert b.poll() is None and open(log).read() == '', open(log).read()
            finally:
                lock.close()
                out = b.communicate(timeout=180)[0]
            d = downs(open(log).read().splitlines())
            assert b.returncode == 1 and len(d) == 1, (b.returncode, d, out)  # fails at the fake bootstrap code, after up
    finally:
        drop_reservation(project)


# The real flock, but a wait with a time limit ends at once, as if its whole time had passed: a line in $FLOCK_LOG tells it,
# with the lines the run had printed until then.
FAKE_FLOCK = r"""#!/usr/bin/env bash
if [ "$1" = -w ]; then echo "$2 $(wc -l <"$RUN_OUTPUT")" >>"$FLOCK_LOG"; exit 1; fi
exec "$REAL_FLOCK" "$@"
"""


def test_a_waiting_run_keeps_reporting():
    # P22.24: a live run held the project for 17 minutes. The waiting lane had printed one line, so the benches, which count
    # the lanes' logs as progress (apps/client/e2e/bench-turn.ts), gave up after 1,000 s without any and the smoke was red.
    bench = open(os.path.join(ROOT, 'apps', 'client', 'e2e', 'bench-turn.ts')).read()
    limit = int(re.search(r'timeoutMs = ([0-9_]+)', bench)[1]) / 1000
    smoke_wait = int(re.search(r'SELFHOST_LOCK_WAIT=([0-9]+)', open(os.path.join(ROOT, 'infra', 'smoke', 'run.sh')).read())[1])
    project = own_project()
    try:
        for may_wait in (smoke_wait, 100):  # 100: not a whole number of reports
            with tempfile.TemporaryDirectory() as tmp, open(os.path.join('/tmp', project + '.lock'), 'w') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                env, log, _ = fake_docker_env(tmp, project)
                output, waits = os.path.join(tmp, 'output'), os.path.join(tmp, 'waits')
                env.update(SELFHOST_LOCK_WAIT=str(may_wait), RUN_OUTPUT=output, FLOCK_LOG=waits, REAL_FLOCK=shutil.which('flock'))
                with open(os.path.join(tmp, 'bin', 'flock'), 'w') as f:
                    f.write(FAKE_FLOCK)
                os.chmod(f.name, 0o755)
                with open(output, 'w') as f:
                    r = subprocess.run(['bash', os.path.join(E2E, 'run.sh')], env=env, stdout=f, stderr=subprocess.STDOUT, timeout=180)
                out = open(output).read()
                seen = [tuple(map(int, line.split())) for line in open(waits)]
                assert r.returncode == 2 and 'in use by another run' in out and open(log).read() == '', (r.returncode, out)
                assert sum(seconds for seconds, _ in seen) == may_wait, (may_wait, seen)  # neither shorter nor longer than allowed
                assert max(seconds for seconds, _ in seen) <= limit / 10, (limit, seen)
                assert [lines for _, lines in seen] == list(range(1, len(seen) + 1)), (seen, out)  # a new line before every wait
    finally:
        drop_reservation(project)


# Playwright's line reporter with both self-host tests red; the second failure prints 100 lines after its error.
FAKE_PLAYWRIGHT = r"""#!/usr/bin/env bash
for i in 1 2; do
  printf '[%s/2] e2e/selfhost.spec.ts:%s:1 › planted\n  %s) e2e/selfhost.spec.ts:%s:1 › planted ───\n\n' "$i" "$i" "$i" "$i"
  printf '    Error: reason %s.\n\n' "$i"
  if [ "$i" = 2 ]; then seq -f '    call log %g' 1 100; fi
  printf '\n        at selfhost.spec.ts:%s:7\n\n\n' "$i"
done
printf '  2 failed\n'
exit 1
"""


def test_a_red_playwright_run_reaches_the_smoke_lane_whole():
    project = own_project()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            # run.sh in a copy of the tree whose Playwright and mail provisioning are fakes
            tree = os.path.join(tmp, 'tree')
            shutil.copytree(os.path.join(ROOT, 'infra', 'compose'), os.path.join(tree, 'infra', 'compose'))
            open(os.path.join(tree, 'infra', 'compose', 'e2e', 'provision.py'), 'w').close()
            bindir = os.path.join(tree, 'apps', 'client', 'node_modules', '.bin')
            os.makedirs(bindir)
            with open(os.path.join(bindir, 'playwright'), 'w') as f:
                f.write(FAKE_PLAYWRIGHT)
            os.chmod(os.path.join(bindir, 'playwright'), 0o755)
            env, _, _ = fake_docker_env(tmp, project)
            env['FAKE_CODE'] = 'TOWHOM_BOOTSTRAP_CODE=twb_fake'
            r = subprocess.run(['bash', os.path.join(tree, 'infra', 'compose', 'e2e', 'run.sh')], env=env,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=180)
            assert r.returncode == 1 and 'Playwright: the self-host e2e failed' in r.stdout, r.stdout
            lane = os.path.join(tmp, 'lane.log')
            with open(lane, 'w') as f:
                f.write(r.stdout)
            smoke = open(os.path.join(ROOT, 'infra', 'smoke', 'run.sh')).read()
            finish = smoke[smoke.index('finish_lane() {'):]
            finish = finish[:finish.index('\n}\n') + 3]
            report = subprocess.run(
                ['bash', '-c', 'RED=(); wait_lane() { return 1; }; lane_log() { echo "$LANE"; }\n' + finish +
                 'finish_lane selfhost red green'], env={**os.environ, 'LANE': lane}, capture_output=True, text=True,
                timeout=30).stdout.split('── log (last 40 lines) ──')[0]
            for needle in ('Error: reason 1.', 'at selfhost.spec.ts:1:7', 'Error: reason 2.', 'more lines of this failure'):
                assert needle in report, (needle, report, r.stdout)
    finally:
        drop_reservation(project)


def test_one_container_stays_open_for_the_whole_run():
    # P17.31: the host stops dockerd when `docker ps -q` is empty, and a build is no container
    project = own_project()
    names = set()
    try:
        for failures in (0, 1, 99):
            with tempfile.TemporaryDirectory() as tmp:
                env, log, _ = fake_docker_env(tmp, project)
                del env['SELFHOST_SKIP_BUILD']
                env['FAKE_RUN_FAILS'] = os.path.join(tmp, 'run-fails')
                with open(env['FAKE_RUN_FAILS'], 'w') as f:
                    f.write('x\n' * failures)
                r = subprocess.run(['bash', os.path.join(E2E, 'run.sh')], env=env, capture_output=True, text=True,
                                   timeout=180)
                out = r.stdout + r.stderr
                calls = open(log).read().splitlines()
            assert r.returncode == 1, out  # with the container open: at the fake bootstrap code
            runs = [i for i, c in enumerate(calls) if c.startswith('run ')]
            builds = [i for i, c in enumerate(calls) if c.endswith(' build')]
            assert runs, calls
            # P17 review r1: the project's labels do not show whose a container of a known name is, so the name is this
            # run's own (random) and nothing but it is ever removed by name
            keep = re.search(r' --name (\S+)', calls[runs[0]]).group(1)
            assert re.fullmatch(re.escape(project) + '-keepalive-[0-9a-f]{16,}', keep) and keep not in names, (keep, names)
            names.add(keep)
            assert {c.split()[-1] for c in calls if c.startswith('rm ')} == {keep}, calls
            # it is the last thing to go: after the stack and the built images
            assert calls[-1].startswith('rm -f') and calls[-1].endswith(' ' + keep), calls
            assert downs(calls), calls
            if failures == 99:
                assert not builds and 'keepalive' in out and 'EOF' in out, (calls, out)
                continue
            assert len(runs) == failures + 1 and len(builds) == 1 and runs[-1] < builds[0], calls
            assert [c for c in calls[builds[0]:-1] if c.startswith('image rm')], calls
            assert not [c for c in calls[runs[-1]:-1] if c.startswith(('rm ', 'stop ', 'kill '))], calls
            args = calls[runs[-1]].split()
            assert {'-d', '--rm', 't3.project=towhom', keep} <= set(args), args
            assert [a for a in args if DIGEST.search(a)], 'keepalive image not pinned by digest'
            # a killed run cannot remove it: it must end by itself, so it never keeps dockerd up for good
            assert args[-2] == 'sleep' and 3600 <= int(args[-1]) <= 14400, args
    finally:
        drop_reservation(project)


def test_the_seed_goes_to_the_mailbox_of_the_scenario():
    """selfhost.spec.ts connects alice: E2E_MAIL_USER of the caller's shell must not send the seed or the search to bob."""
    spec = importlib.util.spec_from_file_location('provision', os.path.join(ROOT, 'infra', 'compose', 'e2e', 'provision.py'))
    provision = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(provision)
    users = []

    class Imap:
        def __init__(self, *_a, **_k):
            pass

        def login(self, user, _password):
            users.append(user)

        create = logout = select = lambda self, *_a, **_k: ('OK', [b''])
        append = lambda self, *_a: ('OK', [b''])  # noqa: E731
        search = lambda self, *_a: ('OK', [b'1'])  # noqa: E731
        list = lambda self: ('OK', [])  # noqa: E731

    commands = {'seed': lambda: provision.seed('1', None, 'S', 't'), 'find': lambda: provision.find('1', None, 'S'),
                'dump': lambda: provision.dump('1', None)}
    seen = {}
    with mock.patch.object(provision.imaplib, 'IMAP4_SSL', Imap), contextlib.redirect_stdout(io.StringIO()), \
            mock.patch.dict(os.environ, {'E2E_MAIL_USER': 'bob@towhom.test', 'E2E_MAIL_PASSWORD': 'x'}):
        for name, call in commands.items():
            users.clear()
            try:
                call()
            except SystemExit as e:
                assert e.code == 0, (name, e.code)
            seen[name] = list(users)
    assert seen == {'seed': ['alice@towhom.test'], 'find': ['alice@towhom.test'], 'dump': ['bob@towhom.test']}, seen


def main():
    if subprocess.run(['docker', 'compose', 'version'], capture_output=True).returncode != 0:
        print('FAIL test_selfhost_e2e: Docker Compose is required (docker compose version failed)')
        sys.exit(1)
    test_overlay_configures_the_production_services()
    test_overlay_pins_the_iss_parameter_flag()
    test_identity_provider_issues_verifiable_tokens()
    test_smoke_runs_the_e2e_and_the_default_run_skips_it()
    test_teardown_never_deletes_an_existing_deployment()
    test_concurrent_run_never_tears_down_the_live_one()
    test_a_run_that_may_wait_starts_when_the_live_one_ends()
    test_a_waiting_run_keeps_reporting()
    test_a_red_playwright_run_reaches_the_smoke_lane_whole()
    test_one_container_stays_open_for_the_whole_run()
    test_the_seed_goes_to_the_mailbox_of_the_scenario()
    print('self-host e2e wiring tests passed')


if __name__ == '__main__':
    main()
