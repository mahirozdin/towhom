// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P11.12: the automatic mark-read on open is a quiet action and must not touch user-owned state. Expected (docs/product/
// ux.md "Known gaps"): ticking three rows and then opening a fourth unread row keeps the three ticked rows, the
// ActionBar stays and still reads "Selected: 3", while the opened row does become read. An explicit action still clears.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const msg = (n: number, subject: string): StoredMessage => ({
  messageId: `m${n}`, accountId: 'acc-a', threadId: `t-m${n}`, receivedAt: `2026-12-0${n}T09:00:00Z`,
  flags: { seen: false, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folderIds: ['a-in'],
  envelope: { sender: `Gönderen ${n} <g${n}@example.org>`, subject, snippet: '' }, pending: false, importance: pendingImportance(),
});
type Queued = { kind: string; messageIds: string[]; value?: unknown };

/** A fake store: four unread messages; a queued set_read/set_flagged is projected locally, like the real store. */
function fixture() {
  let MESSAGES = [msg(4, 'Dördüncü'), msg(3, 'Üçüncü'), msg(2, 'İkinci'), msg(1, 'Birinci')];
  const enqueued: Queued[] = [];
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [{ accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' }],
    listMailboxFolders: (): MailboxFolder[] => [{ accountId: 'acc-a', folderId: 'a-in', name: 'Inbox', role: 'inbox', unread: 4, total: 4 }],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: () => MESSAGES,
    listMessages: () => MESSAGES,
    getSetting: () => null,
    setSetting: () => undefined,
    getBody: () => ({ kind: 'text', text: 'gövde' }),
    putBody: () => undefined,
    getParticipants: () => [],
    listFolders: () => [{ accountId: 'acc-a', folderId: 'a-in', name: 'Inbox', role: 'inbox' }],
    listThread: (...a: never[]) => MESSAGES.filter((m) => m.threadId === (a[0] as unknown as string)),
    listAttachments: () => [],
    enqueueAction: (...a: never[]) => {
      const q = a[0] as unknown as Queued;
      enqueued.push(q);
      const key = q.kind === 'set_read' ? 'seen' : q.kind === 'set_flagged' ? 'flagged' : null;
      if (key) MESSAGES = MESSAGES.map((m) => (q.messageIds.includes(m.messageId) ? { ...m, flags: { ...m.flags, [key]: q.value === true } } : m));
    },
  };
  const store = {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  const bodySource: BodySource = () => Promise.resolve({ kind: 'text', content: 'gövde', headers: [] });
  return { store, bodySource, enqueued };
}

let host: HTMLElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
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
      <MailWorkspace classification store={f.store} bodySource={f.bodySource} width={1280} actions={{}} />
    </I18nProvider>,
  ));
  await settle();
  const el = host;
  const click = async (sel: string) => {
    const b = el.querySelector<HTMLElement>(sel);
    if (!b) throw new Error(`missing ${sel}`);
    await act(async () => b.click());
    await settle();
  };
  const ticked = () => [...el.querySelectorAll<HTMLInputElement>('.inbox-select')].filter((c) => c.checked).map((c) => c.dataset.select);
  const count = () => el.querySelector('.mail-actions [data-count="selected"]')?.textContent ?? null;
  return { el, click, ticked, count, enqueued: f.enqueued, unmount: () => act(() => root.unmount()) };
}

describe('P11.12 automatic mark-read keeps the multi-selection', () => {
  it('ticking three rows and opening a fourth unread row keeps the three ticked and the ActionBar', async () => {
    const r = await mount();
    await r.click('.inbox-select[data-select="m1"]');
    await r.click('.inbox-select[data-select="m2"]');
    await r.click('.inbox-select[data-select="m3"]');
    expect(r.ticked().sort()).toEqual(['m1', 'm2', 'm3']);
    expect(r.count()).toContain('3');

    await r.click('.inbox-row[data-message-id="m4"]');
    // the "open" preference (default) marks it read at once: the quiet action ran on m4 only
    expect(r.el.querySelector('.inbox-row[data-message-id="m4"]')?.getAttribute('data-unread')).toBe('false');
    expect(r.enqueued.map((q) => [q.kind, q.messageIds, q.value])).toEqual([['set_read', ['m4'], true]]);
    expect(r.ticked().sort()).toEqual(['m1', 'm2', 'm3']);
    expect(r.count()).toContain('3');
    await r.unmount();
  });

  it('an explicit action on the selection still clears it', async () => {
    const r = await mount();
    await r.click('.inbox-select[data-select="m1"]');
    await r.click('.inbox-select[data-select="m2"]');
    await r.click('.mail-actions [data-action="more"]');
    await r.click('.mail-actions [data-action="star"]');
    expect(r.ticked()).toEqual([]);
    expect(r.count()).toBeNull();
    await r.unmount();
  });
});
