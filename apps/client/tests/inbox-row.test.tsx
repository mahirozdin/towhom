// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.03a — one row of the message list (docs/development/live-mvp/p22-design.md "P22.03 — List and sidebar"). Expected:
//   * its accessible name says, in this order: unread, sender, subject, snippet, attachment, star, change pending, date, mailbox;
//   * the sender is the name of the header, else the address; the whole header and subject are in `title`;
//   * the avatar has the first letters of the first two words in the app's language, one for an address;
//   * the date is the time today, "Yesterday", day and month this year, else with the year; the whole date is in `title`;
//   * the mailbox is its name before the @, or the whole address when two mailboxes share that name;
//   * in Primary the first unpinned folder that has the message too, in the order of the sidebar, before the attachment; its name is
//     cut after 16 characters to the eye only, and more folders are a number (P26.01);
//   * a list that comes after an error is measured: as many rows as the pane is high (P22.10).
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyAppearance } from '../src/design/appearance';
import { InboxList } from '../src/features/mail/InboxList';
import type { FolderTag } from '../src/features/mail/InboxRow';
import { rowAccounts } from '../src/features/mail/rowAccount';
import type { Locale } from '../src/i18n';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The wall clock of this device: the tests hold in every time zone. */
const clock = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const NOW = clock(2026, 12, 23, 14, 30);
let root: Root | null = null;
let host: HTMLElement | null = null;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(NOW);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  applyAppearance(document.documentElement, {});
  vi.useRealTimers();
});

interface Over { sender?: string; subject?: string; snippet?: string; at?: Date | string; seen?: boolean; flagged?: boolean; pending?: boolean; attachment?: boolean; accountId?: string }
const msg = (o: Over = {}): StoredMessage => ({
  messageId: 'm-1', accountId: o.accountId ?? 'a-1', threadId: 't-1', receivedAt: typeof o.at === 'string' ? o.at : (o.at ?? NOW).toISOString(),
  flags: { seen: o.seen ?? true, flagged: o.flagged ?? false, answered: false, draft: false }, size: 1, revision: 1, folderIds: ['in'],
  envelope: { sender: o.sender ?? 'Ayşe <ayse@example.com>', subject: o.subject ?? 'Konu', snippet: o.snippet ?? '', hasAttachments: o.attachment ?? false },
  pending: o.pending ?? false, importance: pendingImportance(),
});
const ACCOUNTS = [['a-1', 'ayse@example.com'], ['a-2', 'info@example.org']] as const;
const named = (accounts: readonly (readonly [string, string])[] = ACCOUNTS) =>
  rowAccounts(accounts.map(([accountId]) => ({ accountId, providerPreset: 'other', connectionState: 'connected' as const })), new Map(accounts));

async function show(items: StoredMessage | StoredMessage[], o: { locale?: Locale; accounts?: ReturnType<typeof named>; tags?: ReadonlyMap<string, FolderTag> } = {}) {
  host = document.createElement('div');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  const { accounts } = o;
  await act(async () => r.render(
    <I18nProvider locale={o.locale ?? 'en'}>
      <InboxList state={{ items: [items].flat(), hasMore: false, loading: false, error: false }} selectedId={null} onOpen={() => undefined} onLoadMore={() => undefined}
        selection={{ selected: new Set(), onToggle: () => undefined }} {...(accounts ? { account: (id: string) => accounts.get(id) } : {})} {...(o.tags ? { folderTags: o.tags } : {})} />
    </I18nProvider>));
  return host;
}
/** What a screen reader hears of the row button, element by element. */
function spoken(el: Element): string[] {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node instanceof Element && (node.getAttribute('aria-hidden') === 'true')) return;
    if (node.nodeType === Node.TEXT_NODE && node.textContent) out.push(node.textContent);
    node.childNodes.forEach(walk);
  };
  walk(el);
  return out;
}
const row = (el: HTMLElement) => el.querySelector('.inbox-row') as HTMLElement;
const text = (el: HTMLElement, selector: string) => el.querySelector(selector)?.textContent ?? null;

