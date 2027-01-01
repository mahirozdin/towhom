// SPDX-License-Identifier: AGPL-3.0-only
// P26.06, the pure rules of a move by hand (docs/development/folders/p26-primary-strip-drag.md, rows 5–9): what the Move menu offers, what is
// off and why, and which rows leave. Expected values come from those rows and docs/product/folders.md ("What a folder can contain").
import { describe, expect, it } from 'vitest';
import { type OwnFolder, folderTargets, leavesPlace, movable, placeOf } from '../src/features/folders/folderMoves';
import { filterByText } from '../src/i18n/match';
import type { MailSpot } from '../src/store/folderMembers';
import { pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { MailboxFolder } from '../src/store/mailboxes';

const FOLDERS: MailboxFolder[] = (['a', 'b'] as const).flatMap((id) => (['inbox', 'archive', 'junk', 'trash', 'sent', 'drafts', null] as const)
  .map((role) => ({ accountId: id, folderId: `${id}-${role ?? 'own'}`, name: role ?? 'Projeler', role, unread: 0, total: 0 })));
const mail = (id: string, folderIds = ['a-inbox'], over: Partial<StoredMessage> = {}): StoredMessage => ({
  messageId: id, accountId: folderIds[0]?.slice(0, 1) ?? 'a', threadId: id, receivedAt: '2026-12-20T09:00:00Z', flags: { seen: true, flagged: false, answered: false, draft: false },
  size: 1, revision: 1, folderIds, envelope: null, pending: false, importance: pendingImportance(), ...over,
});
const spots = (all: Record<string, MailSpot>) => ({ folders: FOLDERS, spots: new Map(Object.entries(all)) });
const NOTHING_KNOWN = spots({});
const ids = (r: ReturnType<typeof movable>) => (r.state === 'on' ? r.messages.map((m) => m.messageId) : r);
const OWN: OwnFolder[] = [{ folderId: 'A', name: 'Günlük', icon: 'folder', color: 1 }, { folderId: 'B', name: 'IŞIK', icon: 'folder', color: 2 }];

describe('movable', () => {
  it('9: what is already only in the target does not move; what is in another place too does', () => {
    const by = (spot: MailSpot, target: string) => ids(movable([mail('x')], target, spots({ x: spot })));
    expect(by({ primary: false, folders: ['A'] }, 'A')).toEqual({ state: 'none' });
    expect(by({ primary: true, folders: ['A'] }, 'A')).toEqual(['x']); // A is not pinned: it leaves Primary
    expect(by({ primary: false, folders: ['A', 'C'] }, 'A')).toEqual(['x']);
    expect(by({ primary: false, folders: ['A'] }, 'B')).toEqual(['x']);
    expect(by({ primary: true, folders: [] }, 'primary')).toEqual({ state: 'none' });
    expect(by({ primary: true, folders: ['A'] }, 'primary')).toEqual(['x']);
    expect(by({ primary: false, folders: ['A'] }, 'primary')).toEqual(['x']);
  });
  it('of several only those move that are not there yet', () => {
    const known = spots({ x: { primary: false, folders: ['A'] }, y: { primary: true, folders: [] } });
    expect(ids(movable([mail('x'), mail('y')], 'A', known))).toEqual(['y']);
  });
  it.each([['junk', 'spam'], ['trash', 'trash']] as const)('6: one message in %s holds the whole selection back', (role, reason) => {
    for (const target of ['A', 'primary']) expect(movable([mail('x'), mail('y', [`b-${role}`]), mail('z')], target, NOTHING_KNOWN)).toEqual({ state: 'off', reason });
  });
  it('7: what is not in the inbox goes into a folder, not to Primary, and the reason says what is true', () => {
    const to = (target: string, ...all: StoredMessage[]) => ids(movable(all, target, NOTHING_KNOWN));
    expect(to('A', mail('x', ['a-archive']))).toEqual(['x']);
    expect(to('primary', mail('x', ['a-archive']))).toEqual({ state: 'off', reason: 'archived' });
    expect(to('primary', mail('x', ['a-own']))).toEqual({ state: 'off', reason: 'notInInbox' });
    expect(to('primary', mail('x', ['a-archive']), mail('y'))).toEqual({ state: 'off', reason: 'someNotInInbox' });
  });
  it('8: a draft, mail only in Sent, and what is not on this device: nothing', () => {
    for (const m of [mail('x', ['a-drafts']), mail('x', ['a-sent']), mail('x', ['a-inbox'], { remoteOnly: true }), mail('x', ['a-inbox'], { flags: { seen: true, flagged: false, answered: false, draft: true } })]) {
      expect(movable([m], 'A', NOTHING_KNOWN)).toEqual({ state: 'none' });
      expect(movable([mail('y'), m], 'primary', NOTHING_KNOWN)).toEqual({ state: 'none' });
    }
    expect(ids(movable([mail('x', ['a-sent', 'a-inbox'])], 'A', NOTHING_KNOWN))).toEqual(['x']); // sent to oneself
    expect(movable([], 'A', NOTHING_KNOWN)).toEqual({ state: 'none' });
  });
});

it('placeOf: what the store says, else what the row of a folder or of Primary knows, else nothing', () => {
  const row = mail('x', undefined, { userFolders: { byHand: false, folders: ['A', 'C'] } });
  expect(placeOf(row, new Map([['x', { primary: true, folders: ['A'] }]]), null)).toEqual({ primary: true, folders: ['A'] });
  expect(placeOf(row, new Map(), 'A')).toEqual({ primary: false, folders: ['A', 'C'] });
  expect(placeOf(row, new Map(), 'primary')).toEqual({ primary: true, folders: ['A', 'C'] });
  expect(placeOf(mail('x'), new Map(), null)).toBeNull();
});

it('leavesPlace: a row leaves Primary or a folder for any other target, and no other list', () => {
  expect([leavesPlace('primary', 'A'), leavesPlace('A', 'B'), leavesPlace('A', 'primary')]).toEqual([true, true, true]);
  expect([leavesPlace('A', 'A'), leavesPlace('primary', 'primary'), leavesPlace(null, 'A')]).toEqual([false, false, false]);
});

describe('folderTargets', () => {
  const names = (all: ReturnType<typeof folderTargets>) => all.map((x) => [x.target, x.reason]);
  it('Primary only for a message that lies in a folder or cannot go there, then the folders in their order', () => {
    expect(names(folderTargets([mail('x')], OWN, spots({ x: { primary: true, folders: [] } })))).toEqual([['A', null], ['B', null]]);
    expect(names(folderTargets([mail('x')], OWN, NOTHING_KNOWN))).toEqual([['A', null], ['B', null]]);
    expect(names(folderTargets([mail('x')], OWN, spots({ x: { primary: false, folders: ['A'] } })))).toEqual([['primary', null], ['B', null]]);
    expect(names(folderTargets([mail('x', ['a-archive'])], OWN, NOTHING_KNOWN))).toEqual([['primary', 'archived'], ['A', null], ['B', null]]);
    expect(names(folderTargets([mail('x', ['a-junk'])], OWN, NOTHING_KNOWN))).toEqual([['A', 'spam'], ['B', 'spam']]);
    expect(folderTargets([mail('x')], [], NOTHING_KNOWN)).toEqual([]);
    expect(folderTargets([mail('x', ['a-drafts'])], OWN, NOTHING_KNOWN)).toEqual([]);
  });
  it.each([['GUNLUK', 'A'], ['günlük', 'A'], ['ışık', 'B'], ['isik', 'B'], ['IŞIK', 'B']])('5: "%s" finds its folder', (typed, target) => {
    const all = folderTargets([mail('x')], OWN, NOTHING_KNOWN).map((x) => ({ ...x, label: x.name ?? '' }));
    expect(filterByText(all, typed).map((x) => x.target)).toEqual([target]);
  });
});
