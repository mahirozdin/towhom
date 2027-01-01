// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03c — Starred and Sent over every mailbox in the shipped app (docs/development/live-mvp/p22-design.md). Expected:
//   * they need no decision model;
//   * a row leaves only when its message is no longer in the view: archive keeps it (and the open message), removing the star,
//     deleting and Spam take it out of Starred at once, and it does not come back;
//   * Sent holds the sent mail of all mailboxes, newest first; a move leaves it, except where folders are labels (Gmail). P24.05: archive is
//     a move too: the provider takes an IMAP or JMAP message out of Sent, so its row leaves at once and not after the sync.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ActionRequest, leavesShown } from '../src/features/mail/mailActions';
import { pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { MailboxFolder } from '../src/store/mailboxes';
import { ACC, ACC2, cleanUpApps, mailbox, openApp, type Mail, type Net, settle } from './app-support';
import { folder } from './store-support';

cleanUpApps();
// what the last step started ends before the page goes
afterEach(() => act(settle));
afterEach(() => vi.restoreAllMocks());
const TIMEOUT = 30_000;

const mail = (id: string, minute: number, folders: string[]): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders, from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${id}`, seen: true,
});

async function start(view: 'starred' | 'sent') {
  const net: Net = { online: true, accounts: [ACC, ACC2] };
  const own = (p: string) => [folder(`${p}-inbox`, 'INBOX', 'inbox'), folder(`${p}-sent`, 'Sent', 'sent'), folder(`${p}-archive`, 'Archive', 'archive'), folder(`${p}-trash`, 'Trash', 'trash'), folder(`${p}-junk`, 'Junk', 'junk')];
  const a = mailbox(net, ACC, { folders: own('f'), mails: [mail('m-1', 50, ['f-inbox']), mail('m-2', 40, ['f-inbox']), mail('m-3', 30, ['f-inbox']), mail('m-s', 20, ['f-sent'])] });
  const b = mailbox(net, ACC2, { folders: own('g'), mails: [mail('n-1', 45, ['g-archive']), mail('n-s', 35, ['g-sent'])] });
  for (const [box, id] of [[a, 'm-1'], [a, 'm-2'], [a, 'm-3'], [b, 'n-1']] as const) {
    const m = box.feed.messages.get(id);
    if (m) box.feed.messages.set(id, { ...m, flags: { ...m.flags, flagged: true } });
  }
  const app = await openApp(net);
  const rows = () => [...app.el.querySelectorAll('.inbox-row')].map((x) => x.getAttribute('data-message-id'));
  const reading = () => app.el.querySelector('.reader-message')?.getAttribute('data-message-id');
  await app.until(() => rows().length >= 3);
  await app.press(`.tree-item[data-view="${view}"]`);
  await app.until(() => rows().length === (view === 'starred' ? 4 : 2));
  const act = async (action: string) => {
    await app.press(`.workspace-reader .mail-actions [data-action="${action}"]`);
  };
  return Object.assign(app, { a, b, rows, reading, act });
}

describe('Starred (P22.03c)', () => {
  it('opens without a decision model and shows starred mail of every folder and mailbox', async () => {
    const app = await start('starred');
    expect(app.el.querySelector('#workspace-list-title')?.textContent).toBe('Starred');
    expect(app.rows()).toEqual(['m-1', 'n-1', 'm-2', 'm-3']);
    expect(app.el.querySelector('#workspace-account-filter')).not.toBeNull();
  }, TIMEOUT);

  it('archive keeps the row and the open message', async () => {
    const app = await start('starred');
    await app.press('.inbox-row[data-message-id="m-2"]');
    await app.act('archive');
    expect(app.rows()).toEqual(['m-1', 'n-1', 'm-2', 'm-3']);
    await app.until(() => app.a.feed.messages.get('m-2')?.folder_ids[0] === 'f-archive');
    await app.settle();
    expect(app.rows()).toEqual(['m-1', 'n-1', 'm-2', 'm-3']);
    expect(app.reading()).toBe('m-2');
  }, TIMEOUT);

  it('removing the star takes the row out at once for good, and the next message opens; delete does too', async () => {
    const app = await start('starred');
    await app.press('.inbox-row[data-message-id="m-1"]');
    await app.act('unstar');
    expect(app.rows()).toEqual(['n-1', 'm-2', 'm-3']);
    await app.until(() => app.reading() === 'n-1');
    expect(app.reading()).toBe('n-1');
    await app.until(() => app.a.feed.messages.get('m-1')?.flags.flagged === false);
    await app.settle();
    expect(app.rows()).toEqual(['n-1', 'm-2', 'm-3']);
    await app.act('trash');
    expect(app.rows()).toEqual(['m-2', 'm-3']);
    await app.until(() => app.b.feed.messages.get('n-1')?.folder_ids[0] === 'g-trash');
    await app.settle();
    expect(app.rows()).toEqual(['m-2', 'm-3']);
  }, TIMEOUT);

  it('is empty in words', async () => {
    const app = await start('starred');
    for (const id of ['m-1', 'n-1', 'm-2', 'm-3']) await app.press(`[data-select="${id}"]`);
    await app.onTicked('unstar');
    await app.until(() => app.rows().length === 0);
    await app.until(() => app.el.querySelector('.inbox-empty') !== null);
    expect(app.el.querySelector('.inbox-empty h2')?.textContent).toBe('No starred messages.');
  }, TIMEOUT);
});

describe('Sent (P22.03c)', () => {
  it('shows the sent mail of both mailboxes; archive takes a row out at once and for good, the next one opens', async () => {
    const app = await start('sent');
    expect(app.rows()).toEqual(['n-s', 'm-s']);
    await app.press('.inbox-row[data-message-id="n-s"]');
    await app.act('archive');
    expect(app.rows()).toEqual(['m-s']);
    await app.until(() => app.b.feed.messages.get('n-s')?.folder_ids[0] === 'g-archive');
    await app.settle();
    expect(app.rows()).toEqual(['m-s']);
    await app.until(() => app.reading() === 'm-s');
    await app.act('trash');
    expect(app.rows()).toEqual([]);
  }, TIMEOUT);
});

describe('which action takes a message out of the view (P22.03c)', () => {
  const box = (accountId: string, folderId: string, role: MailboxFolder['role'], labels = false): MailboxFolder =>
    ({ accountId, folderId, name: folderId, role, unread: 0, total: 0, ...(labels ? { labels: true } : {}) });
  const FOLDERS = [
    box('imap', 'in', 'inbox'), box('imap', 'sent', 'sent'), box('imap', 'ar', 'archive'), box('imap', 'junk', 'junk'), box('imap', 'tr', 'trash'), box('imap', 'own', null),
    box('gm', 'g-in', 'inbox', true), box('gm', 'g-sent', 'sent', true), box('gm', 'g-all', 'all', true), box('gm', 'g-junk', 'junk', true), box('gm', 'g-tr', 'trash', true), box('gm', 'g-own', null, true),
  ];
  const m = (accountId: string, folderIds: string[]): StoredMessage => ({
    messageId: 'm', accountId, threadId: 't', receivedAt: '2026-12-20T09:00:00Z', flags: { seen: true, flagged: true, answered: false, draft: false },
    size: 1, revision: 1, folderIds, envelope: null, pending: false, importance: pendingImportance(),
  });
  const move = (targetFolderId: string, targetAccountId = 'imap') => ({ kind: 'move' as const, targets: { [targetAccountId]: targetFolderId } });
  const leavesView = (r: ActionRequest, view: 'starred' | 'sent', x: StoredMessage) => leavesShown(r, { view }, x, FOLDERS);
  it.each([
    ['archive', { kind: 'archive' as const }, [false, false], [true, false]],
    ['delete', { kind: 'trash' as const }, [true, true], [true, true]],
    ['unstar', { kind: 'set_flagged' as const, value: false }, [true, true], [false, false]],
    ['star', { kind: 'set_flagged' as const, value: true }, [false, false], [false, false]],
    ['mark read', { kind: 'set_read' as const, value: true }, [false, false], [false, false]],
  ])('%s', (_name, request, starred, sent) => {
    expect([leavesView(request, 'starred', m('imap', ['in'])), leavesView(request, 'starred', m('gm', ['g-in', 'g-all']))]).toEqual(starred);
    expect([leavesView(request, 'sent', m('imap', ['sent'])), leavesView(request, 'sent', m('gm', ['g-sent', 'g-all']))]).toEqual(sent);
  });
  it('a move, by mailbox', () => {
    expect(leavesView(move('own'), 'starred', m('imap', ['in']))).toBe(false);
    expect(leavesView(move('junk'), 'starred', m('imap', ['in']))).toBe(true);
    expect(leavesView(move('own'), 'sent', m('imap', ['sent']))).toBe(true);
    expect(leavesView(move('g-own', 'gm'), 'sent', m('gm', ['g-sent', 'g-all']))).toBe(false);
    expect(leavesView(move('g-junk', 'gm'), 'sent', m('gm', ['g-sent', 'g-all']))).toBe(true);
    // a folder of another mailbox: the message does not move
    expect(leavesView(move('own'), 'sent', m('gm', ['g-sent', 'g-all']))).toBe(false);
  });
});