describe('what a row says (P22.03a)', () => {
  it('names everything in the order of reading', async () => {
    const el = await show(msg({ sender: '"Yılmaz, Ayşe" <ayse@example.com>', subject: 'Fatura', snippet: 'Ekte.', seen: false, flagged: true, pending: true, attachment: true, at: clock(2026, 12, 22, 9, 5) }), { accounts: named() });
    expect(spoken(row(el))).toEqual(['Unread', 'Yılmaz, Ayşe', 'Fatura', 'Ekte.', 'Has attachment', 'Starred', 'Change pending', 'Yesterday', 'ayse']);
    // the box is before the row and has its own name
    const box = el.querySelector('li > label.inbox-select-hit > input.inbox-select.checkbox[data-select="m-1"]');
    expect(box?.getAttribute('aria-label')).toBe('Select: Fatura');
    expect(box?.closest('label')?.nextElementSibling).toBe(row(el));
  });

  it('says it in Turkish, and nothing that does not hold', async () => {
    const el = await show(msg({ seen: false, attachment: true, at: clock(2026, 12, 22, 9, 5) }), { locale: 'tr' });
    expect(spoken(row(el))).toEqual(['Okunmamış', 'Ayşe', 'Konu', 'Eki var', 'Dün']);
    await act(async () => root?.unmount());
    host?.remove();
    expect(spoken(row(await show(msg({ at: clock(2026, 12, 22, 9, 5) }))))).toEqual(['Ayşe', 'Konu', 'Yesterday']);
  });

  it.each([
    ['"Yılmaz, Ayşe" <ayse@example.com>', 'Yılmaz, Ayşe'],
    ['ayse@example.com', 'ayse@example.com'],
    ['<ayse@example.com>', 'ayse@example.com'],
    ['"" <ayse@example.com>', 'ayse@example.com'],
    ['', '(unknown sender)'],
    ['  ', '(unknown sender)'],
  ])('the sender %j is %j', async (sender, shown) => {
    const el = await show(msg({ sender }));
    expect(text(el, '.inbox-sender')).toBe(shown);
    expect(el.querySelector('.inbox-sender')?.getAttribute('title')).toBe(sender.trim() || shown);
  });

  it('keeps a long subject whole in its title, and names one that is missing', async () => {
    const long = 'Çok uzun konu '.repeat(22).slice(0, 300);
    const el = await show([msg({ subject: long }), { ...msg({ subject: '' }), messageId: 'm-2' }]);
    expect([...el.querySelectorAll('.inbox-subject')].map((x) => x.getAttribute('title'))).toEqual([long, '(no subject)']);
  });

  it.each([
    ['"Yılmaz, Ayşe" <a@example.com>', 'en', 'YA'],
    ['ilker can öz <i@example.com>', 'tr', 'İC'],
    ['ilker can öz <i@example.com>', 'en', 'IC'],
    ['ilker@example.com', 'tr', 'İ'],
    ['田中 太郎 <t@example.jp>', 'en', '田太'],
    ['田中太郎 <t@example.jp>', 'en', '田'],
    ['🎉 Parti <p@example.com>', 'en', 'P'],
    ['👩‍💻 <p@example.com>', 'en', '👩‍💻'],
    ['e\u0301mile zola <e@example.fr>', 'en', 'E\u0301Z'],
  ] as const)('the avatar of %j (%s) is %j', async (sender, locale, letters) => {
    const el = await show(msg({ sender }), { locale });
    expect(text(el, '.avatar')).toBe(letters);
    expect(el.querySelector('.avatar')?.getAttribute('aria-hidden')).toBe('true');
    expect(el.querySelector('img')).toBeNull();
  });
});

describe('the date of a row (P22.03a)', () => {
  it.each([
    ['the first minute of today', clock(2026, 12, 23, 0, 0), '12:00 AM', '00:00'],
    ['the last minute of today', clock(2026, 12, 23, 23, 59), '11:59 PM', '23:59'],
    ['the last minute of yesterday', clock(2026, 12, 22, 23, 59), 'Yesterday', 'Dün'],
    ['the first minute of yesterday', clock(2026, 12, 22, 0, 0), 'Yesterday', 'Dün'],
    ['the day before', clock(2026, 12, 21, 23, 59), 'Dec 21', '21 Ara'],
    ['1 January of this year', clock(2026, 1, 1, 0, 0), 'Jan 1', '1 Oca'],
    ['31 December of last year', clock(2025, 12, 31, 23, 59), 'Dec 31, 2025', '31 Ara 2025'],
  ])('%s', async (_what, at, en, tr) => {
    // narrow no-break spaces of some ICU versions
    const plain = (s: string | null) => s?.replace(/[\u202f\u00a0]/g, ' ');
    let el = await show(msg({ at }));
    expect(plain(text(el, 'time.inbox-date'))).toBe(en);
    expect(el.querySelector('time')?.getAttribute('dateTime')).toBe(at.toISOString());
    expect(el.querySelector('time')?.title).toContain(String(at.getFullYear()));
    await act(async () => root?.unmount());
    host?.remove();
    el = await show(msg({ at }), { locale: 'tr' });
    expect(plain(text(el, 'time.inbox-date'))).toBe(tr);
  });

  it('on 1 January the day before is yesterday, not last year', async () => {
    vi.setSystemTime(clock(2027, 1, 1, 0, 1));
    const el = await show(msg({ at: clock(2026, 12, 31, 23, 59) }));
    expect(text(el, 'time')).toBe('Yesterday');
  });

  it('changes at midnight by itself', async () => {
    vi.setSystemTime(clock(2026, 12, 23, 23, 58));
    const el = await show(msg({ at: clock(2026, 12, 23, 10, 0) }));
    expect(text(el, 'time')).not.toBe('Yesterday');
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 60_000); });
    expect(text(el, 'time')).toBe('Yesterday');
  });

  it('a date that cannot be read is left out', async () => {
    const el = await show(msg({ at: 'yesterday' }));
    expect(el.querySelector('time')).toBeNull();
    expect(text(el, '.inbox-sender')).toBe('Ayşe');
  });
});

