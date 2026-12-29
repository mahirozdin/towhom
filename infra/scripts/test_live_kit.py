#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Offline proof of the live test kit (P23.01, P23.05, infra/compose/live/): `python3 test_live_kit.py` (exit 0 = passed).

Expected values: docs/development/live-mvp/p23-live-acceptance.md, "First red tests" of P23.01a, b and c and P23.02. Everything here is
synthetic. live.sh runs in a throwaway repository with a recording fake `docker` and a lock of its own, so neither the real
`.env.live` nor a live stack of this machine is ever looked at; the Gmail script talks to an in-memory mailbox.
"""
import contextlib
import email.header
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import imaplib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
LIVE = os.path.join(ROOT, 'infra', 'compose', 'live')
CLIENT = os.path.join(ROOT, 'apps', 'client')
NAMES = ['TOWHOM_LIVE_GMAIL_ADDRESS', 'TOWHOM_LIVE_GMAIL_APP_PASSWORD', 'TOWHOM_LIVE_PEER_ADDRESS']
OWNER, PEER, CANARY = 'live.owner@towhom.test', 'live.peer@towhom.test', 'canary-9f3b71'
GOOD = {NAMES[0]: OWNER, NAMES[1]: CANARY, NAMES[2]: PEER}
IMAGES = {'towhom-backend:live', 'towhom-proxy:live', 'towhom-decision-model:live'}


def text(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


# --- a: the settings file, the stack and its guards -------------------------------------------------------------------

FAKE_DOCKER = r"""#!/usr/bin/env bash
# records every call and its environment; a project exists while $FAKE/stack does (`up` makes it, `down` removes it), and
# the local one (towhom-live-local) while $FAKE/stack-local does
echo "$*" >>"$FAKE/calls"
env >>"$FAKE/env"
case " $* " in *towhom-live-local*|*/.state-local*) l=-local ;; *) l= ;; esac
owner=$(cat "$FAKE/owner$l" 2>/dev/null)
case " $* " in
  *" build "*) while [ -e "$FAKE/hold" ]; do sleep 0.05; done; [ ! -e "$FAKE/fail-build" ] || { echo "no space left" >&2; exit 1; } ;;
  *" down "*) rm -f "$FAKE/stack$l" ;;
  " run "*) touch "$FAKE/keepalive$l" ;;
  " rm -f "*)
    [ ! -e "$FAKE/rm-gone" ] || { rm -f "$FAKE/${3%1}"; echo "removal of container $3 is already in progress" >&2; exit 1; }
    [ ! -e "$FAKE/rm-fails" ] || { echo "cannot remove container $3" >&2; exit 1; }
    rm -f "$FAKE/${3%1}" ;;
  *" ps -q --status running api "*) [ ! -e "$FAKE/stack$l" ] || echo api1 ;;
  *" logs --no-color migrate "*) echo "migrate-1 | TOWHOM_BOOTSTRAP_CODE=twb_fake-code_1" ;;
  *" up "*) touch "$FAKE/stack$l"; echo "$TOWHOM_LIVE_STATE" >"$FAKE/owner$l" ;;
  *"towhom.live.keepalive="*)
    [ ! -e "$FAKE/keepalives-fail" ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
    [ ! -e "$FAKE/keepalive$l" ] || echo "keepalive${l}1" ;;
  *" --format {{.Label "*) [ ! -e "$FAKE/stack$l" ] || echo "$owner" ;;
  *" --filter label=com.docker.compose.project=towhom-live"*) [ ! -e "$FAKE/stack$l" ] || echo part1 ;;
