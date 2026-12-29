#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Offline proof of the owner's trial (P23.04, infra/compose/trial/): `python3 test_trial.py` (exit 0 = passed).

Expected values: docs/development/live-mvp/p23-live-acceptance.md, P23.04. The passphrase service runs for real, on
loopback. trial.sh runs in a throwaway repository with recording stand-ins for `docker` and `tailscale` and a lock of its
own: neither a trial of this machine nor its Tailscale Serve entries are ever looked at or changed.
"""
import base64
import concurrent.futures
import contextlib
import hashlib
import http.client
import json
import os
import pty
import re
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
COMPOSE = os.path.join(ROOT, 'infra', 'compose')
TRIAL = os.path.join(COMPOSE, 'trial')
PASSPHRASE = 'Gizli çığlık: ğüşöı 42'  # composed letters; a device may send them decomposed
HOST = 'trial-host.example.ts.net'
IMAGES = {'towhom-backend:trial', 'towhom-proxy:trial', 'towhom-decision-model:trial'}


def text(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


def write(path, content, mode=0o644):
    with open(path, 'w', encoding='utf-8') as f:
        f.write(content)
    os.chmod(path, mode)


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


# --- trial.sh with a fake docker and a fake tailscale ------------------------------------------------------------------

FAKE_DOCKER = r"""#!/usr/bin/env bash
# containers exist while $FAKE/up does, volumes while $FAKE/data does; both name the checkout in $FAKE/owner
echo "$*" >>"$FAKE/calls"
env >>"$FAKE/env"
case " $* " in
  *" build "*) [ ! -e "$FAKE/fail-build" ] || { echo "no space left" >&2; exit 1; } ;;
  *" down "*) rm -f "$FAKE/up"; case " $* " in *" -v "*) rm -f "$FAKE/data" ;; esac ;;
  " run "*) touch "$FAKE/keepalive" ;;
  " rm -f "*) rm -f "$FAKE/keepalive" ;;
  *" ps -q --status running api "*) [ ! -e "$FAKE/up" ] || echo api1 ;;
  *" logs --no-color migrate "*) [ -e "$FAKE/claimed" ] || echo "migrate-1 | TOWHOM_BOOTSTRAP_CODE=twb_fake-code_1"; touch "$FAKE/claimed" ;;
  *" up "*) touch "$FAKE/up" "$FAKE/data"; echo "$TOWHOM_TRIAL_STATE" >"$FAKE/owner" ;;
  *"towhom.trial.keepalive="*) [ ! -e "$FAKE/keepalive" ] || echo keepalive1 ;;
  " volume ls "*"label=com.docker.compose.project=towhom-trial"*)
    [ ! -e "$FAKE/data" ] || case " $* " in *"{{.Label "*) cat "$FAKE/owner" ;; *) echo volume1 ;; esac ;;
  *"label=com.docker.compose.project=towhom-trial"*)
    [ ! -e "$FAKE/up" ] || case " $* " in *"{{.Label "*) cat "$FAKE/owner" ;; *) echo part1 ;; esac ;;
esac
exit 0
"""

FAKE_TAILSCALE = r"""#!/usr/bin/env python3
import json, os, re, sys
fake, args = os.environ['FAKE'], sys.argv[1:]
with open(fake + '/tailscale-calls', 'a') as f:
    f.write(' '.join(args) + '\n')
path, host = fake + '/serve.json', 'trial-host.example.ts.net'
serve = json.load(open(path)) if os.path.exists(path) else {}
if args == ['status', '--json']:
    state = open(fake + '/tailscale-state').read() if os.path.exists(fake + '/tailscale-state') else 'Running'
    print(json.dumps({'BackendState': state, 'Self': {'DNSName': host + '.'}, 'CertDomains': [host]}))
elif args == ['serve', 'status', '--json']:
    print(json.dumps(serve))
elif len(args) == 4 and args[:2] == ['serve', '--bg'] and re.fullmatch(r'--https=\d+', args[2]):
    if os.path.exists(fake + '/fail-serve'):
        sys.exit('Access denied: serve config denied')
    port = args[2][8:]
    serve.setdefault('TCP', {})[port] = {'HTTPS': True}
    serve.setdefault('Web', {})[f'{host}:{port}'] = {'Handlers': {'/': {'Proxy': args[3]}}}
elif len(args) == 3 and args[0] == 'serve' and re.fullmatch(r'--https=\d+', args[1]) and args[2] == 'off':
    port = args[1][8:]
    if port not in serve.get('TCP', {}):
        sys.exit('error: failed to remove web serve: handler does not exist')
    del serve['TCP'][port], serve['Web'][f'{host}:{port}']
