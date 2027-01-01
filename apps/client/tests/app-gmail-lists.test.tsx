// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.32 acceptance — lists tell the truth on Gmail, in the shipped app (docs/development/live-mvp/p22-walk-2.md). Expected:
//   * a second click where Archive was, on a message that stays in the list, does nothing: the button keeps its place and is off;
//   * a row whose headers are not here yet says that it is loading, never "(unknown sender)" or "(no subject)"; one the backend
//     has no headers for does say it;
//   * Sent and Drafts name the recipients, "No recipient" when there is none, and a received list still names the sender;
//   * a draft of the provider's Drafts folder is not answered, reported or waited for; one written on this device goes on here;
//   * of two drafts with one subject and recipient the text says which one is open; where it cannot, the list of drafts is offered;
//     P22.38: a short draft is not opened for a long one whose cut beginning is all of the short text;
//   * an archived search result stays where it is; a deleted one leaves;
//   * P22.33: the undo of a move to a label names the label, so the provider takes it away; where that cannot be, the notice says so.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalDraft } from '../src/store/drafts';
import { type MailRuntimeStore, unsentWork } from '../src/app/mailRuntimes';
import { ACC, cleanUpApps, mailbox, openApp, settle, type Mail, type Net, type Seen } from './app-support';
import { folder } from './store-support';

cleanUpApps();
// what the last step started ends before the page goes
afterEach(() => act(settle));
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const ME = { name: 'Deniz Ak', address: 'me@example.org' };
const AYSE = { name: 'Ayşe Yılmaz', address: 'ayse@example.com' };
const mail = (id: string, minute: number, folders: string[], over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: ['g-all', ...folders], from: AYSE, subject: `Konu ${id}`, snippet: 'Merhaba', seen: true, ...over,
});
const MAILS = [
  mail('m-a', 50, ['g-inbox', 'g-work']), mail('m-b', 40, ['g-inbox']), mail('m-c', 30, ['g-work']),
  mail('s-a', 29, ['g-sent'], { from: ME, to: [AYSE, { name: '', address: 'can@example.com' }] }),
  mail('s-b', 28, ['g-sent'], { from: ME, to: [] }),
  mail('s-c', 27, ['g-sent'], { from: ME, to: [], cc: [{ name: 'Can', address: 'can@example.com' }] }),
  mail('d-a', 20, ['g-drafts'], { from: ME, to: [AYSE], draft: true }),
];
/** The provider's copy of the draft that this device wrote. */
const COPY = mail('d-b', 19, ['g-drafts'], { from: ME, to: [{ name: '', address: 'can@example.com' }], draft: true, subject: 'Teklif' });
const FOLDERS = [
  folder('g-inbox', 'INBOX', 'inbox'), folder('g-all', '[Gmail]/All Mail', 'all'), folder('g-sent', '[Gmail]/Sent Mail', 'sent'), folder('g-drafts', '[Gmail]/Drafts', 'drafts'),
  folder('g-star', '[Gmail]/Starred', 'flagged'), folder('g-trash', '[Gmail]/Trash', 'trash'), folder('g-junk', '[Gmail]/Spam', 'junk'), folder('g-work', 'İş'),
];
const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const reading = (id: string) => `.reader-message[data-message-id="${id}"]`;
const bar = (action: string) => `.reader-bar [data-action="${action}"]`;

