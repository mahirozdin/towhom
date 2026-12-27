// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.03 — search in the shipped app (docs/development/live-mvp/p21-wiring.md, UX-05). Expected:
//   * the matches of this device stand while the server still searches; what only the server finds comes after them, marked;
//   * every result opens and can be answered, also a message this device does not hold; such a message offers nothing else
//     (the outbox refuses it) and becomes an ordinary one once it arrives by sync;
//   * a hit the device holds but could not match by itself (its text is not here) is an ordinary message;
//   * offline, a result of the server says it needs a connection and can be tried again;
//   * Spam and Trash are left out until asked for, on this device and in the request;
//   * a sync does not ask the server again and takes no result away; another mailbox or folder ends the search;
//   * P22.03: the search opens in place of the list head and gives the list back where it stood; the chips are filters; the
//     words are marked in the rows, whatever their case, and text stays text;
//   * when the server did not search everything, the line names the mailboxes it was asked for.
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { SearchHit } from '../src/generated/api';
import { markMatches, searchWords } from '../src/features/mail/markMatches';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type Net, type Seen, settle } from './app-support';
import { folder } from './store-support';

cleanUpApps();
// what the last step started ends before the page goes
afterEach(() => act(settle));

const TIMEOUT = 30_000;
const INBOX = 'f-inbox';
const JUNK = 'f-junk';
const TRASH = 'f-trash';
const OLD = 'm-old';

const mail = (id: string, subject: string, folders = [INBOX], over: Partial<Mail> = {}): Mail => ({
  id, subject, folders, receivedAt: '2026-12-20T09:00:00Z', from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' }, snippet: 'Merhaba', seen: true, ...over,
});
/** Two years old: the provider has it, the change feed never brought it to this device. */
const old = mail(OLD, 'Eski fatura', [INBOX], {
  receivedAt: '2024-11-02T09:00:00Z', from: { name: 'Muhasebe', address: 'muhasebe@example.com' },
  attachments: [{ part_id: '2', filename: 'fatura.pdf', content_type: 'application/pdf', size: 3, inline: false }],
});
const hit = (id: string, over: Partial<SearchHit> = {}): SearchHit => ({
  account_id: ACC, message_id: id, thread_id: `t-${id}`, received_at: '2024-11-02T09:00:00Z', sender: 'Muhasebe', subject: 'Eski fatura', seen: true, ...over,
});
const refused = () => new Response(JSON.stringify({ error: { code: 'provider_unavailable', message: 'x', retryable: true, request_id: 'r' } }), { status: 503 });

const MAILS = [
  mail('m-new', 'Yeni fatura'),
  mail('m-lunch', 'Öğle yemeği'),
  mail('m-city', 'istanbul gezisi'),
  mail('m-light', 'IŞIK ayarları'),
  mail('m-bin', 'Silinen fatura', [TRASH]),
  mail('m-spam', 'Sahte fatura', [JUNK]),
];

