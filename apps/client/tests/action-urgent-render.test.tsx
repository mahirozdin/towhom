// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P11 review r2 (P11-K2): the ≤ 50 ms optimistic-action feedback (docs/product/ux.md "Mail actions and undo";
// docs/benchmarks/performance-budget.md "Optimistic action feedback") missed its budget in Firefox and WebKit because
// the urgent update of an action re-rendered the whole workspace: the mailbox tree and the open
// message's reader, none of which an action changes in that update, and every list row. Expected: the update that
// shows an action's result (rows leave, flags flip) renders only the rows that changed (a flipped flag, a new position
// after a row left), and does not render the mailbox tree or the reader; the result is in the
// DOM before any scheduled (transition) work runs.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { SignedInMail } from '../src/features/mail/SignedInMail';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';
import type { UserFolderView } from '../src/store/userFolders';
import type { SmartBoxSource } from '../src/sync/smartBoxes';
import type { UserFolderSource } from '../src/sync/userFolders';

const renders = vi.hoisted(() => ({ tree: 0, reader: 0, rows: [] as string[] }));
vi.mock('../src/features/mail/MailboxTree', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/features/mail/MailboxTree')>();
  return { ...m, MailboxTree: (p: Parameters<typeof m.MailboxTree>[0]) => (renders.tree++, m.MailboxTree(p)) };
});
vi.mock('../src/features/mail/MessageReader', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/features/mail/MessageReader')>();
  return { ...m, MessageReader: (p: Parameters<typeof m.MessageReader>[0]) => (renders.reader++, m.MessageReader(p)) };
});
vi.mock('../src/features/mail/InboxRow', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/features/mail/InboxRow')>();
  return { ...m, InboxRowView: (p: Parameters<typeof m.InboxRowView>[0]) => (renders.rows.push(p.message.messageId), m.InboxRowView(p)) };
});

const flags = { seen: false, flagged: false, answered: false, draft: false };
const msg = (id: string, min: number): StoredMessage => ({
  messageId: id, accountId: 'acc-a', threadId: `t-${id}`, receivedAt: new Date(Date.UTC(2026, 11, 1, 9, min)).toISOString(),
  flags, size: 1, revision: 1, folderIds: ['a-in'], pending: false, importance: pendingImportance(),
  envelope: { sender: 'Ayşe Yılmaz <ayse@example.org>', subject: `Konu ${id}`, snippet: '' },
});
const ROWS = [msg('m1', 30), msg('m2', 20), msg('m3', 10)];

function fixture() {
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [{ accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' }],
    listMailboxFolders: (): MailboxFolder[] => [
      { accountId: 'acc-a', folderId: 'a-in', name: 'Inbox', role: 'inbox', unread: 3, total: 3 },
      { accountId: 'acc-a', folderId: 'a-ar', name: 'Archive', role: 'archive', unread: 0, total: 0 },
    ],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: () => ROWS,
    listMessages: () => ROWS,
    getSetting: () => 'manual',
    setSetting: () => undefined,
    getBody: () => ({ kind: 'text', text: 'Cached body' }),
    putBody: () => undefined,
    getParticipants: () => [],
    listFolders: () => [{ accountId: 'acc-a', folderId: 'a-in', name: 'Inbox', role: 'inbox' }],
    listThread: () => [ROWS[0]],
    listAttachments: () => [],
    enqueueAction: () => undefined,
    userFolderCounts: () => ({}),
    folderScanProgress: () => [],
    mailSpots: (...ids: never[]) => Object.fromEntries((ids[0] as unknown as string[]).map((id) => [id, { primary: true, folders: [] }])),
  };
  const store = {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  const bodySource: BodySource = () => Promise.resolve({ kind: 'text', content: 'Fetched' });
  return { store, bodySource };
}

const actEnv = (on: boolean) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = on;
};
let host: HTMLElement | null = null;
beforeEach(() => actEnv(true));
afterEach(() => {
  host?.remove();
  host = null;
  actEnv(true);
});
const settle = () => act(async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
});

