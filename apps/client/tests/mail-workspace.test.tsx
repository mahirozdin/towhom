// SPDX-License-Identifier: AGPL-3.0-only
// P11.02 acceptance — UX-02 All Inbox and provider folders, responsive layouts. Expected behaviour from
// docs/product/ux.md (UX-02: "Correct list against provider state; mailbox identity visible; virtual vs physical
// clearly distinguished"; design system: "desktop three panes (sidebar, message list, reader) with resize/collapse;
// tablet adaptive two panes; phone navigation stack … a non-gesture alternative for every gesture"; RTL; compact /
// comfortable density) and docs/product/smart-boxes.md ("Physical mailbox ≠ virtual box"; System group: Sent, Drafts,
// Archive, Spam/Junk, Trash, provider-specific folders; Spam and Trash excluded from Important):
//   * every active mailbox lists its provider folders with the provider's own names, roles and unread counts, which
//     follow optimistic actions (the list a user sees matches what the provider will hold);
//   * All Inbox is every message in a provider inbox of an active mailbox, whatever the model decided;
//   * a provider folder lists exactly the messages the provider has there (optimistic moves included);
//   * the tree keeps virtual views and provider folders in separate, labelled sections, each item marked by kind,
//     each mailbox under its own identity — even when a provider folder is called "Important";
//   * the undo notice says "Undone" only when every message is back; else it names the folder they are in (P20.09,
//     docs/development/live-mvp/p20-trust.md);
//   * ≥ 1024 px three panes, 640–1023 px two panes, < 640 px one pane at a time with Back buttons.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ActionNoticeBar } from '../src/features/mail/MailActions';
import type { ActionRequest, UndoResult } from '../src/features/mail/mailActions';
import { MailboxTree, buildMailboxTree, type MailboxSelection } from '../src/features/mail/MailboxTree';
import { LAYOUT_BREAKPOINTS, paneLayout, visiblePanes } from '../src/features/mail/layout';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { buildLayoutStylesheet } from '../src/design';
import type { ClassificationInput, ImportanceDecision, MailboxAccount } from '../src/store/importance';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import { MemoryKeyStore } from '../src/store/keyStore';
import { type MailboxFolder, sortFolders } from '../src/store/mailboxes';
import type { LocalProfile } from '../src/store/profile';
import { account, folder, memDb, message } from './store-support';

const P: LocalProfile = { instanceId: 'https://mail.example.org', organizationId: 'org-1' };
const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (i: number) => new Date(T0 + i * 60_000).toISOString();
const NOW = '2026-12-09T10:00:00.000Z';
const ids = (rows: readonly StoredMessage[]) => rows.map((m) => m.messageId);
const result = (messageId: string, decision: ImportanceDecision): ClassificationInput =>
  ({ messageId, decision, reasons: [], score: decision === 'pending' ? null : 0.9, modelVersion: 'dm-1', revision: 1 });

/**
 * A: Gmail-like (inbox, a provider folder literally called "Important", sent, archive, spam, trash, a user folder),
 * B: generic (inbox only), C: disabled. `s` = seen.
 *   A inbox: a1 important, a2 not_important (s), a3 needs_review, a4 no result   A "Important" folder: a1 too (label)
 *   A archive: a5 (s)   A spam: a6   A user folder "Projeler/2026": a7
 *   B inbox: b1 not_important     C inbox: c1
 */
