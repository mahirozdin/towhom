#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""What gmail_audit.py is on Gmail, on the mail server of `live.sh up --local` (P23.09): the provider seen from outside the app.

  local_audit.py prepare       fills the mailbox with untagged mail, somebody's real mail for the run, and an Archive folder
  local_audit.py snapshot      the state of every untagged message, in .state-local/
  local_audit.py list [text]   where our tagged messages are: folder role, flags, hash of the Message-ID
  local_audit.py count         number of different messages in the mailbox
  local_audit.py archived      number of messages in the Archive folder
  local_audit.py archive-folder  `yes` or `no`: whether the mailbox has a folder to archive to (step 5)
  local_audit.py clean         moves tagged messages to Trash
  local_audit.py compare       exit 1 when an untagged message changed, left, or was made by the app in Drafts or Sent

The tag rule, the connection and the output are those of gmail_audit.py. What differs is the server: no labels and no All
Mail, so a message is in one folder and is known by its Message-ID. Started by apps/client/e2e/live-run.ts, with the port of
the server in LOCAL_IMAP_PORT and the password in E2E_MAIL_PASSWORD. It reaches loopback only.
"""
import email
import email.header
import email.utils
import hashlib
import imaplib
import json
import os
import re
import ssl
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gmail_audit as gmail  # noqa: E402

STATE = os.path.join(gmail.HERE, '.state-local')
USER, PEER = 'alice@towhom.test', 'bob@towhom.test'
SPECIAL = ('Drafts', 'Sent', 'Archive', 'Trash', 'Junk')
FIELDS = '(UID FLAGS BODY.PEEK[HEADER.FIELDS (SUBJECT FROM MESSAGE-ID)])'
OTHERS = 16  # with the tagged mail of one walk the inbox stays below a page of the list (50), so that steps 7 and 27 see every row


def connect():
    context = ssl.create_default_context(cafile=os.path.join(STATE, 'pki', 'ca.pem'))
    context.check_hostname = False  # the certificate names mail.towhom.test; this is its loopback port
    return imaplib.IMAP4_SSL('127.0.0.1', int(os.environ['LOCAL_IMAP_PORT']), ssl_context=context, timeout=60)


def folders(box):
    """(role, name) of every folder; one without a role is `Other`."""
    found = []
    for line in box.ask('list'):
        m = re.fullmatch(rb'\(([^)]*)\) (?:"[^"]*"|NIL) (.+)', line)
        if not m:
            raise gmail.Problem('the server answered a LIST this script does not understand')
        flags, name = m.group(1).lower().split(), m.group(2).decode('ascii')
        if b'\\noselect' in flags:
            continue
        role = 'INBOX' if name.strip('"').upper() == 'INBOX' else next((r for r in SPECIAL if b'\\' + r.lower().encode() in flags), 'Other')
        found.append((role, name))
    return found


def messages(box):
    """Every message: role, folder, UID, flags, hash of its Message-ID, subject, and whether it is ours."""
    for role, name in folders(box):
        box.open(name)
        for m in box.fetch(box.search('ALL'), FIELDS):
            header = email.message_from_bytes(m['HEADER'])
            yield {'role': role, 'folder': name, 'uid': int(m['UID']), 'flags': sorted(f.decode('ascii', 'replace') for f in m['FLAGS']),
                   'id': hashlib.sha256(str(header.get('Message-ID', '')).strip().encode('utf-8', 'replace')).hexdigest()[:12],
                   'subject': gmail.subject_of(header) or '', 'ours': gmail.is_ours(m['HEADER'], box.own)}


def untagged(box):
    # \Recent belongs to the session that looks first, not to the message
    return {f'{m["folder"]} {m["id"]}': [m['role'], [f for f in m['flags'] if f != '\\Recent']] for m in messages(box) if not m['ours']}


def do_prepare(box, args):
    if not any(role == 'Archive' for role, _ in folders(box)):
        box.ask('create', '"Archive" (USE (\\Archive))')
    there = sum(m['role'] == 'INBOX' and not m['ours'] for m in messages(box))
    for n in range(there, OTHERS):
        at = time.time() - (n + 1) * 7200
        subject = email.header.Header(f'Fatura {n + 1}: Ağustos dönemi', 'utf-8').encode()
        raw = (f'From: Zeynep Kaya <zeynep.kaya@posta.example>\r\nTo: <{USER}>\r\nSubject: {subject}\r\nDate: {email.utils.formatdate(at)}\r\n'
               f'Message-ID: <real-{n}@posta.example>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n'
               f'Sayın müşterimiz, {n + 1} numaralı faturanız ektedir.\r\n').encode()
        box.ask('append', 'INBOX', '(\\Seen)' if n % 3 == 0 else None, imaplib.Time2Internaldate(at), raw)
    print(f'untagged {max(there, OTHERS)}')
    return 0


def do_snapshot(box, args):
    with open(os.path.join(STATE, 'snapshot.json'), 'w') as f:
        json.dump(untagged(box), f)
    return 0


def do_list(box, args):
    want = args[0].casefold() if args else ''
    for m in messages(box):
        if m['ours'] and want in m['subject'].casefold():
            print(f'{m["role"]} [{" ".join(m["flags"])}] {m["id"]}')
    return 0


def do_count(box, args):
    print(sum(1 for _ in messages(box)))
    return 0


def do_archived(box, args):
    print(sum(m['role'] == 'Archive' for m in messages(box)))
    return 0


def do_archive_folder(box, args):
    print('yes' if any(role == 'Archive' for role, _ in folders(box)) else 'no')
    return 0


def do_clean(box, args):
    trash = next(name for role, name in folders(box) if role == 'Trash')
    ours = [m for m in messages(box) if m['ours'] and m['role'] != 'Trash']
    for m in ours:
        box.open(m['folder'], write=True)
        header = box.header(m['uid'])
        if header is not None and gmail.is_ours(header, box.own):
            box.ask('uid', 'MOVE', str(m['uid']), trash)
    left = sum(m['ours'] and m['role'] != 'Trash' for m in messages(box))
    print(f'moved {len(ours) - left}, left {left}')
    return 1 if left else 0


def do_compare(box, args):
    try:
        with open(os.path.join(STATE, 'snapshot.json')) as f:
            before = json.load(f)
    except (OSError, ValueError):
        raise gmail.Problem('there is no snapshot to compare with') from None
    now = untagged(box)
    changed = sum(key in now and now[key] != was for key, was in before.items())
    left = sum(key not in now for key in before)
    new = [now[key][0] for key in now if key not in before]
    made = sum(role in ('Drafts', 'Sent') for role in new)
    print(f'changed {changed}, left {left}, made in Drafts or Sent {made}, arrived {len(new) - made}')
    return 1 if changed or left or made else 0


COMMANDS = {'prepare': do_prepare, 'snapshot': do_snapshot, 'list': do_list, 'count': do_count, 'archived': do_archived, 'archive-folder': do_archive_folder, 'clean': do_clean, 'compare': do_compare}


def main(argv, connection=connect):
    command, args = (argv[0] if argv else ''), argv[1:]
    if command not in COMMANDS or len(args) > (command == 'list'):
        print('usage: local_audit.py prepare | snapshot | list [text] | count | archived | archive-folder | clean | compare', file=sys.stderr)
        return 2
    box = None
    try:
        box = gmail.Mailbox(connection, USER, os.environ['E2E_MAIL_PASSWORD'], PEER)
        return COMMANDS[command](box, args)
    except (gmail.Stop, gmail.Problem) as e:
        print(f'local_audit: {e}', file=sys.stderr)
        return 1
    finally:
        if box is not None:
            box.close()


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
