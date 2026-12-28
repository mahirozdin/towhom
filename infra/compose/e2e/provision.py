#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Provisioning of the fresh self-host e2e's Stalwart (P16.04, infra/compose/e2e/run.sh). Synthetic data only (I-15).

  provision.py wait      ADMIN_URL                       admin HTTP answers
  provision.py bootstrap ADMIN_URL                       leave bootstrap mode: domain towhom.test, no ACME, no DKIM
  provision.py accounts  ADMIN_URL CERT_PEM KEY_PEM      the test-CA certificate and the users alice and bob
  provision.py password  ADMIN_URL                       alice's password becomes E2E_MAIL_PASSWORD (P20.13)
  provision.py seed      IMAP_PORT CA_PEM SUBJECT TOKEN  one message in alice's INBOX over IMAPS (verified chain)
  provision.py find      IMAP_PORT CA_PEM SUBJECT        exit 0 when alice's INBOX holds a message with SUBJECT
  provision.py append    IMAP_PORT CA_PEM FOLDER EPOCH   the message on standard input into FOLDER (made if missing), received then (P23.05)
  provision.py dump      IMAP_PORT CA_PEM                every message as JSON: folder, subject, sender, Message-ID, the one it
                                                         answers, flags, text, files with their SHA-256 (P23.05, P23.09)
  provision.py submit    SMTP_PORT CA_PEM RECIPIENT      sends the message on standard input over SMTPS (P23.09)

