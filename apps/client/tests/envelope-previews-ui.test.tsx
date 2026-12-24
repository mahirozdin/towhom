// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P20.08 acceptance, screen part (ADR-0032): the list tells which rows are on screen, the open message first, so their
// previews are fetched before the others. While a preview is pending the screen shows nothing in its place, neither "no
// preview" nor "no attachments"; when it arrives, the message that is already open shows its attachments.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { loadReplyContext } from '../src/features/mail/replyContext';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { MessageEnvelope, StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const headers = (n: number): MessageEnvelope => ({ sender: `Ayşe ${n} <a${n}@example.org>`, subject: `Konu ${n}`, snippet: '' });
const complete = (n: number): MessageEnvelope => ({
  ...headers(n), snippet: `Özet ${n}`, hasAttachments: true,
  attachments: [{ partId: '2', filename: 'Teklif.pdf', mimeType: 'application/pdf', size: 9 }],
});
const msg = (n: number): StoredMessage => ({
  messageId: `m${n}`, accountId: 'acc-a', threadId: `t-m${n}`, receivedAt: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(),
  flags: { seen: true, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folderIds: ['a-in'],
  envelope: headers(n), pending: false, importance: pendingImportance(),
});
const bodySource: BodySource = () => Promise.resolve({ kind: 'text', content: 'gövde', headers: [] });

function fixture(count: number) {
  let rows = Array.from({ length: count }, (_, i) => msg(count - i));
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [{ accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' }],
    listMailboxFolders: () => [],
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: () => rows,
    getMessage: (id: never) => rows.find((m) => m.messageId === id) ?? null,
    getSetting: () => null,
    getBody: () => 'gövde',
    getParticipants: () => [],
    listFolders: () => [],
    listThread: () => [],
  };
  const store = {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
  const preview = (n: number) => { rows = rows.map((m) => (m.messageId === `m${n}` ? { ...m, envelope: complete(n) } : m)); };
  return { store, preview };
}

it('names the rows on screen, the open message first, and fills in a preview that arrives while it is open', async () => {
  const f = fixture(49);
  const onVisible = vi.fn<(ids: readonly string[]) => void>();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (refreshKey: number) => act(async () => {
    root.render(
      <I18nProvider locale="en">
        <MailWorkspace store={f.store} bodySource={bodySource} width={1280} refreshKey={refreshKey} onVisible={onVisible} />
      </I18nProvider>,
    );
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
  });
  await render(0);
  const shown = onVisible.mock.lastCall?.[0] ?? [];
  expect(shown[0]).toBe('m49');
  expect(shown.length).toBeGreaterThan(5);
  expect(shown.length).toBeLessThan(30); // the rows on screen, not the whole list
  const row = host.querySelector<HTMLElement>('.inbox-row[data-message-id="m45"]');
  expect(row?.textContent).toBe('Ayşe 45 <a45@example.org>Konu 45');

  await act(async () => {
    row?.click();
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
  });
  expect(onVisible.mock.lastCall?.[0].slice(0, 2)).toEqual(['m45', 'm49']);
  expect(host.querySelector('.reader')?.textContent).toContain('Konu 45');
  expect(host.querySelector('.reader')?.textContent).not.toMatch(/attachment/i);

  f.preview(45);
  await render(1);
  expect(host.querySelector('.reader')?.textContent).toContain('Teklif.pdf');
  expect(host.querySelector('.inbox-row[data-message-id="m45"] .inbox-snippet')?.textContent).toBe('Özet 45');
  await act(async () => root.unmount());
  host.remove();
});

it('a forward started from a row without its preview offers the attachments the store knows by now', async () => {
  const f = fixture(1);
  const stale = msg(1);
  f.preview(1);
  const { original } = await loadReplyContext(f.store, bodySource, stale, 'forward');
  expect(original.attachments).toEqual([{ partId: '2', filename: 'Teklif.pdf', mimeType: 'application/pdf', size: 9 }]);
});