async function fixture() {
  const store = await LocalStore.open({ db: await memDb(), profile: P, keyStore: new MemoryKeyStore() });
  await store.upsertAccount({ ...account('acc-a'), provider_preset: 'gmail' });
  await store.upsertAccount({ ...account('acc-b'), provider_preset: 'generic' });
  await store.upsertAccount({ ...account('acc-c'), provider_preset: 'gmail', connection_state: 'disabled' });
  await store.upsertFolders('acc-a', [
    folder('a-tr', 'Çöp Kutusu', 'trash'), folder('a-user', 'Projeler/2026'), folder('a-in', 'Gelen Kutusu', 'inbox'),
    folder('a-imp', 'Önemli', 'important'), folder('a-sent', 'Gönderilmiş', 'sent'), folder('a-ar', 'Arşiv', 'archive'),
    folder('a-junk', 'Spam', 'junk'), folder('a-akt', 'Aktarılanlar'),
  ]);
  await store.upsertFolders('acc-b', [folder('b-in', 'INBOX', 'inbox')]);
  await store.upsertFolders('acc-c', [folder('c-in', 'INBOX', 'inbox')]);
  const seen = { seen: true, flagged: false, answered: false, draft: false };
  await store.upsertMessages('acc-a', [
    message('a1', iso(10), ['a-in', 'a-imp']), message('a2', iso(9), ['a-in'], { flags: seen }), message('a3', iso(8), ['a-in']),
    message('a4', iso(7), ['a-in']), message('a5', iso(6), ['a-ar'], { flags: seen }), message('a6', iso(5), ['a-junk']),
    message('a7', iso(4), ['a-user']),
  ]);
  await store.upsertMessages('acc-b', [message('b1', iso(20), ['b-in'])]);
  await store.upsertMessages('acc-c', [message('c1', iso(30), ['c-in'])]);
  await store.applyClassifications('acc-a', [result('a1', 'important'), result('a2', 'not_important'), result('a3', 'needs_review')]);
  await store.applyClassifications('acc-b', [result('b1', 'not_important')]);
  return store;
}

const folderRow = (rows: readonly MailboxFolder[], id: string) => rows.find((f) => f.folderId === id);

describe('provider folders and All Inbox — store (UX-02)', () => {
  it('lists the folders of every active mailbox with provider names, roles, unread and total counts', async () => {
    const store = await fixture();
    const rows = await store.listMailboxFolders();
    expect(rows.map((f) => f.folderId)).toEqual([
      'a-in', 'a-imp', 'a-sent', 'a-ar', 'a-junk', 'a-tr', 'a-akt', 'a-user', 'b-in',
    ]);
    expect(folderRow(rows, 'a-in')).toEqual({ accountId: 'acc-a', folderId: 'a-in', name: 'Gelen Kutusu', role: 'inbox', unread: 3, total: 4, labels: true });
    expect(folderRow(rows, 'a-ar')).toMatchObject({ name: 'Arşiv', role: 'archive', unread: 0, total: 1 });
    expect(folderRow(rows, 'a-user')).toMatchObject({ name: 'Projeler/2026', role: null, unread: 1, total: 1 });
    expect(folderRow(rows, 'a-tr')).toMatchObject({ unread: 0, total: 0 });
    expect(rows.some((f) => f.accountId === 'acc-c')).toBe(false);
  });

  it('folder counts and lists follow optimistic actions, so they match what the provider will hold', async () => {
    const store = await fixture();
    await store.enqueueAction({ accountId: 'acc-a', kind: 'set_read', value: true, messageIds: ['a3'] }, NOW);
    await store.enqueueAction({ accountId: 'acc-a', kind: 'move', targetFolderId: 'a-ar', messageIds: ['a4'] }, NOW);
    const rows = await store.listMailboxFolders();
    expect(folderRow(rows, 'a-in')).toMatchObject({ unread: 1, total: 3 });
    expect(folderRow(rows, 'a-ar')).toMatchObject({ unread: 1, total: 2 });
    expect(ids(await store.listMessages({ accountId: 'acc-a', folderId: 'a-in' }))).toEqual(['a1', 'a2', 'a3']);
    expect(ids(await store.listMessages({ accountId: 'acc-a', folderId: 'a-ar' }))).toEqual(['a4', 'a5']);
  });

  it('All Inbox is every inbox message of every active mailbox, whatever the model decided; nothing outside the inbox', async () => {
    const store = await fixture();
    expect(ids(await store.listInbox({ view: 'all' }))).toEqual(['b1', 'a1', 'a2', 'a3', 'a4']);
    expect(ids(await store.listInbox({ view: 'all', accountId: 'acc-b' }))).toEqual(['b1']);
    expect(ids(await store.listInbox({ view: 'all', limit: 2, before: { receivedAt: iso(10), messageId: 'a1' } }))).toEqual(['a2', 'a3']);
    expect(await store.listActions()).toEqual([]);
  });

  it('a mailbox whose messages were removed keeps its folders, at zero', async () => {
    const store = await fixture();
    await store.removeMessages(['b1']);
    expect(folderRow(await store.listMailboxFolders(), 'b-in')).toMatchObject({ unread: 0, total: 0 });
  });
});

