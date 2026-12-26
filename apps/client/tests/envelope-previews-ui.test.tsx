// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P20.08 acceptance, screen part (ADR-0032): the list tells which rows are on screen, the open message first, so their
// previews are fetched before the others. While a preview is pending the screen shows nothing in its place, neither "no
// preview" nor "no attachments"; when it arrives, the message that is already open shows its attachments. A forward
// started before the preview asks the backend for the attachments, and says so when they cannot be had (P20 review r1);
// what the user opened while it waited stays (P20 review r2).
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { loadReplyContext } from '../src/features/mail/replyContext';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { MessageEnvelope, StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import { ServerAddressStore, parseServerAddress } from '../src/session/serverAddress';
import { Backend, Device, SERVER, SUBJECT, loadChunks, settle } from './session-support';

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
    getBody: () => ({ kind: 'text', text: 'gövde' }),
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
        <MailWorkspace classification store={f.store} bodySource={bodySource} width={1280} refreshKey={refreshKey} onVisible={onVisible} />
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
  expect(row?.querySelector('.inbox-sender')?.textContent).toBe('Ayşe 45');
  expect(row?.querySelector('.inbox-sender')?.getAttribute('title')).toBe('Ayşe 45 <a45@example.org>');
  expect(row?.querySelector('.inbox-subject')?.textContent).toBe('Konu 45');
  expect(row?.querySelector('.inbox-snippet')).toBeNull();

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

it('a forward started before the preview is stored asks for the attachments; a reply does not', async () => {
  const list = vi.fn(() => Promise.resolve([
    { partId: '2', filename: 'Teklif.pdf', mimeType: 'application/pdf', size: 9 },
    { partId: '3', filename: 'logo.png', mimeType: 'image/png', size: 4, inline: true },
  ]));
  const f = fixture(1);
  const { original } = await loadReplyContext(f.store, bodySource, msg(1), 'forward', list);
  expect(list).toHaveBeenCalledExactlyOnceWith('acc-a', 'm1', expect.any(AbortSignal));
  expect(original.attachments).toEqual([{ partId: '2', filename: 'Teklif.pdf', mimeType: 'application/pdf', size: 9 }]);
  expect(original.attachmentsUnknown).toBeUndefined();
  await loadReplyContext(f.store, bodySource, msg(1), 'reply', list);
  f.preview(1);
  await loadReplyContext(f.store, bodySource, msg(1), 'forward', list);
  expect(list).toHaveBeenCalledTimes(1);
});

it('an attachment list that never answers does not hold the forward back', async () => {
  vi.useFakeTimers();
  const opening = loadReplyContext(fixture(1).store, bodySource, msg(1), 'forward', () => new Promise(() => undefined));
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await opening).original).toMatchObject({ attachments: [], attachmentsUnknown: true });
});

it.each([
  ['a new message', '[data-action="compose"]'],
  ['another message', '.inbox-row[data-message-id="m1"]'],
])('a forward still waiting for the attachment list does not come in the way of %s opened meanwhile', async (_name, next) => {
  let answer: (list: readonly []) => void = () => undefined;
  const f = fixture(2);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const steps = (run: () => void) => act(async () => {
    run();
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
  });
  const click = (selector: string) => steps(() => host.querySelector<HTMLElement>(selector)?.click());
  await steps(() => root.render(
    <I18nProvider locale="en">
      <MailWorkspace classification store={f.store} bodySource={bodySource} width={1280}
        listAttachments={() => new Promise((resolve) => { answer = resolve; })} />
    </I18nProvider>,
  ));
  await click('.inbox-row[data-message-id="m2"]');
  await click('[data-action="forward"]');
  // P22.15: it opens at once; the list follows
  expect(host.querySelector<HTMLInputElement>('#composer-subject')?.value).toBe('Fwd: Konu 2');
  await click(next);
  const text = host.querySelector<HTMLTextAreaElement>('#composer-body');
  const fresh = next.includes('compose');
  if (text && fresh) {
    await steps(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(text, 'Yeni yazılan metin');
      text.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  await steps(() => answer([]));
  if (text && fresh) {
    expect(host.querySelector('#composer-body')).toBe(text);
    expect(text.value).toBe('Yeni yazılan metin');
  } else {
    expect(host.querySelector('form.composer')?.getAttribute('data-frame')).toBe('min');
    expect(host.querySelector('.reader')?.textContent).toContain('Konu 1');
  }
  expect(host.querySelector<HTMLInputElement>('#composer-subject')?.value).toBe(fresh ? '' : 'Fwd: Konu 2');
  await act(async () => root.unmount());
  host.remove();
});

let device: Device | null = null;
beforeAll(loadChunks);
afterEach(async () => {
  vi.useRealTimers();
  await device?.dispose();
  device = null;
});

it.each([
  ['lists them', 200, true],
  ['cannot list them', 503, false],
])('in the app, Forward before the preview keeps the PDF or says it is missing: the backend %s', async (_name, status, kept) => {
  localStorage.clear();
  sessionStorage.clear();
  new ServerAddressStore(localStorage).save(parseServerAddress(SERVER));
  device = new Device();
  device.install();
  const backend = new Backend();
  const inner = backend.fetch;
  (backend as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (
    /\/messages\/[^/]+\/attachments$/.test(new URL(String(input)).pathname)
      ? new Response(JSON.stringify(status === 200
        ? { attachments: [{ part_id: '2', filename: 'Teklif.pdf', content_type: 'application/pdf', size: 9, inline: false }] }
        : { error: { code: 'provider_unavailable', message: 'x', retryable: true, request_id: 'r' } }), { status })
      : inner(input, init))) as typeof fetch;
  await device.seedMail(); // its envelope has no attachment metadata yet
  const tab = await device.signIn(backend);
  await settle();
  const row = [...tab.el.querySelectorAll<HTMLElement>('.inbox-row')].find((r) => r.textContent?.includes(SUBJECT));
  await act(async () => row?.click());
  await settle();
  await tab.click('Forward');
  await settle();
  const composer = tab.el.querySelector('[data-part="attachments"]');
  expect(composer?.querySelector<HTMLInputElement>('[data-original-part="2"]')?.checked).toBe(kept ? true : undefined);
  expect(composer?.querySelector('[role="alert"]')?.textContent ?? '').toMatch(kept ? /^$/ : /are not included/);
});
