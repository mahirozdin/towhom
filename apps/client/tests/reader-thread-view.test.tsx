// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.04b — a conversation and who is in it (docs/development/live-mvp/p22-design.md). Expected:
//   * four messages: a row for each; nine: the first, a button for six, the last two; the button shows all of them and the first
//     of those has the focus; the opened message is never behind the button;
//   * P22.35: one button for each run of folded messages, with its own count; it brings only that run; a row that was on the
//     screen does not go behind a button when a new message comes; an unread one says so, with the picture it has when it is open;
//   * the mailbox's own address is "you", and only that one: an alias or a look-alike is called by its name;
//   * up to three recipients are named; of more, two and the number of the others.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageReader, MessageReaderView, type MessageReaderViewProps } from '../src/features/mail/MessageReader';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import { type MailStoreCaller, unavailableBodySource } from '../src/store/mailbox';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement;
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
});

const ACCOUNT = { label: 'deniz@example.org', index: 1, address: 'deniz@example.org' };
const message = (n: number, sender = 'Baran <baran@example.com>'): StoredMessage => ({
  messageId: `m${n}`, accountId: 'a', threadId: 't', receivedAt: `2026-12-0${n}T08:00:00Z`, size: 1, revision: 1, folderIds: [], pending: false,
  importance: pendingImportance(), flags: { seen: true, flagged: false, answered: false, draft: false }, envelope: { sender, subject: 'Zemin planı', snippet: `Not ${n}` },
});
const thread = (n: number) => Array.from({ length: n }, (_, i) => message(i + 1));

async function render(props: Partial<MessageReaderViewProps> & { message: StoredMessage }, locale: Locale = 'en') {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root?.render(<I18nProvider locale={locale}><MessageReaderView state={{ step: 'skeleton' }} account={ACCOUNT} {...props} /></I18nProvider>));
}
const rows = () => [...host.querySelectorAll<HTMLElement>('.reader-thread > li')].map((li) => li.dataset['messageId'] ?? li.textContent);

describe('an encrypted message (edges-10)', () => {
  const file = (mimeType: string, filename = '') => ({ partId: '1', filename, mimeType, size: 1, inline: false });
  const shown = async (content: string, files: ReturnType<typeof file>[], locale: Locale = 'en') => {
    const m = message(1);
    await render({ message: { ...m, envelope: { sender: 'a@example.com', subject: 's', snippet: '', attachments: files } }, state: { step: 'ready', body: { kind: 'text', content } } }, locale);
    return host.querySelector('[data-encrypted]')?.textContent ?? null;
  };
  const clean = async () => {
    await act(async () => root?.unmount());
    host.remove();
  };

  it('PGP: says that the content cannot be shown, in both languages', async () => {
    const files = [file('application/pgp-encrypted'), file('application/octet-stream', 'encrypted.asc')];
    expect(await shown(' \n', files)).toBe('This message is encrypted; ToWhom cannot show its content.');
    await clean();
    expect(await shown('', files, 'tr')).toBe('Bu ileti şifreli; ToWhom içeriğini gösteremez.');
  });

  it('S/MIME: encrypted and signed look the same from here, and it says so', async () => {
    expect(await shown('', [file('application/pkcs7-mime', 'smime.p7m')])).toContain('encrypted or signed with S/MIME');
    await clean();
    expect(await shown('', [file('application/octet-stream', 'smime.P7M')])).toContain('S/MIME');
  });

  it('nothing for an empty message, one with an ordinary file, or one that has a text', async () => {
    expect(await shown('', [])).toBeNull();
    await clean();
    expect(await shown('', [file('application/pdf', 'a.pdf')])).toBeNull();
    await clean();
    expect(await shown('Merhaba', [file('application/pgp-encrypted')])).toBeNull();
  });
});