describe('folder order', () => {
  const f = (folderId: string, name: string, role: MailboxFolder['role']): MailboxFolder =>
    ({ accountId: 'x', folderId, name, role, unread: 0, total: 0 });

  it('system roles first in a fixed order, then the provider-specific folders by name (locale-aware, stable)', () => {
    const out = sortFolders([
      f('5', 'zeta', null), f('1', 'Trash', 'trash'), f('2', 'Çalışma', null), f('3', 'INBOX', 'inbox'), f('4', 'All Mail', 'all'),
      f('6', 'Sent', 'sent'), f('7', 'Drafts', 'drafts'), f('8', 'Starred', 'flagged'), f('9', 'Junk', 'junk'), f('10', 'Archive', 'archive'),
      f('11', 'Important', 'important'), f('12', 'alpha', null), f('13', 'alpha', null),
    ]);
    expect(out.map((x) => x.folderId)).toEqual(['3', '8', '11', '7', '6', '10', '4', '9', '1', '12', '13', '2', '5']);
  });
});

const ACCOUNTS: MailboxAccount[] = [
  { accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' },
  { accountId: 'acc-b', providerPreset: 'gmail', connectionState: 'auth_required' },
];
const FOLDERS: MailboxFolder[] = [
  { accountId: 'acc-a', folderId: 'a-in', name: 'Gelen Kutusu', role: 'inbox', unread: 3, total: 4 },
  { accountId: 'acc-a', folderId: 'a-imp', name: 'Important', role: 'important', unread: 1, total: 1 },
  { accountId: 'acc-a', folderId: 'a-user', name: 'Projeler/2026', role: null, unread: 0, total: 2 },
  { accountId: 'acc-b', folderId: 'b-in', name: 'INBOX', role: 'inbox', unread: 2, total: 2 },
  { accountId: 'acc-z', folderId: 'z-in', name: 'INBOX', role: 'inbox', unread: 9, total: 9 },
];

describe('mailbox tree — virtual views vs provider folders (UX-02)', () => {
  it('builds a views section, the provider folders that no view shows, and one entry per active mailbox, with All Inbox unread = sum of inbox unread', () => {
    const tree = buildMailboxTree(ACCOUNTS, FOLDERS, { importantUnread: 1, review: 4 }, new Map([['acc-a', 'gmail 1'], ['acc-b', 'gmail 2']]), true);
    expect(tree.views.map((v) => [v.view, v.count])).toEqual([['primary', 0], ['all', 5], ['starred', 0], ['sent', 0], ['archive', 0], ['junk', 0], ['trash', 0]]);
    expect(tree.focus.map((v) => [v.view, v.count])).toEqual([['important', 1], ['review', 4]]);
    expect(tree.groups.map((g) => [g.name, g.members.map((m) => m.folderId), g.unread])).toEqual([['Important', ['a-imp'], 1], ['Projeler/2026', ['a-user'], 0]]);
    expect(tree.accounts).toEqual([
      { accountId: 'acc-a', label: 'gmail 1', connectionState: 'connected' }, { accountId: 'acc-b', label: 'gmail 2', connectionState: 'auth_required' },
    ]);
  });

  const render = (locale: Locale, selected: MailboxSelection) => renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <MailboxTree tree={buildMailboxTree(ACCOUNTS, FOLDERS, { importantUnread: 1, review: 0 }, new Map([['acc-a', 'gmail 1'], ['acc-b', 'gmail 2']]), true)}
        selected={selected} onSelect={() => undefined} />
    </I18nProvider>,
  );

  it('marks every item by kind; a provider folder named "Important" stays a provider folder', () => {
    const html = render('en', { kind: 'view', view: 'important' });
    expect(html).toMatch(/<section[^>]*data-section="views"/);
    expect(html).toContain('Focus');
    expect(html).toContain('never move or change mail at your provider');
    expect(html.match(/data-kind="view"/g)).toHaveLength(9); // Primary since P26.01
    expect(html.match(/data-kind="group"/g)).toHaveLength(2);
    expect(html).toMatch(/<button[^>]*data-kind="group"[^>]*data-folder-id="a-imp"[^>]*>.*?Important.*?Provider folder/);
    expect(html).toMatch(/<button[^>]*data-kind="view"[^>]*data-view="important"[^>]*aria-current="page"/);
    expect(html).not.toMatch(/data-kind="group"[^>]*aria-current/);
    // a zero count is not shown; a non-zero one is announced
    expect(html).not.toContain('data-count="review"');
    expect(html).toContain('>1 unread<');
  });

  it('shows each mailbox under its own identity and a mailbox that is not syncing', () => {
    const html = render('en', { kind: 'group', key: 'role:important' });
    expect(html).toMatch(/<section[^>]*data-section="accounts"[^>]*aria-labelledby="[^"]+".*data-account="acc-a"/);
    expect(html).toContain('gmail 1');
    expect(html).toContain('gmail 2');
    expect(html).toMatch(/data-account="acc-b"[^>]*data-state="auth_required"/);
    expect(html).toContain('Needs sign-in');
    expect(html).toMatch(/<button[^>]*data-folder-id="a-imp"[^>]*aria-current="page"/);
    expect(html).not.toContain('z-in');
  });

  it('is fully translated in Turkish', () => {
    const html = render('tr', { kind: 'view', view: 'all' });
    expect(html).toContain('Odak');
    expect(html).toContain('Tüm Gelen Kutusu');
    expect(html).toContain('Sağlayıcı klasörü');
    expect(html).toContain('Oturum açılması gerekiyor');
    expect(html).toContain('>1 okunmamış<');
  });
});