else:
    sys.exit(f'unexpected: {args}')  # reset and funnel included
json.dump(serve, open(path, 'w'))
"""


def entry(port, target='http://127.0.0.1:3737', host=HOST):
    return {'TCP': {str(port): {'HTTPS': True}}, 'Web': {f'{host}:{port}': {'Handlers': {'/': {'Proxy': target}}}}}


class Kit:
    """trial.sh and what it needs in a repository of its own, with the stand-ins first on PATH."""

    def __init__(self, tmp):
        self.tmp, self.root, self.fake = tmp, os.path.join(tmp, 'repo'), os.path.join(tmp, 'fake')
        self.trial = os.path.join(self.root, 'infra', 'compose', 'trial')
        self.state = os.path.join(self.trial, '.state')
        self.port = free_port()
        os.makedirs(self.fake)
        shutil.copytree(TRIAL, self.trial, ignore=shutil.ignore_patterns('.state'))
        for name in ('compose.yaml', 'init-secrets.sh', 'check-config.py', 'config.schema.json'):
            shutil.copy(os.path.join(COMPOSE, name), os.path.join(self.root, 'infra', 'compose'))
        os.makedirs(os.path.join(self.root, 'infra', 'compose', 'e2e'))
        shutil.copy(os.path.join(COMPOSE, 'e2e', 'mail-server.sh'), os.path.join(self.root, 'infra', 'compose', 'e2e'))
        shutil.copy(os.path.join(ROOT, '.gitignore'), self.root)
        script = os.path.join(self.trial, 'trial.sh')
        source = text(script)
        assert source.count('LOCK=/tmp/$PROJECT.lock\n') == 1, 'trial.sh must lock the fixed machine-wide path'
        write(script, source.replace('LOCK=/tmp/$PROJECT.lock\n', f'LOCK={tmp}/$PROJECT.lock\n'))
        self.git('init', '-q')
        write(os.path.join(tmp, 'docker'), FAKE_DOCKER, 0o755)
        write(os.path.join(tmp, 'tailscale'), FAKE_TAILSCALE, 0o755)

    def env(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith(('TOWHOM_', 'COMPOSE_', 'GIT_'))}
        return {**env, 'PATH': self.tmp + os.pathsep + env.get('PATH', ''), 'FAKE': self.fake}

    def git(self, *args):
        subprocess.run(['git', '-C', self.root, '-c', 'user.name=t', '-c', 'user.email=t@towhom.test', *args], check=True,
                       env=self.env(), capture_output=True)

    def run(self, *args, says='', script=None, extra=None):
        return subprocess.run(['bash', script or os.path.join(self.trial, 'trial.sh'), *args], input=says,
                              env={**self.env(), **(extra or {})}, capture_output=True, text=True, timeout=60)

    def up(self, *args, says=PASSPHRASE + '\n', **kw):
        return self.run('up', *(args or ('--port', str(self.port))), says=says, **kw)

    def recorded(self, name='calls'):
        path = os.path.join(self.fake, name)
        return text(path).splitlines() if os.path.exists(path) else []

    def mark(self, name, content=''):
        write(os.path.join(self.fake, name), content)

    def has(self, name):
        return os.path.exists(os.path.join(self.fake, name))

    def serve(self, config=None):
        if config is not None:
            self.mark('serve.json', json.dumps(config))
        return json.loads(text(os.path.join(self.fake, 'serve.json'))) if self.has('serve.json') else {}

    def untouched(self):
        """No Docker call that changes anything, and no change of the Tailscale entries."""
        changing = [c for c in self.recorded() if re.search(r'^(run|rm|image rm) | (up|down|build)( |$)', c)]
        return changing == [] and all('status' in c for c in self.recorded('tailscale-calls'))


@contextlib.contextmanager
def kit():
    with tempfile.TemporaryDirectory() as tmp:
        yield Kit(tmp)


def test_a_whole_trial_opens_one_entry_and_shows_no_passphrase():
    with kit() as k:
        others = {**entry(443), 'AllowFunnel': {}}
        k.serve(others)
        up = k.up(extra={'TOWHOM_SIGNIN_NEW_USERS': 'open', 'COMPOSE_FILE': '/nonexistent'})
        assert up.returncode == 0, up
        assert up.stdout == f'https://{HOST}:{k.port}\n', up.stdout  # the address and nothing else
        assert os.stat(k.state).st_mode & 0o777 == 0o700
        assert text(os.path.join(k.state, 'setup-code')) == 'twb_fake-code_1\n' and 'twb_' not in up.stderr
        added = [c for c in k.recorded('tailscale-calls') if 'status' not in c]
        assert len(added) == 1 and re.fullmatch(rf'serve --bg --https={k.port} http://127\.0\.0\.1:\d+', added[0]), added
        assert set(k.serve()['TCP']) == {'443', str(k.port)} and not k.has('keepalive')
        assert k.run('status').returncode == 0 and f'https://{HOST}:{k.port}' in k.run('status').stdout
        # a second one is refused and changes nothing
        calls = len(k.recorded('tailscale-calls'))
        again = k.up()
        assert again.returncode == 2 and k.has('up') and k.has('data'), again
        assert not [c for c in k.recorded('tailscale-calls')[calls:] if 'status' not in c]

        # down: the address and the containers go, the data and the secrets stay
        secrets = {n: text(os.path.join(k.state, 'secrets', n)) for n in os.listdir(os.path.join(k.state, 'secrets'))}
        down = k.run('down')
        assert down.returncode == 0 and not k.has('up') and k.has('data'), down
        assert k.serve() == others
        assert not [c for c in k.recorded() if ' down ' in c and ' -v' in c] and not [c for c in k.recorded() if c.startswith('image rm')]
        assert {n: text(os.path.join(k.state, 'secrets', n)) for n in secrets} == secrets

        # up again: same address, same secrets, no question
        up2 = k.up('--port', str(k.port + 1), says='')
        assert up2.returncode == 2 and str(k.port) in up2.stderr, up2  # the address is part of what devices have stored
        up2 = k.run('up')
        assert up2.returncode == 0 and up2.stdout == up.stdout, up2
        assert {n: text(os.path.join(k.state, 'secrets', n)) for n in secrets} == secrets
        assert text(os.path.join(k.state, 'setup-code')) == 'twb_fake-code_1\n'  # still the way in if nobody used it

        purge = k.run('down', '--purge')
        assert purge.returncode == 0 and not k.has('up') and not k.has('data') and not os.path.exists(k.state), purge
        removed = [c for c in k.recorded() if c.startswith('image rm ')]
        assert len(removed) == 1 and set(removed[0].split()[2:]) == IMAGES, removed
        assert k.serve() == others
        for what in (up, up2, down, purge):
            assert PASSPHRASE not in what.stdout + what.stderr
        for line in (*k.recorded(), *k.recorded('env'), *k.recorded('tailscale-calls')):
            assert PASSPHRASE not in line, line


def test_a_port_that_can_be_opened_to_the_internet_is_refused():
    """Funnel is switched on per port, not per path: another project could open the trial's port later without a word."""
    for port in ('443', '8443', '10000'):
        with kit() as k:
            write(os.path.join(k.tmp, 'ss'), '#!/bin/sh\n', 0o755)  # whatever listens on that port of this machine
            r = k.up('--port', port)
            assert r.returncode == 2 and 'internet' in r.stderr and k.untouched() and not os.path.exists(k.state), (port, r)


