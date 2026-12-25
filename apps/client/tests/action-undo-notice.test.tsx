// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P20.09b acceptance in the workspace (docs/development/live-mvp/p20-trust.md, ADR-0031): after Undo the notice says
// what the store really restored. A message still in Trash is never "Undone", also when the store fails.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';

/** The store's answer to `undoAction`. */
let undo: () => unknown = () => undefined;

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
      { accountId: 'acc-a', folderId: 'a-tr', name: 'Trash', role: 'trash', unread: 0, total: 0 },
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
    undoAction: () => undo(),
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

async function mount() {
  const f = fixture();
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <I18nProvider locale="en">
      <MailWorkspace classification store={f.store} bodySource={f.bodySource} width={1280} actions={{ noticeMs: 0 }} />
    </I18nProvider>,
  ));
  await settle();
  const el = host;
  const q = (sel: string) => {
    const e = el.querySelector<HTMLElement>(sel);
    if (!e) throw new Error(`missing ${sel}`);
    return e;
  };
  await act(async () => q('.tree-item[data-view="all"]').click());
  await settle();
  return { el, q, unmount: () => act(() => root.unmount()) };
}

describe('the undo notice of the workspace (P20.09)', () => {
  const cases: [string, () => unknown, string][] = [
    // it left the device: the provider still has it in Trash, the way back is only queued
    ['sent before, on its way back', () => ({ outcome: 'compensated', actions: [{ messageIds: ['m2'] }] }), '1 message is being moved back.'],
    ['cancelled on the device', () => ({ outcome: 'cancelled', actions: [] }), 'Undone'],
    ['nothing restored', () => ({ outcome: 'compensated', actions: [] }), 'Could not be undone. 1 message is in Trash.'],
    ['store failure', () => Promise.reject(new Error('disk full')), 'Could not be undone. 1 message is in Trash.'],
  ];
  for (const [name, answer, expected] of cases) {
    it(name, async () => {
      undo = answer;
      const r = await mount();
      await act(async () => r.q('[data-select="m2"]').click());
      await settle();
      await act(async () => r.q('.mail-list .mail-actions [data-action="trash"]').click());
      await settle();
      expect(r.q('.mail-notice [role="status"]').textContent).toBe('Moved to Trash: 1 messages');
      await act(async () => r.q('[data-action="undo"]').click());
      await settle();
      expect(r.q('.mail-notice [role="status"]').textContent).toBe(expected);
      await r.unmount();
    });
  }
});