esac
exit 0
"""


class Kit:
    """live.sh and what it needs in a repository of its own, with a fake docker first on PATH."""

    def __init__(self, tmp):
        self.tmp, self.root, self.fake = tmp, os.path.join(tmp, 'repo'), os.path.join(tmp, 'fake')
        self.live = os.path.join(self.root, 'infra', 'compose', 'live')
        self.state = os.path.join(self.live, '.state')
        os.makedirs(self.live)
        os.makedirs(self.fake)
        for name in ('compose.yaml', 'init-secrets.sh', 'check-config.py', 'config.schema.json'):
            shutil.copy(os.path.join(ROOT, 'infra', 'compose', name), os.path.join(self.root, 'infra', 'compose'))
        for name in ('live.sh', 'live_env.py', 'compose.live.yaml', 'compose.local.yaml', 'gmail_audit.py'):
            shutil.copy(os.path.join(LIVE, name), self.live)
        e2e = os.path.join(self.root, 'infra', 'compose', 'e2e')
        os.makedirs(e2e)
        for name in ('compose.e2e.yaml', 'mail-server.sh'):
            shutil.copy(os.path.join(ROOT, 'infra', 'compose', 'e2e', name), e2e)
        with open(os.path.join(e2e, 'provision.py'), 'w') as f:  # no mail server answers here
            f.write('import os, sys\nopen(os.environ["FAKE"] + "/provisioned", "a").write(sys.argv[1] + "\\n")\n')
        shutil.copy(os.path.join(ROOT, '.gitignore'), self.root)
        script = os.path.join(self.live, 'live.sh')
        source = text(script)
        assert source.count('LOCK=/tmp/$PROJECT.lock\n') == 1, 'live.sh must lock the fixed machine-wide path'
        with open(script, 'w', encoding='utf-8') as f:  # a real run may hold that one
            f.write(source.replace('LOCK=/tmp/$PROJECT.lock\n', f'LOCK={tmp}/$PROJECT.lock\n'))
        subprocess.run(['git', 'init', '-q', self.root], check=True, env=self.env())
        with open(os.path.join(tmp, 'docker'), 'w') as f:
            f.write(FAKE_DOCKER)
        os.chmod(os.path.join(tmp, 'docker'), 0o755)

    def env(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith(('TOWHOM_', 'COMPOSE_', 'GIT_'))}
        return {**env, 'PATH': self.tmp + os.pathsep + env.get('PATH', ''), 'FAKE': self.fake}

    def settings(self, content=None, mode=0o600):
        path = os.path.join(self.root, '.env.live')
        with open(path, 'w', encoding='utf-8') as f:
            f.write('\n'.join(f'{k}={v}' for k, v in GOOD.items()) + '\n' if content is None else content)
        os.chmod(path, mode)
        return path

    def run(self, *args, extra=None):
        return subprocess.run(['bash', os.path.join(self.live, 'live.sh'), *args], env={**self.env(), **(extra or {})},
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60)

    def recorded(self, name='calls'):
        path = os.path.join(self.fake, name)
        return text(path).splitlines() if os.path.exists(path) else []

    def mark(self, name, content=''):
        with open(os.path.join(self.fake, name), 'w') as f:
            f.write(content)

    def downs(self):
        return [c for c in self.recorded() if ' down ' in f' {c} ']


@contextlib.contextmanager
def kit():
    with tempfile.TemporaryDirectory() as tmp:
        yield Kit(tmp)


def lines(**over):
    return '\n'.join(f'{k}={v}' for k, v in {**GOOD, **over}.items()) + '\n'


def test_up_without_a_usable_settings_file_never_reaches_docker():
    def symlink(k):
        path = k.settings()
        os.rename(path, os.path.join(k.root, '.env.other'))
        os.symlink('.env.other', path)

    def tracked(k):
        k.settings()
        subprocess.run(['git', '-C', k.root, 'add', '-f', '.env.live'], check=True, env=k.env())

    def not_ignored(k):
        k.settings()
        os.remove(os.path.join(k.root, '.gitignore'))

    bad = {
        'missing': lambda k: None, 'group and others': lambda k: k.settings(mode=0o644), 'symlink': symlink,
        'tracked': tracked, 'not ignored': not_ignored,
        'empty value': lambda k: k.settings(lines(**{NAMES[2]: ''})),
        'missing name': lambda k: k.settings(f'{NAMES[0]}={OWNER}\n{NAMES[1]}={CANARY}\n'),
        'unknown name': lambda k: k.settings(lines() + f'TOWHOM_LIVE_OTHER={CANARY}\n'),
        'doubled name': lambda k: k.settings(lines() + f'{NAMES[1]}={CANARY}\n'),
        'a password alone on its line': lambda k: k.settings(lines() + f'{CANARY}\n'),
        'quotes': lambda k: k.settings(lines(**{NAMES[1]: f'"{CANARY}"'})),
        'equal addresses': lambda k: k.settings(lines(**{NAMES[2]: OWNER.upper()})),
        'one Gmail mailbox twice': lambda k: k.settings(lines(**{NAMES[0]: 'a.b@gmail.com', NAMES[2]: 'ab+x@googlemail.com'})),
    }
    for name, prepare in bad.items():
        with kit() as k:
            prepare(k)
            r = k.run('up')
            assert r.returncode == 2, (name, r)
            assert '.env.live' in r.stderr, (name, r.stderr)
            assert CANARY not in r.stdout + r.stderr and OWNER not in r.stdout + r.stderr, (name, r)
            assert k.recorded() == [], (name, k.recorded())
            assert not os.path.exists(k.state), name


def test_the_settings_file_is_never_evaluated():
    with kit() as k:
        witness = os.path.join(k.tmp, 'witness')
        path = k.settings(lines(**{NAMES[1]: f'$(touch {witness})`touch {witness}`'}))
        reader = [sys.executable, os.path.join(k.live, 'live_env.py'), '--file', path]
        show = [sys.executable, '-c', f'import os; print(os.environ["{NAMES[1]}"])']
        r = subprocess.run([*reader, 'exec', '--', *show], env=k.env(), capture_output=True, text=True, timeout=30)
        assert r.returncode == 0 and r.stdout == f'$(touch {witness})`touch {witness}`\n', r
        assert k.run('up').returncode == 0
        assert not os.path.exists(witness)


def test_a_whole_run_shows_no_credential_and_leaves_nothing():
    with kit() as k:
        k.settings()
        up = k.run('up', extra={**GOOD, 'TOWHOM_OIDC_ISSUER': f'https://{CANARY}.example', 'COMPOSE_FILE': '/nonexistent'})
        assert up.returncode == 0, up
        assert re.fullmatch(r'https://localhost:\d+\n', up.stdout), up.stdout  # the address and nothing else
        assert text(os.path.join(k.state, 'setup-code')) == 'twb_fake-code_1\n' and 'twb_' not in up.stdout + up.stderr
        assert os.stat(k.state).st_mode & 0o777 == 0o700
        calls = k.recorded()
        assert calls.index(next(c for c in calls if c.startswith('run '))) < calls.index(next(c for c in calls if c.endswith(' build')))
        assert 'sleep 43200' in next(c for c in calls if c.startswith('run ')), calls
        # a second one is refused and takes nothing down
        again = k.run('up')
        assert again.returncode == 2 and k.downs() == [], (again, k.downs())
        before = len(k.recorded())
        down = k.run('down')
        assert down.returncode == 0, down
        calls = k.recorded()[before:]
        assert k.downs() == [c for c in calls if ' down ' in f' {c} '] and len(k.downs()) == 1, calls
        assert re.search(r'-p towhom-live .*down -v --remove-orphans$', k.downs()[0]), k.downs()
        removed = [c for c in calls if c.startswith('image rm ')]
        assert len(removed) == 1 and set(removed[0].split()[2:]) == IMAGES, removed
        changing = [c for c in calls if c.startswith(('image rm', 'rm ')) or ' down ' in c]
        assert changing[-1] == 'rm -f keepalive1', changing  # last: the teardown needs dockerd
        assert not os.path.exists(k.state)
        for what in (up.stdout, up.stderr, down.stdout, down.stderr, *k.recorded(), *k.recorded('env')):
            assert CANARY not in what and OWNER not in what and PEER not in what, what


def test_up_and_down_leave_what_is_not_theirs():
    with kit() as k:  # a volume is there, whoever made it
        k.settings()
        k.mark('stack')
        k.mark('owner', '/somewhere/else/infra/compose/live/.state')
        r = k.run('up')
        assert r.returncode == 2 and k.downs() == [], (r, k.downs())
        r = k.run('down')
        assert r.returncode == 2 and k.downs() == [] and '/somewhere/else' in r.stderr, (r, k.downs())
        k.mark('owner')  # a stack without the label
        r = k.run('down')
        assert r.returncode == 2 and k.downs() == [], (r, k.downs())
        assert not [c for c in k.recorded() if c.startswith(('image rm', 'rm '))]


def test_a_failed_or_interrupted_up_cleans_up():
    with kit() as k:
        k.settings()
        k.mark('fail-build')
        r = k.run('up')
        assert r.returncode == 1 and 'no space left' in r.stderr and r.stdout == '', r
        assert len(k.downs()) == 1 and not os.path.exists(k.state) and not os.path.exists(os.path.join(k.fake, 'keepalive'))
    with kit() as k:
        k.settings()
        k.mark('hold')
        p = subprocess.Popen(['bash', os.path.join(k.live, 'live.sh'), 'up'], env=k.env(), stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            end = time.monotonic() + 30
            while not any(c.endswith(' build') for c in k.recorded()):
                assert time.monotonic() < end and p.poll() is None, k.recorded()
                time.sleep(0.05)
            other = k.run('down')  # the lock: nobody takes a stack away that is being started
            assert other.returncode == 2 and k.downs() == [], other
            p.terminate()
            out, err = p.communicate(timeout=30)
        finally:
            os.remove(os.path.join(k.fake, 'hold'))
            p.kill()
        assert p.returncode == 143 and 'interrupted' in err and out == '', (p.returncode, out, err)
        assert len(k.downs()) == 1 and not os.path.exists(k.state) and not os.path.exists(os.path.join(k.fake, 'keepalive'))


def test_down_says_removed_only_when_the_keepalive_is_gone():
    said_removed = re.compile(r'^live: removed$', re.M)
    with kit() as k:  # it cannot be removed: named, exit 1, and the next `down` finishes the work
        k.settings()
        assert k.run('up').returncode == 0
        k.mark('rm-fails')
        r = k.run('down')
        assert r.returncode == 1 and 'left behind' in r.stderr and 'keepalive1' in r.stderr, r
        assert not said_removed.search(r.stderr), r
        assert os.path.exists(os.path.join(k.fake, 'keepalive'))
        os.remove(os.path.join(k.fake, 'rm-fails'))
        r = k.run('down')
        assert r.returncode == 0 and said_removed.search(r.stderr), r
        assert not os.path.exists(os.path.join(k.fake, 'keepalive'))
    with kit() as k:  # nobody can say whether it is still there
        k.settings()
        assert k.run('up').returncode == 0
        k.mark('keepalives-fail')
        r = k.run('down')
        assert r.returncode == 1 and 'keepalive' in r.stderr and not said_removed.search(r.stderr), r
    with kit() as k:  # it ended by itself (--rm) in that moment: an error of `docker rm`, but nothing is left
        k.settings()
        assert k.run('up').returncode == 0
        k.mark('rm-gone')
        r = k.run('down')
        assert r.returncode == 0 and said_removed.search(r.stderr), r
    with kit() as k:  # a failed `up` cleans up like `down`, and names what it could not remove
        k.settings()
        k.mark('fail-build')
        k.mark('rm-fails')
        r = k.run('up')
        assert r.returncode == 1 and 'no space left' in r.stderr and 'keepalive1' in r.stderr, r


def test_walk_needs_a_stack_and_a_snapshot():
    with kit() as k:
        k.settings()
        assert k.run('walk', 'web').returncode == 2
        assert k.run('up').returncode == 0
        r = k.run('walk', 'web')
        assert r.returncode == 2 and 'snapshot' in r.stderr, r
        assert k.run('walk', 'phone').returncode == 2


def compose_model(state, *files):
    """The merged model of infra/compose/`files`, with the settings live.sh gives."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(('TOWHOM_', 'COMPOSE_'))}
    env.update({'TOWHOM_LIVE_STATE': state, 'TOWHOM_SECRETS_DIR': state, 'TOWHOM_LIVE_EGRESS_SUBNET': '10.232.7.0/24',
                'TOWHOM_LIVE_IDP_PORT': '19443', 'TOWHOM_HTTPS_PORT': '18443', 'TOWHOM_HTTP_PORT': '18080',
                'TOWHOM_E2E_DIR': state + '/pki', 'TOWHOM_E2E_EGRESS_SUBNET': '10.232.7.0/24', 'TOWHOM_E2E_IDP_PORT': '19443',
                'TOWHOM_E2E_STALWART_ADMIN': 'admin:x',
                'TOWHOM_BIND_ADDRESS': '127.0.0.1', 'TOWHOM_BACKEND_IMAGE': 'towhom-backend:live',
                'TOWHOM_PROXY_IMAGE': 'towhom-proxy:live', 'TOWHOM_DECISION_MODEL_IMAGE': 'towhom-decision-model:live'})
    return json.loads(subprocess.run(
        ['docker', 'compose', '--env-file', '/dev/null', *[a for f in files for a in ('-f', os.path.join(ROOT, 'infra', 'compose', f))],
         'config', '--format', 'json'], env=env, check=True, capture_output=True, text=True, timeout=60).stdout)