def test_a_typed_passphrase_is_kept_as_it_was_typed():
    """The page sends the spaces around it too; the shell must not cut them."""
    with kit() as k:
        ours, theirs = pty.openpty()
        os.write(ours, f' {PASSPHRASE} \n'.encode() * 2)
        up = subprocess.run(['bash', os.path.join(k.trial, 'trial.sh'), 'up', '--port', str(k.port)], stdin=theirs, env=k.env(),
                            capture_output=True, text=True, timeout=60)
        os.close(ours), os.close(theirs)
        assert up.returncode == 0, up
        _, n, r, p, salt, key = text(os.path.join(k.state, 'secrets', 'trial_passphrase')).strip().split('$')
        pad = lambda s: base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))
        assert pad(key) == hashlib.scrypt(f' {PASSPHRASE} '.encode(), salt=pad(salt), n=int(n), r=int(r), p=int(p), maxmem=2 ** 27, dklen=32)


def test_eight_characters_with_both_cases_and_a_symbol_are_enough():
    for says in ('Abcdefg-', 'çığlıkŞ*', 'AAAAaaa^', '%Kısa(Söz'):
        with kit() as k:
            assert k.up(says=says + '\n').returncode == 0, says


def test_a_running_trial_does_not_change_with_the_checkout():
    """`main` moves on while the trial runs; a restart of a container must not pick up files the images do not know."""
    with kit() as k:
        assert k.up().returncode == 0
        for name in ('idp.mjs', 'Caddyfile'):
            copy = os.path.join(k.state, 'files', name)
            assert text(copy) == text(os.path.join(k.trial, name)) and os.stat(copy).st_mode & 0o777 == 0o644, name
            write(os.path.join(k.trial, name), 'the next version\n')
            assert text(copy) != 'the next version\n', name
        assert k.run('down').returncode == 0 and k.run('up').returncode == 0
        assert text(os.path.join(k.state, 'files', 'idp.mjs')) == 'the next version\n'