describe('undo notice (P20.09)', () => {
  const box = (accountId: string, folderId: string, name: string, role: MailboxFolder['role']): MailboxFolder =>
    ({ accountId, folderId, name, role, unread: 0, total: 0, ...(accountId === 'acc-a' ? { labels: true } : {}) });
  const FOLDERS = [
    box('acc-a', 'a-in', 'Inbox', 'inbox'), box('acc-a', 'a-tr', 'Trash', 'trash'), box('acc-a', 'a-all', 'All Mail', 'all'),
    box('acc-a', 'a-user', 'Projects', null), box('acc-b', 'b-ar', 'Old mail', 'archive'), box('acc-b', 'b-all', 'Everything', 'all'),
  ];
  const text = (request: ActionRequest, undo: UndoResult, locale: Locale = 'en', folders = FOLDERS) => {
    const html = renderToStaticMarkup(
      <I18nProvider locale={locale}>
        <ActionNoticeBar notice={{ phase: 'undone', result: { request, total: undo.undone + undo.notUndone, queued: [], failed: [] }, undo }}
          folders={folders} onUndo={() => undefined} onDismiss={() => undefined} />
      </I18nProvider>,
    );
    return /<p role="status"[^>]*>(.*?)<\/p>/.exec(html)?.[1];
  };
  const left = (count: number, accountId = 'acc-a') => ({ accountId, count });

  it('says "Undone" only when every message is back', () => {
    expect(text({ kind: 'trash' }, { undone: 2, notUndone: 0, movingBack: 0, left: [] })).toBe('Undone');
  });

  it('never says "Undone" for messages whose way back is only queued', () => {
    const sent = (undone: number, notUndone: number): UndoResult =>
      ({ undone, notUndone, movingBack: undone, left: notUndone > 0 ? [left(notUndone)] : [] });
    expect(text({ kind: 'trash' }, sent(1, 0))).toBe('1 message is being moved back.');
    expect(text({ kind: 'trash' }, sent(2, 0))).toBe('2 messages are being moved back.');
    expect(text({ kind: 'trash' }, sent(2, 1))).toBe('2 of 3 messages are being moved back. 1 message is in Trash.');
    expect(text({ kind: 'trash' }, sent(1, 0), 'tr')).toBe('1 ileti geri taşınıyor.');
    expect(text({ kind: 'trash' }, sent(2, 1), 'tr')).toBe('3 iletinin 2 tanesi geri taşınıyor. 1 ileti şu klasörde: Trash.');
  });

  it('names Trash when nothing could be undone', () => {
    expect(text({ kind: 'trash' }, { undone: 0, notUndone: 3, movingBack: 0, left: [left(3)] })).toBe('Could not be undone. 3 messages are in Trash.');
    expect(text({ kind: 'trash' }, { undone: 0, notUndone: 1, movingBack: 0, left: [left(1)] })).toBe('Could not be undone. 1 message is in Trash.');
    expect(text({ kind: 'trash' }, { undone: 0, notUndone: 1, movingBack: 0, left: [left(1)] }, 'tr')).toBe('Geri alınamadı. 1 ileti şu klasörde: Trash.');
  });

  it('counts a partial undo and names the folder of the rest', () => {
    expect(text({ kind: 'trash' }, { undone: 2, notUndone: 1, movingBack: 0, left: [left(1)] })).toBe('2 of 3 undone. 1 message is in Trash.');
    expect(text({ kind: 'trash' }, { undone: 2, notUndone: 1, movingBack: 0, left: [left(1)] }, 'tr')).toBe('3 iletinin 2 tanesi geri alındı. 1 ileti şu klasörde: Trash.');
  });

  it('archive names Archive, else All Mail, per mailbox; a move names the chosen folder', () => {
    expect(text({ kind: 'archive' }, { undone: 0, notUndone: 3, movingBack: 0, left: [left(2), left(1, 'acc-b')] }))
      .toBe('Could not be undone. 2 messages are in All Mail. 1 message is in Old mail.');
    expect(text({ kind: 'move', targets: { 'acc-a': 'a-user' } }, { undone: 0, notUndone: 1, movingBack: 0, left: [left(1)] }))
      .toBe('Could not be undone. 1 message is in Projects.');
  });

  it('a move over two mailboxes: the same name once with the sum, and the label that stays by the folder of its mailbox (P24.04)', () => {
    const request = { kind: 'move' as const, targets: { 'acc-a': 'a-user', 'acc-b': 'b-user' } };
    const both = [...FOLDERS, box('acc-b', 'b-user', 'Projects', null)];
    expect(text(request, { undone: 0, notUndone: 3, movingBack: 0, left: [left(2), left(1, 'acc-b')] }, 'en', both))
      .toBe('Could not be undone. 3 messages are in Projects.');
    expect(text(request, { undone: 3, notUndone: 0, movingBack: 3, left: [], labelStays: ['acc-a'] }, 'en', both))
      .toBe('3 messages are being moved back. The label Projects cannot be removed and stays.');
  });

  it('names no folder when none is known or the action moved nothing', () => {
    expect(text({ kind: 'trash' }, { undone: 0, notUndone: 1, movingBack: 0, left: [left(1, 'acc-b')] })).toBe('Could not be undone.');
    expect(text({ kind: 'set_read', value: true }, { undone: 0, notUndone: 1, movingBack: 0, left: [left(1)] })).toBe('Could not be undone.');
  });
});