async function start(o: { folders?: typeof FOLDERS; language?: string; envelopes?(s: Seen, answer: (s: Seen) => unknown): unknown } = {}) {
  const net: Net = { online: true };
  const box = mailbox(net, ACC, { folders: o.folders ?? FOLDERS, mails: MAILS });
  box.feed.account = { ...box.feed.account, provider_preset: 'gmail' };
  net.routes?.unshift(
    { method: 'POST', path: '/v1/search', answer: () => ({ hits: [], complete: true }) },
    { method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: [box.feed.account] }) },
    { method: 'GET', path: /\/body\?/, answer: () => ({ kind: 'html', content: '<p>Merhaba</p>', simplified: false, remote_images: 0, inline: [] }) },
  );
  if (o.envelopes) net.routes?.unshift({ method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: (s) => o.envelopes?.(s, box.envelopes) });
  const app = await openApp(net, o.language === undefined ? {} : { language: o.language });
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string, there = true) => {
    await app.until(() => has(selector) === there);
    expect(has(selector), selector).toBe(there);
  };
  await shown('.inbox-row');
  await app.settle();
  const key = async (k: string) => {
    const e = new KeyboardEvent('keydown', { key: k, code: `Key${k.toUpperCase()}`, bubbles: true, cancelable: true });
    await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
    await app.settle();
    return e.defaultPrevented;
  };
  const text = (selector: string) => app.el.querySelector(selector)?.textContent ?? null;
  const actions = () => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions').map((s) => (s.body as { action: string }).action);
  /** Opens a message in a provider folder; the inbox has only the box over all mailboxes (P24.07). */
  const open = async (folderId: string, id: string) => {
    await app.press(folderId === 'g-inbox' ? '[data-view="all"]' : `[data-folder-id="${folderId}"]`);
    await shown(row(id));
    await app.press(row(id));
    await shown(reading(id));
    await app.settle();
  };
  /** The entries of the reader's More menu. */
  const more = async () => {
    await app.press(bar('more'));
    const names = [...app.el.querySelectorAll('.reader-bar [role="menu"] [data-action]')].map((x) => x.getAttribute('data-action'));
    await app.press(bar('more'));
    return names;
  };
  return Object.assign(app, { box, has, shown, key, text, actions, open, more });
}

describe('the second click on Archive (gmail-1)', () => {
  it.each(['g-all', 'g-work'])('in %s Archive keeps its place, is off, and queues nothing more', async (folderId) => {
    const app = await start();
    await app.open(folderId, 'm-a');
    const place = () => [...app.el.querySelectorAll('.reader-bar .mail-actions [data-action]')].map((x) => x.getAttribute('data-action'));
    const before = place();
    const button = app.el.querySelector<HTMLElement>(bar('archive'));
    // twice in one go: before the store or the network answered
    await act(async () => button?.click());
    await act(async () => app.el.querySelector<HTMLElement>(bar('archive'))?.click());
    await app.until(() => app.actions().length > 0);
    await app.shown(`${bar('archive')}[aria-disabled="true"]`);
    expect(app.el.querySelector(bar('archive'))).toBe(button);
    expect(place()).toEqual(before);
    await app.press(bar('archive'));
    await app.settle();
    expect(app.actions()).toEqual(['archive']);
    expect(app.has(row('m-a')) && app.has(reading('m-a'))).toBe(true);
    expect(app.has(`${bar('trash')}:not([aria-disabled])`)).toBe(true);
    await app.key('z');
    await app.shown(`${bar('archive')}:not([aria-disabled])`);
  }, TIMEOUT);
});

describe('rows whose headers are not here (gmail-2)', () => {
  it('say that they load, then who and what', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => { release = res; });
    const app = await start({ envelopes: async (s, answer) => {
      await gate;
      return answer(s);
    } });
    const loading = app.el.querySelector(row('m-a'));
    expect(loading?.querySelectorAll('.skeleton-line')).toHaveLength(2);
    expect(loading?.querySelector('.avatar-nobody')).not.toBeNull();
    expect(loading?.textContent).toContain('Loading message…');
    expect(app.el.querySelector('.inbox')?.textContent).not.toMatch(/unknown sender|no subject/);
    release();
    await app.until(() => app.text(`${row('m-a')} .inbox-sender`) === 'Ayşe Yılmaz');
    expect(app.text(`${row('m-a')} .inbox-subject`)).toBe('Konu m-a');
    expect(app.has('.inbox .skeleton-line')).toBe(false);
  }, TIMEOUT);

  it('do not load for ever when the backend has no headers', async () => {
    const app = await start({ language: 'tr', envelopes: (s, answer) => {
      const a = answer(s) as { envelopes: { message_id: string }[] };
      return { envelopes: a.envelopes.filter((e) => e.message_id !== 'm-b'), missing: ['m-b'] };
    } });
    await app.until(() => app.text(`${row('m-b')} .inbox-sender`) === '(bilinmeyen gönderen)');
    expect(app.text(`${row('m-b')} .inbox-sender`)).toBe('(bilinmeyen gönderen)');
    expect(app.text(`${row('m-b')} .inbox-subject`)).toBe('(konu yok)');
  }, TIMEOUT);
});