def test_a_full_disk_costs_neither_the_settings_nor_the_data():
    with kit() as k:
        assert k.up().returncode == 0 and k.run('down').returncode == 0
        settings, script = os.path.join(k.state, 'settings'), os.path.join(k.trial, 'trial.sh')
        before, source = text(settings), text(script)
        limited = os.path.join(k.trial, 'limited.sh')  # no file may grow: what a write meets on a full disk
        at = '  loopback=$(free_port) ||'
        assert source.count(at) == 1
        write(limited, source.replace(at, "  trap '' XFSZ; ulimit -f 0\n" + at))
        failed = k.run('up', script=limited)
        assert failed.returncode != 0 and k.has('data'), failed
        assert text(settings) == before
        os.remove(settings)  # lost all the same: the message must not send the owner straight to the end of their data
        r = k.up()
        assert r.returncode == 2 and k.has('data') and f'{settings}' in r.stderr and 'port=' in r.stderr and 'for good' in r.stderr, r


def test_a_docker_that_does_not_start_with_the_machine_is_said():
    for answer, said in (('disabled', True), ('enabled', False)):
        with kit() as k:
            write(os.path.join(k.tmp, 'systemctl'), f'#!/bin/sh\necho {answer}\n', 0o755)
            up = k.up()
            assert up.returncode == 0 and ('systemctl enable docker.service' in up.stderr) is said, (answer, up.stderr)


def test_the_state_holds_only_a_hash_of_the_passphrase():
    with kit() as k:
        assert k.up().returncode == 0
        for folder, _, names in os.walk(k.state):
            for name in names:
                assert PASSPHRASE.encode() not in open(os.path.join(folder, name), 'rb').read(), name
        stored = text(os.path.join(k.state, 'secrets', 'trial_passphrase')).strip()
        scheme, n, r, p, salt, key = stored.split('$')
        assert scheme == 'scrypt' and int(n) >= 2 ** 15, stored
        pad = lambda s: base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))
        assert len(pad(salt)) == 16 and pad(key) == hashlib.scrypt(
            PASSPHRASE.encode(), salt=pad(salt), n=int(n), r=int(r), p=int(p), maxmem=2 ** 27, dklen=32)


def test_up_is_refused_before_anything_changes():
    def listener(k):
        k.socket = socket.create_server(('127.0.0.1', k.port))

    def foreground(k):
        k.serve({'Foreground': {'session1': entry(k.port)}})

    cases = {  # what is there already → what the message names
        'port of another project': (lambda k: k.serve(entry(k.port)), 'port'),
        'raw TCP entry': (lambda k: k.serve({'TCP': {str(k.port): {'TCPForward': '127.0.0.1:22'}}}), 'port'),
        'foreground entry': (foreground, 'port'),
        'funnel left on that port': (lambda k: k.serve({'AllowFunnel': {f'{HOST}:{k.port}': True}}), 'port'),
        'a local listener': (listener, 'port'),
        'tailscale stopped': (lambda k: k.mark('tailscale-state', 'Stopped'), 'Tailscale'),
        'data without its secrets': (lambda k: (k.mark('data'), k.mark('owner', k.state)), '--purge'),
        'the trial of another checkout': (lambda k: (k.mark('up'), k.mark('owner', '/somewhere/else')), '/somewhere/else'),
    }
    for name, (prepare, names) in cases.items():
        with kit() as k:
            prepare(k)
            before = k.serve()
            r = k.up()
            getattr(k, 'socket', contextlib.nullcontext()).__exit__(None, None, None)
            assert r.returncode == 2 and names in r.stderr and r.stdout == '', (name, r)
            assert k.untouched() and k.serve() == before and not os.path.exists(k.state), (name, k.recorded())
    # seven characters, no capital letter, no small letter, no symbol (a space is none), too long
    for says in ('', '\n', 'Abcde-1\n', 'abcdefg-\n', 'ABCDEFG-\n', 'Abcdefg1\n', 'Abc defg 1\n', 'Aa-' + 'x' * 254 + '\n', ' ' * 20 + '\n'):
        with kit() as k:
            r = k.up(says=says)
            assert r.returncode == 2 and 'passphrase' in r.stderr and k.untouched() and not os.path.exists(k.state), (says, r)
    for bad in ('0', '65536', 'x', '443 --yes'):
        with kit() as k:
            assert k.up('--port', bad).returncode == 2 and k.untouched(), bad