const SHELL = { screen: 'mail', show: () => undefined, signOut: () => undefined, lockChanged: () => undefined } as const;
const ACTIONS = { noticeMs: 0 };
const SCREENER = { decide: () => Promise.reject(new Error('unused')) };
/** Two folders of the user (P26.06): the list Primary, and a server that takes moves. */
const own = (folderId: string, position: number): UserFolderView => ({
  folderId, name: `Klasör ${folderId}`, icon: 'folder', color: 0, definition: '{"version":1,"senders":[],"cards":[],"except":{"senders":[],"rows":[]}}', editable: true, filtered: false,
  pausedAt: null, position, pinPosition: position, notify: false, revision: 1, conflicts: [],
});
const FOLDERS = {
  list: () => Promise.resolve([own('F', 1), own('G', 2)]), offer: () => Promise.resolve({ changes: ['place'], fields: [], limits: {}, history_days: 90 }),
  hold: () => Promise.resolve({ id: 'op', notPinned: [] }), answer: () => Promise.resolve({ id: 'op', notPinned: [] }), opened: () => undefined, onResult: () => () => undefined, temporary: false,
} as unknown as UserFolderSource;
const BOXES = { list: () => Promise.resolve([]) } as unknown as SmartBoxSource;

/** The workspace alone, or in the shipped shell, which keeps its notices (P22.02). */
async function mount(shell = false, folders = false) {
  const f = fixture();
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <I18nProvider locale="en">
      {shell ? <SignedInMail shell={SHELL} classification store={f.store} bodySource={f.bodySource} actions={ACTIONS} screener={SCREENER} smartBoxes={BOXES} {...(folders ? { userFolders: FOLDERS } : {})} />
        : <MailWorkspace classification store={f.store} bodySource={f.bodySource} width={1280} actions={ACTIONS} />}
    </I18nProvider>,
  ));
  await settle();
  const el = host;
  const q = (sel: string) => {
    const e = el.querySelector<HTMLElement>(sel);
    if (!e) throw new Error(`missing ${sel}`);
    return e;
  };
  await act(async () => q(`.tree-item[data-view="${folders ? 'primary' : 'all'}"]`).click());
  await settle();
  return { el, q, unmount: () => act(() => root.unmount()) };
}

/**
 * Clicks `sel` outside act, the way a browser delivers a user click, and returns the render counts of the update that
 * puts the action's result in the DOM: React flushes a click's (discrete) update in a microtask, before any task runs.
 */
async function urgentUpdate(q: (sel: string) => HTMLElement, sel: string, shown: () => boolean) {
  renders.tree = 0;
  renders.reader = 0;
  renders.rows = [];
  actEnv(false);
  q(sel).click();
  for (let i = 0; i < 5 && !shown(); i++) await Promise.resolve();
  const counts = { ...renders, rows: [...new Set(renders.rows)].sort(), shown: shown() };
  actEnv(true);
  await settle();
  return counts;
}

describe('P11-K2 an optimistic action re-renders only what it changes', () => {
  it.each([false, true])('archive from the reader: the row leaves; only the rows that moved up render, not the tree or the reader (in the shell: %s)', async (shell) => {
    const r = await mount(shell);
    await act(async () => r.q('.inbox-row[data-message-id="m1"]').click());
    await settle();
    expect(r.el.querySelector('.workspace-reader .reader-message[data-message-id="m1"]')).not.toBeNull();
    const counts = await urgentUpdate(r.q, '.workspace-reader .mail-actions [data-action="archive"]',
      () => r.el.querySelector('.inbox-row[data-message-id="m1"]') === null);
    expect(counts).toEqual({ shown: true, tree: 0, reader: 0, rows: ['m2', 'm3'] });
    await r.unmount();
  });

  it('a move to a folder of the user from the reader (P26.06): the same, neither the tree nor the reader', async () => {
    const r = await mount(true, true);
    await act(async () => r.q('.inbox-row[data-message-id="m1"]').click());
    await settle();
    await act(async () => r.q('.workspace-reader .mail-actions [data-action="move"]').click());
    await settle();
    const counts = await urgentUpdate(r.q, '[data-folder-move="F"]', () => r.el.querySelector('.inbox-row[data-message-id="m1"]') === null);
    expect(counts).toEqual({ shown: true, tree: 0, reader: 0, rows: ['m2', 'm3'] });
    expect(r.q('.move-question-title').textContent).toBe('Moved to Klasör F');
    await r.unmount();
  });

  it('star on a selection: the marker shows; only the starred row renders, not the other rows or the tree', async () => {
    const r = await mount();
    await act(async () => r.q('[data-select="m2"]').click());
    await act(async () => r.q('.mail-list .mail-actions [data-action="more"]').click());
    await settle();
    const counts = await urgentUpdate(r.q, '.mail-list .mail-actions [data-action="star"]',
      () => r.el.querySelector('.inbox-row[data-message-id="m2"][data-flagged="true"]') !== null);
    expect(counts).toEqual({ shown: true, tree: 0, reader: 0, rows: ['m2'] });
    await r.unmount();
  });
});