describe('the mailbox of a row (P22.03a)', () => {
  it('has the colour of its place, and its whole name in the title', async () => {
    const el = await show(msg({ accountId: 'a-2' }), { accounts: named() });
    expect(text(el, '.inbox-account')).toBe('info');
    expect(el.querySelector('.inbox-account')?.getAttribute('title')).toBe('info@example.org');
    expect(el.querySelector('.account-dot')?.getAttribute('data-dot')).toBe('2');
  });
  it('is the whole address when two mailboxes have the same name', () => {
    const all = named([['a-1', 'info@example.com'], ['a-2', 'info@example.org'], ['a-3', 'ayse@example.org'], ['a-4', 'gmail 1']]);
    expect([...all.values()].map((a) => a.short)).toEqual(['info@example.com', 'info@example.org', 'ayse', 'gmail 1']);
  });
});

describe('compact rows (P22.03a)', () => {
  it('have neither avatar nor snippet, and are 48 px high', async () => {
    applyAppearance(document.documentElement, { density: 'compact' });
    const el = await show(msg({ snippet: 'Ekte.' }));
    expect(el.querySelector('.avatar, .inbox-snippet')).toBeNull();
    expect(el.querySelector<HTMLElement>('li')?.style.height).toBe('48px');
  });
});

describe('the folder in a row of Primary (P26.01)', () => {
  const LONG = '\u{1F4DA}'.repeat(3) + 'Çamlık İlkokulu velileri'; // a sign outside the BMP is one character
  const tags = new Map<string, FolderTag>([['v', { name: 'Vergi', icon: 'file-text', color: 3 }], ['o', { name: LONG, icon: 'folder', color: 0 }], ['b', { name: '<b>x</b>', icon: 'none', color: 9 }]]);
  const inFolders = (folders: string[], over: Over = {}, byHand = false): StoredMessage => ({ ...msg(over), userFolders: { byHand, folders } });

  it('is before the attachment and in the accessible name, in the order of the sidebar with the number of the others', async () => {
    const el = await show(inFolders(['pinned', 'o', 'v'], { attachment: true }), { tags });
    expect(spoken(row(el))).toEqual(['Ayşe', 'Konu', 'Folder: Vergi', ' +1', 'Has attachment', '14:30'].map((x) => (x === '14:30' ? expect.any(String) : x)));
    const tag = el.querySelector<HTMLElement>('.inbox-meta > .inbox-tag');
    expect(tag?.nextElementSibling?.className).toBe('inbox-attachment');
    expect([tag?.title, tag?.querySelector<HTMLElement>('.folder-ink')?.dataset['ink']]).toEqual([`Folder: Vergi, ${LONG}`, '3']);
    expect([...tag?.querySelectorAll('[aria-hidden="true"]:not(svg)') ?? []].map((x) => x.textContent)).toEqual(['Vergi', ' +1']);
  });

  it('cuts a long name after 16 characters and says it whole, in Turkish; a name with signs is plain text', async () => {
    const el = await show(inFolders(['o']), { tags, locale: 'tr' });
    expect(text(el, '.inbox-tag-name')).toBe('\u{1F4DA}\u{1F4DA}\u{1F4DA}Çamlık İlkoku…');
    expect(text(el, '.inbox-tag > .visually-hidden')).toBe(`Klasör: ${LONG}`);
    await act(async () => root?.unmount());
    const plain = await show(inFolders(['b']), { tags });
    expect([text(plain, '.inbox-tag-name'), plain.querySelector('b')]).toEqual(['<b>x</b>', null]);
  });

  it('nothing for a message in no unpinned folder, one the user put into Primary, or in another list', async () => {
    for (const [m, more] of [[inFolders(['pinned']), { tags }], [inFolders([], {}, true), { tags }], [inFolders(['v']), {}]] as const) {
      expect((await show(m, more)).querySelector('.inbox-tag')).toBeNull();
      await act(async () => root?.unmount());
    }
  });
});

describe('rows after an error (P22.10)', () => {
  it('fills the pane, not the height assumed before it was measured', async () => {
    let tell: () => void = () => undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly told: () => void) {}
      observe() { tell = this.told; }
      disconnect() { tell = () => undefined; }
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(3000);
    host = document.createElement('div');
    document.body.append(host);
    const r = createRoot(host);
    root = r;
    const items = Array.from({ length: 100 }, (_, i) => ({ ...msg(), messageId: `m-${i}` }));
    const list = (rows: StoredMessage[], error: boolean) => act(async () => r.render(
      <I18nProvider locale="en">
        <InboxList state={{ items: rows, hasMore: false, loading: false, error }} selectedId={null} onOpen={() => undefined} onLoadMore={() => undefined} viewportHeight={100} />
      </I18nProvider>));
    await list([], true);
    expect(host.querySelector('.inbox-error')).not.toBeNull();
    await list(items, false);
    await act(async () => tell());
    expect(host.querySelectorAll('.inbox-row').length).toBeGreaterThanOrEqual(Math.floor(3000 / 76));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
});