def test_up_is_refused_in_a_linked_worktree():
    """A worktree is thrown away after its branch is merged, and with it the only key to the stored credential."""
    with kit() as k:
        k.git('add', '-A')
        k.git('commit', '-qm', 'x')
        other = os.path.join(k.tmp, 'linked')
        k.git('worktree', 'add', '-q', other)
        r = k.up(script=os.path.join(other, 'infra', 'compose', 'trial', 'trial.sh'))
        assert r.returncode == 2 and 'worktree' in r.stderr and k.untouched(), r


def test_a_failed_up_takes_back_what_it_did_and_never_the_data():
    for failure, says in (('fail-build', 'no space left'), ('fail-serve', 'Access denied')):
        with kit() as k:  # the first one: nothing stays
            k.mark(failure)
            r = k.up()
            assert r.returncode == 1 and says in r.stderr and r.stdout == '', r
            assert not k.has('up') and not k.has('data') and not k.has('keepalive') and not os.path.exists(k.state), failure
            assert k.serve().get('TCP', {}) == {}
        with kit() as k:  # a later one: the mailbox and its keys stay
            assert k.up().returncode == 0 and k.run('down').returncode == 0
            k.mark(failure)
            r = k.up()
            assert r.returncode == 1 and says in r.stderr, r
            assert not k.has('up') and k.has('data') and not k.has('keepalive'), failure
            assert os.path.exists(os.path.join(k.state, 'secrets', 'kek')) and k.serve().get('TCP', {}) == {}
            os.remove(os.path.join(k.fake, failure))
            assert k.run('up').returncode == 0


def test_down_leaves_what_is_not_its_own():
    with kit() as k:  # somebody else took the port meanwhile
        assert k.up().returncode == 0
        k.serve(entry(k.port, 'http://127.0.0.1:1'))
        r = k.run('down')
        assert r.returncode == 0 and 'left' in r.stderr and k.serve() == entry(k.port, 'http://127.0.0.1:1'), r
    with kit() as k:  # the trial of another checkout
        k.mark('up')
        k.mark('data')
        k.mark('owner', '/somewhere/else')
        for args in (('down',), ('down', '--purge')):
            r = k.run(*args)
            assert r.returncode == 2 and '/somewhere/else' in r.stderr and k.untouched(), r
    with kit() as k:  # Tailscale does not answer: the address may still be open, and that is said
        assert k.up().returncode == 0
        os.rename(os.path.join(k.tmp, 'tailscale'), os.path.join(k.tmp, 'away'))
        write(os.path.join(k.tmp, 'tailscale'), '#!/bin/sh\nexit 1\n', 0o755)
        r = k.run('down', '--purge')
        assert r.returncode == 1 and str(k.port) in r.stderr and os.path.exists(k.state), r
        os.rename(os.path.join(k.tmp, 'away'), os.path.join(k.tmp, 'tailscale'))
        assert k.run('down', '--purge').returncode == 0 and k.serve().get('TCP') == {} and not os.path.exists(k.state)
    with kit() as k:
        assert k.run('down', '--all').returncode == 2 and k.run('reset').returncode == 2 and k.untouched()


# --- the composed stack ------------------------------------------------------------------------------------------------

def compose_model(state, *files):
    env = {k: v for k, v in os.environ.items() if not k.startswith(('TOWHOM_', 'COMPOSE_'))}
    env.update({'TOWHOM_TRIAL_STATE': state, 'TOWHOM_SECRETS_DIR': state, 'TOWHOM_TRIAL_LOOPBACK_PORT': '18080',
                'TOWHOM_TRIAL_ORIGIN': f'https://{HOST}:9443', 'TOWHOM_DOMAIN': HOST,
                'TOWHOM_BACKEND_IMAGE': 'towhom-backend:trial', 'TOWHOM_PROXY_IMAGE': 'towhom-proxy:trial',
                'TOWHOM_DECISION_MODEL_IMAGE': 'towhom-decision-model:trial'})
    return json.loads(subprocess.run(
        ['docker', 'compose', '--env-file', '/dev/null', *[a for f in files for a in ('-f', os.path.join(COMPOSE, f))],
         'config', '--format', 'json'], env=env, check=True, capture_output=True, text=True, timeout=60).stdout)