describe('responsive layouts (three / two / one pane)', () => {
  it('chooses the layout from the width at the breakpoints', () => {
    expect(LAYOUT_BREAKPOINTS).toEqual({ two: 640, three: 1024 });
    expect(paneLayout(1440)).toBe('three');
    expect(paneLayout(1024)).toBe('three');
    expect(paneLayout(1023)).toBe('two');
    expect(paneLayout(640)).toBe('two');
    expect(paneLayout(639)).toBe('one');
    expect(paneLayout(320)).toBe('one');
    expect(paneLayout(0)).toBe('one');
    expect(paneLayout(Number.NaN)).toBe('one');
  });

  it('three panes show sidebar, list and reader; collapsing the sidebar leaves list and reader', () => {
    expect(visiblePanes('three', 'list', true)).toEqual({ sidebar: true, list: true, reader: true });
    expect(visiblePanes('three', 'reader', false)).toEqual({ sidebar: false, list: true, reader: true });
  });

  it('two panes keep list and reader; the open sidebar lies over both (P22.02)', () => {
    expect(visiblePanes('two', 'list', true)).toEqual({ sidebar: true, list: true, reader: true });
    expect(visiblePanes('two', 'reader', false)).toEqual({ sidebar: false, list: true, reader: true });
  });

  it('one pane is a navigation stack: exactly one pane per stage', () => {
    expect(visiblePanes('one', 'nav', false)).toEqual({ sidebar: true, list: false, reader: false });
    expect(visiblePanes('one', 'list', true)).toEqual({ sidebar: false, list: true, reader: false });
    expect(visiblePanes('one', 'reader', true)).toEqual({ sidebar: false, list: false, reader: true });
  });

  it('the layout stylesheet uses density tokens and logical properties only (RTL mirrors without overrides)', () => {
    const css = buildLayoutStylesheet();
    expect(css).toContain('.workspace[data-layout="three"]');
    expect(css).toContain('.workspace[data-layout="two"]');
    expect(css).toContain('.workspace[data-layout="one"]');
    expect(css).toContain('var(--density-pane-gap)');
    expect(css).toContain('var(--density-row-padding-x)');
    expect(css).not.toMatch(/\b(margin|padding|border)-(left|right)\b|\b(left|right)\s*:|text-align:\s*(left|right)/);
  });
});