def guarded(model, state):
    """What every stack of the kit keeps: loopback only, pinned images, nothing restarts, and it names its checkout."""
    for name, s in model['services'].items():
        for port in s.get('ports', []):
            assert port['host_ip'] == '127.0.0.1', (name, port)
        assert s['image'] in IMAGES or re.search(r'@sha256:[0-9a-f]{64}$', s['image']), (name, s['image'])
        assert s['restart'] == 'no', (name, s['restart'])
        assert s['labels']['t3.project'] == 'towhom' and s['labels']['towhom.live.state'] == state, (name, s['labels'])
    # what a stack leaves is found by the same label
    for part in (*model['networks'].values(), *model['volumes'].values()):
        assert part['labels']['towhom.live.state'] == state, part


def test_the_overlay_adds_only_the_identity_provider():
    with tempfile.TemporaryDirectory() as state:
        production, live = compose_model(state, 'compose.yaml'), compose_model(state, 'compose.yaml', 'live/compose.live.yaml')
    services = live['services']
    assert set(services) == set(production['services']) | {'idp'} and 'stalwart' not in services, sorted(services)
    guarded(live, state)
    for name, s in services.items():
        assert 'TOWHOM_MAIL_CA_FILE' not in (s.get('environment') or {}), name
    assert services['worker']['environment']['TOWHOM_EGRESS_PRIVATE_ALLOW'] == ''
    assert services['api']['environment']['TOWHOM_EGRESS_PRIVATE_ALLOW'] == '10.232.7.0/24'
    assert '--real-providers' in services['api']['command']
    assert services['idp']['environment']['IDP_EMAIL'].endswith('@towhom.test')
    assert services['idp']['environment']['IDP_SUBJECT'] == 'live-owner'


# --- P23.05: the same kit with a mail server of its own ---------------------------------------------------------------

def test_the_local_stack_is_the_self_host_e2e_under_the_guards_of_the_kit():
    with tempfile.TemporaryDirectory() as state:
        e2e = compose_model(state, 'compose.yaml', 'e2e/compose.e2e.yaml')
        local = compose_model(state, 'compose.yaml', 'e2e/compose.e2e.yaml', 'live/compose.local.yaml')
    assert set(local['services']) == set(e2e['services']) and 'stalwart' in local['services']
    guarded(local, state)
    # labels and the restart policy, and one more port on loopback: the peer sends from his own mailbox (P23.09)
    ports = lambda model: {p['target'] for p in model['services']['stalwart'].pop('ports')}  # noqa: E731
    assert ports(local) - ports(e2e) == {465}
    for name, s in local['services'].items():
        assert {**s, 'labels': 0, 'restart': 0} == {**e2e['services'][name], 'labels': 0, 'restart': 0}, name


def test_up_local_needs_no_settings_file_and_never_opens_it():
    with kit() as k:
        k.settings('not even readable', mode=0o000)
        reader = os.path.join(k.live, 'live_env.py')
        with open(reader, 'w') as f:
            f.write('import os\nopen(os.environ["FAKE"] + "/env-read", "w").close()\n')
        code = '\n'.join(line for line in text(os.path.join(k.live, 'live.sh')).splitlines() if not line.lstrip().startswith('#'))
        assert '.env.live' not in code, 'only live_env.py knows the file'
        up = k.run('up', '--local')
        assert up.returncode == 0 and re.fullmatch(r'https://localhost:\d+\n', up.stdout), up
        assert not os.path.exists(os.path.join(k.fake, 'env-read'))
        state = k.state + '-local'
        assert os.stat(state).st_mode & 0o777 == 0o700 and not os.path.exists(k.state)
        assert text(os.path.join(state, 'setup-code')) == 'twb_fake-code_1\n'
        composed = [c for c in k.recorded() if c.startswith('compose ')]
        assert composed and all(' -p towhom-live-local ' in f' {c} ' and 'compose.live.yaml' not in c for c in composed), composed
        assert k.recorded('provisioned') == ['wait', 'bootstrap', 'wait', 'accounts', 'wait'], k.recorded('provisioned')
        assert k.run('status', '--local').returncode == 0
        assert k.run('status').returncode == 1, 'no live stack runs'
        secret = text(os.path.join(state, 'mail-password')).strip()
        assert len(secret) > 20 and not [c for c in k.recorded() if secret in c]