def test_the_composed_stack_is_closed():
    with tempfile.TemporaryDirectory() as state:
        base, trial = compose_model(state, 'compose.yaml'), compose_model(state, 'compose.yaml', 'trial/compose.trial.yaml')
    services = trial['services']
    assert set(services) == set(base['services']) | {'idp'}
    ports = [(n, p['host_ip'], p['published'], p['target']) for n, s in services.items() for p in s.get('ports', [])]
    assert ports == [('proxy', '127.0.0.1', '18080', 8080)], ports  # one way in, and Tailscale Serve is in front of it
    for name, s in services.items():
        assert s['image'] in IMAGES or re.search(r'@sha256:[0-9a-f]{64}$', s['image']), (name, s['image'])
        assert s['restart'] == ('no' if name in ('migrate', 'decision-model') else 'unless-stopped'), name
        assert s['labels'] == {'t3.project': 'towhom', 'towhom.trial.state': state}, name
        assert s['read_only'] and s['cap_drop'] == ['ALL'] and 'no-new-privileges:true' in s['security_opt'], name
    for part in (*trial['networks'].values(), *trial['volumes'].values()):
        assert part['labels']['towhom.trial.state'] == state, part
    assert set(trial['volumes']) == {'db_data', 'proxy_data'}

    api, idp = services['api']['environment'], services['idp']
    assert api['TOWHOM_SIGNIN_NEW_USERS'] == 'closed'
    assert api['TOWHOM_OIDC_AUTHORIZATION_ENDPOINT'] == f'https://{HOST}:9443/trial-signin'
    assert api['TOWHOM_OIDC_REDIRECT_URI'] == idp['environment']['IDP_REDIRECT_URI'] == f'https://{HOST}:9443/v1/auth/callback'
    assert api['TOWHOM_OIDC_ISSUER'] == idp['environment']['IDP_ISSUER']
    for name in ('api', 'worker'):
        assert services[name]['environment']['TOWHOM_EGRESS_PRIVATE_ALLOW'] == '', name
    # the passphrase service reaches nothing but the two that ask it, and holds no other secret
    assert list(idp['networks']) == ['signin'] and trial['networks']['signin']['internal'] is True
    assert [n for n, s in services.items() if 'signin' in (s.get('networks') or {})] == ['api', 'idp', 'proxy']
    assert [s['source'] for s in idp['secrets']] == ['trial_passphrase']
    assert not [n for n, s in services.items() if n != 'idp' and 'trial_passphrase' in str(s.get('secrets'))]
    assert 'environment' in idp and 'passphrase' not in json.dumps({k: v for k, v in idp['environment'].items() if k != 'IDP_PASSPHRASE_FILE'})


def test_the_proxy_shows_only_the_passphrase_page_and_sets_no_hsts():
    rules = '\n'.join(line.split('#')[0] for line in text(os.path.join(TRIAL, 'Caddyfile')).splitlines())
    assert 'Strict-Transport-Security' not in rules  # the host name is shared with other projects, some on plain http
    assert re.search(r'handle /trial-signin \{\s*rewrite \* /authorize\s', rules), rules
    assert rules.count('idp.towhom.test') == 1 and 'insecure' not in rules


def test_the_trial_shares_no_name_with_the_live_kit_and_no_gate_starts_it():
    trial, live = text(os.path.join(TRIAL, 'trial.sh')), text(os.path.join(COMPOSE, 'live', 'live.sh'))
    assert re.search(r'^PROJECT=towhom-trial$', trial, re.M) and 'PROJECT=towhom-live' in live
    assert not re.search(r'(tailscale funnel|serve reset|:live|towhom-live|\.env\.live)', re.sub(r'(?m)^\s*#.*$', '', trial))
    automated = [os.path.join(ROOT, 'infra', 'scripts', n) for n in ('verify.sh', 'smoke.sh')] + [os.path.join(ROOT, 'package.json')]
    for folder in (os.path.join(ROOT, 'infra', 'smoke'), os.path.join(ROOT, '.github', 'workflows')):
        automated += [os.path.join(folder, n) for n in os.listdir(folder)]
    for path in automated:
        assert 'compose/trial' not in text(path), path
    ignored = subprocess.run(['git', '-C', ROOT, 'check-ignore', 'infra/compose/trial/.state/secrets/kek'], capture_output=True)
    assert ignored.returncode == 0 and 'infra/compose/trial/.state' in text(os.path.join(ROOT, '.dockerignore')).splitlines()


# --- the passphrase service --------------------------------------------------------------------------------------------