Environment: STALWART_ADMIN (admin:password), E2E_MAIL_PASSWORD (both users' password), E2E_MAIL_USER (append,
dump and submit only: whose mailbox, default alice; seed and find are always alice's). The calls are the ones the provider contract
suites make (backend/crates/provider-imap/tests/stalwart_contract.rs). Stalwart applies the first two steps after a
restart, which run.sh does in between.
"""
import base64
import email
import email.policy
import hashlib
import imaplib
import json
import os
import re
import smtplib
import ssl
import sys
import time
import urllib.error
import urllib.request
from email.message import EmailMessage
from email.utils import format_datetime, make_msgid
from datetime import datetime, timezone

DOMAIN = 'towhom.test'
HOST = 'mail.towhom.test'
USER = f'alice@{DOMAIN}'


def admin_call(url: str, method_calls: list) -> list:
    auth = base64.b64encode(os.environ['STALWART_ADMIN'].encode()).decode()
    body = json.dumps({'using': ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'], 'methodCalls': method_calls}).encode()
    req = urllib.request.Request(f'{url}/jmap/', data=body, method='POST', headers={
        'Authorization': f'Basic {auth}', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=15) as r:
        responses = json.load(r).get('methodResponses', [])
    for r in responses:
        if r[0] == 'error' or 'notCreated' in r[1] and r[1]['notCreated'] or 'notUpdated' in r[1] and r[1]['notUpdated']:
            sys.exit(f'stalwart refused {r}')
    return responses


def wait(url: str) -> None:
    auth = base64.b64encode(os.environ['STALWART_ADMIN'].encode()).decode()
    end = time.monotonic() + 90
    while time.monotonic() < end:
        try:
            req = urllib.request.Request(f'{url}/jmap/session', headers={'Authorization': f'Basic {auth}'})
            with urllib.request.urlopen(req, timeout=3) as r:
                if r.status == 200:
                    return
        except (urllib.error.URLError, OSError):
            pass
        time.sleep(0.5)
    sys.exit('stalwart admin HTTP did not come up within 90 s')


def bootstrap(url: str) -> None:
    # The image has no /var/log/stalwart, so its default log file is never written: sign-ins go to the container's
    # log instead, where selfhost.spec.ts counts the refused ones (a refusal is a debug event).
    tracer = {'@type': 'Stdout', 'level': 'debug', 'enable': True, 'ansi': False, 'multiline': False, 'lossy': False,
              'events': {'auth.failed': True, 'auth.success': True}, 'eventsPolicy': 'include', 'buffered': False}
    admin_call(url, [['x:Bootstrap/set', {'accountId': 'x', 'update': {'singleton': {
        'defaultHostname': HOST, 'defaultDomain': DOMAIN, 'requestTlsCertificate': False, 'generateDkimKeys': False,
        'tracer': tracer}}}, '0']])


def accounts(url: str, cert_pem: str, key_pem: str) -> None:
    domains = admin_call(url, [['x:Domain/get', {'accountId': 'x'}, '0']])
    domain_id = next(d['id'] for d in domains[0][1]['list'] if d['name'] == DOMAIN)
    password = os.environ['E2E_MAIL_PASSWORD']
    user = lambda name: {'@type': 'User', 'name': name, 'domainId': domain_id,  # noqa: E731
                         'credentials': {'0': {'@type': 'Password', 'secret': password}}, 'roles': {'@type': 'User'}}
    admin_call(url, [
        ['x:Certificate/set', {'accountId': 'x', 'create': {'c1': {
            'certificate': {'@type': 'Text', 'value': open(cert_pem).read()},
            'privateKey': {'@type': 'Text', 'secret': open(key_pem).read()}}}}, '0'],
        ['x:Account/set', {'accountId': 'x', 'create': {'u1': user('alice')}}, '1'],
        ['x:Account/set', {'accountId': 'x', 'create': {'u2': user('bob')}}, '2'],
    ])


def password(url: str) -> None:
    users = admin_call(url, [['x:Account/get', {'accountId': 'x'}, '0']])[0][1]['list']
    alice = next(u['id'] for u in users if u['name'] == 'alice')
    admin_call(url, [['x:Account/set', {'accountId': 'x', 'update': {
        alice: {'credentials/0/secret': os.environ['E2E_MAIL_PASSWORD']}}}, '0']])


def chosen_user() -> str:
    return os.environ.get('E2E_MAIL_USER', USER)


def imap(port: str, ca_pem: str, user: str = USER) -> imaplib.IMAP4_SSL:
    # The chain must verify against the run's test CA; the name is mail.towhom.test, reached through a loopback port.
    ctx = ssl.create_default_context(cafile=ca_pem)
    ctx.check_hostname = False
    end = time.monotonic() + 60
    while True:
        try:
            conn = imaplib.IMAP4_SSL('127.0.0.1', int(port), ssl_context=ctx, timeout=10)
            conn.login(user, os.environ['E2E_MAIL_PASSWORD'])
            return conn
        except (OSError, imaplib.IMAP4.error, ssl.SSLError):
            if time.monotonic() > end:
                raise
            time.sleep(1)


def seed(port: str, ca_pem: str, subject: str, token: str) -> None:
    msg = EmailMessage()
    msg['From'] = f'Bora Kaya <bob@{DOMAIN}>'
    msg['To'] = f'Ayşe Yılmaz <{USER}>'
    msg['Subject'] = subject
    msg['Date'] = format_datetime(datetime.now(timezone.utc))
    msg['Message-ID'] = make_msgid(domain=DOMAIN)
    msg.set_content(f'Merhaba Ayşe,\nkendi sunucumuzdan ilk mesaj: {token}.\nGörüşmek üzere, Bora\n')
    conn = imap(port, ca_pem)
    typ, _ = conn.append('INBOX', None, None, msg.as_bytes())
    conn.logout()
    if typ != 'OK':
        sys.exit(f'IMAP APPEND answered {typ}')


def find(port: str, ca_pem: str, subject: str) -> None:
    conn = imap(port, ca_pem)
    conn.select('INBOX', readonly=True)
    # run.sh passes ASCII subjects (letters, digits, spaces, hyphens): one quoted IMAP string
    typ, data = conn.search(None, 'SUBJECT', '"' + subject.replace('\\', '').replace('"', '') + '"')
    conn.logout()
    sys.exit(0 if typ == 'OK' and data and data[0].split() else 1)


def quoted(name: str) -> str:
    return '"' + name.replace('\\', '\\\\').replace('"', '\\"') + '"'


def append(port: str, ca_pem: str, folder: str, received: str) -> None:
    conn = imap(port, ca_pem, chosen_user())
    # refused when it is there; a folder with this name is where the provider archives (RFC 6154)
    conn.create(quoted(folder) + (r' (USE (\Archive))' if folder == 'Archive' else ''))
    typ, _ = conn.append(quoted(folder), None, imaplib.Time2Internaldate(float(received)), sys.stdin.buffer.read())
    conn.logout()
    if typ != 'OK':
        sys.exit(f'IMAP APPEND answered {typ}')


def submit(port: str, ca_pem: str, recipient: str) -> None:
    ctx = ssl.create_default_context(cafile=ca_pem)
    ctx.check_hostname = False
    with smtplib.SMTP_SSL('127.0.0.1', int(port), context=ctx, timeout=30) as conn:
        conn.login(chosen_user(), os.environ['E2E_MAIL_PASSWORD'])
        conn.sendmail(chosen_user(), [recipient], sys.stdin.buffer.read())


def dump(port: str, ca_pem: str) -> None:
    conn = imap(port, ca_pem, chosen_user())
    out = []
    for line in conn.list()[1]:
        if not (m := re.fullmatch(rb'\(([^)]*)\) (?:"[^"]*"|NIL) (.+)', line)):
            sys.exit(f'unexpected LIST answer {line!r}')
        flags, name = m.groups()
        if b'\\noselect' in flags.lower() or conn.select(name.decode(), readonly=True)[0] != 'OK':
            continue
        for part in conn.fetch('1:*', '(FLAGS BODY.PEEK[])')[1] or []:
            if not isinstance(part, tuple):
                continue
            msg = email.message_from_bytes(part[1], policy=email.policy.default)
            body = msg.get_body(('plain', 'html'))
            out.append({'folder': name.decode().strip('"'), 'subject': str(msg['Subject'] or ''), 'id': str(msg['Message-ID'] or ''),
                        'from': str(msg['From'] or ''), 'answers': str(msg['In-Reply-To'] or ''),
                        'flags': [f.decode() for f in imaplib.ParseFlags(part[0])], 'text': body.get_content() if body else '',
                        'files': [{'name': a.get_filename() or '', 'sha256': hashlib.sha256(a.get_payload(decode=True) or b'').hexdigest()}
                                  for a in msg.iter_attachments()]})
    conn.logout()
    print(json.dumps(out))


if __name__ == '__main__':
    cmd, args = sys.argv[1], sys.argv[2:]
    {'wait': wait, 'bootstrap': bootstrap, 'accounts': accounts, 'password': password, 'seed': seed, 'find': find,
     'append': append, 'submit': submit, 'dump': dump}[cmd](*args)
