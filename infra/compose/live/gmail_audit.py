#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""What a live run did to the mailbox (P23.01, docs/development/live-mvp/p23-live-acceptance.md#p2301b--gmail-audit-script).

    live_env.py exec -- python3 infra/compose/live/gmail_audit.py COMMAND

    probe               one login; says whether Gmail throttles the account
    snapshot [--replace]  the state before a run, into .state/snapshot.json (no subject, address or label name)
    list [text]         where our tagged messages are: folder role, flags, a hash of the Message-ID
    count               number of messages of the account
    archived            number of messages of All Mail that are not in the inbox, Sent, Drafts, Spam or Trash too (step 33)
    clean               moves our tagged messages to Trash; those in Spam it only counts (exit 1): move them by hand
    compare             the state now against the snapshot

Exit 0 = done, 1 = a difference or something that was not done, 2 = refused before any login, 3 = Gmail refused (login,
quota, throttling, connections): stop the run and do not try again.

A message is ours only when its decoded subject starts with `[ToWhom test]`, after reply and forward prefixes, and its one
sender is the live account or the peer. Only `clean` writes, and only `UID MOVE <one uid> <Trash>`, right after it has read
that message's header again. Nothing is expunged, flagged or stored; every other command opens folders read-only. Server
texts are never printed: they can contain the address.
"""
import datetime
import email
import email.errors
import email.header
import email.utils
import hashlib
import hmac
import imaplib
import json
import os
import re
import secrets
import ssl
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(HERE, '.state')
HOST = 'imap.gmail.com'
ADDRESS, PASSWORD, PEER = 'TOWHOM_LIVE_GMAIL_ADDRESS', 'TOWHOM_LIVE_GMAIL_APP_PASSWORD', 'TOWHOM_LIVE_PEER_ADDRESS'
TAG = '[ToWhom test]'
# The reply and forward prefixes of apps/client/src/composer/reply.ts (test_live_kit.py compares the two lists).
PREFIX = re.compile('^(?:\\s*(?:re|fwd?|aw|wg|ynt|[i\u0130]\u0307?lt)\\s*(?:\\[\\d+\\])?\\s*:\\s*)+', re.I | re.A)
ROLES = ('INBOX', 'Drafts', 'Sent', 'All', 'Trash', 'Junk')
# the labels that keep a message of All Mail out of Archive (P24.01)
ELSEWHERE = {b'\\inbox', b'\\sent', b'\\draft', b'\\drafts', b'\\spam', b'\\trash'}
EVERYTHING = ('All', 'Trash', 'Junk')  # each message of the account is in exactly one of them
BATCH = 500
KEPT = 30 * 86400  # Gmail deletes a message itself after 30 days in Trash or Spam, never sooner
# what ends a run at once, by what Gmail says; the text itself is never shown
STOP = [('throttled', re.compile(rb'THROTTLED', re.I)), ('quota', re.compile(rb'OVERQUOTA|quota|bandwidth', re.I)),
        ('too many connections', re.compile(rb'too many.{0,40}connections', re.I))]


class Stop(Exception):
    """Gmail refused: exit 3."""


class Problem(Exception):
    """Something is not as expected: exit 1."""


def subject_of(header):
    """The decoded, unfolded subject; None when there is none or it cannot be decoded."""
    raw = header.get_all('Subject') or []
    if len(raw) != 1:
        return None
    text = re.sub(r'\r?\n(?=[ \t])', '', str(raw[0])).strip()
    if not text.isascii():  # raw 8-bit: nothing says what it means
        return None
    try:
        return str(email.header.make_header(email.header.decode_header(text)))
    except (email.errors.MessageError, LookupError, ValueError):
        return None


def is_ours(raw_header, own):
    """The tag rule. `own`: the two addresses of the run."""
    header = email.message_from_bytes(raw_header)
    subject = subject_of(header)
    if subject is None or not PREFIX.sub('', subject).startswith(TAG):
        return False
    senders = header.get_all('From') or []
    if len(senders) != 1:
        return False
    found = email.utils.getaddresses([str(senders[0])])
    return len(found) == 1 and found[0][1].lower() in {a.lower() for a in own}


TOKEN = re.compile(rb'\(|\)|"(?:[^"\\]|\\.)*"|BODY\[[^\]]*\]|[^\s()"]+')


def fetched(data):
    """The FETCH answers of imaplib as one dict per message; answers without a UID (news of other messages) are left out."""
    tokens = []
    for part in data or []:
        if isinstance(part, tuple):
            tokens += TOKEN.findall(re.sub(rb'\{\d+\}$', b'', part[0])) + [('literal', part[1])]
        elif part:
            tokens += TOKEN.findall(part)

    def value(i):
        token = tokens[i]
        if token == b'(':
            items, i = [], i + 1
            while tokens[i] != b')':
                item, i = value(i)
                items.append(item)
            return items, i + 1
        if isinstance(token, tuple):
            return token[1], i + 1
        if token.startswith(b'"'):
            return re.sub(rb'\\(.)', rb'\1', token[1:-1]), i + 1
        return token, i + 1

    messages, i = [], 0
    while i + 1 < len(tokens):
        items, i = value(i + 1)  # tokens[i] is the sequence number
        if not isinstance(items, list) or len(items) % 2:
            raise Problem('Gmail answered a FETCH this script does not understand')
        found = {('HEADER' if k.startswith(b'BODY[') else k.decode('ascii').upper()): v for k, v in zip(items[::2], items[1::2])}
        if 'UID' in found:
            messages.append(found)
    return messages


class Mailbox:
    """One IMAP connection. Every answer is checked for the reasons to stop."""

    def __init__(self, connect, address, password, peer, stop_on_throttle=True):
        self.throttled = False
        self.stop_on_throttle = stop_on_throttle
        self.own = (address, peer)
        try:
            self.conn = connect()
        except (OSError, imaplib.IMAP4.error) as e:
            raise Stop(self.kind(str(e).encode(), 'no connection')) from None
        try:
            answer = self.conn.login(address, password)
        except imaplib.IMAP4.error as e:
            raise Stop(self.kind(str(e).encode(), 'login refused')) from None
        except OSError:
            raise Stop('connection lost') from None
        self.look(answer)

    @staticmethod
    def kind(text, otherwise):
        return next((name for name, rule in STOP if rule.search(text)), otherwise)

    def look(self, answer):
        typ, data = answer
        if self.conn.response('THROTTLED')[1] != [None]:
            self.throttled = True
        if self.throttled and self.stop_on_throttle:
            raise Stop('throttled')
        if typ != 'OK':
            said = b' '.join(d for d in data or [] if isinstance(d, bytes))
            kind = self.kind(said, '')
            if kind:
                raise Stop(kind)
        return typ, data

    def ask(self, name, *args, **kw):
        try:
            typ, data = self.look(getattr(self.conn, name)(*args, **kw))
        except imaplib.IMAP4.abort as e:  # the server closed the connection
            raise Stop(self.kind(str(e).encode(), 'connection closed by the server')) from None
        except imaplib.IMAP4.error as e:
            kind = self.kind(str(e).encode(), '')
            raise (Stop(kind) if kind else Problem(f'Gmail refused {name}')) from None
        except OSError:
            raise Stop('connection lost') from None
        if typ != 'OK':
            raise Problem(f'Gmail refused {name if name != "uid" else args[0]}')
        return data

    def folders(self, needed):
        """Role → name as the server writes it. Names are localized, so only the special-use attribute counts."""
        found = {}
        for line in self.ask('list'):
            text = b' '.join(line) if isinstance(line, tuple) else line or b''
            m = re.match(rb'\(([^)]*)\) (?:"(?:[^"\\]|\\.)*"|NIL) (.+)$', text)
            if not m or isinstance(line, tuple):
                continue
            attributes = {a.lower() for a in m.group(1).split()}
            name = m.group(2).decode('ascii', 'strict')
            if name.strip('"').upper() == 'INBOX':
                found['INBOX'] = name
            for role in ROLES[1:]:
                if b'\\' + role.lower().encode() in attributes:
                    found[role] = name
        missing = [r for r in needed if r not in found]
        if missing:
            raise Problem(f'Gmail shows no folder for: {", ".join(missing)} (Settings, Labels, Show in IMAP)')
        return found

    def open(self, name, write=False):
        self.ask('select', name, readonly=not write)

    def status(self, name):
        text = b' '.join(d for d in self.ask('status', name, '(MESSAGES UNSEEN UIDVALIDITY)') if isinstance(d, bytes))
        numbers = {k: int(v) for k, v in re.findall(r'(MESSAGES|UNSEEN|UIDVALIDITY) (\d+)', text.decode('ascii', 'replace'))}
        if len(numbers) != 3:
            raise Problem('Gmail answered a STATUS this script does not understand')
        return numbers

    def search(self, *criteria):
        return [int(u) for d in self.ask('uid', 'SEARCH', None, *criteria) if d for u in d.split()]

    def fetch(self, uids, items):
        """For reading only: a batch is the range from its first to its last UID, and what it adds is left out."""
        uids, wanted = sorted(uids), set(uids)
        for i in range(0, len(uids), BATCH):
            part = uids[i:i + BATCH]
            span = str(part[0]) if len(part) == 1 else f'{part[0]}:{part[-1]}'
            for m in fetched(self.ask('uid', 'FETCH', span, items)):
                if int(m['UID']) in wanted:
                    yield m

    def read(self, uids, items):
        """Only the messages `uids`, many with one command."""
        for i in range(0, len(uids), 100):
            yield from fetched(self.ask('uid', 'FETCH', ','.join(map(str, uids[i:i + 100])), items))

    def header(self, uid):
        """The header the tag rule needs, read now; None when the message is gone."""
        found = [m for m in self.fetch([uid], '(UID BODY.PEEK[HEADER.FIELDS (SUBJECT FROM)])') if 'HEADER' in m]
        return found[0]['HEADER'] if found else None

    def tagged(self):
        """The UIDs of our messages in the open folder."""
        for uid in self.search('SUBJECT', '"ToWhom test"'):  # narrows it down; the header decides
            header = self.header(uid)
            if header is not None and is_ours(header, self.own):
                yield uid

    def close(self):
        try:
            self.conn.logout()
        except (OSError, imaplib.IMAP4.error):
            pass


HEADERS = 'BODY.PEEK[HEADER.FIELDS (SUBJECT FROM)]'


def arrived(date):
    """INTERNALDATE as seconds since 1970."""
    try:
        return int(datetime.datetime.strptime(date.decode('ascii').strip(), '%d-%b-%Y %H:%M:%S %z').timestamp())
    except ValueError:
        raise Problem('Gmail answered a date this script does not understand') from None


def state_of(box, folders, salt, roles):
    """Gmail's message ID → its place, flags and a hash of its labels; whether the message is ours; and the earliest time it
    can have come into that folder. IMAP does not tell that time, but UIDs grow in the order of coming in: a message came
    after every one with a lower UID, so not before the newest of them arrived in the account."""
    found = {}
    for role in roles:
        box.open(folders[role])
        uids = box.search('ALL')
        seen_here = entered = 0
        described = box.fetch(uids, f'(UID X-GM-MSGID FLAGS X-GM-LABELS INTERNALDATE {HEADERS})')
        for m in sorted(described, key=lambda m: int(m['UID'])):
            if not {'X-GM-MSGID', 'FLAGS', 'X-GM-LABELS', 'INTERNALDATE', 'HEADER'} <= m.keys():
                raise Problem('Gmail left out a part of a message')
            flags = {f.lower() for f in m['FLAGS']}
            # \Important: Gmail may set it itself
            labels = sorted(label for label in m['X-GM-LABELS'] if label.lower() != b'\\important')
            digest = hmac.new(salt, b'\0'.join(labels), hashlib.sha256).hexdigest()[:32]
            entered = max(entered, arrived(m['INTERNALDATE']))
            found[m['X-GM-MSGID'].decode('ascii')] = (
                [role, b'\\seen' in flags, b'\\flagged' in flags, digest], is_ours(m['HEADER'], box.own), entered)
            seen_here += 1
        if seen_here < len(uids):
            raise Problem(f'{role}: Gmail listed {len(uids)} messages and described {seen_here}; run it again')
    return found


def do_probe(box, args, state):
    print(f'login OK, THROTTLED: {"yes" if box.throttled else "no"}')
    return 3 if box.throttled else 0


def do_snapshot(box, args, state):
    path = os.path.join(state, 'snapshot.json')
    folders = box.folders(ROLES)
    counts = {role: box.status(folders[role]) for role in ROLES}
    salt = secrets.token_bytes(32)
    others = {k: (v, entered) for k, (v, ours, entered) in state_of(box, folders, salt, EVERYTHING).items() if not ours}
    messages = {k: v for k, (v, _) in others.items()}
    in_bin = {k: entered for k, (v, entered) in others.items() if v[0] != 'All'}
    fd = os.open(path + '.new', os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump({'salt': salt.hex(), 'counts': counts, 'messages': messages, 'entered': in_bin}, f)
    os.replace(path + '.new', path)
    print(f'snapshot of {len(messages)} messages')
    return 0


def do_compare(box, args, state):
    try:
        with open(os.path.join(state, 'snapshot.json')) as f:
            before = json.load(f)
    except (OSError, ValueError):
        raise Problem('there is no snapshot to compare with') from None
    folders = box.folders(ROLES)
    counts = {role: box.status(folders[role]) for role in ROLES}
    print('folder: messages (unread) before → now')
    for role in ROLES:
        a, b = before['counts'][role], counts[role]
        print(f'  {role}: {a["MESSAGES"]} ({a["UNSEEN"]}) → {b["MESSAGES"]} ({b["UNSEEN"]})')
    renumbered = [r for r in ROLES if before['counts'][r]['UIDVALIDITY'] != counts[r]['UIDVALIDITY']]
    if renumbered:
        raise Problem(f'UIDVALIDITY changed in {", ".join(renumbered)}: the two states cannot be compared')
    now = state_of(box, folders, bytes.fromhex(before['salt']), EVERYTHING)
    changed = left = lost = expired = 0
    entered, today = before.get('entered', {}), time.time()
    for key, was in before['messages'].items():
        if key in now:
            changed += now[key][0] != was
        elif was[0] == 'All':
            left += 1
        elif key in entered and entered[key] + KEPT <= today:
            expired += 1
        else:  # Gmail does not delete it this early
            lost += 1
    new = {key for key, (_, ours, _) in now.items() if not ours and key not in before['messages']}
    # what the user did not write and is new in Drafts or Sent, the app made
    made = {key for key, (_, ours, _) in state_of(box, folders, bytes.fromhex(before['salt']), ('Drafts', 'Sent')).items()
            if not ours and key not in before['messages']}
    print(f'changed {changed}, left All Mail {left}, made in Drafts or Sent {len(made)}, arrived {len(new - made)}, '
          f'lost from Trash or Spam {lost}, old enough to have expired there {expired}')
    return 1 if changed or left or lost or made else 0


def do_list(box, args, state):
    want = args[0].casefold() if args else ''
    folders = box.folders(('INBOX', 'All', 'Trash'))
    for role in ROLES:
        if role not in folders:
            continue
        box.open(folders[role])
        # one command for all: a step looks often, and Gmail answers each command after about 0.3 s
        for m in box.read(box.search('SUBJECT', '"ToWhom test"'), '(UID FLAGS BODY.PEEK[HEADER.FIELDS (SUBJECT FROM MESSAGE-ID)])'):
            header = email.message_from_bytes(m.get('HEADER', b''))
            if not is_ours(m.get('HEADER', b''), box.own) or want not in (subject_of(header) or '').casefold():
                continue
            digest = hashlib.sha256(str(header.get('Message-ID', '')).strip().encode('utf-8', 'replace')).hexdigest()[:12]
            print(f'{role} [{" ".join(sorted(f.decode("ascii", "replace") for f in m.get("FLAGS", [])))}] {digest}')
    return 0


def do_count(box, args, state):
    folders = box.folders(EVERYTHING)
    print(sum(box.status(folders[role])['MESSAGES'] for role in EVERYTHING))
    return 0


def do_archived(box, args, state):
    box.open(box.folders(('All',))['All'])
    uids = box.search('ALL')
    labels = [m['X-GM-LABELS'] for m in box.fetch(uids, '(UID X-GM-LABELS)') if 'X-GM-LABELS' in m]
    if len(labels) != len(uids):
        raise Problem(f'All: Gmail listed {len(uids)} messages and described {len(labels)}; run it again')
    print(sum(ELSEWHERE.isdisjoint(x.lower() for x in of) for of in labels))
    return 0


def do_clean(box, args, state):
    folders = box.folders(('INBOX', 'All', 'Trash'))
    moved = refused = 0
    for role in ('INBOX', 'Drafts', 'Sent', 'All'):
        if role not in folders:
            continue
        box.open(folders[role])
        ours = list(box.tagged())
        if not ours:
            continue
        box.open(folders[role], write=True)
        for uid in ours:
            header = box.header(uid)
            if header is None:
                continue  # it left with its copy in another folder
            if not is_ours(header, box.own):
                refused += 1
                continue
            box.ask('uid', 'MOVE', str(uid), folders['Trash'])
            moved += 1
    print(f'moved {moved}, not moved because it is no longer ours {refused}')
    # nothing is written in Spam, but the run is not clean while one of ours is there
    if 'Junk' not in folders:
        raise Problem('Gmail shows no folder for: Junk (Settings, Labels, Show in IMAP), so nobody knows what is left in Spam')
    box.open(folders['Junk'])
    spam = len(list(box.tagged()))
    if spam:
        print(f'still in Spam {spam}: move them to Trash by hand, then run clean again')
    return 1 if refused or spam else 0


COMMANDS = {'probe': do_probe, 'snapshot': do_snapshot, 'list': do_list, 'count': do_count, 'archived': do_archived, 'clean': do_clean, 'compare': do_compare}


def gmail():
    return imaplib.IMAP4_SSL(HOST, 993, ssl_context=ssl.create_default_context(), timeout=60)


def main(argv, connect=gmail, state=STATE):
    command, args = (argv[0] if argv else ''), argv[1:]
    allowed = {'snapshot': args in ([], ['--replace']), 'list': len(args) < 2}.get(command, not args)
    if command not in COMMANDS or not allowed:
        print('usage: gmail_audit.py probe | snapshot [--replace] | list [text] | count | archived | clean | compare', file=sys.stderr)
        return 2
    values = [os.environ.get(n, '') for n in (ADDRESS, PASSWORD, PEER)]
    if not all(values):
        print('gmail_audit: start it with live_env.py exec', file=sys.stderr)
        return 2
    if command in ('snapshot', 'compare') and not os.path.isdir(state):
        print('gmail_audit: there is no live stack (live.sh up)', file=sys.stderr)
        return 2
    if command == 'snapshot' and not args and os.path.exists(os.path.join(state, 'snapshot.json')):
        print('gmail_audit: there is a snapshot already; --replace gives up the state it holds', file=sys.stderr)
        return 2
    box = None
    try:
        box = Mailbox(connect, *values, stop_on_throttle=command != 'probe')
        return COMMANDS[command](box, args, state)
    except Stop as e:
        print(f'gmail_audit: stopped: {e}. Do not try again now.', file=sys.stderr)
        return 3
    except Problem as e:
        print(f'gmail_audit: {e}', file=sys.stderr)
        return 1
    except Exception as e:  # noqa: BLE001 — a traceback could show server text or an address
        print(f'gmail_audit: unexpected {type(e).__name__}', file=sys.stderr)
        return 1
    finally:
        if box is not None:
            box.close()


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