REDIRECT = f'https://{HOST}:9443/v1/auth/callback'
VERIFIER = 'verifier-0123456789-0123456789-0123456789-012'
CHALLENGE = base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).rstrip(b'=').decode()
QUERY = {'response_type': 'code', 'client_id': 'towhom-trial', 'redirect_uri': REDIRECT, 'state': 'state-1', 'nonce': 'nonce-1',
         'code_challenge': CHALLENGE, 'code_challenge_method': 'S256', 'scope': 'openid'}
# SIGUSR2 = a quarter of an hour passes; the service itself has no switch for its clock or its limit
CLOCK = 'let o = 0; const now = performance.now.bind(performance); performance.now = () => now() + o; process.on("SIGUSR2", () => { o += 900_000; });'


def hashed(passphrase):
    salt = os.urandom(16)
    key = hashlib.scrypt(passphrase.encode(), salt=salt, n=2 ** 15, r=8, p=1, maxmem=2 ** 26, dklen=32)
    b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b'=').decode()
    return f'scrypt$32768$8$1${b64(salt)}${b64(key)}\n'


class Idp:
    def __init__(self, tmp, secret):
        self.port, self.secret = free_port(), os.path.join(tmp, 'secret')
        certs = os.path.join(tmp, 'pki')
        if not os.path.exists(certs):
            subprocess.run(['bash', '-c', '. "$1" && test_certificates "$2" "trial test CA" idp DNS:localhost', '-',
                            os.path.join(COMPOSE, 'e2e', 'mail-server.sh'), certs], check=True, capture_output=True)
        if secret is not None:
            write(self.secret, secret)
        write(os.path.join(tmp, 'clock.mjs'), CLOCK)
        self.tls = ssl.create_default_context(cafile=os.path.join(certs, 'ca.pem'))
        self.log = open(os.path.join(tmp, 'log'), 'w+')
        self.process = subprocess.Popen(
            ['node', '--import', os.path.join(tmp, 'clock.mjs'), os.path.join(TRIAL, 'idp.mjs')], stdout=self.log, stderr=self.log,
            env={'PATH': os.environ['PATH'], 'IDP_ISSUER': 'https://idp.towhom.test:8443', 'IDP_CLIENT_ID': 'towhom-trial',
                 'IDP_REDIRECT_URI': REDIRECT, 'IDP_PORT': str(self.port), 'IDP_PASSPHRASE_FILE': self.secret,
                 'IDP_CERT_FILE': os.path.join(certs, 'idp.pem'), 'IDP_KEY_FILE': os.path.join(certs, 'idp.key')})

    def ready(self):
        end = time.monotonic() + 20
        while time.monotonic() < end:
            assert self.process.poll() is None, self.output()
            with contextlib.suppress(OSError):
                if self.request('GET', '/health')[0] == 200:
                    return self
            time.sleep(0.05)
        raise AssertionError('the service did not start')

    def output(self):
        self.log.flush()
        return text(self.log.name)

    def request(self, method, path, form=None, headers=None):
        c = http.client.HTTPSConnection('localhost', self.port, context=self.tls, timeout=20)
        try:
            body = urllib.parse.urlencode(form) if form is not None else None
            c.request(method, path, body, {**({'Content-Type': 'application/x-www-form-urlencoded'} if form is not None else {}),
                                           **(headers or {})})
            r = c.getresponse()
            return r.status, {k.lower(): v for k, v in r.getheaders()}, r.read().decode()
        finally:
            c.close()

    def try_passphrase(self, passphrase, headers=None, **over):
        return self.request('POST', '/authorize?' + urllib.parse.urlencode({**QUERY, **over}), {'passphrase': passphrase},
                            {'Sec-Fetch-Site': 'same-origin', **(headers or {})})


@contextlib.contextmanager
def idp(secret):
    with tempfile.TemporaryDirectory() as tmp:
        service = Idp(tmp, secret)
        try:
            yield service
        finally:
            service.process.kill()
            service.process.wait()
            service.log.close()


def code_of(answer):
    status, headers, _ = answer
    assert status == 303, answer
    back = urllib.parse.urlsplit(headers['location'])
    assert f'{back.scheme}://{back.netloc}{back.path}' == REDIRECT
    return dict(urllib.parse.parse_qsl(back.query))


def test_without_a_usable_secret_the_service_does_not_start():
    good = hashed(PASSPHRASE).strip()
    for name, secret in {'missing': None, 'empty': '', 'blank': ' \n', 'the passphrase itself': PASSPHRASE + '\n',
                         'cut off': good[:-20], 'no key': good.rsplit('$', 1)[0] + '$', 'weak cost': good.replace('$32768$', '$2$')}.items():
        with idp(secret) as s:
            assert s.process.wait(timeout=20) != 0, name
            assert PASSPHRASE not in s.output(), name