describe('a long conversation (P22.04)', () => {
  it('four messages: all of them', async () => {
    await render({ message: message(4), thread: thread(4) });
    expect(rows()).toEqual(['m1', 'm2', 'm3', 'm4']);
  });

  it('nine: the first, a button for six, the last two; the button shows them and passes the focus on', async () => {
    await render({ message: message(9), thread: thread(9) });
    expect(rows()).toEqual(['m1', 'Show 6 more messages', 'm8', 'm9']);
    await act(async () => host.querySelector<HTMLElement>('[data-action="more-messages"]')?.click());
    expect(rows()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9']);
    expect((document.activeElement as HTMLElement).dataset).toMatchObject({ action: 'expand', messageId: 'm2' });
  });

  it('the opened message and an expanded one stay where they are', async () => {
    await render({ message: message(4), thread: thread(9), expanded: new Set(['m6']), renderExpanded: (m) => <p>{m.messageId}</p> }, 'tr');
    expect(rows()).toEqual(['m1', '2 ileti daha göster', 'm4', '1 ileti daha göster', 'm6', '1 ileti daha göster', 'm8', 'm9']);
  });

  it('a button brings the messages of its own place, and the first of them has the focus (P22.35)', async () => {
    await render({ message: message(5), thread: thread(9) });
    expect(rows()).toEqual(['m1', 'Show 3 more messages', 'm5', 'Show 2 more messages', 'm8', 'm9']);
    await act(async () => host.querySelectorAll<HTMLElement>('[data-action="more-messages"]')[1]?.click());
    expect(rows()).toEqual(['m1', 'Show 3 more messages', 'm5', 'm6', 'm7', 'm8', 'm9']);
    expect((document.activeElement as HTMLElement).dataset).toMatchObject({ action: 'expand', messageId: 'm6' });
  });

  it('an unread message is never behind a button, and stays when it was read (recheck-w3-4)', async () => {
    const list = thread(9).map((m) => (m.messageId === 'm5' ? { ...m, flags: { ...m.flags, seen: false } } : m));
    await render({ message: message(9), thread: list });
    const expected = ['m1', 'Show 3 more messages', 'm5', 'Show 2 more messages', 'm8', 'm9'];
    expect(rows().map((r) => (r?.includes('Baran') ? 'row' : r))).toEqual(expected);
    expect(host.querySelector('[data-message-id="m5"] .reader-unread')).not.toBeNull();
    await act(async () => root?.render(<I18nProvider locale="en"><MessageReaderView state={{ step: 'skeleton' }} account={ACCOUNT} message={message(9)} thread={thread(9)} /></I18nProvider>));
    expect(rows()).toEqual(expected);
  });

  it('a new message folds no row that was there (P22.35)', async () => {
    await render({ message: message(4), thread: thread(4) });
    await act(async () => root?.render(<I18nProvider locale="en"><MessageReaderView state={{ step: 'skeleton' }} account={ACCOUNT} message={message(4)} thread={thread(6)} /></I18nProvider>));
    expect(rows()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  });

  it('an unread message says so in its row, for the eye and for the ear (P22.35)', async () => {
    const unread = { ...message(1), flags: { ...message(1).flags, seen: false } };
    await render({ message: message(3), thread: [unread, message(2), message(3)] }, 'tr');
    const [first, second] = [...host.querySelectorAll<HTMLElement>('.reader-collapsed')];
    expect(first?.dataset['unread']).toBe('true');
    expect(first?.textContent).toMatch(/Okunmamış/);
    expect(second?.dataset['unread']).toBe('false');
    expect(second?.textContent).not.toMatch(/Okunmamış/);
  });

  it('the own message has the same picture closed and open (P22.35)', async () => {
    const own = message(1, 'Işık Öz <deniz@example.org>');
    await render({ message: own, thread: [own, message(2)] });
    const open = host.querySelector('.reader-head .avatar')?.outerHTML.replace(' avatar-sm', '');
    act(() => root?.unmount());
    await render({ message: message(2), thread: [own, message(2)] });
    expect(host.querySelector('.reader-collapsed-sender')?.textContent).toBe('You');
    expect(host.querySelector('.reader-collapsed .avatar')?.outerHTML.replace(' avatar-sm', '')).toBe(open);
  });
});

describe('who is in it (P22.04)', () => {
  const to = (...addresses: string[]) => addresses.map((address) => ({ role: 'to' as const, address }));
  const line = () => host.querySelector('.reader-to > span')?.textContent;

  it('the own address is "you", first; an alias look-alike keeps its name', async () => {
    const list = [message(1, 'Deniz <DENIZ@example.org>'), message(2, 'Deniz Öz <deniz+ek@example.org>'), message(3, 'deniz@example.org.evil.example'), message(4)];
    await render({ message: message(4), thread: list, participants: to('Baran Tekin <baran@example.com>', 'Deniz <deniz@example.org>', 'Deniz <deniz+ek@example.org>') });
    expect([...host.querySelectorAll('.reader-collapsed-sender')].map((x) => x.textContent)).toEqual(['You', 'Deniz Öz', 'deniz@example.org.evil.example']);
    expect(line()).toBe('To: you, Baran Tekin, and Deniz');
    expect(host.querySelector('.reader-account')?.textContent).toBe('deniz@example.org');
    expect(host.querySelector('.reader-account .account-dot')?.getAttribute('data-dot')).toBe('2');
  });

  it('Turkish; more than three are counted; nobody is "you" while the address is unknown', async () => {
    await render({ message: message(1), participants: to('a@example.com', 'Selin <s@example.com>', 'deniz@example.org', 'b@example.com', '') }, 'tr');
    expect(line()).toBe('Kime: siz, a@example.com ve 2 kişi');
    act(() => root?.unmount());
    await render({ message: message(1), participants: to('deniz@example.org'), account: { label: 'Gmail', index: 0 } });
    expect(line()).toBe('To: deniz@example.org');
  });

  it('a message that opened before its header fields came gets its recipients when they do', async () => {
    let people: { role: 'to'; address: string }[] = [];
    const store = { call: async (method: string) => (method === 'getParticipants' ? people : method === 'getBody' ? { kind: 'text', text: 'x' } : []) } as unknown as MailStoreCaller;
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    const show = (m: StoredMessage) => act(async () => {
      root?.render(<I18nProvider locale="en"><MessageReader message={m} account={ACCOUNT} store={store} bodySource={unavailableBodySource} /></I18nProvider>);
      await new Promise((r) => setTimeout(r, 20));
    });
    await show({ ...message(1), envelope: null });
    expect(host.querySelector('.reader-to')?.textContent).toBe('deniz@example.org');
    people = to('deniz@example.org');
    await show(message(1));
    expect(line()).toBe('To: you');
  });
});