describe('whom sent mail went to (gmail-3)', () => {
  it.each([['en', 'To: ', 'No recipient'], ['tr', 'Kime: ', 'Alıcı yok']])('in %s Sent and Drafts name the recipients', async (language, to, nobody) => {
    const app = await start({ language });
    const who = (id: string) => app.text(`${row(id)} .inbox-sender`);
    await app.press('[data-section="views"] [data-view="sent"]');
    await app.shown(row('s-a'));
    expect(['s-a', 's-b', 's-c'].map(who)).toEqual([`${to}Ayşe Yılmaz, can@example.com`, nobody, `${to}Can`]);
    expect(app.text(`${row('s-a')} .avatar`)).toBe('AY');
    expect(app.has(`${row('s-b')} .avatar-nobody`)).toBe(true);
    await app.press('[data-folder-id="g-drafts"]');
    await app.shown(row('d-a'));
    expect(who('d-a')).toBe(`${to}Ayşe Yılmaz`);
    await app.press('[data-folder-id="g-all"]');
    await app.shown(row('m-a'));
    expect([who('m-a'), who('s-a')]).toEqual(['Ayşe Yılmaz', 'Deniz Ak']);
  }, TIMEOUT);
});

describe('a draft in the provider\'s Drafts folder (gmail-6)', () => {
  it('written elsewhere it cannot be answered, and says where it goes on', async () => {
    const app = await start();
    await app.open('g-drafts', 'd-a');
    expect(app.text('.reply-actions')).toBe('This is a draft. Finish it in the program or on the device where it was written.');
    expect(app.has('.reply-actions button')).toBe(false);
    expect(await app.more()).not.toEqual(expect.arrayContaining(['spam']));
    expect(await app.more()).not.toEqual(expect.arrayContaining(['follow-up']));
    for (const k of ['r', 'a', 'f']) expect(await app.key(k), k).toBe(false);
    expect(app.has('form.composer')).toBe(false);
    // a received message has all of them
    await app.open('g-inbox', 'm-a');
    expect(app.has('.reply-actions [data-action="reply"]')).toBe(true);
    expect(await app.more()).toEqual(expect.arrayContaining(['spam', 'follow-up']));
  }, TIMEOUT);

  it('written on this device it goes on in the composer', async () => {
    const app = await start({ language: 'tr' });
    const own = { draftId: '01900000-0000-7000-8000-00000000dd01', accountId: ACC, to: ['can@example.com'], cc: [], subject: 'Teklif', body: 'Yarım kalan' };
    await act(async () => {
      const call = app.store.call.bind(app.store) as (method: string, ...args: unknown[]) => Promise<unknown>;
      await call('saveDraft', own);
      const [d] = await call('listDrafts') as LocalDraft[];
      await call('recordDraftProvider', own.draftId, { revision: 1, saved: d?.edit ?? 1 });
    });
    // its copy comes back by sync
    app.box.deliver(COPY);
    await act(async () => app.c.online());
    await app.settle();
    await app.open('g-drafts', 'd-b');
    await app.shown('.reply-actions [data-action="continue-draft"]');
    await app.press('.reply-actions [data-action="continue-draft"]');
    await app.shown('form.composer');
    expect(app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value ?? app.text('#composer-body')).toContain('Yarım kalan');
    // the other draft is not that one
    await app.open('g-drafts', 'd-a');
    expect(app.has('[data-action="continue-draft"]')).toBe(false);
  }, TIMEOUT);
});