def test_only_the_passphrase_gives_a_code():
    with idp(hashed(PASSPHRASE)) as s:
        s.ready()
        page = '/authorize?' + urllib.parse.urlencode(QUERY)
        status, headers, html = s.request('GET', page, headers={'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8'})
        assert status == 200 and 'location' not in headers and 'type="password"' in html and '<html lang="tr">' in html, html
        assert headers['cache-control'] == 'no-store' and headers['referrer-policy'] == 'no-referrer'
        policy = headers['content-security-policy']
        assert "default-src 'none'" in policy and "frame-ancestors 'none'" in policy, policy
        assert "form-action 'self' towhom:" in policy, policy  # the desktop app is the last stop of the same form
        assert '<html lang="en">' in s.request('GET', page, headers={'Accept-Language': 'de, en;q=0.5'})[2]
        for wrong in ('', PASSPHRASE[:-1], PASSPHRASE + ' ', PASSPHRASE.upper()):
            status, headers, html = s.try_passphrase(wrong)
            assert status == 401 and 'location' not in headers and 'role="alert"' in html, (wrong, status)
            assert wrong == '' or wrong not in html
        # the same letters, decomposed by another keyboard
        back = code_of(s.try_passphrase(unicodedata.normalize('NFD', PASSPHRASE)))
        assert back['state'] == 'state-1' and back['iss'] == 'https://idp.towhom.test:8443'
        form = {'grant_type': 'authorization_code', 'code': back['code'], 'client_id': 'towhom-trial', 'redirect_uri': REDIRECT}
        status, _, body = s.request('POST', '/token', {**form, 'code_verifier': VERIFIER})
        assert status == 200, body
        claims = json.loads(base64.urlsafe_b64decode(json.loads(body)['id_token'].split('.')[1] + '=='))
        assert claims['nonce'] == 'nonce-1' and claims['aud'] == 'towhom-trial' and abs(claims['auth_time'] - time.time()) < 30
        assert s.request('POST', '/token', {**form, 'code_verifier': VERIFIER})[0] == 400, 'a code works once'
        stolen = code_of(s.try_passphrase(PASSPHRASE))['code']
        assert s.request('POST', '/token', {**form, 'code': stolen, 'code_verifier': 'x' * 43})[0] == 400
        # never redirected anywhere else, even with the passphrase
        for over in ({'redirect_uri': 'https://evil.example/cb'}, {'client_id': 'other'}):
            status, headers, _ = s.try_passphrase(PASSPHRASE, **over)
            assert status == 400 and 'location' not in headers, over
        # a request without PKCE, and one that must not ask, end without a code
        assert 'code' not in code_of(s.try_passphrase(PASSPHRASE, code_challenge_method='plain'))
        assert code_of(s.request('GET', page + '&prompt=none'))['error'] == 'login_required'
        assert PASSPHRASE not in s.output() and VERIFIER not in s.output()


def test_five_attempts_then_a_wait():
    with idp(hashed(PASSPHRASE)) as s:
        s.ready()
        for _ in range(4):
            assert s.try_passphrase('wrong wrong wrong')[0] == 401
        for _ in range(3):  # the owner's other devices: a right one is no attempt against the lock
            code_of(s.try_passphrase(PASSPHRASE))
        # another site cannot use up the attempts through the owner's browser
        for site in ('cross-site', 'same-site'):
            assert s.try_passphrase('wrong', headers={'Sec-Fetch-Site': site})[0] == 403
        assert s.try_passphrase('wrong wrong wrong')[0] == 401
        status, headers, html = s.try_passphrase(PASSPHRASE)  # the sixth, although right
        assert status == 429 and 'location' not in headers and 0 < int(headers['retry-after']) <= 900 and 'role="alert"' in html
        s.process.send_signal(signal.SIGUSR2)
        time.sleep(0.2)
        code_of(s.try_passphrase(PASSPHRASE))
    with idp(hashed(PASSPHRASE)) as s:  # all at once: counted before the slow hash, not after it
        s.ready()
        with concurrent.futures.ThreadPoolExecutor(12) as pool:
            answers = sorted(a[0] for a in pool.map(s.try_passphrase, ['wrong wrong wrong'] * 12))
        assert answers == [401] * 5 + [429] * 7, answers


if __name__ == '__main__':
    for name, test in list(globals().items()):
        if name.startswith('test_') and (len(sys.argv) < 2 or sys.argv[1] in name):
            test()
            print('ok', name, flush=True)
    print('test_trial: PASS')