def test_the_live_and_the_local_stack_do_not_touch_each_other():
    with kit() as k:
        k.settings()
        assert k.run('up', '--local').returncode == 0
        up = k.run('up')
        assert up.returncode == 0, up
        before = len(k.recorded())
        down = k.run('down', '--local')
        assert down.returncode == 0, down
        calls = k.recorded()[before:]
        assert [re.search(r'-p (\S+)', c).group(1) for c in calls if ' down ' in f' {c} '] == ['towhom-live-local'], calls
        removed = [c for c in calls if c.startswith('image rm ')]
        assert len(removed) == 1 and set(removed[0].split()[2:]) == {i + '-local' for i in IMAGES}, removed
        assert [c for c in calls if c.startswith('rm ')] == ['rm -f keepalive-local1'], calls
        assert os.path.exists(k.state) and not os.path.exists(k.state + '-local')
        assert k.run('status').returncode == 0
        assert k.run('down').returncode == 0 and not os.path.exists(k.state)


def test_walk_local_starts_without_settings_and_snapshot():
    with kit() as k:
        assert k.run('walk', '--local').returncode == 2, 'without a stack'
        assert k.run('up', '--local').returncode == 0
        bindir = os.path.join(k.root, 'apps', 'client', 'node_modules', '.bin')
        os.makedirs(bindir)
        with open(os.path.join(bindir, 'playwright'), 'w') as f:
            f.write('#!/usr/bin/env bash\necho "$LIVE_LOCAL ${LIVE_STATE_DIR##*/} $*" >>"$FAKE/walks"\n')
        os.chmod(os.path.join(bindir, 'playwright'), 0o755)
        assert k.run('walk', '--local').returncode == 0
        assert k.run('walk', '--local', 'web', '5').returncode == 0
        front = '1 .state-local test -c playwright.live.config.ts --project'
        assert k.recorded('walks') == [f'{front} web', f'{front} desktop', f'{front} end', rf'{front} web --grep \b5 \['], k.recorded('walks')
        assert k.run('walk', '--local', 'web', '5; true').returncode == 2


CHECKLIST = os.path.join(ROOT, 'docs', 'development', 'live-mvp', 'p23-live-acceptance.md')


def checklist():
    """Step number → its surfaces, from the specification."""
    found = re.findall(r'^\| (\d+) \| (W, D|W, then D|W|D|—) \|', text(CHECKLIST), re.M)
    steps = {int(n): {s for s in 'WD' if s in where} for n, where in found}
    assert sorted(steps) == list(range(1, 34)) and len(found) == 33, sorted(steps)
    return steps


def record_problems(record, steps):
    """What is missing in the record of an acceptance run."""
    rows = re.findall(r'^\| (\d+) \| ([^|]*) \| ([^|]*) \| ([^|]*) \|$', record, re.M)
    findings = set(re.findall(r'^\| (F\d+) \|', record, re.M))
    problems = [f'step {n}: {sum(int(r[0]) == n for r in rows)} rows' for n in steps if sum(int(r[0]) == n for r in rows) != 1]
    for number, web, desktop, note in rows:
        surfaces = steps.get(int(number))
        if surfaces is None:
            problems.append(f'step {number} is not in the checklist')
            continue
        for surface, cell in (('W', web.strip()), ('D', desktop.strip())):
            # a step without a surface (32) has its result under W
            expected = surface in surfaces or (not surfaces and surface == 'W')
            if not expected:
                ok = cell == '—'
            elif cell == 'NOT RUN':
                ok = note.strip() not in ('', '—')
            else:
                ok = cell == 'PASS' or (re.fullmatch(r'FAIL (F\d+)(, F\d+)*', cell) and set(re.findall(r'F\d+', cell)) <= findings)
            if not ok:
                problems.append(f'step {number} {surface}: {cell or "empty"}')
    return problems


def test_every_step_has_a_recorded_result():
    steps = checklist()
    record = text(os.path.join(ROOT, 'docs', 'quality', 'live-acceptance.md'))
    assert record_problems(record, steps) == [], record_problems(record, steps)
    # the runs of steps 9–32 on the local server have a table of their own (P23.09): `| 9 local | … |`
    local = '\n'.join(re.findall(r'^\| \d+ local \|.*$', record, re.M)).replace(' local |', ' |') + '\n' + '\n'.join(re.findall(r'^\| F\d+ \|.*$', record, re.M))
    later = {n: where for n, where in steps.items() if n > 8}
    assert record_problems(local, later) == [], record_problems(local, later)
    few = {1: {'W'}, 5: {'W', 'D'}, 32: set()}
    good = '| 1 | PASS | — | |\n| 5 | FAIL F1 | NOT RUN | no display |\n| 32 | PASS | — | |\n| F1 | major |\n'.replace('| |', '|  |')
    assert record_problems(good, few) == [], record_problems(good, few)
    for old, new in (('| 1 | PASS', '| 1 | '), ('no display', ' '), ('| F1 | major |', ''), ('| 32 | PASS | — |  |\n', ''),
                     ('PASS | — |  |\n| 5', 'PASS | PASS |  |\n| 5'), ('PASS', 'passed with exceptions')):
        assert old in good and record_problems(good.replace(old, new), few), (old, new)


def test_the_run_has_a_test_for_every_step_it_claims():
    """The titles of live.spec.ts name the step and its surfaces, as the checklist does. Step 33 (P24.08) runs after the first sync, step 13."""
    titles = re.findall(r"^\s*test\('(\d+) \[([WD ]+)\]", text(os.path.join(CLIENT, 'e2e', 'live.spec.ts')), re.M)
    steps = {**checklist(), 0: {'W', 'D'}}
    assert [int(n) for n, _ in titles] == [*range(14), 33, *range(14, 33)], titles
    for n, where in titles:
        assert set(where.split()) == steps[int(n)], (n, where)


def test_the_live_steps_change_mail_only_through_the_guards():
    """Steps 9–32 run on somebody's mailbox: what changes, opens or sends a message is pressed by live-support.ts alone."""
    spec = text(os.path.join(CLIENT, 'e2e', 'live.spec.ts'))
    steps = spec[spec.index('// Steps 9–32'):]
    pressed = r'''row\([^\n]*\)\.click|bulk\(|tick\(|data-action="(?:archive|trash|star|unstar|read|unread|move|send|confirm-send|reply|reply-all|forward|composer-delete|delete-draft|attachment-save)"|onclick'''
    assert not re.findall(pressed, steps), re.findall(pressed, steps)
    assert re.search(pressed, spec), 'the pattern finds the presses of steps 1–8'
    assert not re.search(r"from './live-local'", text(os.path.join(CLIENT, 'e2e', 'live-support.ts')))