describe('two drafts of this device with one subject and recipient (P22 review)', () => {
  /** Two drafts written here and saved at the provider; the local list has the second one first. */
  const two = async (texts: [string, string], snippet: string) => {
    const app = await start({ language: 'tr' });
    await act(async () => {
      const call = app.store.call.bind(app.store) as (method: string, ...args: unknown[]) => Promise<unknown>;
      for (const [i, body] of texts.entries()) {
        const draftId = `01900000-0000-7000-8000-00000000dd0${i + 1}`;
        await call('saveDraft', { draftId, accountId: ACC, to: ['can@example.com'], cc: [], subject: 'Teklif', body });
        const d = (await call('listDrafts') as LocalDraft[]).find((x) => x.draftId === draftId);
        await call('recordDraftProvider', draftId, { revision: 1, saved: d?.edit ?? 1 });
      }
    });
    app.box.deliver({ ...COPY, snippet });
    await act(async () => app.c.online());
    await app.settle();
    await app.open('g-drafts', 'd-b');
    return app;
  };
  const composed = (app: Awaited<ReturnType<typeof start>>) => app.el.querySelector<HTMLTextAreaElement>('#composer-body')?.value || app.text('#composer-body');

  it.each([
    ['the first', 'İlk teklif: iki pano', 'İlk teklif:\n\niki pano'],
    ['the second', 'İkinci teklif', 'İkinci teklif'],
  ])('the opened copy of %s goes on with its own text', async (_, snippet, text) => {
    const app = await two(['İlk teklif:\n\niki pano', 'İkinci teklif'], snippet);
    await app.shown('[data-action="continue-draft"]');
    await app.press('[data-action="continue-draft"]');
    await app.shown('form.composer');
    expect(composed(app)).toBe(text);
  }, TIMEOUT);

  it('one text is the beginning of the other: the whole one counts', async () => {
    const app = await two(['Merhaba Can', 'Merhaba Can, ek yarın gelir'], 'Merhaba Can');
    await app.press('[data-action="continue-draft"]');
    await app.shown('form.composer');
    expect(composed(app)).toBe('Merhaba Can');
  }, TIMEOUT);

  it('a sign-out would lose the one whose copy another mail program deleted, though it was saved there', async () => {
    const app = await two(['Merhaba Can', 'Tamamen başka'], 'Merhaba Can');
    app.box.deliver({ ...COPY, id: 'd-c', snippet: 'Tamamen başka' });
    const drafts = async () => {
      await act(async () => app.c.online());
      await app.settle();
      return (await unsentWork(app.store as unknown as MailRuntimeStore)).drafts;
    };
    expect(await drafts()).toBe(0);
    app.box.feed.deleteMessage('d-c');
    expect(await drafts()).toBe(1);
  }, TIMEOUT);

  // P22 review r2: the subject, the recipients and the preview are the same; only the text says whether it is still the copy
  it.each([
    ['as it is', 'ek yarın gelir', false],
    ['changed after its preview by another mail program', 'ek bugün gelir', true],
  ])('Sign out with a long saved draft whose copy is %s', async (_, end, asks) => {
    const begins = `${'a'.repeat(99)} ${'ş'.repeat(98)}`;
    const app = await two([`${begins} ek yarın gelir`, 'Tamamen başka'], begins);
    app.box.deliver({ ...COPY, id: 'd-c', snippet: 'Tamamen başka' });
    await act(async () => app.c.online());
    await app.settle();
    app.net.routes?.unshift(
      { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', expires_at: '2099-01-01T00:00:00Z' }) },
      { method: 'GET', path: /\/messages\/d-b\/body\?/, answer: () => ({ kind: 'text', content: `${begins} ${end}`, simplified: false, remote_images: 0, inline: [] }) },
    );
    await app.signOut();
    await app.until(() => app.has('[data-question="sign-out"]') || app.seen.some((s) => s.method === 'DELETE' && s.path === '/v1/sessions/current'));
    expect(app.has('[data-question="sign-out"]')).toBe(asks);
    if (asks) expect(app.text('[data-question="sign-out"] [data-unsent="drafts"]')).toContain('1');
  }, TIMEOUT);

  it('the short text has a signature, which the beginning leaves out: it is still the whole one', async () => {
    const signed = 'Merhaba Can\n\n-- \nMahir';
    const app = await two([signed, 'Merhaba Can, ek yarın gelir'], 'Merhaba Can');
    await app.press('[data-action="continue-draft"]');
    await app.shown('form.composer');
    expect(composed(app)).toBe(signed);
  }, TIMEOUT);

  // P22.38: the server cuts the beginning before the word that would make it longer than 200 characters (not UTF-16 units)
  it.each([
    ['the next word still fits', 'ş'.repeat(97)],
    ['the next word still fits, counted in characters', '🙂'.repeat(97)],
  ])('the beginning is not cut, %s: the short draft is the open one', async (_, end) => {
    const short = `${'a'.repeat(99)} ${end}`; // 197 characters, and " ek" makes 200
    const app = await two([short, `${short} ek`], short);
    await app.press('[data-action="continue-draft"]');
    await app.shown('form.composer');
    expect(composed(app)).toBe(short);
  }, TIMEOUT);

  const CUT = `${'a'.repeat(99)} ${'ş'.repeat(98)}`; // 198 characters: " ek" would make 201
  it.each([
    ['the same text', ['Aynı metin', 'Aynı metin'], 'Aynı metin'],
    ['a short text that is the cut beginning of the long one', [CUT, `${CUT} ek yarın gelir`], CUT],
    ['the long one first', [`${CUT}\n\nek yarın gelir`, CUT], CUT],
    ['a word cut in the middle', ['x'.repeat(200), 'x'.repeat(260)], 'x'.repeat(200)],
    ['a text that neither has any more', ['Bir', 'İki'], 'Üç'],
    ['no known text', ['Bir', 'İki'], ''],
    // P22 review r1: the server leaves the signature, the quoted and the forwarded text out of the beginning
    ['the same text with a signature', ['Merhaba', 'Merhaba\n\n-- \nMahir'], 'Merhaba'],
    ['the same text over a quote', ['Merhaba\n\nAyşe şunu yazdı:\n> Selam', 'Merhaba'], 'Merhaba'],
    ['the same text over a forwarded message', ['Merhaba\n\n---------- İletilen ileti ----------\nKimden: Ayşe', 'Merhaba'], 'Merhaba'],
  ] as [string, [string, string], string][])('with %s none is opened by a guess: the list of drafts is', async (_, texts, snippet) => {
    const app = await two(texts, snippet);
    expect(app.has('[data-action="continue-draft"]')).toBe(false);
    expect(app.text('.reply-actions p')).toBe('Bu cihazda buna benzeyen birden çok taslak var. Yazmaya Taslaklar listesinden devam edin.');
    await app.press('.reply-actions [data-action="open-drafts"]');
    await app.shown('.draft-row');
    expect(app.el.querySelectorAll('[data-draft-id]')).toHaveLength(2);
  }, TIMEOUT);
});

describe('an action on a search result (gmail-7)', () => {
  it('archived it keeps its row and stays open; deleted it leaves', async () => {
    const app = await start();
    await app.openSearch();
    await app.type('#mail-search-text', 'Konu');
    await app.press('[data-action="search"]');
    await app.shown(row('m-b'));
    await app.press(row('m-b'));
    await app.shown(reading('m-b'));
    const button = app.el.querySelector(row('m-b'));
    await app.press(bar('archive'));
    await app.until(() => app.actions().length === 1);
    expect(app.actions()).toEqual(['archive']);
    await app.settle();
    expect(app.el.querySelector(row('m-b'))).toBe(button); // it never went away
    expect(app.has(reading('m-b'))).toBe(true);
    await app.press(bar('trash'));
    await app.shown(row('m-b'), false);
    expect(app.has(reading('m-b'))).toBe(false);
  }, TIMEOUT);
});

describe('undo of a move to a label (gmail-4, P22.33)', () => {
  const requests = (app: Awaited<ReturnType<typeof start>>) => app.seen.filter((s) => s.method === 'POST' && s.path === '/v1/actions').map((s) => s.body);
  const moveAndUndo = async (app: Awaited<ReturnType<typeof start>>, folderId: string, id: string) => {
    await app.open(folderId, id);
    await app.press(bar('move'));
    await app.press('[data-folder-target="g-work"]');
    await app.until(() => requests(app).length === 1); // it left the device: the undo is a move back
    await app.shown('.mail-notice [data-action="undo"]');
    await app.press('.mail-notice [data-action="undo"]');
    await app.shown('.mail-notice[data-notice="undone"]');
    await app.until(() => requests(app).length === 2);
  };

  it('asks the server to take the label away, and says that the message is on its way back', async () => {
    const app = await start();
    await moveAndUndo(app, 'g-inbox', 'm-b');
    expect(requests(app)[0]).toEqual({ account_id: ACC, action: 'move', message_ids: ['m-b'], target_folder_id: 'g-work' });
    expect(requests(app)[1]).toEqual({ account_id: ACC, action: 'move', message_ids: ['m-b'], target_folder_id: 'g-inbox', from_folder_id: 'g-work' });
    expect(app.text('.mail-notice [role="status"]')).toBe('1 message is being moved back.');
  }, TIMEOUT);

  it.each([
    ['en', '1 message is being moved back. The label İş cannot be removed and stays.'],
    ['tr', '1 ileti geri taşınıyor. İş etiketi kaldırılamıyor, iletide kalıyor.'],
  ])('says that the label stays where All Mail is hidden (%s)', async (language, text) => {
    const app = await start({ language, folders: FOLDERS.filter((f) => f.folder_id !== 'g-all') });
    await moveAndUndo(app, 'g-inbox', 'm-b');
    expect(requests(app)[1]).toEqual({ account_id: ACC, action: 'move', message_ids: ['m-b'], target_folder_id: 'g-inbox' });
    expect(app.text('.mail-notice [role="status"]')).toBe(text);
    expect(app.has('.mail-notice[data-partial="true"]')).toBe(true);
  }, TIMEOUT);
});