async function start(answer: (s: Seen) => unknown, mails = MAILS) {
  const net: Net = { online: true };
  const box = mailbox(net, ACC, { folders: [folder(INBOX, 'INBOX', 'inbox'), folder(JUNK, 'Spam', 'junk'), folder(TRASH, 'Trash', 'trash')], mails });
  const envelopes = { fails: false, wait: Promise.resolve() };
  net.routes?.unshift(
    { method: 'POST', path: '/v1/search', answer },
    // the backend knows the old message, though this device does not
    { method: 'POST', path: `/v1/accounts/${ACC}/envelopes`, answer: async (s) => {
      if (!(s.body as { message_ids: string[] }).message_ids.includes(OLD)) return box.envelopes(s);
      await envelopes.wait;
      if (envelopes.fails) return refused();
      const { from, subject, snippet, attachments, receivedAt } = old;
      return { missing: [], envelopes: [{
        message_id: OLD, subject, sent_at: receivedAt, from: [from], sender: [], to: [{ name: '', address: 'me@example.org' }], cc: [], bcc: [],
        reply_to: [{ name: '', address: 'odeme@example.net' }], snippet, attachments,
      }] };
    } },
    { method: 'GET', path: /\/stream-grant\?/, answer: () => ({ grant: 'g', url: '/unused', expires_at: '2099-01-01T00:00:00Z' }) },
    { method: 'GET', path: /\/body\?/, answer: (s) => ({
      kind: 'html', content: `<p>Gövde ${/messages\/([^/]+)\//.exec(s.path)?.[1]}</p>`, simplified: false, remote_images: 0, inline: [],
    }) },
  );
  const app = await openApp(net);
  const has = (selector: string) => app.el.querySelector(selector) !== null;
  const shown = async (selector: string) => {
    await app.until(() => has(selector));
    expect(has(selector), selector).toBe(true);
  };
  const rows = () => [...app.el.querySelectorAll('.inbox-row')].map((r) => r.getAttribute('data-message-id'));
  await shown('.tree-item[data-view="all"]');
  await app.press('.tree-item[data-view="all"]');
  await app.until(() => rows().includes('m-new') && !app.el.textContent?.includes('(no subject)'));
  await app.settle();
  const find = async (text: string) => {
    if (!has('#mail-search-text')) await app.openSearch();
    await app.type('#mail-search-text', text);
    await app.press('[data-action="search"]');
  };
  const server = (phase: string) => shown(`.mail-search-coverage[data-server="${phase}"]`);
  const open = async (id: string) => {
    await shown(row(id));
    await app.press(row(id));
    await shown(`.reader-message[data-message-id="${id}"][data-reader="ready"]`);
    await app.settle();
  };
  const online = () => act(async () => app.c.online());
  const searches = () => app.seen.filter((s) => s.path === '/v1/search').map((s) => s.body);
  const bodies = (id: string) => app.seen.filter((s) => s.path.includes(`/messages/${id}/body?`)).length;
  const doc = () => app.el.querySelector('.reader-message iframe')?.getAttribute('srcdoc') ?? '';
  const part = (name: string) => app.el.querySelector(`.mail-search-coverage [data-part="${name}"]`)?.textContent ?? null;
  return Object.assign(app, { box, envelopes, has, shown, rows, find, server, open, online, searches, bodies, doc, part });
}

const row = (id: string) => `.inbox-row[data-message-id="${id}"]`;
const ACTIONS = '.workspace-reader .mail-actions';
const found = (...hits: SearchHit[]) => () => ({ hits, complete: true });