def test_step_5_asks_the_provider_whether_archive_can_work():
    """F2: whether Archive has to be off is known from the provider. A step that asks the app itself passes on the very defect."""
    spec = text(os.path.join(CLIENT, 'e2e', 'live.spec.ts'))
    step = spec[spec.index("test('5 [W D]"):spec.index("test('6 [W]")]
    assert "audit('archive-folder')" in step
    assert step.count("toHaveAttribute('aria-disabled', 'true'") >= 2, 'off without such a folder, on with one'
    assert 'getAttribute(\'aria-disabled\')' not in step, 'no branch on what the app shows'


def test_nothing_automatic_starts_the_kit():
    files = [os.path.join(ROOT, 'infra', 'scripts', n) for n in ('verify.sh', 'smoke.sh')]
    for top in ('infra/smoke', '.github/workflows'):
        files += [os.path.join(d, n) for d, _, names in os.walk(os.path.join(ROOT, top)) for n in names]
    found = {f: text(f) for f in files}
    for package in ('package.json', 'apps/client/package.json'):
        found[package] = json.dumps(json.loads(text(os.path.join(ROOT, package)))['scripts'])
    for f, content in found.items():
        for word in ('compose/live', '.env.live', 'playwright.live'):
            assert word not in content, (f, word)


def test_the_example_is_committed_and_the_real_file_never_is():
    ignored = lambda f: subprocess.run(['git', '-C', ROOT, 'check-ignore', '-q', '--no-index', f]).returncode == 0  # noqa: E731
    assert not ignored('.env.live.example')
    assert ignored('.env.live') and ignored('infra/compose/live/.state/x') and ignored('infra/compose/live/.state-local/x')
    values = [x for x in text(os.path.join(ROOT, '.env.live.example')).splitlines() if x and not x.startswith('#')]
    assert values == [f'{n}=' for n in NAMES], values
    context = text(os.path.join(ROOT, '.dockerignore')).splitlines()
    assert {'.env.live', 'infra/compose/live/.state', 'infra/compose/live/.state-local'} <= set(context)


# --- b: the Gmail audit script ----------------------------------------------------------------------------------------

