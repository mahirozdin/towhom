// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P11 review r1 (P11-R0-1): a flag change on the open message (star, mark read by the "open" preference, mark unread)
// must not reload its body. Expected: the HTML body fetched on open stays HTML (its frame, the Headers panel with the
// real headers), and opening a message fetches its body exactly once, also when mark-read fires right after opening.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { BodyInput } from '../src/store/bodyCache';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller, MessageBody } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const M: StoredMessage = {
  messageId: 'm1', accountId: 'acc-a', threadId: 't-m1', receivedAt: '2026-12-01T09:00:00Z',
  flags: { seen: false, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folderIds: ['a-in'],
  envelope: { sender: 'Ayşe Yılmaz <ayse@example.org>', subject: 'Fatura', snippet: '' }, pending: false, importance: pendingImportance(),
};
const HTML: MessageBody = {
  kind: 'html', content: '<p>Merhaba <strong>kalın</strong> dünya</p>',
  headers: [{ name: 'X-Test-Header', value: 'present' }],
};

/** A fake store: one unread message, a body cache, queued actions accepted. */
function fixture() {
  const bodies = new Map<string, BodyInput>();
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [{ accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' }],
    listMailboxFolders: (): MailboxFolder[] => [{ accountId: 'acc-a', folderId: 'a-in', name: 'Inbox', role: 'inbox', unread: 1, total: 1 }],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: () => [M],
    listMessages: () => [M],
    getSetting: () => null,
    setSetting: () => undefined,
    getBody: (id: string) => bodies.get(id) ?? null,
    putBody: (id: string, body: BodyInput) => void bodies.set(id, body),
    getParticipants: () => [],
    listFolders: () => [{ accountId: 'acc-a', folderId: 'a-in', name: 'Inbox', role: 'inbox' }],
    listThread: () => [M],
    listAttachments: () => [],
    enqueueAction: () => undefined,
  };
  const store = {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  const fetches: string[] = [];
  const bodySource: BodySource = (_a, id, signal) => {
    fetches.push(id);
    return new Promise((resolve, reject) => {
      const h = setTimeout(() => resolve(HTML), 10);
      signal?.addEventListener('abort', () => {
        clearTimeout(h);
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  };
  return { store, bodySource, fetches };
}

let host: HTMLElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});
const settle = () => act(async () => {
  for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
});

async function mountAndOpen(markReadDelayMs?: number) {
  const f = fixture();
  host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <I18nProvider locale="en">
      <MailWorkspace classification store={f.store} bodySource={f.bodySource} width={1280} actions={markReadDelayMs === undefined ? {} : { markReadDelayMs }} />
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
  const row = el.querySelector<HTMLElement>('.inbox-row[data-message-id="m1"]');
  if (!row) throw new Error('no row');
  await act(async () => row.click());
  await settle();
  const frame = () => el.querySelector<HTMLIFrameElement>('.workspace-reader .reader-message iframe');
  return { el, click, frame, fetches: f.fetches, unmount: () => act(() => root.unmount()) };
}

describe('P11-R0-1 flag changes keep the open message body', () => {
  it('fetches once on open even though the "open" preference marks it read at once, and the body stays HTML', async () => {
    const r = await mountAndOpen();
    expect(r.fetches).toEqual(['m1']);
    expect(r.frame()?.getAttribute('srcdoc')).toContain('<strong>kalın</strong>');
    await r.click('.workspace-reader [data-action="more"]');
    await r.click('.workspace-reader [data-action="headers"]');
    expect(r.el.querySelector('.workspace-reader .reader-headers')?.textContent).toContain('X-Test-Header');
    await r.unmount();
  });

  it('starring and marking unread the open message keep its HTML body and headers', async () => {
    const r = await mountAndOpen();
    await r.click('.workspace-reader [data-action="star"]');
    await r.click('.workspace-reader [data-action="unread"]');
    expect(r.frame()?.getAttribute('srcdoc')).toContain('<strong>kalın</strong>');
    expect(r.fetches).toEqual(['m1']);
    await r.click('.workspace-reader [data-action="more"]');
    await r.click('.workspace-reader [data-action="headers"]');
    expect(r.el.querySelector('.workspace-reader .reader-headers')?.textContent).toContain('X-Test-Header');
    await r.unmount();
  });
});