describe('search in the shipped app (P21.03)', () => {
  it('shows the device first and adds what the server finds, marked', async () => {
    let release: () => void = () => undefined;
    const waits = new Promise<void>((res) => { release = res; });
    const app = await start(async () => {
      await waits;
      return { hits: [hit('m-new'), hit(OLD)], complete: true };
    });
    await app.find('fatura');
    await app.server('searching');
    expect(app.rows()).toEqual(['m-new']);
    await act(async () => release());
    await app.server('done');
    expect(app.rows()).toEqual(['m-new', OLD]);
    expect([...app.el.querySelectorAll('.inbox-source')].map((x) => x.closest('.inbox-row')?.getAttribute('data-message-id'))).toEqual([OLD]);
    expect(app.searches()).toEqual([{ account_ids: [ACC], text: 'fatura', limit: 50, exclude_junk_trash: true }]);
  }, TIMEOUT);

  it('an empty device says it is still searching, not that nothing matches', async () => {
    let release: () => void = () => undefined;
    const waits = new Promise<void>((res) => { release = res; });
    const app = await start(async () => {
      await waits;
      return { hits: [], complete: true };
    });
    await app.find('bulunmaz');
    await app.server('searching');
    expect(app.has('[data-inbox="empty"]')).toBe(false);
    await act(async () => release());
    await app.shown('[data-inbox="empty"]');
  }, TIMEOUT);

  it('opens and answers a message that is not on this device, and offers nothing else on it', async () => {
    const app = await start(found(hit(OLD)));
    await app.find('fatura');
    await app.shown(row(OLD));
    expect(app.has(`[data-select="${OLD}"]`)).toBe(false);
    expect(app.has('[data-select="m-new"]')).toBe(true);
    await app.open(OLD);
    expect(app.doc()).toContain(`Gövde ${OLD}`);
    expect(app.el.querySelector('[data-remote-only]')?.textContent)
      .toBe('This message is not on this device yet, so it can only be read and answered.');
    for (const none of [ACTIONS, '[data-action="snooze"]', '[data-action="follow-up"]']) expect(app.has(none), none).toBe(false);
    // its headers come from the backend, once: the real address, where replies go, the attachment
    await app.shown('[data-sender-address="muhasebe@example.com"]');
    await app.shown('[data-warning="reply-to"]');
    await app.shown('[data-part-id="2"]');
    await app.press('[data-action="reply"]');
    await app.shown('#composer-to');
    expect(app.el.querySelector('[data-field="to"]')?.getAttribute('data-value')).toContain('odeme@example.net');
    expect(app.el.querySelector('[data-part="quote"] pre')?.textContent).toContain(`Gövde ${OLD}`);
    expect(app.seen.filter((s) => (s.body as { message_ids?: string[] } | undefined)?.message_ids?.includes(OLD))).toHaveLength(1);
    expect(app.seen.filter((s) => s.path === '/v1/actions')).toEqual([]);
  }, TIMEOUT);

  it('says so when the sender of such a message cannot be read, and Reply tries again', async () => {
    const app = await start(found(hit(OLD)));
    app.envelopes.fails = true;
    await app.find('fatura');
    await app.open(OLD);
    await app.press('[data-action="reply"]');
    await app.shown('[data-answer="failed"] [role="alert"]');
    expect(app.has('.composer')).toBe(false);
    app.envelopes.fails = false;
    await app.press('[data-action="reply"]');
    await app.shown('#composer-to');
    expect(app.el.querySelector('[data-field="to"]')?.getAttribute('data-value')).toContain('odeme@example.net');
  }, TIMEOUT);

  it('while Reply waits for the sender of such a message, letters are no commands (P22.15)', async () => {
    const app = await start(found(hit(OLD)));
    let release: () => void = () => undefined;
    app.envelopes.wait = new Promise<void>((res) => { release = res; });
    await app.find('fatura');
    await app.open(OLD);
    const key = async (k: string) => {
      const e = new KeyboardEvent('keydown', { key: k, code: `Key${k.toUpperCase()}`, bubbles: true, cancelable: true });
      await act(async () => void (document.activeElement ?? document.body).dispatchEvent(e));
      return e.defaultPrevented;
    };
    await app.press('[data-action="reply"]');
    expect(app.has('.reply-actions [data-action="reply"][aria-busy="true"]')).toBe(true);
    for (const k of ['u', 'c', 'j']) expect(await key(k), k).toBe(false);
    expect(app.has(`.reader-message[data-message-id="${OLD}"]`)).toBe(true);
    expect(app.has('.composer')).toBe(false);
    await act(async () => release());
    await app.shown('.composer[data-frame="reply"]');
    expect(document.activeElement?.id).toBe('composer-body');
    await app.settle();
    expect(app.el.querySelector('[data-field="to"]')?.getAttribute('data-value')).toContain('odeme@example.net');
    // the keys are back once the composer is gone
    await app.press('[data-action="composer-close"]');
    expect(await key('u')).toBe(true);
  }, TIMEOUT);

  it('is an ordinary message once it arrives by sync', async () => {
    const app = await start(found(hit(OLD)));
    await app.find('fatura');
    await app.open(OLD);
    app.box.deliver(old);
    await app.online();
    await app.shown(ACTIONS);
    expect(app.has('[data-remote-only]')).toBe(false);
    await app.shown(`[data-select="${OLD}"]`);
    await app.open('m-new');
    await app.open(OLD);
    expect(app.bodies(OLD)).toBe(2);
    await app.open('m-new');
    await app.open(OLD);
    expect(app.bodies(OLD)).toBe(2); // now it is kept here
  }, TIMEOUT);

  it('a hit whose text is not on this device but the message is: an ordinary message', async () => {
    const app = await start(found(hit('m-lunch', { subject: 'Öğle yemeği', received_at: '2026-12-20T09:00:00Z' }), hit('m-bin')));
    await app.find('menemen');
    await app.server('done');
    expect(app.rows()).toEqual(['m-lunch']); // the other one is in Trash here
    expect(app.has('[data-select="m-lunch"]')).toBe(true);
    await app.open('m-lunch');
    await app.shown(ACTIONS);
    expect(app.has('[data-remote-only]')).toBe(false);
  }, TIMEOUT);

  it('offline a result of the server says it needs a connection and opens on a retry', async () => {
    const app = await start(found(hit(OLD)));
    await app.find('fatura');
    await app.shown(row(OLD));
    app.net.online = false;
    await app.press(row(OLD));
    await app.shown('.reader-message[data-reader="error"]');
    expect(app.el.querySelector('.reader-message [role="alert"] > div')?.textContent)
      .toBe('The text of this message is not on this device. Opening it needs a connection.');
    app.net.online = true;
    await app.press('.reader-message [role="alert"] button');
    await app.shown('.reader-message[data-reader="ready"]');
    await app.shown('[data-sender-address="muhasebe@example.com"]');
    await app.shown('[data-part-id="2"]');
  }, TIMEOUT);

  it('keeps the results of the device when the server cannot search', async () => {
    const app = await start(refused);
    await app.find('fatura');
    await app.server('unavailable');
    expect(app.rows()).toEqual(['m-new']);
    expect(app.part('server')).toBe('Server search is not available: these are only the results on this device.');
  }, TIMEOUT);

  it('names the mailboxes that were not searched in full, also when nothing was found', async () => {
    const app = await start(() => ({ hits: [], complete: false }));
    await app.find('bulunmaz');
    await app.server('done');
    await app.shown('[data-inbox="empty"]');
    expect(app.part('partial')).toMatch(/^Possibly searched only in part: .+\.$/);
  }, TIMEOUT);

  it('leaves Spam and Trash out until asked', async () => {
    const app = await start(found());
    await app.find('fatura');
    await app.server('done');
    expect(app.rows()).toEqual(['m-new']);
    const more = app.el.querySelector<HTMLButtonElement>('[data-action="search-junk-trash"]');
    expect(more?.textContent).toBe('Search Spam and Trash too');
    await app.press('[data-action="search-junk-trash"]');
    await app.until(() => app.rows().length === 3);
    expect([...app.rows()].sort()).toEqual(['m-bin', 'm-new', 'm-spam']);
    await app.until(() => app.searches().length === 2);
    expect(app.searches()).toEqual([
      { account_ids: [ACC], text: 'fatura', limit: 50, exclude_junk_trash: true }, { account_ids: [ACC], text: 'fatura', limit: 50 },
    ]);
    expect(app.has('[data-action="search-junk-trash"]')).toBe(false);
  }, TIMEOUT);

  it('folds Turkish letters', async () => {
    const app = await start(found());
    await app.find('İstanbul');
    await app.until(() => app.rows().join() === 'm-city');
    expect(app.rows()).toEqual(['m-city']);
    await app.find('ışık');
    await app.until(() => app.rows().join() === 'm-light');
    expect(app.rows()).toEqual(['m-light']);
  }, TIMEOUT);

  it('a sync neither asks the server again nor takes a result away; its answer survives a sync on the way', async () => {
    let release: () => void = () => undefined;
    const waits = new Promise<void>((res) => { release = res; });
    const app = await start(async () => {
      await waits;
      return { hits: [hit(OLD)], complete: true };
    });
    await app.find('fatura');
    await app.server('searching');
    app.box.deliver(mail('m-next', 'Bir fatura daha', [INBOX], { receivedAt: '2026-12-21T09:00:00Z' }));
    await app.online();
    await app.shown(row('m-next'));
    await act(async () => release());
    await app.shown(row(OLD));
    app.box.deliver(mail('m-last', 'Son fatura', [INBOX], { receivedAt: '2026-12-22T09:00:00Z' }));
    await app.online();
    const lost: string[] = [];
    await app.until(() => {
      if (!app.has(row(OLD))) lost.push(app.rows().join());
      return app.has(row('m-last'));
    });
    await app.settle();
    expect(app.rows()).toEqual(['m-last', 'm-next', 'm-new', OLD]);
    expect(lost).toEqual([]);
    expect(app.searches()).toHaveLength(1);
  }, TIMEOUT);

  it('asks the server again after a failure, at the next sync', async () => {
    let fails = true;
    const app = await start(() => (fails ? refused() : { hits: [hit(OLD)], complete: true }));
    await app.find('fatura');
    await app.server('unavailable');
    fails = false;
    app.box.deliver(mail('m-next', 'Öylesine', [INBOX], { receivedAt: '2026-12-21T09:00:00Z' }));
    await app.online();
    await app.shown(row(OLD));
  }, TIMEOUT);

  it('a folder chosen in the tree ends the search', async () => {
    const app = await start(found());
    await app.find('fatura');
    await app.server('done');
    await app.press('.tree-item[data-view="all"]');
    await app.until(() => app.rows().includes('m-lunch'));
    expect(app.has('.workspace[data-search="off"]')).toBe(true);
    expect(app.has('#mail-search-text')).toBe(false);
  }, TIMEOUT);
});