def load(path):
    spec = importlib.util.spec_from_file_location('kit_' + os.path.basename(path)[:-3], path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


audit = load(os.path.join(LIVE, 'gmail_audit.py'))
local_audit = load(os.path.join(LIVE, 'local_audit.py'))
FOLDERS = {'INBOX': rb'(\HasNoChildren) "/" "INBOX"', 'All': rb'(\All \HasNoChildren) "/" "[Gmail]/T&APw-m Postalar"',
           'Drafts': rb'(\Drafts \HasNoChildren) "/" "[Gmail]/Taslaklar"', 'Sent': rb'(\HasNoChildren \Sent) "/" "[Gmail]/G&APY-nderilmi&AV8- Postalar"',
           'Trash': rb'(\HasNoChildren \Trash) "/" "[Gmail]/&AMcA9g-p Kutusu"', 'Junk': rb'(\HasNoChildren \Junk) "/" "[Gmail]/Spam"'}
NAME = {role: re.search(rb'"/" (.+)$', line).group(1).decode() for role, line in FOLDERS.items()}


class FakeGmail:
    """One Gmail account: a message is in All, Trash or Junk, and its labels show it in INBOX, Drafts and Sent too."""

    def __init__(self):
        self.messages, self.commands, self.validity, self.untagged = {}, [], {r: 7 for r in FOLDERS}, {}
        self.refuse_login = self.opened = None
        self.reads = {}

    def add(self, subject, sender=f'Live <{OWNER}>', labels=('INBOX',), flags=(), place='All', raw=None, days=0):
        """`days`: how long ago the message arrived in the account."""
        uid = 100 + len(self.messages)
        header = raw if raw is not None else f'Subject: {subject}\r\nFrom: {sender}\r\nMessage-ID: <{uid}@towhom.test>\r\n\r\n'.encode()
        self.messages[uid] = {'header': [header], 'labels': set(labels), 'flags': set(flags), 'place': place,
                              'date': imaplib.Time2Internaldate(time.time() - days * 86400)}
        return uid

    def within(self, role):
        return [u for u, m in self.messages.items() if (m['place'] == role if role in ('All', 'Trash', 'Junk')
                                                        else m['place'] == 'All' and role in m['labels'])]

    # the part of imaplib.IMAP4 the script uses
    def login(self, user, password):
        self.commands.append('LOGIN')
        if self.refuse_login:
            raise imaplib.IMAP4.error(self.refuse_login)
        return 'OK', [b'done']

    def logout(self):
        return 'BYE', [b'']

    def response(self, code):
        return code, self.untagged.pop(code, [None])

    def list(self):
        return 'OK', list(FOLDERS.values())

    def select(self, name, readonly=False):
        self.commands.append(('EXAMINE' if readonly else 'SELECT') + ' ' + name)
        self.opened = next(r for r, n in NAME.items() if n == name)
        return 'OK', [b'1']

    def status(self, name, items):
        role = next(r for r, n in NAME.items() if n == name)
        uids = self.within(role)
        unseen = sum('\\Seen' not in self.messages[u]['flags'] for u in uids)
        return 'OK', [f'{name} (MESSAGES {len(uids)} UNSEEN {unseen} UIDVALIDITY {self.validity[role]})'.encode()]

    def uid(self, command, *args):
        self.commands.append(' '.join(['UID', command, *[a for a in args if a is not None]]))
        if command == 'SEARCH':
            return 'OK', [' '.join(map(str, self.within(self.opened))).encode()]  # it offers everything: the header decides
        if command == 'MOVE':
            uid = int(args[0])
            assert uid in self.within(self.opened) and args[1] == NAME['Trash']
            self.messages[uid].update(place='Trash', labels=set())
            return 'OK', [b'']
        assert command == 'FETCH'
        assert 'BODY[' not in args[1], 'a read must not mark the message'
        spans = [(int(a), int(b or a)) for a, _, b in (part.partition(':') for part in args[0].split(','))]
        out = []
        for n, uid in enumerate(self.within(self.opened), 1):
            if not any(a <= uid <= b for a, b in spans):
                continue
            m = self.messages[uid]
            self.reads[uid] = self.reads.get(uid, 0) + ('HEADER' in args[1])
            header = m['header'][min(self.reads[uid], len(m['header'])) - 1]
            labels = b' '.join(b'"' + x.replace('\\', '\\\\').encode() + b'"' for x in sorted(m['labels']))
            front = f'{n} (X-GM-MSGID {9000 + uid} X-GM-LABELS ('.encode() + labels + f') UID {uid} FLAGS ({" ".join(sorted(m["flags"]))}) INTERNALDATE {m["date"]} '.encode()
            out += [(front + b'BODY[HEADER.FIELDS (SUBJECT FROM)] {%d}' % len(header), header), b')']
        return 'OK', out + [b'1 (FLAGS (\\Seen))']  # news of another session, without a UID


def run_audit(box, *argv, state=None):
    """Exit code and everything the command printed."""
    out = io.StringIO()
    before = {n: os.environ.get(n) for n in NAMES}
    os.environ.update(GOOD)
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = audit.main(list(argv), connect=lambda: box, state=state or '/nonexistent')
    finally:
        for n, v in before.items():
            if v is None:
                del os.environ[n]
            else:
                os.environ[n] = v
    for secret in GOOD.values():
        assert secret not in out.getvalue(), out.getvalue()
    return code, out.getvalue()


def test_the_tag_rule():
    def ours(subject, sender=f'Live <{OWNER}>'):
        return audit.is_ours(f'Subject: {subject}\r\nFrom: {sender}\r\n\r\n'.encode('utf-8', 'surrogateescape'), (OWNER, PEER))

    turkish = email.header.Header('[ToWhom test] Şişli çağrısı, İğne', 'utf-8', maxlinelen=40).encode(linesep='\r\n')
    assert turkish.isascii() and '\r\n ' in turkish and '=?utf-8?' in turkish
    for subject in ('[ToWhom test] A', turkish, '[ToWhom\r\n test] A', '\r\n [ToWhom test] A', 'Re: [ToWhom test] A',
                    'RE[2]: Fwd: [ToWhom test] A', email.header.Header('YNT: İLT: [ToWhom test] A', 'utf-8').encode()):
        assert ours(subject), subject
        assert ours(subject, PEER.upper()), subject
    for subject in ('about [ToWhom test]', '[ToWhom test', '[towhom test] A', '', '=?utf-8?B?W1RvV2hvbSB0ZXN0XSD/?=',
                    '=?no-such-charset?Q?[ToWhom_test]_A?=', '[ToWhom test] \udcff', 'Reply: [ToWhom test] A', '"[ToWhom test]" A'):
        assert not ours(subject), subject
    for sender in ('Third <third@towhom.test>', f'{OWNER}, {PEER}', f'"{OWNER}" <third@towhom.test>', '', 'undisclosed:;'):
        assert not ours('[ToWhom test] A', sender), sender
    head = b'Subject: [ToWhom test] A\r\n'
    assert not audit.is_ours(b'From: ' + OWNER.encode() + b'\r\n\r\n', (OWNER, PEER)), 'no subject'
    assert not audit.is_ours(head + b'\r\n', (OWNER, PEER)), 'no sender'
    assert not audit.is_ours(head + b'From: %s\r\nFrom: third@towhom.test\r\n\r\n' % OWNER.encode(), (OWNER, PEER)), 'two senders'
    assert not audit.is_ours(head + b'Subject: Invoice\r\nFrom: %s\r\n\r\n' % OWNER.encode(), (OWNER, PEER)), 'two subjects'
    # the same prefixes as the app puts and takes away
    app = re.search(r'const PREFIX = /(.+)/iu;', text(os.path.join(CLIENT, 'src', 'composer', 'reply.ts'))).group(1)
    assert app.replace('\\u0307', '\u0307') == audit.PREFIX.pattern, (app, audit.PREFIX.pattern)


def writes(box):
    return [c for c in box.commands if c != 'LOGIN' and not c.startswith(('EXAMINE', 'SELECT', 'UID SEARCH', 'UID FETCH'))]


def test_clean_moves_our_messages_and_nothing_else():
    box = FakeGmail()
    ours = [box.add('[ToWhom test] A'), box.add('Re: [ToWhom test] B', PEER, labels=('Sent',))]
    others = [box.add('Invoice'), box.add('about [ToWhom test]'), box.add('[ToWhom test] C', 'third@towhom.test')]
    in_trash = box.add('[ToWhom test] D', labels=(), place='Trash')
    box.add('Lottery', 'x@towhom.test', labels=(), place='Junk')
    code, out = run_audit(box, 'clean')
    assert code == 0 and 'moved 2' in out, out
    assert sorted(writes(box)) == sorted(f'UID MOVE {u} {NAME["Trash"]}' for u in ours), writes(box)
    assert all(box.messages[u]['place'] == 'All' for u in others)
    assert box.messages[in_trash]['place'] == 'Trash'
    assert not [c for c in box.commands if c in (f'SELECT {NAME["Trash"]}', f'SELECT {NAME["Junk"]}')]
    # each is read again directly before its move, alone
    for u in ours:
        at = box.commands.index(f'UID MOVE {u} {NAME["Trash"]}')
        assert box.commands[at - 1].startswith(f'UID FETCH {u} '), box.commands[at - 1]
    box.commands.clear()
    code, out = run_audit(box, 'list')
    assert code == 0 and {x.split()[0] for x in out.splitlines()} == {'Trash'}, out
    fetches = [c for c in box.commands if c.startswith('UID FETCH')]
    assert 1 <= len(fetches) <= len([c for c in box.commands if c.startswith('UID SEARCH')]), box.commands  # one per folder
    source = text(os.path.join(LIVE, 'gmail_audit.py'))
    for word in ("'EXPUNGE'", '\\\\Deleted', "'STORE'", '.expunge', '.store(', 'conn.append', "'append'"):
        assert word not in source, word


def test_clean_is_not_done_while_ours_are_in_spam():
    """It never writes there, so it says what is left (step 32: our messages are in Trash only)."""
    box = FakeGmail()
    mine, in_spam = box.add('[ToWhom test] A'), box.add('[ToWhom test] E', PEER, labels=(), place='Junk')
    code, out = run_audit(box, 'clean')
    assert code == 1 and 'moved 1' in out and 'still in Spam 1' in out, (code, out)
    assert writes(box) == [f'UID MOVE {mine} {NAME["Trash"]}'], writes(box)
    assert box.messages[in_spam]['place'] == 'Junk' and f'SELECT {NAME["Junk"]}' not in box.commands
    box.messages[in_spam].update(place='Trash')  # as a person does it
    assert run_audit(box, 'clean')[0] == 0
    # Gmail does not show the folder: ours are moved, but nobody can say that this was all
    box = FakeGmail()
    mine = box.add('[ToWhom test] A')
    box.list = lambda: ('OK', [line for role, line in FOLDERS.items() if role != 'Junk'])
    code, out = run_audit(box, 'clean')
    assert code == 1 and 'Junk' in out and box.messages[mine]['place'] == 'Trash', (code, out)


def test_clean_leaves_a_message_that_is_no_longer_ours():
    box = FakeGmail()
    uid = box.add('[ToWhom test] A')
    box.messages[uid]['header'].append(f'Subject: Invoice\r\nFrom: {OWNER}\r\n\r\n'.encode())
    code, out = run_audit(box, 'clean')
    assert code == 1 and writes(box) == [], (code, out, writes(box))


def compared(change, prepare=lambda box: None):
    """Snapshot, `change`, compare: its exit code and output."""
    box = FakeGmail()
    box.read = box.add('Faturanız', 'Shop <shop@towhom.test>', flags=('\\Seen',))
    box.unread = box.add('Toplantı'.encode('ascii', 'ignore').decode(), 'Bora <bora@towhom.test>', labels=('INBOX', '\\Important', 'İş "özel" (a)'))
    box.tagged = box.add('[ToWhom test] A')
    box.trashed = box.add('Old', 'x@towhom.test', labels=(), place='Trash', days=40)
    prepare(box)
    with tempfile.TemporaryDirectory() as state:
        code, out = run_audit(box, 'snapshot', state=state)
        assert code == 0, out
        path = os.path.join(state, 'snapshot.json')
        kept = text(path)
        assert os.stat(path).st_mode & 0o777 == 0o600
        for private in ('Fatura', 'shop@', 'bora@', 'Taslaklar', 'özel', 'Old'):
            assert private not in kept and private not in out, private
        assert run_audit(box, 'snapshot', state=state)[0] == 2 and text(path) == kept, 'a snapshot is not overwritten by accident'
        change(box)
        assert writes(box) == []
        code, out = run_audit(box, 'compare', state=state)
        assert writes(box) == [] and not [c for c in box.commands if c.startswith('SELECT')]
        return code, out


def test_compare_finds_what_counts_alone_hide():
    def nothing(box):
        pass

    def swapped(box):  # equal counts
        box.messages[box.read]['flags'].clear()
        box.messages[box.unread]['flags'].add('\\Seen')

    def our_own(box):
        box.messages[box.tagged].update(place='Trash', labels=set(), flags={'\\Seen'})
        box.add('[ToWhom test] B', labels=('Sent',))
        box.messages[box.unread]['labels'].discard('\\Important')  # Gmail's own mark

    code, out = compared(nothing)
    assert code == 0 and 'changed 0' in out, out
    code, out = compared(swapped)
    assert code == 1 and 'changed 2' in out, out
    assert compared(our_own)[0] == 0
    assert compared(lambda b: b.messages[b.read]['flags'].add('\\Flagged'))[0] == 1
    code, out = compared(lambda b: b.messages[b.unread]['labels'].discard('INBOX'))  # archived
    assert code == 1 and 'changed 1' in out, out
    code, out = compared(lambda b: b.messages[b.read].update(place='Trash', labels=set()))
    assert code == 1 and 'changed 1' in out, out
    code, out = compared(lambda b: b.messages.pop(b.read))
    assert code == 1 and 'left All Mail 1' in out, out
    code, out = compared(lambda b: b.messages.pop(b.trashed))  # 40 days: Gmail may have emptied it itself
    assert code == 0 and 'lost from Trash or Spam 0, old enough to have expired there 1' in out, out


def test_compare_tells_a_lost_message_from_an_expired_one():
    def case(*days, place='Trash', ours=False, gone=-1, between=lambda box, state: None):
        """Messages of these ages came into the folder in this order; the one at `gone` is no longer there."""
        box = FakeGmail()
        there = [box.add('[ToWhom test] A' if ours and i == 0 else 'Old', labels=(), place=place, days=d) for i, d in enumerate(days)]
        with tempfile.TemporaryDirectory() as state:
            assert run_audit(box, 'snapshot', state=state)[0] == 0
            between(box, state)
            box.messages.pop(there[gone])
            code, out = run_audit(box, 'compare', state=state)
        lost, expired = map(int, re.search(r'lost from Trash or Spam (\d+), old enough to have expired there (\d+)', out).groups())
        assert lost + expired == 1 and code == lost, (code, out)
        return bool(lost)

    for place in ('Trash', 'Junk'):
        assert case(2, place=place) and case(29.9, place=place), 'Gmail keeps a message there for 30 days'
        assert not case(30.1, place=place) and not case(400, place=place)
        # an old mail thrown away lately: it came into the folder after one that arrived two days ago
        assert case(2, 400, place=place)
        assert case(2, 400, place=place, ours=True), 'our own messages date the others too'
        assert not case(400, 2, place=place, gone=0), 'what came in later says nothing'
    # a snapshot that does not say when: not explained, so not passed over

    def without_dates(box, state):
        path = os.path.join(state, 'snapshot.json')
        kept = json.loads(text(path))
        del kept['entered']
        with open(path, 'w') as f:
            json.dump(kept, f)

    assert case(400, between=without_dates)


def test_compare_tells_arrived_mail_from_mail_the_app_made():
    code, out = compared(lambda b: [b.add(f'News {i}', 'n@towhom.test') for i in range(3)])
    assert code == 0 and 'arrived 3' in out, out
    for label in ('Drafts', 'Sent'):
        code, out = compared(lambda b: b.add('', labels=(label,)))
        assert code == 1 and 'made in Drafts or Sent 1' in out, out


def test_compare_does_not_guess_after_renumbering():
    code, out = compared(lambda b: b.validity.update(All=8))
    assert code == 1 and 'UIDVALIDITY' in out and 'All' in out, out


def test_count_takes_every_message_once():
    box = FakeGmail()
    box.add('A', labels=('INBOX', 'Sent'))
    box.add('B', labels=(), place='Trash')
    box.add('C', labels=(), place='Junk')
    assert run_audit(box, 'count') == (0, '3\n')


def test_archived_is_all_mail_without_what_gmail_shows_elsewhere():
    """Step 33 (P24.08): the rule of Archive on Gmail, S2 of docs/product/smart-boxes.md. Labels as Gmail writes them; \\Important, a star and own labels change nothing."""
    box = FakeGmail()
    for labels in ((), ('\\Important',), ('\\Starred', 'İş "özel" (a)'), ('Inbox',), ('Sent',)):
        box.add('Faturanız', 'Shop <shop@towhom.test>', labels=labels)
    for label in ('\\Inbox', '\\Sent', '\\Draft', '\\Drafts', '\\Spam', '\\Trash', '\\INBOX'):
        box.add('Faturanız', 'Shop <shop@towhom.test>', labels=(label, '\\Important'))
    box.add('A', labels=(), place='Trash')
    box.add('B', labels=(), place='Junk')
    assert run_audit(box, 'archived') == (0, '5\n')
    assert writes(box) == [] and not [c for c in box.commands if c.startswith('SELECT')], box.commands
    assert not [c for c in box.commands if 'HEADER' in c], 'it reads no header'
    assert run_audit(FakeGmail(), 'archived') == (0, '0\n')
    # a message Gmail does not describe is not passed over
    box.uid = lambda command, *a, of=box.uid: ('OK', [b'1 (UID 100 X-GM-LABELS ())']) if command == 'FETCH' else of(command, *a)
    code, out = run_audit(box, 'archived')
    assert code == 1 and 'described 1' in out, (code, out)


class FakeServer(FakeGmail):
    """The mail server of `up --local`: no labels, a message is in one folder."""
    NAMES = {'INBOX': 'INBOX', 'Drafts': '"Drafts"', 'Sent': '"Sent Items"', 'Archive': '"Archive"', 'Trash': '"Deleted Items"', 'Other': '"Projeler"'}

    def list(self):
        special = {r: '' if r in ('INBOX', 'Other') else f'\\{r}' for r in self.NAMES}
        return 'OK', [f'({special[r]}) "/" {name}'.encode() for r, name in self.NAMES.items()]

    def within(self, role):
        return [u for u, m in self.messages.items() if m['place'] == role]

    def select(self, name, readonly=False):
        self.commands.append(('EXAMINE' if readonly else 'SELECT') + ' ' + name)
        self.opened = next(r for r, n in self.NAMES.items() if n == name)
        return 'OK', [b'1']

    def uid(self, command, *args):
        if command != 'MOVE':
            return super().uid(command, *args)
        self.commands.append(' '.join(['UID', command, *args]))
        assert int(args[0]) in self.within(self.opened) and args[1] == self.NAMES['Trash']
        self.messages[int(args[0])]['place'] = 'Trash'
        return 'OK', [b'']


def run_local(box, *argv):
    out = io.StringIO()
    os.environ['E2E_MAIL_PASSWORD'] = 'local-synthetic'
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            return local_audit.main(list(argv), connection=lambda: box), out.getvalue()
    finally:
        del os.environ['E2E_MAIL_PASSWORD']


def test_the_local_audit_keeps_the_rules_of_the_gmail_one():
    box = FakeServer()
    user, peer = local_audit.USER, local_audit.PEER
    ours = [box.add('[ToWhom test] A', peer, place='INBOX'), box.add('Re: [ToWhom test] A', user, place='Sent')]
    real = box.add('Fatura', 'shop@posta.example', place='INBOX')
    stranger = box.add('[ToWhom test] C', 'third@towhom.test', place='Other')
    kept, local_audit.STATE = local_audit.STATE, tempfile.mkdtemp()
    try:
        assert run_local(box, 'snapshot')[0] == 0
        assert run_local(box, 'count') == (0, '4\n')
        assert run_local(box, 'archived') == (0, '0\n')
        assert run_local(box, 'archive-folder') == (0, 'yes\n'), 'there is one, and it is empty'
        box.NAMES = {r: n for r, n in FakeServer.NAMES.items() if r != 'Archive'}
        assert run_local(box, 'archive-folder') == (0, 'no\n')
        del box.NAMES
        code, out = run_local(box, 'list', 'test] a')
        assert code == 0 and [x.split()[0] for x in out.splitlines()] == ['INBOX', 'Sent'], out
        assert run_local(box, 'compare')[0] == 0 and writes(box) == []
        code, out = run_local(box, 'clean')
        assert code == 0 and 'moved 2' in out, out
        assert writes(box) == [f'UID MOVE {u} {FakeServer.NAMES["Trash"]}' for u in ours], writes(box)
        assert box.messages[real]['place'] == 'INBOX' and box.messages[stranger]['place'] == 'Other'
        assert run_local(box, 'compare')[0] == 0
        for change, undo in (({'flags': {'\\Seen'}}, {'flags': set()}), ({'place': 'Archive'}, {'place': 'INBOX'})):
            box.messages[real].update(change)
            assert run_local(box, 'compare')[0] == 1, change
            assert run_local(box, 'archived') == (0, f"{int(change.get('place') == 'Archive')}\n")
            box.messages[real].update(undo)
        made = box.add('Untagged', user, place='Drafts')
        code, out = run_local(box, 'compare')
        assert code == 1 and 'made in Drafts or Sent 1' in out, out
        box.messages[made]['place'] = 'INBOX'
        assert run_local(box, 'compare')[0] == 0, 'new mail is no difference'
        os.remove(os.path.join(local_audit.STATE, 'snapshot.json'))
        assert run_local(box, 'compare')[0] == 1, 'nothing to compare with'
    finally:
        shutil.rmtree(local_audit.STATE)
        local_audit.STATE = kept


def test_a_large_mailbox_is_read_in_batches():
    def many(box):
        for i in range(1200):
            box.add(f'M{i}', 'n@towhom.test')
        box.commands.clear()

    code, out = compared(lambda b: b.messages[900]['flags'].add('\\Seen'), prepare=many)
    assert code == 1 and 'changed 1' in out, out
    box = FakeGmail()
    many(box)
    with tempfile.TemporaryDirectory() as state:
        run_audit(box, 'snapshot', state=state)
    spans = [c.split()[2].split(':') for c in box.commands if c.startswith('UID FETCH')]
    assert len(spans) == 3 and all(int(b) - int(a) < 500 for a, b in spans), spans


def test_a_refusal_ends_the_run_at_once():
    box = FakeGmail()
    box.refuse_login = f"b'[AUTHENTICATIONFAILED] Invalid credentials for {OWNER} {CANARY}'"
    code, out = run_audit(box, 'probe')
    assert code == 3 and box.commands == ['LOGIN'] and 'login refused' in out, (code, out, box.commands)
    box = FakeGmail()
    box.refuse_login = f"b'[ALERT] Too many simultaneous connections. {OWNER}'"
    code, out = run_audit(box, 'list')
    assert code == 3 and 'too many connections' in out and box.commands == ['LOGIN'], out
    box = FakeGmail()
    box.add('[ToWhom test] A')
    box.uid = lambda *a: box.commands.append('UID') or ('NO', [f'[OVERQUOTA] {OWNER}'.encode()])
    code, out = run_audit(box, 'clean')
    assert code == 3 and 'quota' in out and box.commands.count('UID') == 1, (code, out, box.commands)


def test_probe_says_whether_gmail_throttles():
    box = FakeGmail()
    code, out = run_audit(box, 'probe')
    assert code == 0 and 'THROTTLED: no' in out and box.commands == ['LOGIN'], out
    box = FakeGmail()
    box.untagged = {'THROTTLED': [b'']}
    code, out = run_audit(box, 'probe')
    assert code == 3 and 'THROTTLED: yes' in out, out
    box = FakeGmail()
    box.add('[ToWhom test] A')
    box.untagged = {'THROTTLED': [b'']}
    assert run_audit(box, 'clean')[0] == 3 and writes(box) == []


# --- c: the browser driver --------------------------------------------------------------------------------------------

def test_the_live_spec_runs_only_by_hand_and_records_nothing():
    default = text(os.path.join(CLIENT, 'playwright.config.ts'))
    ignored = re.search(r'testIgnore: \[(.+)\],\n', default).group(1)
    assert r'live\.spec\.ts$' in ignored, ignored
    live = text(os.path.join(CLIENT, 'playwright.live.config.ts'))
    for option in ('trace', 'video', 'screenshot'):
        assert re.search(rf"\b{option}: 'off'", live), option
    assert re.search(r'\bretries: 0\b', live) and re.search(r'\bworkers: 1\b', live)
    for other in ('corpus', 'mobile', 'perf', 'selfhost', 'startup', 'surfaces'):
        assert 'live' not in re.sub(r'//.*', '', text(os.path.join(CLIENT, f'playwright.{other}.config.ts'))), other


def main():
    failed = 0
    for name, fn in list(globals().items()):
        if name.startswith('test_') and callable(fn):
            try:
                fn()
                print(f'ok {name}')
            except Exception as e:  # noqa: BLE001
                failed += 1
                print(f'FAIL {name}: {type(e).__name__}: {e}')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