describe('the search in place of the list head (P22.03)', () => {
  const many = Array.from({ length: 60 }, (_, i) => mail(`m-${String(i).padStart(2, '0')}`, `Konu ${i}`, [INBOX], { receivedAt: `2026-12-19T09:${String(59 - i).padStart(2, '0')}:00Z` }));
  const key = (k: string, code = k) => act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: k, code, bubbles: true, cancelable: true }));
  });

  it('/ opens it with the focus in the field; Escape empties the text, then closes: the list is back where it stood', async () => {
    const app = await start(found(), [...MAILS, ...many]);
    expect(app.has('#mail-search-text')).toBe(false);
    const list = () => app.el.querySelector('.inbox') as HTMLElement;
    await act(async () => {
      list().scrollTop = 760;
      list().dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    const before = app.rows();
    expect(before[0]).not.toBe('m-new');
    app.el.querySelector<HTMLElement>('.inbox-row')?.focus();
    await key('/', 'Slash');
    expect(document.activeElement?.id).toBe('mail-search-text');
    expect(app.has('.mail-list .pane-header')).toBe(false);
    expect(app.el.querySelector('.search-scope')?.textContent).toBe('Searches all accounts. Spam and Trash are left out.');
    await app.find('istanbul');
    await app.until(() => app.rows().join() === 'm-city');
    await app.type('#mail-search-text', 'istanbul g');
    await act(async () => app.el.querySelector<HTMLElement>('#mail-search-text')?.focus());
    await key('Escape');
    expect(app.el.querySelector<HTMLInputElement>('#mail-search-text')?.value).toBe('');
    expect(document.activeElement?.id).toBe('mail-search-text');
    expect(app.has('.workspace[data-search="off"]')).toBe(true);
    await key('Escape');
    expect(app.has('#mail-search-text')).toBe(false);
    await app.until(() => app.rows().length > 0);
    expect(app.rows()).toEqual(before);
    expect(list().scrollTop).toBe(760);
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);

  it('closing it brings back a list of the tree too', async () => {
    const app = await start(found());
    await app.press('[data-library="drafts"]');
    await app.openSearch();
    await app.find('fatura');
    await app.server('done');
    await app.press('[data-action="search-close"]');
    expect(app.has('.workspace[data-selection="library:drafts"]')).toBe(true);
    expect(app.el.querySelector('#workspace-list-title')?.textContent).toBe('Drafts');
  }, TIMEOUT);

  it('a chip switches its filter and runs the search again; without anything to search for the results go', async () => {
    const app = await start(found());
    await app.find('fatura');
    await app.server('done');
    const chip = (name: string) => app.el.querySelector(`[data-chip="${name}"]`)?.getAttribute('aria-pressed');
    expect(['from', 'date', 'files', 'unread'].map(chip)).toEqual(['false', 'false', 'false', 'false']);
    expect(app.has('[data-chip="account"]')).toBe(false); // there is one mailbox
    await app.press('[data-chip="unread"]');
    await app.until(() => app.searches().length === 2);
    expect(app.searches()[1]).toMatchObject({ text: 'fatura', unread: true });
    expect(chip('unread')).toBe('true');
    await app.shown('[data-inbox="empty"]'); // every message here is read
    await app.type('#mail-search-text', '');
    await app.press('[data-chip="unread"]');
    expect(app.has('.workspace[data-search="off"]')).toBe(true);
    expect(app.has('.search-scope')).toBe(true);
    // the others open the panel at their field
    await app.press('[data-chip="date"]');
    expect(document.activeElement?.getAttribute('name')).toBe('after');
    await app.press('[data-chip="from"]');
    expect(document.activeElement?.getAttribute('name')).toBe('from');
    await app.type('input[name="from"]', 'ayse');
    expect(chip('from')).toBe('true');
    await app.press('.mail-search-done');
    await app.until(() => app.rows().length === 4); // this device can answer it alone
    expect(app.rows()).toHaveLength(4);
    expect(app.has('#mail-search-filters')).toBe(false);
    expect(document.activeElement?.id).toBe('mail-search-text');
    expect(app.el.querySelector('.inbox-sender mark')?.textContent).toBe('Ayşe');
  }, TIMEOUT);

  it('marks the words in the rows; the coverage is one line, the rest behind Details', async () => {
    const app = await start(found(), [mail('m-light', 'IŞIK ayarları <b>ışık</b>', [INBOX], { snippet: 'Kırışık değil, Işık.' })]);
    await app.find('ışık');
    await app.shown('.inbox-row mark');
    const marks = (part: string) => [...app.el.querySelectorAll(`.inbox-${part} mark`)].map((x) => x.textContent);
    expect(marks('subject')).toEqual(['IŞIK', 'ışık']);
    expect(marks('snippet')).toEqual(['Işık']);
    expect(app.el.querySelector('.inbox-subject')?.textContent).toBe('IŞIK ayarları <b>ışık</b>');
    expect(app.has('.inbox-subject b')).toBe(false);
    await app.server('done');
    const local = app.el.querySelector<HTMLElement>('.mail-search-coverage [data-part="local"]');
    expect(local?.closest('[hidden]')).not.toBeNull();
    expect(app.el.querySelector('.coverage-line [data-part="server"]')).not.toBeNull();
    await app.press('[data-action="coverage-details"]');
    expect(local?.closest('[hidden]')).toBeNull();
  }, TIMEOUT);
});

describe('marks (P22.03, D6)', () => {
  const hits = (text: string, query: string) => markMatches(text, searchWords(query)).filter((p) => p.hit).map((p) => p.text);
  it.each([
    ['IŞIK faturası', 'ışık', ['IŞIK']],
    ['istanbul gezisi, İSTANBUL', 'İstanbul', ['istanbul', 'İSTANBUL']],
    ['Kuzey duvarı', 'duvar kuzey', ['Kuzey', 'duvar']],
    ['Ankara', 'kara', []], // only from the start of a word
    ['東京オフィスの会議', '会議', ['会議']],
    ['Cafe\u0301 kapalı', 'cafe', ['Cafe\u0301']],
    ['😀Ayşe yazdı', 'ayse', ['Ayşe']],
    ['bir iki', '   ', []],
    ['a+b (c)', '+ (', []],
    ['', 'ışık', []],
  ])('%s, searched with %s', (text, query, want) => {
    expect(hits(text, query)).toEqual(want);
    expect(markMatches(text, searchWords(query)).map((p) => p.text).join('')).toBe(text);
  });
});
